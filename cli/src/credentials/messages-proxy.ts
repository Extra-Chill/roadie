// Credential-pool proxy for backends that speak HTTP instead of AI SDK (Pi, #51).
//
// One loopback endpoint, `POST /v1/messages` (Anthropic Messages), in the bot
// process or on a pool host. The client's `model` is a pool rotation name and
// its key (`x-roadie-key`, or a standard `x-api-key` / `Authorization: Bearer`)
// is one Roadie handed that client's process. The
// proxy maps the key to a session, resolves the session's pool list, and walks
// the rotation's candidates in order, whatever their provider (#276):
//   - `anthropic/*`: forwarded as Anthropic Messages, with OAuth refresh and
//     Claude Code shaping (identity, betas, tool names).
//   - API-key providers (models.dev catalog providers like z.ai, or an
//     account's own `baseURL`): translated to OpenAI-compatible chat
//     completions with the pool account's key.
//   - `openai/*` on ChatGPT subscription accounts: translated to Codex
//     Responses with the account's token.
// Translation goes through pi-ai (./messages-translate.ts). A candidate that
// fails before the response starts (429, auth or quota, 5xx, network) falls
// through to the next one; 429 also cools the account down. The session's
// held route is tried first, and success pins the route, on every format.
//
// Clients that only speak OpenAI get the same pool at `GET /v1/models` and
// `POST /v1/chat/completions` (./chat-completions.ts).

import http from 'node:http'
import crypto from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import zlib from 'node:zlib'
import { registerApiProvider, stream as piStream } from '@earendil-works/pi-ai/compat'
import type { Api, Context, Model } from '@earendil-works/pi-ai'
import { accountServesProvider, markCooldown, parseRotationEntry, type PoolCandidate } from './router.js'
import { isExpiredExternallyRefreshed, markUsed, needsRelogin, readPoolAccounts, readPoolRotationRecords, readPoolRotations, readPoolState, type PoolRotations, type PoolAccount, type PoolState } from './store.js'
import { latestCapacity, planResetAt, type AccountCapacity } from './capacity.js'
import { accountDisplayName } from './pool-usage-format.js'
import { isPermanentRefreshFailure } from './adapters/anthropic-oauth.js'
import { CODEX_RESPONSES_BASE_URL } from './adapters/openai-codex-oauth.js'
import { XAI_API_BASE_URL } from './adapters/xai-oauth.js'
import { clearSessionRoute, setSessionRoute } from './routes.js'
import { parsePoolListHeader } from './person-pool.js'
import { POOL_CLIENT_SCOPE_PATTERN, poolClientSessionId, resolvePoolClient } from './pool-clients.js'
import { candidateModelFields, poolModelCache, rotationModelFields, storedPoolIds } from './pool-models.js'
import type { ModelFields } from './model-fields.js'
import { chatRequestToAnthropic, openAiError, openAiModelList, writeChatCompletion } from './chat-completions.js'
import { catalogCachePath, readCatalogFile, type ModelsDevCatalog } from './provider-catalog.js'
import {
  cooldownUntilFromRetryAfter,
  ensureFreshOAuthAccount,
  heldCandidate,
  makeAnthropicOAuthFetch,
  resolvePoolListCandidates,
  type PoolFetch,
} from './pool-routing.js'
import { anthropicMessage, anthropicRequestToContext, anthropicStreamWriter, piModelFor, type TranslatedRequest } from './messages-translate.js'

export const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages'
export const PROXY_KEY_HEADER = 'x-roadie-key'

/**
 * The Roadie key a request carries: `x-roadie-key`, or else the API key header
 * a standard client sends (`x-api-key`, or `Authorization: Bearer`), so any
 * Anthropic- or OpenAI-style client can use its key setting as is.
 */
