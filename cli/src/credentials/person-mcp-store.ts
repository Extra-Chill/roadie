// Per-person MCP OAuth credentials.
//
// A person's sessions can talk to an MCP server as that person. The token for
// each (person, credential) pair lives in its own file:
//
//   <dataDir>/mcp-credentials/<person dir>/<credential>.json   (mode 0600)
//
// The person dir comes from poolIdForPersonKey, the same derivation credential
// pools use, so a person key maps to one directory and two different people can
// never share one. Directories are 0700 and writes go through the pool store's
// temp-file + rename helper, so the secret is never world-readable, even
// briefly. Tokens are never logged or returned by listing helpers.
//
// Refresh: when the access token is near expiry and the record holds a refresh
// token plus the token endpoint, the refresh runs under a per-record lock that
// re-reads the file first. The rotated refresh token is persisted before the
// new access token is handed out, because servers may invalidate the old one.
//
// A refresh that fails transiently (network error, timeout, 5xx, 429) is
// retried once. A refresh the server refuses for good (OAuth invalid_grant and
// friends, e.g. the server revoked the token family) marks the record
// `reconnectRequired`: later turns stop hammering the token endpoint and the
// caller gets a PersonMcpReconnectRequiredError, so the person can be told to
// run /connect again instead of their tools silently vanishing. Storing a new
// token (a reconnect) replaces the record and clears the mark.
//
// Like the pool store, this stays dependency-light (node builtins, errore, the
// pool store) and takes the data directory explicitly.

import fs from 'node:fs'
import path from 'node:path'
import * as errore from 'errore'
import { personMcpAccessFingerprint } from '../person-mcp-name.js'
import { poolIdForPersonKey } from './person-pool.js'
import { atomicWriteFileSync, withPoolLock } from './store.js'

/** Server names and credential references: safe in file names and tool ids. */
export const MCP_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/

const REFRESH_SKEW_MS = 60_000
const TURN_REFRESH_MARGIN_MS = 10 * 60_000

// A loaded authorization server can take well over 15s to answer. Giving up
// early is worse than waiting: a server that completed the rotation after the
// client hung up has already superseded the refresh token the client still holds.
const REFRESH_TIMEOUT_MS = 30_000
/** Transient refresh failures are retried this many extra times. */
const REFRESH_RETRIES = 1
const REFRESH_RETRY_DELAY_MS = 2_000
/** After HTTP 429 wait out typical per-client refresh rate limits (often 5s). */
const REFRESH_RATE_LIMIT_DELAY_MS = 6_000
/** OAuth token-endpoint errors (RFC 6749 §5.2) that no retry can fix. */
const PERMANENT_REFRESH_ERRORS = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client'])

/**
 * The stored credential can no longer be used and the person has to connect
 * again (the server refused the refresh token, or the token expired with no
 * way to refresh it). Distinct from transient failures, which may clear up.
 */
export class PersonMcpReconnectRequiredError extends Error {
  readonly reconnectRequired = true
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'PersonMcpReconnectRequiredError'
  }
}

export function isPersonMcpReconnectRequired(value: unknown): value is PersonMcpReconnectRequiredError {
  return value instanceof PersonMcpReconnectRequiredError
}

export type PersonMcpToken = {
  access: string
  /** Epoch ms after which `access` is expired. Absent: never expires. */
  expires?: number
  refresh?: string
  /** OAuth token endpoint used to refresh. Without it the token cannot refresh. */
  tokenEndpoint?: string
  clientId?: string
  clientSecret?: string
  /** RFC 7009 revocation endpoint, used best effort on disconnect. */
  revocationEndpoint?: string
  /**
   * Set when the server refused the refresh token for good. The record is kept
   * (it still names the endpoints) but cannot be used until the person
   * reconnects, which replaces the whole record.
   */
  reconnectRequired?: { reason: string; at: string }
  updatedAt: string
}

type FetchLike = (input: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  ok: boolean
  status: number
  json(): Promise<unknown>
}>

