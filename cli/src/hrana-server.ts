// In-process HTTP server speaking the Hrana v2 protocol.
// Backed by the `libsql` npm package (better-sqlite3 API).
// Binds to the fixed lock port for single-instance enforcement.
//
// Protocol logic is implemented in the `libsqlproxy` package.
// This file handles: server lifecycle, single-instance enforcement,
// auth, and roadie-specific endpoints (/health, /roadie/send,
// /roadie/agent/*). ROADIE_SEND_LISTEN optionally opens a second, send-only
// listener (/roadie/send and /health) on another address.
//
// Hrana v2 protocol spec ("Hrana over HTTP"):
//   https://github.com/tursodatabase/libsql/blob/main/docs/HTTP_V2_SPEC.md

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import Database from 'libsql'
import * as errore from 'errore'
import {
  createLibsqlHandler,
  createLibsqlNodeHandler,
  libsqlExecutor,
} from 'libsqlproxy'
import { createLogger, LogPrefix } from './logger.js'
import { ServerStartError, FetchError } from './errors.js'
import { getLockPort, getDataDir, getRoadieEnv, readRoadieSecret } from './config.js'
import {
  buildRemoteSendArgs,
  getRemoteSendRunner,
  getSendToken,
  isAuthorizedSend,
  readBody,
  REMOTE_SEND_MAX_BODY_BYTES,
  type RemoteSendEvent,
} from './remote-send.js'
import { ensureAgentTokenSecret } from './agent-token.js'
import { getFailedChatPlatforms } from './chat-platform/registry.js'
import { handleAgentRequest } from './agent-remote.js'
import { store } from './store.js'

const hranaLogger = createLogger(LogPrefix.DB)

let db: Database.Database | null = null
let server: http.Server | null = null
let sendServer: http.Server | null = null
let sendListenRetry: NodeJS.Timeout | null = null
// Bumped on stop so an in-flight send-listener bind attempt knows it is stale.
let sendListenGeneration = 0

const SEND_LISTEN_RETRY_INITIAL_MS = 5_000
const SEND_LISTEN_RETRY_MAX_MS = 30_000
let hranaUrl: string | null = null
let discordGatewayReady = false
let lastChatPlatform = 'discord'
// Several chat platforms can run in one process (#297); /health reports each.
const readyChatPlatforms = new Set<string>()

export function markChatPlatformReady(platform: string, ready: boolean): void {
  lastChatPlatform = platform
  if (ready) readyChatPlatforms.add(platform)
  else readyChatPlatforms.delete(platform)
}

/** Record that the Discord connection is up (reported by /health consumers and tests). */
export function markDiscordGatewayReady(): void {
  discordGatewayReady = true
  markChatPlatformReady('discord', true)
}

export function isDiscordGatewayReady(): boolean {
  return discordGatewayReady
}

function getRequestAuthToken(req: http.IncomingMessage): string | null {
  const authorizationHeader = req.headers.authorization
  if (typeof authorizationHeader === 'string' && authorizationHeader.startsWith('Bearer ')) {
    return authorizationHeader.slice('Bearer '.length)
  }

  return null
}

// Timing-safe comparison of the service auth token.
function isAuthorizedRequest(req: http.IncomingMessage, expectedToken: string): boolean {
  if (!expectedToken) {
    return false
  }
  const providedToken = getRequestAuthToken(req)
  if (!providedToken) {
    return false
  }
  const expectedBuf = Buffer.from(expectedToken, 'utf8')
  const providedBuf = Buffer.from(providedToken, 'utf8')
  if (expectedBuf.length !== providedBuf.length) {
    return false
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf)
}

let automaticAuthTokenFile: string | null = null