export function proxyKey(req: http.IncomingMessage): string | undefined {
  const bearer = req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1]
  const key = req.headers[PROXY_KEY_HEADER] || req.headers['x-api-key'] || bearer
  return typeof key === 'string' ? key : undefined
}
/** Optional client session scope (#226): per-session route pins for a remote bot. */
export const PROXY_SESSION_HEADER = 'x-roadie-session'
/** Pool catalog for registered clients: the rotations their pools serve. */
export const POOL_CATALOG_PATH = '/roadie/pool/catalog'
/** End a client session's turn: release its route pin. */
export const POOL_END_TURN_PATH = '/roadie/pool/end-turn'
/** Account management on a pool host, for admin clients (#238, credentials/pool-admin.ts). */
export const POOL_ADMIN_PATH = '/roadie/pool/admin/'

/**
 * What a client's pools can serve; a bot writes its Pi models from it.
 * `adaptiveRotations` travels with the rotations because only the pool host
 * holds their entries. Keep the list for clients predating model metadata.
 */
export type PoolCatalog = { rotations: PoolRotations; adaptiveRotations: string[]; models?: Record<string, ModelFields> }

export function poolCatalog({ dataDir, poolIds, catalog }: { dataDir: string; poolIds: string[]; catalog?: ModelsDevCatalog }): PoolCatalog {
  const rotations: PoolRotations = {}
  for (const poolId of poolIds) {
    const records = readPoolRotationRecords({ dataDir, poolId })
    if (records instanceof Error) continue
    for (const name of Object.keys(records).sort()) {
      const rotation = records[name]!
      // Pool order is routing priority; use the first pool's menu metadata.
      if (rotation.entries.length && !Object.hasOwn(rotations, name)) rotations[name] = rotation
    }
  }
  const cached = catalog ?? readCatalogFile(catalogCachePath({ dataDir }))
  const models = rotationModelFields({ dataDir, poolIds, rotations, catalog: cached instanceof Error ? undefined : cached })
  const adaptiveRotations = Object.keys(models).filter((name) => models[name]?.adaptiveThinking === true).sort()
  return { rotations, adaptiveRotations, ...(Object.keys(models).length && { models }) }
}

/** Where one account stands when a pool list runs dry. */
type AccountStanding = { provider: string; label: string; kind: 'plan' | 'cooling' | 'relogin' | 'expired' | 'available'; until?: number }

function accountStanding({ account, state, capacity, now }: {
  account: PoolAccount
  state: PoolState | Error
  capacity: AccountCapacity | undefined
  now: number
}): AccountStanding {
  const base = { provider: account.provider, label: capacity?.label ?? accountDisplayName(account) }
  if (!(state instanceof Error) && needsRelogin({ account, state })) return { ...base, kind: 'relogin' }
  if (isExpiredExternallyRefreshed({ account, now })) return { ...base, kind: 'expired' }
  const plan = planResetAt({ capacity, now })
  if (plan !== undefined) return { ...base, kind: 'plan', until: plan }
  const cooldown = state instanceof Error ? undefined : state.cooldowns[account.id]
  if (typeof cooldown === 'number' && cooldown > now) return { ...base, kind: 'cooling', until: cooldown }
  return { ...base, kind: 'available' }
}

const iso = (ms: number) => new Date(ms).toISOString()

function describeAccount(standing: AccountStanding): string {
  const state = {
    plan: () => `plan limit, resets ${iso(standing.until!)}`,
    cooling: () => `rate limited until ${iso(standing.until!)}`,
    relogin: () => 'needs re-login',
    expired: () => 'access token expired; import a fresh one (externally refreshed)',
    available: () => 'available',
  }[standing.kind]
  return `${standing.label}: ${state()}`
}

/** e.g. `openai-codex: 2 exhausted until 2026-12-10T07:27:00.000Z, 1 needs re-login`. */
function describeProvider(provider: string, standings: AccountStanding[]): string {
  const kinds = [
    ['plan', 'exhausted until'],
    ['cooling', 'rate limited until'],
    ['relogin', 'need re-login'],
    ['expired', 'expired'],
    ['available', 'available'],
  ] as const
  const parts = kinds.flatMap(([kind, text]) => {
    const matching = standings.filter((standing) => standing.kind === kind)
    if (!matching.length) return []
    const soonest = Math.min(...matching.map((standing) => standing.until ?? Infinity))
    return [`${matching.length} ${text}${Number.isFinite(soonest) ? ` ${iso(soonest)}` : ''}`]
  })
  return `${provider}: ${parts.join(', ')}`
}

