// HTTP over a Unix socket for the session host (#511): wp-coding-agents' turn
// contract, wca-turn/1 (docs/session-host.md), NDJSON streaming:
//   GET  /v1/status                       contract, versions, conversations
//   POST /v1/turns                        run or steer a turn
//   POST /v1/conversations/<id>/abort     abort a running turn
//   POST /v1/flush                        wait for pending session saves

import fs from 'node:fs'
import http from 'node:http'
import module from 'node:module'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLogger, formatErrorChain, LogPrefix } from '../logger.js'
import { loadTurnImages, SessionHost, type TurnRequest } from './host.js'
import { loadPiSdk, resolveInstalledPi } from './pi-sdk.js'
import type { SessionStoreCommands } from './store.js'

const logger = createLogger(LogPrefix.SESSION)

const MAX_BODY_BYTES = 10 * 1024 * 1024
export const DEFAULT_IDLE_TIMEOUT_S = 600

export type ServeOptions = {
  socket: string
  sessionDir: string
  cwd: string
  model?: string
  idleTimeoutS?: number
  /** `--approve` (true) / `--no-approve` (false); unset: Pi's trust store decides. */
  projectTrustOverride?: boolean
  /** `--session-restore-command`, `--session-save-command`, `--session-list-command`. */
  store?: SessionStoreCommands
}

/** The contract's conversation ID rule. */
export const CONVERSATION_ID = /^[A-Za-z0-9._:-]{1,191}$/

const TURN_FIELDS = new Set(['conversation', 'message', 'images', 'system_prompt_append', 'model', 'deadline_ms', 'env', 'persist', 'steer'])

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === 'string')

/** Validate a POST /v1/turns body. */
export function parseTurnRequest(body: unknown): TurnRequest | Error {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return new Error('body must be a JSON object')
  const value = body as Record<string, unknown>
  const unknown = Object.keys(value).filter((key) => !TURN_FIELDS.has(key))
  if (unknown.length > 0) return new Error(`unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`)
  const conversation = value['conversation']
  if (typeof conversation !== 'string' || !CONVERSATION_ID.test(conversation)) {
    return new Error('conversation must be 1-191 characters of letters, digits, ".", "_", ":" or "-"')
  }
  if (typeof value['message'] !== 'string' || !value['message']) return new Error('message must be a non-empty string')
  const env = value['env']
  if (env !== undefined && (!env || typeof env !== 'object' || Array.isArray(env) || Object.values(env).some((v) => typeof v !== 'string'))) {
    return new Error('env must be an object of string values')
  }
  const model = value['model']
  if (model !== undefined && (typeof model !== 'string' || !/^[^/]+\/.+$/.test(model))) return new Error('model must be a provider/id string')
  const deadline = value['deadline_ms']
  if (deadline !== undefined && (typeof deadline !== 'number' || !Number.isSafeInteger(deadline) || deadline <= 0)) {
    return new Error('deadline_ms must be a positive integer')
  }
  const append = value['system_prompt_append']
  if (append !== undefined && !isStringArray(append)) return new Error('system_prompt_append must be an array of strings')
  const images = value['images']
  if (images !== undefined && (!isStringArray(images) || images.some((entry) => !path.isAbsolute(entry)))) {
    return new Error('images must be an array of absolute file paths')
  }
  const persist = value['persist']
  if (persist !== undefined && typeof persist !== 'boolean') return new Error('persist must be a boolean')
  const steer = value['steer']
  if (steer !== undefined && typeof steer !== 'boolean') return new Error('steer must be a boolean')
  return {
    conversation,
    message: value['message'],
    ...(env ? { env: env as Record<string, string> } : {}),
    ...(model ? { model: model as string } : {}),
    ...(deadline ? { deadline_ms: deadline } : {}),
    ...(append ? { system_prompt_append: append } : {}),
    ...(images && images.length > 0 ? { images } : {}),
    ...(persist === false ? { persist: false } : {}),
    ...(steer === true ? { steer: true } : {}),
  }
}

function readBody(req: http.IncomingMessage): Promise<string | Error> {
  return new Promise((resolve) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        resolve(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', (error) => resolve(error))
  })
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(`${JSON.stringify(body)}\n`)
}