function ensureServiceAuthTokenInStore(): string {
  let token = readRoadieSecret('ROADIE_DB_AUTH_TOKEN')
  if (!token) {
    const file = path.join(getDataDir(), 'secrets', 'db-auth-token')
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    try {
      fs.writeFileSync(file, `${crypto.randomUUID()}:${crypto.randomBytes(32).toString('hex')}\n`, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error
    }
    process.env.ROADIE_DB_AUTH_TOKEN_FILE = file
    automaticAuthTokenFile = file
    token = readRoadieSecret('ROADIE_DB_AUTH_TOKEN')
  }
  if (!token) throw new Error('Roadie database service credential is unavailable')
  store.setState({ gatewayToken: token })
  return token
}

export type SendListenAddress = { host: string; port: number }

/**
 * Parse ROADIE_SEND_LISTEN (`<host>:<port>`, IPv6 as `[addr]:<port>`).
 * Returns undefined when unset, an Error naming the setting when invalid.
 */
export function parseSendListen(raw: string | undefined): SendListenAddress | Error | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const value = raw.trim()
  const invalid = (reason: string) =>
    new Error(`Invalid ROADIE_SEND_LISTEN "${raw}": ${reason} (expected <host>:<port>, e.g. 100.64.0.1:29989)`)
  const match = /^\[([^\]]+)\]:(\d+)$/.exec(value) ?? /^([^:\s[\]]+):(\d+)$/.exec(value)
  if (!match) return invalid('not in <host>:<port> form')
  const port = Number(match[2])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return invalid('port must be 1-65535')
  return { host: match[1]!, port }
}

function writeHealth(res: http.ServerResponse) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({
    status: 'ok',
    pid: process.pid,
    wrapperPid: getWrapperPid(),
    discordReady: discordGatewayReady,
    chatPlatform: readyChatPlatforms.size ? [...readyChatPlatforms].join(',') : lastChatPlatform,
    chatReady: readyChatPlatforms.size > 0,
    chatPlatforms: [...readyChatPlatforms],
    failedPlatforms: getFailedChatPlatforms(),
  }))
}

// Send-only listener: exposes cross-user send to other hosts without the
// database proxy or agent endpoints.
const sendOnlyHandler: http.RequestListener = async (req, res) => {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname
  if (pathname === '/health' && req.method === 'GET') {
    writeHealth(res)
    return
  }
  if (pathname === '/roadie/send') {
    await handleRemoteSend(req, res)
    return
  }
  res.writeHead(404)
  res.end()
}

function listen(srv: http.Server, port: number, host: string): Promise<NodeJS.ErrnoException | true> {
  return new Promise((resolve) => {
    srv.once('error', resolve)
    srv.listen(port, host, () => resolve(true))
  })
}

function closeServer(srv: http.Server): Promise<void> {
  return new Promise((resolve) => {
    srv.close(() => resolve())
  })
}

/** True while a failed ROADIE_SEND_LISTEN bind is waiting to retry. */
export function isSendListenRetryPending() {
  return sendListenRetry !== null
}

/**
 * Bind the optional send-only listener. A bind failure (tailnet address not up
 * yet, port taken) never fails startup: it logs a warning naming the setting
 * and retries with capped backoff until it binds or the server stops.
 */
async function startSendListener(address: SendListenAddress, delayMs = SEND_LISTEN_RETRY_INITIAL_MS) {
  const generation = sendListenGeneration
  const srv = http.createServer(sendOnlyHandler)
  const started = await listen(srv, address.port, address.host)
  if (generation !== sendListenGeneration) {
    // The server stopped while this bind was in flight.
    if (started === true) await closeServer(srv)
    return
  }
  if (started === true) {
    sendServer = srv
    hranaLogger.log(`Send-only listener ready on ${address.host}:${address.port}`)
    return
  }
  hranaLogger.warn(
    `ROADIE_SEND_LISTEN ${address.host}:${address.port} could not bind (${started.code ?? 'error'}: ${started.message}); retrying in ${Math.round(delayMs / 1000)}s`,
  )
  sendListenRetry = setTimeout(() => {
    sendListenRetry = null
    void startSendListener(address, Math.min(delayMs * 2, SEND_LISTEN_RETRY_MAX_MS))
  }, delayMs)
  sendListenRetry.unref()
}

/**
 * Start the in-process Hrana v2 server on the fixed lock port.
 * Handles single-instance enforcement: if the port is occupied, kills the
 * existing process first.
 */
