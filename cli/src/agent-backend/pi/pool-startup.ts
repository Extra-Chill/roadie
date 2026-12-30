// Start the credential-pool proxy for Pi sessions and prepare Pi's agent dir.

import path from 'node:path'
import fs from 'node:fs'
import { getDataDir } from '../../config.js'
import { createLogger, LogPrefix } from '../../logger.js'
import { poolCatalog, startMessagesProxy } from '../../credentials/messages-proxy.js'
import { clearSessionRoute } from '../../credentials/routes.js'
import { resolveSessionPoolHeader } from '../../credentials/session-pools.js'
import { fetchRemotePoolCatalogWithRetry, readRemotePoolConfig, startRemotePoolRelay } from '../../credentials/remote-pool.js'
import { readPoolRotationRecords, SHARED_POOL_ID, type PoolRotations } from '../../credentials/store.js'
import { defaultPoolRotation, PI_POOL_PROVIDER, setPickerHiddenRotations, writePiPoolAgentDir } from './pool.js'

const logger = createLogger(LogPrefix.CREDENTIALS)

/** Fixed listen address for external pool clients (#171); ephemeral when unset. */
export function piPoolListenOptions(env: NodeJS.ProcessEnv = process.env): { host?: string; port?: number } | Error {
  const rawPort = env['ROADIE_POOL_PROXY_PORT']?.trim()
  const host = env['ROADIE_POOL_PROXY_HOST']?.trim() || undefined
  if (!rawPort) return { host }
  const port = Number(rawPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return new Error(`ROADIE_POOL_PROXY_PORT must be a port number, got "${rawPort}"`)
  return { host, port }
}

/**
 * The model Pi sessions start on when ROADIE_PI_MODEL names a pool rotation
 * the catalog does not serve (#537): the pool's default rotation, with one
 * warning. Any other configured model is left as is (undefined).
 */
function poolFallbackModel(rotations: PoolRotations, configured = process.env['ROADIE_PI_MODEL']): string | undefined {
  const prefix = `${PI_POOL_PROVIDER}/`
  if (!configured?.startsWith(prefix) || Object.hasOwn(rotations, configured.slice(prefix.length))) return undefined
  const fallback = defaultPoolRotation(rotations)
  if (!fallback) return undefined
  const served = Object.keys(rotations).sort().map((name) => `${prefix}${name}`).join(', ')
  logger.warn(`ROADIE_PI_MODEL ${configured} is not served by the pool; using ${prefix}${fallback} instead (served: ${served})`)
  return `${prefix}${fallback}`
}

export async function startPiPool({ resolvePools = (sessionId) => resolveSessionPoolHeader({ sessionId }), ephemeral = false, agentDir: workerDir }: { resolvePools?: (sessionId: string) => Promise<string | Error>; ephemeral?: boolean; agentDir?: string } = {}): Promise<Error | {
  agentDir: string
  /** Replaces ROADIE_PI_MODEL when it names a rotation the pool does not serve. */
  model?: string
  baseUrl: string
  close(): Promise<void>
  issueKey(sessionId: () => string | undefined): string
  revokeKey(key: string): void
  endTurn(sessionId: string): void
}> {
  const dataDir = getDataDir()
  const sharedDir = process.env['ROADIE_PI_AGENT_DIR'] || path.join(dataDir, 'pi-agent')
  const agentDir = workerDir ?? sharedDir
  function writeAgentDir(config: Parameters<typeof writePiPoolAgentDir>[0]) {
    if (workerDir) {
      // Pi can reload models.json during a turn. Never point a draining
      // worker's Pi processes at the replacement proxy (its keys differ).
      fs.mkdirSync(workerDir, { mode: 0o700 })
      // Keep operator-managed resources in place; only files the workers
      // write need a private copy.
      if (fs.existsSync(sharedDir)) for (const name of fs.readdirSync(sharedDir)) {
        const source = path.resolve(sharedDir, name)
        const target = path.join(workerDir, name)
        if (['models.json', 'settings.json', 'auth.json', 'models-store.json', 'trust.json'].includes(name)) {
          fs.copyFileSync(source, target)
          fs.chmodSync(target, 0o600)
        } else fs.symlinkSync(source, target)
      }
      writePiPoolAgentDir({ ...config, agentDir: sharedDir })
    }
    writePiPoolAgentDir(config)
  }
  // A remote pool (#226): this bot holds no accounts; a relay forwards Pi
  // requests to the pool host under the bot's client key.
  const remote = readRemotePoolConfig()
  if (remote instanceof Error) return remote
  if (remote) {
    const catalog = await fetchRemotePoolCatalogWithRetry({
      config: remote,
      onRetry: (error, delayMs) => logger.warn(`${error.message}; retrying in ${Math.round(delayMs / 1000)}s`),
    })
    if (catalog instanceof Error) return catalog
    if (Object.keys(catalog.rotations).length === 0) return new Error(`the pool host ${remote.url} serves this client no rotation`)
    const relay = await startRemotePoolRelay({ config: remote }).catch((cause: unknown) => new Error('remote pool relay failed to start', { cause }))
    if (relay instanceof Error) return relay
    writeAgentDir({ agentDir, baseUrl: relay.baseUrl, ...catalog })
    setPickerHiddenRotations(catalog.rotations)
    const model = poolFallbackModel(catalog.rotations)
    return {
      ...(model && { model }),
      baseUrl: relay.baseUrl,
      agentDir,
      close: () => relay.close(),
      issueKey: (sessionId) => relay.issueKey(sessionId),
      revokeKey: (key) => relay.revokeKey(key),
      endTurn: (sessionId) => {
        void relay.endTurn(sessionId)
      },
    }
  }
  const rotations = readPoolRotationRecords({ dataDir, poolId: SHARED_POOL_ID })
  if (rotations instanceof Error || !Object.values(rotations).some((rotation) => rotation.entries.length)) return new Error('the shared pool has no rotation')
  const listen = piPoolListenOptions()
  if (listen instanceof Error) return listen
  const proxy = await startMessagesProxy({ dataDir, ...(ephemeral ? {} : listen), resolvePools })
    .catch((cause: unknown) => new Error('pool proxy failed to start', { cause }))
  if (proxy instanceof Error) return proxy
  // The previous generation retains its fixed address until it exits. Keep
  // the new generation's Pi URL stable and add the public listener afterwards.
  let externalTimer: ReturnType<typeof setInterval> | undefined
  if (ephemeral && listen.port) {
    const port = listen.port
    let binding = false
    externalTimer = setInterval(() => {
      if (binding) return
      binding = true
      void proxy.listenExternal(listen.host, port).then(() => clearInterval(externalTimer), () => { binding = false })
    }, 500)
    externalTimer.unref()
  }
  const catalog = poolCatalog({ dataDir, poolIds: [SHARED_POOL_ID] })
  writeAgentDir({ agentDir, baseUrl: proxy.baseUrl, ...catalog })
  setPickerHiddenRotations(catalog.rotations)
  const model = poolFallbackModel(catalog.rotations)
  return {
    ...(model && { model }),
    baseUrl: proxy.baseUrl,
    agentDir,
    close: () => { clearInterval(externalTimer); return proxy.close() },
    issueKey: (sessionId) => proxy.issueKey(sessionId),
    revokeKey: (key) => proxy.revokeKey(key),
    endTurn: (sessionId) => {
      void clearSessionRoute({ dataDir, sessionId }).catch(() => {})
    },
  }
}