export function createSessionHostServer(host: SessionHost): http.Server {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://session-host')
      if (req.method === 'GET' && url.pathname === '/v1/status') return sendJson(res, 200, host.status())
      const abort = /^\/v1\/conversations\/([^/]+)\/abort$/.exec(url.pathname)
      if (req.method === 'POST' && abort) {
        return sendJson(res, 200, { aborted: await host.abort(decodeURIComponent(abort[1]!)) })
      }
      if (req.method === 'POST' && url.pathname === '/v1/flush') {
        const failures = await host.flush()
        if (failures.length > 0) return sendJson(res, 500, { flushed: false, error: failures.map((failure) => failure.message).join('; ') })
        return sendJson(res, 200, { flushed: true })
      }
      if (req.method === 'POST' && url.pathname === '/v1/turns') {
        const raw = await readBody(req)
        if (raw instanceof Error) return sendJson(res, 400, { error: raw.message })
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch {
          return sendJson(res, 400, { error: 'body is not valid JSON' })
        }
        const request = parseTurnRequest(parsed)
        if (request instanceof Error) return sendJson(res, 400, { error: request.message })
        // A missing or unsupported image fails the request before the turn starts.
        const images = await loadTurnImages(request.images ?? [])
        if (images instanceof Error) return sendJson(res, 400, { error: images.message })
        if (request.steer) {
          // Steer-only: never starts a turn; 409 before the stream when nothing could take the message.
          const steered = await host.steer(request, images)
          if (!steered) return sendJson(res, 409, { error: 'no_running_turn' })
          res.writeHead(200, { 'content-type': 'application/x-ndjson' })
          res.end(`${JSON.stringify(steered)}\n`)
          return
        }
        res.writeHead(200, { 'content-type': 'application/x-ndjson' })
        res.flushHeaders()
        // A client that hangs up stops receiving records; the turn itself runs on.
        const write = (record: unknown) => {
          if (!res.destroyed) res.write(`${JSON.stringify(record)}\n`)
        }
        // The host writes the turn_result last, then saves the session in the background.
        await host.turn(request, write, images)
        res.end()
        return
      }
      sendJson(res, 404, { error: `no route for ${req.method} ${url.pathname}` })
    } catch (error) {
      logger.error(`Request failed: ${formatErrorChain(error)}`)
      if (!res.headersSent) sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
      else res.end()
    }
  })
}

/** Refuse a socket another host still answers on; remove a stale one. */
async function claimSocket(socket: string): Promise<void | Error> {
  if (!fs.existsSync(socket)) return
  const live = await new Promise<boolean>((resolve) => {
    const probe = net.connect(socket)
    probe.once('connect', () => {
      probe.destroy()
      resolve(true)
    })
    probe.once('error', () => resolve(false))
  })
  if (live) return new Error(`Another process is listening on ${socket}`)
  fs.rmSync(socket, { force: true })
}

/** Set by scripts/build-session-host.ts in the standalone bundle, which has no package.json next to it. */
declare const __ROADIE_VERSION__: string | undefined

/** Roadie's version: the bundle's built-in one, else cli/package.json's. */
export function roadieVersion(): string {
  if (typeof __ROADIE_VERSION__ === 'string') return __ROADIE_VERSION__
  try {
    const manifest = fileURLToPath(new URL('../../package.json', import.meta.url))
    return (JSON.parse(fs.readFileSync(manifest, 'utf8')) as { version?: string }).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

export type RunningSessionHost = {
  host: SessionHost
  socket: string
  close(): Promise<void>
}

/** Load the installed Pi's SDK, start the host and listen on the socket. */
export async function serveSessionHost(options: ServeOptions): Promise<RunningSessionHost | Error> {
  // Pi's CLI does the same; it roughly halves the bundle's import time on later boots.
  module.enableCompileCache?.()
  const installed = resolveInstalledPi()
  if (installed instanceof Error) return installed
  const cwd = path.resolve(options.cwd)
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return new Error(`--cwd ${cwd} is not a directory`)
  const realCwd = fs.realpathSync(cwd)
  const sdk = await loadPiSdk(installed)
  const host = new SessionHost({
    sdk,
    piVersion: installed.version,
    version: roadieVersion(),
    sessionDir: path.resolve(options.sessionDir),
    cwd: realCwd,
    model: options.model,
    idleTimeoutMs: (options.idleTimeoutS ?? DEFAULT_IDLE_TIMEOUT_S) * 1000,
    ...(options.projectTrustOverride !== undefined ? { projectTrustOverride: options.projectTrustOverride } : {}),
    ...(options.store ? { store: options.store } : {}),
  })
  const initialized = await host.init().catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
  if (initialized instanceof Error) return initialized
  const socket = path.resolve(options.socket)
  // Directories the host creates are 0700; existing ones keep their mode.
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 })
  const claimed = await claimSocket(socket)
  if (claimed instanceof Error) return claimed
  const server = createSessionHostServer(host)
  // listen() creates the socket file as 0777 & ~umask: umask 177 makes it 0600 from the start.
  const umask = process.umask(0o177)
  const listening = await new Promise<void | Error>((resolve) => {
    server.once('error', (error) => resolve(error))
    server.listen(socket, () => resolve())
  }).finally(() => process.umask(umask))
  if (listening instanceof Error) return listening
  fs.chmodSync(socket, 0o600)
  logger.log(`Session host (Pi ${installed.version} from ${installed.packageDir}) serving ${socket} for ${realCwd}`)
  return {
    host,
    socket,
    async close() {
      try {
        await host.close()
      } finally {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
        fs.rmSync(socket, { force: true })
      }
    },
  }
}