/**
 * Why a pool list ran dry (#532), from pool state and the last capacity
 * report: each account the rotation can use (every account when the
 * rotation is missing) by label with its state, the soonest reset among the
 * rate-limited ones (a plan reset from the capacity windows, else the 429
 * cooldown; refresh-failed accounts never reset on their own and are left
 * out), and the other providers in the pools by state. Status 429 when some
 * account is only rate limited, else 401.
 */
export function poolExhaustion({ dataDir, poolIds, rotationName, now }: {
  dataDir: string
  poolIds: string[]
  rotationName: string
  now: number
}): { status: 429 | 401; detail: string } {
  const relevant: AccountStanding[] = []
  const others: AccountStanding[] = []
  for (const poolId of poolIds) {
    const accounts = readPoolAccounts({ dataDir, poolId })
    if (accounts instanceof Error) continue
    const rotations = readPoolRotations({ dataDir, poolId })
    const providers = (rotations instanceof Error ? [] : rotations[rotationName] ?? [])
      .flatMap((entry) => parseRotationEntry(entry)?.provider ?? [])
    const state = readPoolState({ dataDir, poolId })
    const capacities = latestCapacity({ dataDir, poolId })
    for (const account of accounts) {
      const standing = accountStanding({ account, state, capacity: capacities.get(account.id), now })
      const serves = !providers.length || providers.some((provider) => accountServesProvider({ account, provider }) !== null)
      ;(serves ? relevant : others).push(standing)
    }
  }
  const resets = relevant.flatMap((standing) => standing.kind === 'plan' || standing.kind === 'cooling' ? [standing.until!] : [])
  const otherProviders = [...new Set(others.map((standing) => standing.provider))]
    .map((provider) => describeProvider(provider, others.filter((standing) => standing.provider === provider)))
  const detail = [
    ...(relevant.length ? relevant.map(describeAccount) : ['no accounts']),
    resets.length ? `next reset ${iso(Math.min(...resets))}` : 'no known reset',
    ...(otherProviders.length ? [`other providers: ${otherProviders.join(', ')}`] : []),
  ].join('; ')
  return { status: resets.length ? 429 : 401, detail }
}

/** Pool provider id for ChatGPT (Codex) subscription accounts. */
export const CODEX_PROVIDER = 'openai-codex'

/**
 * Upstream statuses that end this candidate but not the request: rate limits,
 * auth and quota failures, and server errors. Any other status is the
 * request's own problem and goes back to the client.
 */
function fallsThrough(status: number): boolean {
  return status === 429 || status === 401 || status === 402 || status === 403 || status >= 500
}

/** Anthropic-shaped error body, so the client reports it like an upstream error. */
function errorResponse(res: http.ServerResponse, status: number, message: string) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ type: 'error', error: { type: status === 429 ? 'rate_limit_error' : status === 401 ? 'authentication_error' : 'api_error', message } }))
}

export async function readRawBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

/** Request headers worth forwarding upstream; auth and hop-by-hop headers are rebuilt. */
function forwardHeaders(req: http.IncomingMessage): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (['host', 'connection', 'content-length', 'authorization', 'x-api-key', 'accept-encoding', PROXY_KEY_HEADER].includes(lower)) continue
    if (lower.startsWith('x-roadie-')) continue
    headers.set(lower, Array.isArray(value) ? value.join(', ') : value)
  }
  headers.set('content-type', 'application/json')
  return headers
}

export async function pipeResponse(upstream: Response, res: http.ServerResponse) {
  const headers: Record<string, string> = {}
  upstream.headers.forEach((value, name) => {
    if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(name)) headers[name] = value
  })
  res.writeHead(upstream.status, headers)
  if (!upstream.body) {
    res.end()
    return
  }
  await new Promise<void>((resolve) => {
    const stream = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream)
    stream.on('error', () => {
      res.destroy()
      resolve()
    })
    res.on('close', () => {
      stream.destroy()
      resolve()
    })
    stream.pipe(res)
  })
}