type Sleep = (ms: number) => Promise<void>
const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** https, or http for loopback (local development servers). */
export function isAllowedMcpUrl(value: string): boolean {
  const url = errore.try({ try: () => new URL(value), catch: () => null })
  if (!url) return false
  if (url.username || url.password) return false
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

export function personMcpDir({ dataDir, personKey }: { dataDir: string; personKey: string }): string {
  return path.join(dataDir, 'mcp-credentials', poolIdForPersonKey(personKey))
}

function tokenPath({ dataDir, personKey, credential }: { dataDir: string; personKey: string; credential: string }): string {
  return path.join(personMcpDir({ dataDir, personKey }), `${credential}.json`)
}

function lockKey({ dataDir, personKey, credential }: { dataDir: string; personKey: string; credential: string }): string {
  return `mcp:${tokenPath({ dataDir, personKey, credential })}`
}

function normalizeToken(value: unknown): PersonMcpToken | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record.access !== 'string' || !record.access) return null
  const optionalString = (field: string) =>
    typeof record[field] === 'string' && record[field] ? (record[field] as string) : undefined
  return {
    access: record.access,
    ...(typeof record.expires === 'number' && Number.isFinite(record.expires) ? { expires: record.expires } : {}),
    ...(optionalString('refresh') ? { refresh: optionalString('refresh')! } : {}),
    ...(optionalString('tokenEndpoint') ? { tokenEndpoint: optionalString('tokenEndpoint')! } : {}),
    ...(optionalString('clientId') ? { clientId: optionalString('clientId')! } : {}),
    ...(optionalString('clientSecret') ? { clientSecret: optionalString('clientSecret')! } : {}),
    ...(optionalString('revocationEndpoint') ? { revocationEndpoint: optionalString('revocationEndpoint')! } : {}),
    ...(normalizeReconnect(record.reconnectRequired) ? { reconnectRequired: normalizeReconnect(record.reconnectRequired)! } : {}),
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
  }
}

function normalizeReconnect(value: unknown): PersonMcpToken['reconnectRequired'] | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  return {
    reason: typeof record.reason === 'string' ? record.reason : 'reconnect required',
    at: typeof record.at === 'string' ? record.at : '',
  }
}

/**
 * Whether a stored record can no longer produce an access token without the
 * person connecting again: the server refused it, or it expired and has no
 * refresh path.
 */
export function personMcpTokenNeedsReconnect(token: PersonMcpToken, now = Date.now()): boolean {
  if (token.reconnectRequired) return true
  const expired = token.expires !== undefined && token.expires - REFRESH_SKEW_MS <= now
  return expired && (!token.refresh || !token.tokenEndpoint)
}

function readTokenFile(filePath: string): PersonMcpToken | null {
  const parsed = errore.try({
    try: () => JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown,
    catch: () => null,
  })
  return normalizeToken(parsed)
}

function validateRef({ personKey, credential }: { personKey: string; credential: string }): Error | null {
  if (!personKey.trim()) return new Error('Person key is required')
  if (!MCP_NAME_PATTERN.test(credential)) return new Error(`Invalid MCP credential name: ${credential}`)
  return null
}

/** Store (replace) a person's token for one MCP credential. */
export async function setPersonMcpToken({
  dataDir,
  personKey,
  credential,
  token,
  now = new Date(),
}: {
  dataDir: string
  personKey: string
  credential: string
  token: Omit<PersonMcpToken, 'updatedAt'>
  now?: Date
}): Promise<void | Error> {
  const invalid = validateRef({ personKey, credential })
  if (invalid) return invalid
  if (!token.access.trim()) return new Error('Access token is required')
  if (token.tokenEndpoint && !isAllowedMcpUrl(token.tokenEndpoint)) {
    return new Error('Token endpoint must be https (http only for loopback)')
  }
  if (token.revocationEndpoint && !isAllowedMcpUrl(token.revocationEndpoint)) {
    return new Error('Revocation endpoint must be https (http only for loopback)')
  }
  return await withPoolLock(lockKey({ dataDir, personKey, credential }), () => {
    atomicWriteFileSync({
      filePath: tokenPath({ dataDir, personKey, credential }),
      data: JSON.stringify({ ...token, updatedAt: now.toISOString() }, null, 2),
    })
  })
}

/**
 * A person's stored token record, or null. For revocation on disconnect only:
 * callers must never log or display the record.
 */