export async function startHranaServer({
  dbPath,
}: {
  dbPath: string
}) {
  if (server && db && hranaUrl) return hranaUrl

  const port = getLockPort()
  const bindHost = '127.0.0.1'
  const sendListen = parseSendListen(getRoadieEnv('ROADIE_SEND_LISTEN'))
  if (sendListen instanceof Error) return sendListen
  const serviceAuthToken = ensureServiceAuthTokenInStore()
  // Mints per-session agent tokens for tool shells (see agent-token.ts).
  const agentTokenSecret = ensureAgentTokenSecret()
  if (!process.env.ROADIE_DB_AUTH_TOKEN_FILE) process.env.ROADIE_DB_AUTH_TOKEN = serviceAuthToken

  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  await evictExistingInstance({ port })

  hranaLogger.log(
    `Starting hrana server on ${bindHost}:${port} with db: ${dbPath}`,
  )

  const database = new Database(dbPath)
  database.exec('PRAGMA journal_mode = WAL')
  database.exec('PRAGMA busy_timeout = 5000')
  db = database

  // Create the Hrana handler using libsqlproxy
  const hranaFetchHandler = createLibsqlHandler(libsqlExecutor(database))
  const hranaNodeHandler = createLibsqlNodeHandler(hranaFetchHandler)

  // Combined handler: roadie-specific endpoints + hrana protocol
  const handler: http.RequestListener = async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname
    // Health check — no auth required
    if (pathname === '/health') {
      writeHealth(res)
      return
    }
    // Scoped agent endpoints for tool shells: typed JSON operations the bot
    // executes itself (never SQL). Authorized by the per-session agent token
    // only — an agent token is never valid on the hrana routes below.
    if (pathname.startsWith('/roadie/agent/')) {
      await handleAgentRequest(req, res, { secret: agentTokenSecret })
      return
    }
    // Cross-user send. Disabled unless the host configured a send token.
    if (pathname === '/roadie/send') {
      await handleRemoteSend(req, res)
      return
    }
    // Hrana routes: /v2, /v2/pipeline — require auth
    if (pathname === '/v2' || pathname === '/v2/pipeline') {
      if (!isAuthorizedRequest(req, serviceAuthToken)) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      hranaNodeHandler(req, res)
      return
    }
    res.writeHead(404)
    res.end()
  }

  const srv = http.createServer(handler)
  const started = await listen(srv, port, bindHost)
  if (started instanceof Error) {
    database.close()
    db = null
    return new ServerStartError({
      port,
      reason: started.code === 'EADDRINUSE' ? `Port ${port} still in use after eviction` : started.message,
    })
  }
  server = srv

  if (sendListen) await startSendListener(sendListen)

  hranaUrl = `http://127.0.0.1:${port}`
  hranaLogger.log(`Hrana server ready at ${hranaUrl}`)
  return hranaUrl
}

/**
 * Stop the Hrana server and close the database.
 */
export async function stopHranaServer() {
  sendListenGeneration++
  if (sendListenRetry) {
    clearTimeout(sendListenRetry)
    sendListenRetry = null
  }
  if (sendServer) {
    await closeServer(sendServer)
    sendServer = null
  }
  if (server) {
    hranaLogger.log('Stopping hrana server...')
    await closeServer(server)
    server = null
  }
  if (db) {
    db.close()
    db = null
  }
  hranaUrl = null
  discordGatewayReady = false
  readyChatPlatforms.clear()
  if (automaticAuthTokenFile && process.env.ROADIE_DB_AUTH_TOKEN_FILE === automaticAuthTokenFile) {
    delete process.env.ROADIE_DB_AUTH_TOKEN_FILE
  }
  automaticAuthTokenFile = null
  hranaLogger.log('Hrana server stopped')
}

// ── Cross-user send ──────────────────────────────────────────────────

async function handleRemoteSend(req: http.IncomingMessage, res: http.ServerResponse) {
  const token = getSendToken()
  if (!token) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'send endpoint not configured' }))
    return
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST' })
    res.end()
    return
  }
  if (!isAuthorizedSend(req.headers.authorization, token)) {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'unauthorized' }))
    return
  }
  const body = await readBody(req, REMOTE_SEND_MAX_BODY_BYTES)
  if (body instanceof Error) {
    res.writeHead(413, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: body.message }))
    return
  }
  const fileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-send-'))
  try {
    let args: string[]
    try {
      args = buildRemoteSendArgs(JSON.parse(body.toString('utf8')), fileDir)
    } catch (error) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      return
    }
    hranaLogger.log(`Remote send: ${args.filter((arg) => !arg.startsWith('--prompt=')).join(' ')}`)
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    const emit = (event: RemoteSendEvent) => {
      res.write(`${JSON.stringify(event)}\n`)
    }
    // `send --wait` can stay quiet for a long time; keep idle timeouts away.
    const keepalive = setInterval(() => emit({ keepalive: true }), 20_000)
    const exit = await getRemoteSendRunner()(args, emit).finally(() => clearInterval(keepalive))
    emit({ exit })
    res.end()
  } finally {
    fs.rmSync(fileDir, { recursive: true, force: true })
  }
}

// ── Single-instance enforcement ──────────────────────────────────────

