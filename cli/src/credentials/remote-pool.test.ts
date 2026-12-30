// Remote credential pool (#226): a bot with no accounts relays Pi requests to
// a pool host under its client key, with per-session route pins on the host.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { POOL_CATALOG_PATH, POOL_END_TURN_PATH, startMessagesProxy, type MessagesProxy } from './messages-proxy.js'
import { addPoolClient } from './pool-clients.js'
import { addPoolOAuthAccount, setPoolRotation, SHARED_POOL_ID } from './store.js'
import { readSessionRoute } from './routes.js'
import { PI_POOL_PROVIDER, writePiPoolAgentDir } from '../agent-backend/pi/pool.js'
import { fetchRemotePoolCatalog, fetchRemotePoolCatalogWithRetry, PoolHostUnreachableError, readRemotePoolConfig, startRemotePoolRelay, type RemotePoolRelay } from './remote-pool.js'

const tempDir = () => fs.mkdtempSync(path.join(process.env['TMPDIR'] || os.tmpdir(), 'remote-pool-'))

let host: MessagesProxy | undefined
let relay: RemotePoolRelay | undefined
afterEach(async () => {
  await relay?.close()
  await host?.close()
  relay = undefined
  host = undefined
})

/** A pool host with one Anthropic account, a rotation and a registered `mac-bot` client. */
async function poolHost() {
  const dataDir = tempDir()
  const account = await addPoolOAuthAccount({ dataDir, poolId: SHARED_POOL_ID, provider: 'anthropic', label: 'a', refresh: 'refresh-a', access: 'access-a', expires: Date.now() + 3_600_000 })
  if (account instanceof Error) throw account
  await setPoolRotation({ dataDir, poolId: SHARED_POOL_ID, name: 'claude-best', entries: ['anthropic/claude-opus-4-8'], description: 'Hard tasks' })
  const client = addPoolClient({ dataDir, name: 'mac-bot' })
  if (client instanceof Error) throw client
  const upstream: Array<{ url: string; headers: Headers }> = []
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes('/models?')) return Response.json({ data: [{ id: 'claude-opus-4-8', capabilities: { thinking: { supported: true, types: { adaptive: { supported: true } } } } }] })
    if (String(input) !== 'https://api.anthropic.com/v1/messages') return new Response(null, { status: 503 })
    upstream.push({ url: String(input), headers: new Headers(init?.headers) })
    return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  // Headless: no sessions resolve on the host, only client keys.
  host = await startMessagesProxy({ dataDir, resolvePools: async () => new Error('no sessions'), fetchImpl })
  return { dataDir, key: client.key, upstream, host }
}