export function readPersonMcpToken({
  dataDir,
  personKey,
  credential,
}: {
  dataDir: string
  personKey: string
  credential: string
}): PersonMcpToken | null {
  if (validateRef({ personKey, credential })) return null
  return readTokenFile(tokenPath({ dataDir, personKey, credential }))
}

/** Remove a person's stored token. Returns false when there was none. */
export async function removePersonMcpToken({
  dataDir,
  personKey,
  credential,
}: {
  dataDir: string
  personKey: string
  credential: string
}): Promise<boolean | Error> {
  const invalid = validateRef({ personKey, credential })
  if (invalid) return invalid
  return await withPoolLock(lockKey({ dataDir, personKey, credential }), () => {
    const filePath = tokenPath({ dataDir, personKey, credential })
    if (!fs.existsSync(filePath)) return false
    fs.rmSync(filePath)
    return true
  })
}

/** Names of the credentials a person has stored (never their contents). */
export function listPersonMcpCredentials({ dataDir, personKey }: { dataDir: string; personKey: string }): string[] {
  const dir = personMcpDir({ dataDir, personKey })
  const entries = errore.try({ try: () => fs.readdirSync(dir), catch: () => [] as string[] })
  return entries
    .filter((entry) => entry.endsWith('.json'))
    .map((entry) => entry.slice(0, -'.json'.length))
    .filter((name) => MCP_NAME_PATTERN.test(name))
    .sort()
}

type RefreshOutcome = PersonMcpToken | PersonMcpReconnectRequiredError | Error

/** One token-endpoint request. Errors carry `transient` to drive the retry. */
async function requestRefresh({
  token,
  now,
  fetchImpl,
}: {
  token: PersonMcpToken & { refresh: string; tokenEndpoint: string }
  now: number
  fetchImpl: FetchLike
}): Promise<{ outcome: RefreshOutcome; transient: boolean; retryDelayMs?: number }> {
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh })
  if (token.clientId) body.set('client_id', token.clientId)
  if (token.clientSecret) body.set('client_secret', token.clientSecret)
  const response = await fetchImpl(token.tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: body.toString(),
    signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
  }).catch((e: unknown) => new Error('MCP token refresh request failed', { cause: e }))
  if (response instanceof Error) return { outcome: response, transient: true }
  const data = await response.json().catch(() => null)
  const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
  if (!response.ok) {
    const code = typeof record.error === 'string' ? record.error : ''
    if (PERMANENT_REFRESH_ERRORS.has(code)) {
      // Only the OAuth error code and the HTTP status: the description may
      // echo request details and this ends up in logs and chat.
      return {
        outcome: new PersonMcpReconnectRequiredError(`MCP token refresh refused (HTTP ${response.status} ${code})`),
        transient: false,
      }
    }
    const transient = response.status === 429 || response.status >= 500
    return {
      outcome: new Error(`MCP token refresh rejected (HTTP ${response.status}${code ? ` ${code}` : ''})`),
      transient,
      ...(response.status === 429 ? { retryDelayMs: REFRESH_RATE_LIMIT_DELAY_MS } : {}),
    }
  }
  if (typeof record.access_token !== 'string' || !record.access_token) {
    return { outcome: new Error('MCP token refresh returned no access token'), transient: false }
  }
  const expiresIn = typeof record.expires_in === 'number' && record.expires_in > 0 ? record.expires_in : undefined
  const { reconnectRequired: _cleared, ...rest } = token
  return {
    outcome: {
      ...rest,
      access: record.access_token,
      // Servers that rotate refresh tokens return a new one; keep the old one otherwise.
      refresh: typeof record.refresh_token === 'string' && record.refresh_token ? record.refresh_token : token.refresh,
      ...(expiresIn ? { expires: now + expiresIn * 1000 } : { expires: undefined }),
      updatedAt: new Date(now).toISOString(),
    },
    transient: false,
  }
}