/**
 * Evict a previous roadie instance on the lock port.
 * Fetches /health to get the running process PID, then kills it directly.
 * No lsof/netstat/spawnSync needed — the PID comes from the health response.
 *
 * SIGTERM first so the old bot can clean up. Its own shutdown deadline is
 * 15s, so after a longer grace period we SIGKILL: a stuck process must never
 * block every future start. Safe because the PID comes from our own /health.
 */
export async function evictExistingInstance({
  port,
  gracePeriodMs = 20_000,
}: {
  port: number
  gracePeriodMs?: number
}) {
  const url = `http://127.0.0.1:${port}/health`

  const probe = await fetch(url, { signal: AbortSignal.timeout(1000) }).catch(
    (e) => new FetchError({ url, cause: e }),
  )
  if (probe instanceof Error) return

  const body = await (probe.json() as Promise<{ pid?: number; wrapperPid?: number | null }>).catch(
    (e) => new FetchError({ url, cause: e }),
  )
  if (body instanceof Error || !body) return

  const targetPid = body.pid
  if (!targetPid || targetPid === process.pid) return
  // Signal the bin.ts wrapper, not only the child: killing just the child
  // looks like a crash and the old wrapper respawns it, which then evicts us.
  // The wrapper forwards SIGTERM and does not restart after it.
  const wrapperPid = body.wrapperPid && body.wrapperPid !== process.ppid
    ? body.wrapperPid
    : null

  hranaLogger.log(
    `Evicting existing roadie process (PID: ${targetPid}, wrapper: ${wrapperPid ?? 'none'}) on port ${port}`,
  )
  const killResult = errore.try(
    { try: () => {
      process.kill(wrapperPid ?? targetPid, 'SIGTERM')
    }, catch: (e) =>
      new Error('Failed to send SIGTERM to existing roadie process', {
        cause: e,
      }) },
  )
  if (killResult instanceof Error) {
    hranaLogger.log(`Failed to kill PID ${targetPid}: ${killResult.message}`)
    return
  }

  // Wait for process exit, not just a failed probe: a process that already
  // closed its HTTP server can still be alive and holding the socket briefly.
  if (await waitForProcessExit({ pid: targetPid, timeoutMs: gracePeriodMs })) {
    return
  }

  hranaLogger.log(
    `PID ${targetPid} still alive after ${gracePeriodMs / 1000}s SIGTERM grace period, sending SIGKILL`,
  )
  // Wrapper first so it cannot respawn the child we are about to kill.
  const wrapperKillResult = wrapperPid
    ? errore.try(
        { try: () => {
          process.kill(wrapperPid, 'SIGKILL')
        }, catch: (e) => new Error('Failed to send SIGKILL to roadie wrapper', { cause: e }) },
      )
    : null
  if (wrapperKillResult instanceof Error) {
    hranaLogger.log(`Failed to kill wrapper PID ${wrapperPid}: ${wrapperKillResult.message}`)
  }
  const forceKillResult = errore.try(
    { try: () => {
      process.kill(targetPid, 'SIGKILL')
    }, catch: (e) =>
      new Error('Failed to send SIGKILL to existing roadie process', {
        cause: e,
      }) },
  )
  if (forceKillResult instanceof Error) {
    hranaLogger.log(`Failed to kill PID ${targetPid}: ${forceKillResult.message}`)
    return
  }
  if (await waitForProcessExit({ pid: targetPid, timeoutMs: 5_000 })) {
    return
  }
  hranaLogger.log(`PID ${targetPid} still alive after SIGKILL`)
}

// PID of the bin.ts respawn wrapper, only while it is alive (IPC connected).
// Without the connected check an orphan would report ppid 1.
function getWrapperPid(): number | null {
  if (!process.env.__ROADIE_CHILD || !process.connected) {
    return null
  }
  return process.ppid
}

function isProcessAlive(pid: number): boolean {
  const result = errore.try(
    { try: () => {
      process.kill(pid, 0)
    }, catch: (e) => new Error('Process liveness check failed', { cause: e }) },
  )
  if (result instanceof Error) {
    // EPERM means the PID exists but belongs to another user.
    return result.cause instanceof Error && Reflect.get(result.cause, 'code') === 'EPERM'
  }
  return true
}

async function waitForProcessExit({
  pid,
  timeoutMs,
}: {
  pid: number
  timeoutMs: number
}): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true
    await new Promise((resolve) => {
      setTimeout(resolve, 200)
    })
  }
  return !isProcessAlive(pid)
}
