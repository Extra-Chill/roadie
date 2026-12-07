// HTTP over a Unix socket for the session host (#511), NDJSON streaming:
//   POST /turns                        run or steer a turn (docs/session-host.md)
//   POST /conversations/<id>/abort     abort a running turn
//   GET  /status                       live sessions, busy flags, Pi version, uptime

import fs from 'node:fs'
import http from 'node:http'
import module from 'node:module'
import net from 'node:net'
import path from 'node:path'
import { createLogger, formatErrorChain, LogPrefix } from '../logger.js'
import { loadTurnImages, SessionHost, type TurnRequest } from './host.js'
import { loadPiSdk, resolveInstalledPi } from './pi-sdk.js'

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
}

/** Validate a POST /turns body. */
export function parseTurnRequest(body: unknown): TurnRequest | Error {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return new Error('body must be a JSON object')
  const value = body as Record<string, unknown>
  if (typeof value['conversation'] !== 'string' || !value['conversation'] || value['conversation'].length > 512) {
    return new Error('conversation must be a non-empty string (max 512 characters)')
  }
  if (typeof value['message'] !== 'string' || !value['message']) return new Error('message must be a non-empty string')
  const env = value['env']
  if (env !== undefined && (!env || typeof env !== 'object' || Array.isArray(env) || Object.values(env).some((v) => typeof v !== 'string'))) {
    return new Error('env must be an object of string values')
  }
  if (value['model'] !== undefined && typeof value['model'] !== 'string') return new Error('model must be a provider/id string')
  const deadline = value['deadline_ms']
  if (deadline !== undefined && (typeof deadline !== 'number' || !Number.isFinite(deadline) || deadline <= 0)) {
    return new Error('deadline_ms must be a positive number')
  }
  const append = value['append_system_prompt']
  if (append !== undefined && (!Array.isArray(append) || append.some((entry) => typeof entry !== 'string'))) {
    return new Error('append_system_prompt must be an array of strings')
  }
  const images = value['images']
  if (images !== undefined && (!Array.isArray(images) || images.some((entry) => typeof entry !== 'string' || !path.isAbsolute(entry)))) {
    return new Error('images must be an array of absolute file paths')
  }
  return {
    conversation: value['conversation'],
    message: value['message'],
    ...(env ? { env: env as Record<string, string> } : {}),
    ...(value['model'] ? { model: value['model'] as string } : {}),
    ...(deadline ? { deadline_ms: deadline } : {}),
    ...(append ? { append_system_prompt: append as string[] } : {}),
    ...(images && images.length > 0 ? { images: images as string[] } : {}),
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
      if (req.method === 'GET' && url.pathname === '/status') return sendJson(res, 200, host.status())
      const abort = /^\/conversations\/([^/]+)\/abort$/.exec(url.pathname)
      if (req.method === 'POST' && abort) {
        return sendJson(res, 200, { aborted: await host.abort(decodeURIComponent(abort[1]!)) })
      }
      if (req.method === 'POST' && url.pathname === '/turns') {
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
        res.writeHead(200, { 'content-type': 'application/x-ndjson' })
        res.flushHeaders()
        // A client that hangs up stops receiving events; the turn itself runs on.
        const write = (record: unknown) => {
          if (!res.destroyed) res.write(`${JSON.stringify(record)}\n`)
        }
        const result = await host.turn(request, write, images)
        write(result)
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
    sessionDir: path.resolve(options.sessionDir),
    cwd: realCwd,
    model: options.model,
    idleTimeoutMs: (options.idleTimeoutS ?? DEFAULT_IDLE_TIMEOUT_S) * 1000,
    ...(options.projectTrustOverride !== undefined ? { projectTrustOverride: options.projectTrustOverride } : {}),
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