async function refreshToken({
  token,
  now,
  fetchImpl,
  sleep,
}: {
  token: PersonMcpToken
  now: number
  fetchImpl: FetchLike
  sleep: Sleep
}): Promise<RefreshOutcome> {
  if (!token.refresh || !token.tokenEndpoint) {
    return new PersonMcpReconnectRequiredError('MCP token expired and cannot be refreshed')
  }
  const refreshable = { ...token, refresh: token.refresh, tokenEndpoint: token.tokenEndpoint }
  let attempt = await requestRefresh({ token: refreshable, now, fetchImpl })
  for (let retry = 0; retry < REFRESH_RETRIES && attempt.transient; retry++) {
    // Same refresh token again: if the first request did rotate server-side,
    // the server's reuse grace window answers this retry with a fresh pair.
    await sleep(attempt.retryDelayMs ?? REFRESH_RETRY_DELAY_MS)
    attempt = await requestRefresh({ token: refreshable, now, fetchImpl })
  }
  return attempt.outcome
}

/** Reserve time for long turns, but let short-lived tokens use at least half their lifetime. */
function refreshMargin(token: PersonMcpToken, expires: number): number {
  const lifetime = expires - Date.parse(token.updatedAt)
  if (!token.refresh || !token.tokenEndpoint || !(lifetime > 0)) return REFRESH_SKEW_MS
  return Math.min(TURN_REFRESH_MARGIN_MS, lifetime / 2)
}

/**
 * The person's current access token for one credential, refreshing it under
 * the record's lock when it is expired or about to be. Returns null when the
 * person has no such credential, an Error when it exists but cannot be used.
 */
export async function getPersonMcpAccessToken({
  dataDir,
  personKey,
  credential,
  now = Date.now(),
  fetchImpl = fetch as FetchLike,
  sleep = defaultSleep,
  rejectedAccessFingerprint,
}: {
  dataDir: string
  personKey: string
  credential: string
  now?: number
  fetchImpl?: FetchLike
  sleep?: Sleep
  /** After HTTP 401, rotate only if the rejected access token is still current. */
  rejectedAccessFingerprint?: string
}): Promise<string | null | PersonMcpReconnectRequiredError | Error> {
  const invalid = validateRef({ personKey, credential })
  if (invalid) return invalid
  const filePath = tokenPath({ dataDir, personKey, credential })
  const fresh = (token: PersonMcpToken) => token.expires === undefined || token.expires - refreshMargin(token, token.expires) > now
  // Normal reads can return early. Forced refreshes always re-read under the lock.
  if (rejectedAccessFingerprint === undefined) {
    const quick = readTokenFile(filePath)
    if (!quick) return null
    if (quick.reconnectRequired) return reconnectError(quick)
    if (fresh(quick)) return quick.access
  }

  return await withPoolLock(lockKey({ dataDir, personKey, credential }), async () => {
    // Re-read under the lock: another turn may have refreshed already.
    const current = readTokenFile(filePath)
    if (!current) return null
    if (current.reconnectRequired) return reconnectError(current)
    if (rejectedAccessFingerprint === undefined) {
      if (fresh(current)) return current.access
    } else {
      if (personMcpAccessFingerprint(current.access) !== rejectedAccessFingerprint) return current.access
      // A plain 401 on an otherwise valid token is not evidence of permanent refusal.
      if ((!current.refresh || !current.tokenEndpoint) && (current.expires === undefined || current.expires > now)) {
        return new Error('MCP access token was rejected and has no refresh path')
      }
    }
    const refreshed = await refreshToken({ token: current, now, fetchImpl, sleep })
    if (refreshed instanceof PersonMcpReconnectRequiredError) {
      // Remember it: retrying a refused token every turn only burns requests
      // (and, against servers with reuse detection, can look like an attack).
      const marked: PersonMcpToken = { ...current, reconnectRequired: { reason: refreshed.message, at: new Date(now).toISOString() } }
      atomicWriteFileSync({ filePath, data: JSON.stringify(marked, null, 2) })
      return refreshed
    }
    if (refreshed instanceof Error) return refreshed
    atomicWriteFileSync({ filePath, data: JSON.stringify(refreshed, null, 2) })
    return refreshed.access
  })
}

function reconnectError(token: PersonMcpToken): PersonMcpReconnectRequiredError {
  return new PersonMcpReconnectRequiredError(token.reconnectRequired?.reason || 'MCP credential needs to be connected again')
}