export type MessagesProxyOptions = {
  dataDir: string
  /** The session's comma-separated pool list; an Error fails the request closed. */
  resolvePools: (sessionId: string) => Promise<string | Error>
  fetchImpl?: PoolFetch
  upstreamUrl?: string
  /** Pre-resolved models.dev catalog for API-key base URLs (tests). Default: resolveCatalog. */
  catalog?: ModelsDevCatalog
  now?: () => number
  /** Serves POOL_ADMIN_PATH; only a pool host mounts it (credentials/serve.ts). */
  admin?: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>
  /** Listen address. Defaults to 127.0.0.1 on an ephemeral port. */
  host?: string
  port?: number
  /** Time to let active requests finish when closing the listener. */
  shutdownGraceMs?: number
}

export type MessagesProxy = {
  baseUrl: string
  /** A fresh key for one client process. `sessionId` is read per request (it can be set after spawn). */
  issueKey(sessionId: () => string | undefined): string
  revokeKey(key: string): void
  /** Add the configured external listener after the previous generation drains. */
  listenExternal(host: string | undefined, port: number): Promise<void>
  close(): Promise<void>
}

/** One candidate's outcome: it answered the client, or it failed before the response started. */
type Attempt = { served: true } | { served: false; status?: number; retryAfter?: string | null; message: string }

/** How a non-Anthropic candidate is reached through pi-ai. */
type TranslatedTarget = { model: Model<Api>; apiKey: string; headers: Record<string, string> }

/**
 * The key providers file a conversation's prompt cache under: opaque, and the
 * same on every call of one conversation. A session is one conversation. A
 * client that names none can hold several at once, told apart by how they open.
 */
function promptCacheKey({ sessionId, unscoped, context }: { sessionId: string; unscoped: boolean; context: Context }): string {
  const opening = unscoped ? [context.systemPrompt, context.messages[0]?.content] : []
  return crypto.createHash('sha256').update(JSON.stringify([sessionId, ...opening])).digest('hex').slice(0, 32)
}

/**
 * pi-ai zstd-compresses Codex request bodies, and the ChatGPT Codex backend
 * answers `400 {"detail":"Bad Request"}` to any zstd body that decompresses
 * past 128 KiB, the size a coding session reaches within a few dozen turns.
 * Uncompressed bodies of any size are accepted, so the proxy sends them plain.
 */
export function uncompressedBody(init?: RequestInit): RequestInit | undefined {
  if (!init || !(init.body instanceof Uint8Array)) return init
  const headers = new Headers(init.headers)
  if (headers.get('content-encoding') !== 'zstd') return init
  headers.delete('content-encoding')
  return { ...init, headers, body: zlib.zstdDecompressSync(init.body).toString('utf8') }
}

/**
 * pi-ai imports its adapters on first use. A proxy can outlive an upgrade that
 * replaces its files on disk, where that import fails, so load the adapters the
 * pool uses at startup and register the loaded modules.
 */
async function loadModelAdapters(): Promise<void> {
  const [codex, completions] = await Promise.all([
    import('@earendil-works/pi-ai/api/openai-codex-responses'),
    import('@earendil-works/pi-ai/api/openai-completions'),
  ])
  registerApiProvider({ api: 'openai-codex-responses', stream: codex.stream, streamSimple: codex.streamSimple })
  registerApiProvider({ api: 'openai-completions', stream: completions.stream, streamSimple: completions.streamSimple })
}