const ask = (baseUrl: string, key: string) =>
  fetch(`${baseUrl}/v1/messages`, { method: 'POST', headers: { 'x-roadie-key': key, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-best', max_tokens: 8, messages: [] }) })

describe('pool client keys', () => {
  test('a standard client may send its key as x-api-key or Authorization: Bearer, and none goes upstream', async () => {
    const { key, upstream, host: pool } = await poolHost()
    const send = (headers: Record<string, string>) =>
      fetch(`${pool.baseUrl}/v1/messages`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-best', max_tokens: 8, messages: [] }) })
    expect((await send({ 'x-api-key': key })).status).toBe(200)
    expect((await send({ authorization: `Bearer ${key}` })).status).toBe(200)
    expect((await send({ authorization: key })).status).toBe(401)
    expect((await send({ 'x-api-key': 'nope' })).status).toBe(401)
    expect(upstream).toHaveLength(2)
    for (const call of upstream) {
      expect(call.headers.get('authorization')).toBe('Bearer access-a')
      expect(call.headers.get('x-api-key')).toBeNull()
    }
  })
})

describe('readRemotePoolConfig', () => {
  test('unset means a local pool', () => {
    expect(readRemotePoolConfig({})).toBeUndefined()
  })

  test('requires a URL and a readable, non-empty key file', () => {
    const dir = tempDir()
    const keyFile = path.join(dir, 'pool-key')
    expect(readRemotePoolConfig({ ROADIE_POOL_URL: 'not a url' })).toBeInstanceOf(Error)
    expect(readRemotePoolConfig({ ROADIE_POOL_URL: 'http://100.64.0.1:47120' })).toBeInstanceOf(Error)
    expect(readRemotePoolConfig({ ROADIE_POOL_URL: 'http://100.64.0.1:47120', ROADIE_POOL_KEY_FILE: keyFile })).toBeInstanceOf(Error)
    fs.writeFileSync(keyFile, '  \n')
    expect(readRemotePoolConfig({ ROADIE_POOL_URL: 'http://100.64.0.1:47120', ROADIE_POOL_KEY_FILE: keyFile })).toBeInstanceOf(Error)
    fs.writeFileSync(keyFile, 'rpk_test\n')
    expect(readRemotePoolConfig({ ROADIE_POOL_URL: 'http://100.64.0.1:47120/', ROADIE_POOL_KEY_FILE: keyFile })).toEqual({ url: 'http://100.64.0.1:47120', key: 'rpk_test' })
  })
})

describe('pool host client endpoints', () => {
  test('the catalog lists what the client pools serve, for client keys only', async () => {
    const { key, host } = await poolHost()
    // Adaptive thinking travels with the rotation: only the host knows its entries.
    expect(await fetchRemotePoolCatalog({ config: { url: host.baseUrl, key } })).toEqual({ rotations: { 'claude-best': { entries: ['anthropic/claude-opus-4-8'], description: 'Hard tasks' } }, adaptiveRotations: ['claude-best'], models: { 'claude-best': { reasoning: true, adaptiveThinking: true } } })
    expect(await fetchRemotePoolCatalog({ config: { url: host.baseUrl, key: 'wrong' } })).toBeInstanceOf(Error)
    // A Pi process's session key is not a client key.
    const sessionKey = host.issueKey(() => 'sess')
    expect((await fetch(`${host.baseUrl}${POOL_CATALOG_PATH}`, { headers: { 'x-roadie-key': sessionKey } })).status).toBe(401)
  })
})

describe('remote catalog to Pi models', () => {
  test('a remote bot requests adaptive thinking for the host\'s adaptive rotations', async () => {
    const { key, host } = await poolHost()
    const catalog = await fetchRemotePoolCatalog({ config: { url: host.baseUrl, key } })
    if (catalog instanceof Error) throw catalog
    const agentDir = path.join(tempDir(), 'agent')
    writePiPoolAgentDir({ agentDir, baseUrl: 'http://127.0.0.1:1', ...catalog })
    const models = JSON.parse(fs.readFileSync(path.join(agentDir, 'models.json'), 'utf8')).providers[PI_POOL_PROVIDER].models as Array<{ id: string; compat?: unknown }>
    expect(models).toEqual([expect.objectContaining({ id: 'claude-best', name: 'claude-best — Hard tasks', compat: { forceAdaptiveThinking: true } })])
  })

  test('a hidden rotation rides the served catalog and its model stays in the Pi agent dir (#343)', async () => {
    const dataDir = tempDir()
    const account = await addPoolOAuthAccount({ dataDir, poolId: SHARED_POOL_ID, provider: 'anthropic', label: 'a', refresh: 'refresh-a', access: 'access-a', expires: Date.now() + 3_600_000 })
    if (account instanceof Error) throw account
    await setPoolRotation({ dataDir, poolId: SHARED_POOL_ID, name: 'claude-best', entries: ['anthropic/claude-opus-4-8'], description: 'Hard tasks' })
    await setPoolRotation({ dataDir, poolId: SHARED_POOL_ID, name: 'subagent', entries: ['anthropic/claude-haiku-4-5'], hidden: true })
    const client = addPoolClient({ dataDir, name: 'mac-bot' })
    if (client instanceof Error) throw client
    host = await startMessagesProxy({ dataDir, resolvePools: async () => new Error('no sessions'), fetchImpl: async () => new Response(null, { status: 503 }) })
    const catalog = await fetchRemotePoolCatalog({ config: { url: host.baseUrl, key: client.key } })
    if (catalog instanceof Error) throw catalog
    expect(catalog.rotations['subagent']).toEqual({ entries: ['anthropic/claude-haiku-4-5'], hidden: true })
    expect(catalog.rotations['claude-best']).toEqual({ entries: ['anthropic/claude-opus-4-8'], description: 'Hard tasks' })
    // Still routable: the client bot writes the hidden rotation into its Pi agent dir.
    const agentDir = path.join(tempDir(), 'agent')
    writePiPoolAgentDir({ agentDir, baseUrl: 'http://127.0.0.1:1', ...catalog })
    const models = JSON.parse(fs.readFileSync(path.join(agentDir, 'models.json'), 'utf8')).providers[PI_POOL_PROVIDER].models as Array<{ id: string }>
    expect(models.map((model) => model.id)).toEqual(['claude-best', 'subagent'])
  })

  test('drops malformed records and ignores adaptive names outside the catalog', async () => {
    const fetchImpl = async () => Response.json({
      rotations: { tier: { entries: ['a/m', 42], description: 'Routine', hidden: true }, empty: { entries: [] }, broken: ['a/m'], phony: { entries: ['a/m'], hidden: 'yes' } },
      adaptiveRotations: ['tier', 'missing'],
      models: { tier: { contextWindow: 5000, maxTokens: -1, input: ['image', 42], reasoning: 'yes', adaptiveThinking: true }, missing: { contextWindow: 1000 } },
    })
    expect(await fetchRemotePoolCatalog({ config: { url: 'http://pool', key: 'k' }, fetchImpl })).toEqual({
      rotations: { tier: { entries: ['a/m'], description: 'Routine', hidden: true }, phony: { entries: ['a/m'] } },
      adaptiveRotations: ['tier'],
      models: { tier: { contextWindow: 5000, adaptiveThinking: true } },
    })
  })
})

describe('startRemotePoolRelay', () => {
  test('forwards a session request under the client key and pins the route per session on the host', async () => {
    const { dataDir, key, upstream, host } = await poolHost()
    relay = await startRemotePoolRelay({ config: { url: host.baseUrl, key } })
    const one = relay.issueKey(() => 'session-one')
    const two = relay.issueKey(() => 'session-two')

    const first = await ask(relay.baseUrl, one)
    expect(first.status).toBe(200)
    await first.text()
    const second = await ask(relay.baseUrl, two)
    expect(second.status).toBe(200)
    await second.text()

    expect(upstream).toHaveLength(2)
    // Pool credentials go upstream from the host; the relay's keys never do.
    for (const call of upstream) {
      expect(call.headers.get('x-roadie-key')).toBeNull()
      expect(call.headers.get('x-roadie-session')).toBeNull()
    }
    const routeOf = (sessionId: string) => {
      const route = readSessionRoute({ dataDir, sessionId, now: Date.now() })
      return route instanceof Error ? undefined : route
    }
    expect(routeOf('client:mac-bot/session-one')?.poolId).toBe(SHARED_POOL_ID)
    expect(routeOf('client:mac-bot/session-two')?.poolId).toBe(SHARED_POOL_ID)

    await relay.endTurn('session-one')
    expect(routeOf('client:mac-bot/session-one') ?? undefined).toBeUndefined()
    expect(routeOf('client:mac-bot/session-two')?.poolId).toBe(SHARED_POOL_ID)
  })

  test('refuses unknown and revoked keys before contacting the host', async () => {
    const { key, upstream, host } = await poolHost()
    relay = await startRemotePoolRelay({ config: { url: host.baseUrl, key } })
    const issued = relay.issueKey(() => 'session-one')
    relay.revokeKey(issued)
    expect((await ask(relay.baseUrl, issued)).status).toBe(401)
    expect((await ask(relay.baseUrl, 'never-issued')).status).toBe(401)
    expect(upstream).toHaveLength(0)
  })

  test('a host that rejects the client key fails the request closed', async () => {
    const { upstream, host } = await poolHost()
    relay = await startRemotePoolRelay({ config: { url: host.baseUrl, key: 'revoked-client-key' } })
    const response = await ask(relay.baseUrl, relay.issueKey(() => 'session-one'))
    expect(response.status).toBe(401)
    expect(upstream).toHaveLength(0)
  })

  test('an unreachable host is a 502, not a hang', async () => {
    relay = await startRemotePoolRelay({ config: { url: 'http://127.0.0.1:9', key: 'k' }, retryWindowMs: 30, retryDelayMs: 5 })
    expect((await ask(relay.baseUrl, relay.issueKey(() => 'session-one'))).status).toBe(502)
  })

  test('retries connection failures until the host comes up', async () => {
    const { createServer } = await import('node:http')
    const probe = await import('node:net')
    const reservation = probe.createServer()
    await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve))
    const { port } = reservation.address() as import('node:net').AddressInfo
    await new Promise<void>((resolve) => reservation.close(() => resolve()))
    relay = await startRemotePoolRelay({ config: { url: `http://127.0.0.1:${port}`, key: 'k' }, retryWindowMs: 1_000, retryDelayMs: 10 })
    const key = relay.issueKey(() => 'session-one')
    const pending = ask(relay.baseUrl, key)
    await new Promise((resolve) => setTimeout(resolve, 80))
    const host = createServer((_req, res) => { res.writeHead(200); res.end('ok') })
    await new Promise<void>((resolve) => host.listen(port, '127.0.0.1', resolve))
    try { expect((await pending).status).toBe(200) } finally { await new Promise<void>((resolve) => host.close(() => resolve())) }
  })

  test('does not retry after receiving a response', async () => {
    let calls = 0
    relay = await startRemotePoolRelay({ config: { url: 'http://127.0.0.1:9', key: 'k' }, retryWindowMs: 100, retryDelayMs: 5,
      fetchImpl: async () => { calls++; if (calls === 1) return new Response('started', { status: 503 }); throw new Error('should not retry') },
    })
    expect((await ask(relay.baseUrl, relay.issueKey(() => 'session-one'))).status).toBe(503)
    expect(calls).toBe(1)
  })

  test('end-turn needs a client key on the host', async () => {
    const { host } = await poolHost()
    expect((await fetch(`${host.baseUrl}${POOL_END_TURN_PATH}`, { method: 'POST' })).status).toBe(401)
  })
})

describe('waiting out an unreachable pool host', () => {
  const config = { url: 'http://pool.test', key: 'k' }
  const catalogResponse = () => new Response(JSON.stringify({ rotations: { opus: { entries: ['anthropic/claude-opus-4-8'] } } }), { status: 200 })

  test('retries while the host is unreachable, then returns its catalog', async () => {
    let calls = 0
    const retries: number[] = []
    const catalog = await fetchRemotePoolCatalogWithRetry({
      config,
      fetchImpl: async () => {
        calls++
        if (calls < 3) throw new TypeError('fetch failed')
        return catalogResponse()
      },
      initialDelayMs: 1,
      onRetry: (_error, delayMs) => retries.push(delayMs),
    })
    expect(catalog).toEqual({ rotations: { opus: { entries: ['anthropic/claude-opus-4-8'] } }, adaptiveRotations: [] })
    expect(calls).toBe(3)
    expect(retries).toEqual([1, 2])
  })

  test('gives up with the unreachable error once the wait is spent', async () => {
    const catalog = await fetchRemotePoolCatalogWithRetry({
      config,
      fetchImpl: async () => { throw new TypeError('fetch failed') },
      waitMs: 20,
      initialDelayMs: 5,
    })
    expect(catalog).toBeInstanceOf(PoolHostUnreachableError)
  })

  test('a refusal returns at once without retrying', async () => {
    let calls = 0
    const catalog = await fetchRemotePoolCatalogWithRetry({
      config,
      fetchImpl: async () => {
        calls++
        return new Response('no', { status: 401 })
      },
      initialDelayMs: 1,
    })
    expect(catalog).toBeInstanceOf(Error)
    expect(catalog).not.toBeInstanceOf(PoolHostUnreachableError)
    expect(calls).toBe(1)
  })
})