export async function startMessagesProxy(options: MessagesProxyOptions): Promise<MessagesProxy> {
  await loadModelAdapters()
  const keys = new Map<string, () => string | undefined>()
  const fetchImpl = options.fetchImpl ?? fetch
  const upstreamUrl = options.upstreamUrl ?? ANTHROPIC_MESSAGES_URL
  const now = options.now ?? Date.now
  const metadata = poolModelCache({ dataDir: options.dataDir, fetchImpl, catalog: options.catalog, now })
  const currentCatalog = (poolIds: string[]) => poolCatalog({ dataDir: options.dataDir, poolIds, catalog: metadata.fallback() })

  /**
   * Resolve a request's key to its session id and pool list. Session keys
   * (Pi channels) take their pools from the session; registered client keys
   * (#171) carry their own pools and a stable `client:<name>` session id.
   */
  async function authorize(req: http.IncomingMessage): Promise<{ sessionId: string; poolIds: string[]; client: boolean; unscoped: boolean } | undefined> {
    const key = proxyKey(req)
    if (!key) return undefined
    const sessionId = keys.get(key)?.()
    if (sessionId) {
      const poolHeader = await options.resolvePools(sessionId)
      return { sessionId, poolIds: poolHeader instanceof Error ? [] : parsePoolListHeader(poolHeader), client: false, unscoped: false }
    }
    const client = resolvePoolClient({ dataDir: options.dataDir, key })
    if (!client) return undefined
    // A malformed scope is ignored rather than trusted: it falls back to the
    // client's shared route, never to another client's.
    const rawScope = req.headers[PROXY_SESSION_HEADER]
    const scope = typeof rawScope === 'string' && POOL_CLIENT_SCOPE_PATTERN.test(rawScope) ? rawScope : undefined
    return { sessionId: poolClientSessionId(client.name, scope), poolIds: client.pools, client: true, unscoped: scope === undefined }
  }

  function json(res: http.ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  /** The OpenAI-compatible endpoints: a chat completion is this proxy's own `/v1/messages`, translated. */
  async function handleOpenAi(req: http.IncomingMessage, res: http.ServerResponse) {
    const authorized = await authorize(req)
    if (!authorized || authorized.poolIds.length === 0) {
      openAiError(res, 401, 'unknown or missing roadie key', { type: 'authentication_error' })
      return
    }
    const { rotations, adaptiveRotations, models } = currentCatalog(authorized.poolIds)
    if (req.method === 'GET') {
      json(res, 200, openAiModelList(rotations, models))
      return
    }
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse((await readRawBody(req)).toString('utf8')) as Record<string, unknown>
    } catch {
      openAiError(res, 400, 'invalid JSON body', { type: 'invalid_request_error' })
      return
    }
    // A client that goes away mid-answer cancels the turn.
    const controller = new AbortController()
    res.once('close', () => {
      if (!res.writableFinished) controller.abort()
    })
    // OpenAI clients name a conversation with `prompt_cache_key`.
    const named = payload['prompt_cache_key']
    const scope = req.headers[PROXY_SESSION_HEADER] ?? (typeof named === 'string' && named ? crypto.createHash('sha256').update(named).digest('hex') : undefined)
    const upstream = await fetch(`${baseUrl()}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        [PROXY_KEY_HEADER]: proxyKey(req)!,
        ...(typeof scope === 'string' && { [PROXY_SESSION_HEADER]: scope }),
      },
      body: JSON.stringify(chatRequestToAnthropic(payload, { ...models?.[String(payload['model'])], adaptive: adaptiveRotations.includes(String(payload['model'])) })),
      signal: controller.signal,
    })
    await writeChatCompletion({ res, upstream, payload })
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const pathname = req.url?.split('?')[0] ?? ''
    if (options.admin && pathname.startsWith(POOL_ADMIN_PATH)) {
      await options.admin(req, res)
      return
    }
    if (pathname === POOL_CATALOG_PATH || pathname === POOL_END_TURN_PATH) {
      // Pool-management endpoints are for registered clients only; a Pi
      // process's session key has no business with them.
      const authorized = await authorize(req)
      if (!authorized?.client) {
        errorResponse(res, 401, 'unknown or missing roadie client key')
        return
      }
      if (pathname === POOL_CATALOG_PATH && req.method === 'GET') {
        json(res, 200, currentCatalog(authorized.poolIds))
        return
      }
      if (pathname === POOL_END_TURN_PATH && req.method === 'POST') {
        await clearSessionRoute({ dataDir: options.dataDir, sessionId: authorized.sessionId }).catch(() => {})
        json(res, 200, { ok: true })
        return
      }
      errorResponse(res, 405, 'method not allowed')
      return
    }
    if ((req.method === 'GET' && pathname === '/v1/models') || (req.method === 'POST' && pathname === '/v1/chat/completions')) {
      await handleOpenAi(req, res)
      return
    }
    if (req.method !== 'POST' || !pathname.endsWith('/v1/messages')) {
      errorResponse(res, 404, 'not found')
      return
    }
    const authorized = await authorize(req)
    if (!authorized) {
      errorResponse(res, 401, 'unknown or missing roadie key')
      return
    }
    const { sessionId, poolIds, unscoped } = authorized
    if (poolIds.length === 0) {
      errorResponse(res, 401, 'no credential pool for this session')
      return
    }
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse((await readRawBody(req)).toString('utf8')) as Record<string, unknown>
    } catch {
      errorResponse(res, 400, 'invalid JSON body')
      return
    }
    const rotationName = String(payload.model ?? '')
    const timestamp = now()
    const candidates = resolvePoolListCandidates({ poolIds, dataDir: options.dataDir, rotationName, now: timestamp })
      .flatMap((resolution) => resolution.candidates)
    const exhausted = () => {
      const { status, detail } = poolExhaustion({ dataDir: options.dataDir, poolIds, rotationName, now: now() })
      errorResponse(res, status, `no usable account in pools ${poolIds.join(',')} for ${rotationName} (${detail})`)
    }
    if (candidates.length === 0) {
      exhausted()
      return
    }
    const held = heldCandidate({ sessionId, rotationName, candidates, dataDir: options.dataDir, now: timestamp })
    const ordered = held ? [held, ...candidates.filter((candidate) => candidate !== held)] : candidates
    // Translated candidates share one parse of the request.
    let translated: TranslatedRequest | undefined
    let firstError: string | undefined
    for (const candidate of ordered) {
      const account = await ensureFreshOAuthAccount({ dataDir: options.dataDir, poolId: candidate.poolId, account: candidate.account, now: timestamp, fetchImpl })
      if (account instanceof Error) {
        // A rejected refresh is pool state (needs re-login), not this request's error.
        if (!isPermanentRefreshFailure(account)) firstError ??= account.message
        continue
      }
      const pin = async () => {
        await setSessionRoute({
          dataDir: options.dataDir,
          sessionId,
          route: { poolId: candidate.poolId, accountId: account.id, provider: candidate.provider, modelId: candidate.modelId, rotation: rotationName, pinnedAt: timestamp },
          now: timestamp,
        }).catch(() => {})
        await markUsed({ dataDir: options.dataDir, poolId: candidate.poolId, accountId: account.id, now: timestamp }).catch(() => {})
      }
      let attempt: Attempt
      if (candidate.provider === 'anthropic') {
        attempt = await forwardAnthropic({ req, res, payload, candidate, account, pin })
      } else {
        translated ??= anthropicRequestToContext(payload, timestamp)
        const cacheKey = promptCacheKey({ sessionId, unscoped, context: translated.context })
        const target = await translatedTarget({ candidate, account, cacheKey })
        if (target instanceof Error) {
          firstError ??= target.message
          continue
        }
        attempt = await serveTranslated({ res, request: translated, target, cacheKey, pin })
      }
      if (attempt.served) return
      const xaiExhausted = candidate.provider === 'xai' && (
        (attempt.status === 402 && /Grok Build usage balance exhausted/i.test(attempt.message)) ||
        (attempt.status === 403 && /personal-team-blocked:spending-limit/i.test(attempt.message))
      )
      if (attempt.status === 429 || xaiExhausted) {
        const capacity = latestCapacity({ dataDir: options.dataDir, poolId: candidate.poolId }).get(candidate.account.id)
        await markCooldown({
          dataDir: options.dataDir,
          poolId: candidate.poolId,
          accountId: candidate.account.id,
          untilMs: cooldownUntilFromRetryAfter({ retryAfter: attempt.retryAfter ?? null, now: timestamp, planResetAt: planResetAt({ capacity, now: timestamp }) }),
        }).catch(() => {})
        continue
      }
      firstError ??= `${candidate.provider}/${candidate.modelId}: ${attempt.message}`
      if (attempt.status !== undefined && !fallsThrough(attempt.status)) {
        errorResponse(res, attempt.status, attempt.message)
        return
      }
    }
    if (firstError === undefined) {
      exhausted()
      return
    }
    errorResponse(res, 502, firstError)
  }

  /** An Anthropic candidate: the request goes upstream as is, with the account's auth. */
  async function forwardAnthropic({ req, res, payload, candidate, account, pin }: {
    req: http.IncomingMessage
    res: http.ServerResponse
    payload: Record<string, unknown>
    candidate: PoolCandidate
    account: PoolAccount
    pin: () => Promise<void>
  }): Promise<Attempt> {
    const body = JSON.stringify({ ...payload, model: candidate.modelId })
    const headers = forwardHeaders(req)
    let upstream: Response
    try {
      if (account.type === 'oauth') {
        const oauthFetch = makeAnthropicOAuthFetch({ accessToken: account.access, modelId: candidate.modelId, dataDir: options.dataDir, fetchImpl })
        upstream = await oauthFetch(upstreamUrl, { method: 'POST', headers, body })
      } else {
        headers.set('x-api-key', account.key)
        upstream = await fetchImpl(upstreamUrl, { method: 'POST', headers, body })
      }
    } catch (cause) {
      return { served: false, message: cause instanceof Error ? cause.message : String(cause) }
    }
    if (fallsThrough(upstream.status)) {
      const message = (await upstream.text().catch(() => '')).slice(0, 500) || `HTTP ${upstream.status}`
      return { served: false, status: upstream.status, retryAfter: upstream.headers.get('retry-after'), message }
    }
    if (upstream.ok) await pin()
    await pipeResponse(upstream, res)
    return { served: true }
  }

  /** Where a non-Anthropic candidate is served: its pi-ai model, credential and headers. */
  async function translatedTarget({ candidate, account, cacheKey }: { candidate: PoolCandidate; account: PoolAccount; cacheKey: string }): Promise<TranslatedTarget | Error> {
    const catalog = metadata.fallback()
    const modelFields = candidateModelFields({ dataDir: options.dataDir, ...candidate, catalog })
    if (candidate.provider === CODEX_PROVIDER) {
      if (account.type !== 'oauth') return new Error(`account ${account.id}: ChatGPT accounts must be OAuth`)
      return {
        model: piModelFor({ api: 'openai-codex-responses', provider: CODEX_PROVIDER, modelId: candidate.modelId, baseUrl: CODEX_RESPONSES_BASE_URL, fields: modelFields }),
        apiKey: account.access,
        headers: {},
      }
    }
    const xaiOAuth = candidate.provider === 'xai' && account.type === 'oauth'
    if (account.type !== 'api' && !xaiOAuth) return new Error(`account ${account.id}: ${candidate.provider} OAuth accounts are not routable through the pool proxy`)
    const baseUrl = xaiOAuth ? XAI_API_BASE_URL : (account.type === 'api' ? account.baseURL : undefined) ?? catalog?.[candidate.provider]?.api
    if (!baseUrl) return new Error(`provider ${candidate.provider} has no base URL in the models.dev catalog; add the account with a --base-url to route it as OpenAI-compatible`)
    return {
      model: piModelFor({ api: 'openai-completions', provider: candidate.provider, modelId: candidate.modelId, baseUrl: baseUrl.replace(/\/+$/, ''), fields: modelFields }),
      apiKey: account.type === 'oauth' ? account.access : account.key,
      headers: candidate.provider === 'opencode' || candidate.provider === 'opencode-go' ? { 'x-opencode-session': cacheKey } : {},
    }
  }

  /**
   * A non-Anthropic candidate through pi-ai, written back as Anthropic
   * Messages. Nothing reaches the client until the first content event, so a
   * failure before then is still the next candidate's to answer.
   */
  async function serveTranslated({ res, request, target, cacheKey, pin }: {
    res: http.ServerResponse
    request: TranslatedRequest
    target: TranslatedTarget
    cacheKey: string
    pin: () => Promise<void>
  }): Promise<Attempt> {
    // A client that goes away mid-answer cancels the upstream call.
    const controller = new AbortController()
    const onClose = () => {
      if (!res.writableFinished) controller.abort()
    }
    res.once('close', onClose)
    // The upstream status, seen at the fetch: pi-ai's SDK clients raise on an
    // error status before any response callback, and a status is what decides
    // fall-through and cooldown.
    let response: Response | undefined
    const observedFetch = async (input: string | URL | Request, init?: RequestInit) => {
      response = await fetchImpl(input, uncompressedBody(init))
      return response
    }
    const events = piStream(target.model, request.context, {
      apiKey: target.apiKey,
      headers: target.headers,
      sessionId: cacheKey,
      fetch: observedFetch as typeof fetch,
      signal: controller.signal,
      maxRetries: 0,
      transport: 'sse',
      maxTokens: target.model.maxTokens === undefined ? request.maxTokens : Math.min(request.maxTokens ?? target.model.maxTokens, target.model.maxTokens),
      ...(request.temperature !== undefined && { temperature: request.temperature }),
      ...(request.reasoningEffort && { reasoningEffort: request.reasoningEffort }),
    } as Parameters<typeof piStream>[2])
    const failure = (message: string): Attempt => ({
      served: false,
      ...(response && response.status >= 400 && { status: response.status, retryAfter: response.headers.get('retry-after') }),
      message,
    })
    if (!request.stream) {
      for await (const event of events) {
        if (event.type === 'error') return failure(event.error.errorMessage ?? 'upstream error')
        if (event.type === 'done') {
          await pin()
          json(res, 200, anthropicMessage({ message: event.message, model: target.model.id }))
          return { served: true }
        }
      }
      return failure('upstream stream ended without a response')
    }
    const writer = anthropicStreamWriter({ res, model: target.model.id })
    for await (const event of events) {
      if (!writer.started) {
        if (event.type === 'error') return failure(event.error.errorMessage ?? 'upstream error')
        if (event.type === 'start' || event.type === 'toolcall_start' || event.type === 'toolcall_delta') continue
        await pin()
      }
      if (writer.write(event)) return { served: true }
    }
    if (!writer.started) return failure('upstream stream ended without a response')
    res.end()
    return { served: true }
  }

  const createServer = () => http.createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) errorResponse(res, 500, error instanceof Error ? error.message : String(error))
      else res.destroy()
    })
  })
  const server = createServer()
  let external: http.Server | undefined
  const listen = (target: http.Server, port: number, host: string) => new Promise<void>((resolve, reject) => {
    target.once('error', reject)
    target.listen(port, host, () => {
      target.off('error', reject)
      resolve()
    })
  })
  const host = options.host ?? '127.0.0.1'
  function baseUrl(): string {
    const { port } = server.address() as AddressInfo
    return `http://${host.includes(':') ? `[${host}]` : host}:${port}`
  }
  await listen(server, options.port ?? 0, host)
  // Listen before cold discovery. A caller preparing a Pi directory gets
  // the first snapshot after a short, bounded warmup, but requests never wait.
  await metadata.warm(storedPoolIds(options.dataDir))
  const refresh = setInterval(() => metadata.refresh(storedPoolIds(options.dataDir)), 60_000)
  refresh.unref()
  return {
    baseUrl: baseUrl(),
    issueKey(sessionId) {
      const key = crypto.randomBytes(24).toString('hex')
      keys.set(key, sessionId)
      return key
    },
    revokeKey(key) {
      keys.delete(key)
    },
    async listenExternal(host, port) {
      const target = createServer()
      await listen(target, port, host ?? '127.0.0.1')
      external = target
    },
    async close() {
      clearInterval(refresh)
      await Promise.all((external ? [server, external] : [server]).map(target => new Promise<void>(resolve => {
        target.close(() => resolve())
        const timer = setTimeout(() => target.closeAllConnections(), options.shutdownGraceMs ?? 3_000)
        timer.unref()
      })))
    },
  }
}
