// Per-person MCP servers: person filter config, per-person token store,
// backend registration and per-turn permission scoping.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { addFilter } from './hooks.js'
import type { AgentBackend } from './agent-backend/types.js'
import { evaluatePermission, parsePermissionRules } from './permission-policy.js'
import { clearIdentityCache, resolvePerson, type PersonLookup } from './identity.js'
import {
  PersonMcpReconnectRequiredError,
  getPersonMcpAccessToken,
  listPersonMcpCredentials,
  personMcpTokenNeedsReconnect,
  readPersonMcpToken,
  personMcpDir,
  removePersonMcpToken,
  setPersonMcpToken,
} from './credentials/person-mcp-store.js'
import {
  PERSON_MCP_TOOL_GLOB,
  personMcpReconnectMessage,
  personMcpScope,
  personMcpServerName,
  registerPersonMcpServers,
  registerSpeakerMcpServers,
} from './person-mcp.js'
import { getDataDir } from './config.js'
import { personMcpConnectionStates } from './person-connect.js'
import { getPromptContext } from './system-message.js'
import { applyPersonToIngress, type IngressInput } from './session-handler/ingress-input.js'

let dir: string
let dataDir: string

const MCP_URL = 'https://auth.example.com/wp-json/mcp'

const extrachill = [{ name: 'extrachill', url: MCP_URL }]
const sessions = new Set(['sessions'] as const)
const people: Record<string, PersonLookup> = {
  alice: { allowed: true, personId: 'wp:1', capabilities: sessions, permissions: [], mcpServers: extrachill },
  bob: { allowed: true, personId: 'wp:2', capabilities: sessions, permissions: [], mcpServers: extrachill },
  carol: { allowed: true, personId: 'wp:3', capabilities: sessions, permissions: [] },
  mallory: { allowed: false, personId: 'wp:4', capabilities: new Set(), permissions: [], mcpServers: extrachill },
  sloppy: {
    allowed: true,
    personId: 'wp:5',
    capabilities: sessions,
    permissions: [],
    mcpServers: [
      { name: 'Bad Name', url: MCP_URL },
      { name: 'plain', url: 'http://evil.example.com/mcp' },
      { name: 'ok', url: MCP_URL, credential: 'shared-ref' },
      { name: 'ok', url: MCP_URL },
    ],
  },
}

let removePersonFilter: () => void
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-person-mcp-'))
  dataDir = path.join(dir, 'data')
  removePersonFilter = addFilter('person', (person, { actor }) => people[actor.id] ?? person)
})
afterAll(() => {
  removePersonFilter()
  fs.rmSync(dir, { recursive: true, force: true })
})
afterEach(() => {
  clearIdentityCache()
})

type AddCall = { directory: string; name: string; url: string; headers: Record<string, string>; unavailable?: string }

function fakeBackend() {
  const calls: AddCall[] = []
  const toggles: string[] = []
  const backend = {
    mcp: {
      async addRemote(input: AddCall) {
        calls.push(input)
      },
      async disconnect({ name }: { name: string }) {
        toggles.push(`off:${name}`)
      },
      async connect({ name }: { name: string }) {
        toggles.push(`on:${name}`)
      },
    },
  } as unknown as AgentBackend
  return { backend, calls, toggles }
}

async function actorPerson(id: string) {
  const person = await resolvePerson({ actor: { platform: 'discord', id } })
  if (!person) throw new Error('person filter not configured')
  return person
}

/** Run one person's turn the way the runtime does and return the visible server names. */
async function registerFor(id: string, backend: AgentBackend) {
  const person = await actorPerson(id)
  const personKey = person.personId ?? `discord:${id}`
  return registerPersonMcpServers({
    backend,
    directory: '/proj',
    dataDir,
    personKey,
    servers: person.mcpServers ?? [],
  })
}

describe('person filter mcpServers', () => {
  test('allowed people get their servers, denied and plain people get none', async () => {
    expect((await actorPerson('alice')).mcpServers).toEqual([
      { name: 'extrachill', url: MCP_URL, credential: 'extrachill' },
    ])
    expect((await actorPerson('carol')).mcpServers).toBeUndefined()
    const mallory = await actorPerson('mallory')
    expect(mallory.allowed).toBe(false)
    expect(mallory.mcpServers).toBeUndefined()
  })

  test('invalid names, non-https urls and duplicates are dropped individually', async () => {
    const sloppy = await actorPerson('sloppy')
    expect(sloppy.allowed).toBe(true)
    expect(sloppy.mcpServers).toEqual([{ name: 'ok', url: MCP_URL, credential: 'shared-ref' }])
  })
})

describe('per-person token store', () => {
  test('files are 0600 in 0700 dirs, separate per person, and never listed with contents', async () => {
    await setPersonMcpToken({ dataDir, personKey: 'wp:10', credential: 'store-a', token: { access: 'secret-ten' } })
    await setPersonMcpToken({ dataDir, personKey: 'wp:11', credential: 'store-a', token: { access: 'secret-eleven' } })
    const dirTen = personMcpDir({ dataDir, personKey: 'wp:10' })
    expect(dirTen).not.toBe(personMcpDir({ dataDir, personKey: 'wp:11' }))
    expect(fs.statSync(path.join(dirTen, 'store-a.json')).mode & 0o777).toBe(0o600)
    expect(fs.statSync(dirTen).mode & 0o777).toBe(0o700)
    expect(listPersonMcpCredentials({ dataDir, personKey: 'wp:10' })).toEqual(['store-a'])
    expect(await getPersonMcpAccessToken({ dataDir, personKey: 'wp:10', credential: 'store-a' })).toBe('secret-ten')
    expect(await getPersonMcpAccessToken({ dataDir, personKey: 'wp:11', credential: 'store-a' })).toBe('secret-eleven')
    expect(await getPersonMcpAccessToken({ dataDir, personKey: 'wp:12', credential: 'store-a' })).toBeNull()
    expect(await removePersonMcpToken({ dataDir, personKey: 'wp:10', credential: 'store-a' })).toBe(true)
    expect(await getPersonMcpAccessToken({ dataDir, personKey: 'wp:10', credential: 'store-a' })).toBeNull()
  })

  test('rejects path-like credential names and non-https token endpoints', async () => {
    expect(await setPersonMcpToken({ dataDir, personKey: 'wp:10', credential: '../x', token: { access: 'a' } })).toBeInstanceOf(Error)
    expect(
      await setPersonMcpToken({
        dataDir,
        personKey: 'wp:10',
        credential: 'ok',
        token: { access: 'a', tokenEndpoint: 'http://evil.example.com/token' },
      }),
    ).toBeInstanceOf(Error)
  })

  test('refreshes an expired token under lock and persists the rotated refresh token', async () => {
    const personKey = 'wp:refresh'
    await setPersonMcpToken({
      dataDir,
      personKey,
      credential: 'rot',
      token: {
        access: 'old-access',
        expires: 1_000,
        refresh: 'refresh-1',
        tokenEndpoint: 'https://auth.example.com/token',
        clientId: 'client-1',
      },
    })
    const bodies: string[] = []
    const fetchImpl = async (_url: string, init: { body: string }) => {
      bodies.push(init.body)
      await new Promise((resolve) => setTimeout(resolve, 10))
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'new-access', refresh_token: 'refresh-2', expires_in: 3600 }),
      }
    }
    const now = 5_000_000
    const [a, b] = await Promise.all([
      getPersonMcpAccessToken({ dataDir, personKey, credential: 'rot', now, fetchImpl }),
      getPersonMcpAccessToken({ dataDir, personKey, credential: 'rot', now, fetchImpl }),
    ])
    expect([a, b]).toEqual(['new-access', 'new-access'])
    // The second caller re-read the refreshed record instead of refreshing again.
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toContain('refresh_token=refresh-1')
    const stored = JSON.parse(fs.readFileSync(path.join(personMcpDir({ dataDir, personKey }), 'rot.json'), 'utf8'))
    expect(stored).toMatchObject({ access: 'new-access', refresh: 'refresh-2', expires: now + 3_600_000 })
  })

  test('an expired token without a refresh path is an error, not a stale token', async () => {
    await setPersonMcpToken({ dataDir, personKey: 'wp:stale', credential: 'dead', token: { access: 'x', expires: 1 } })
    expect(await getPersonMcpAccessToken({ dataDir, personKey: 'wp:stale', credential: 'dead', now: 10_000_000 })).toBeInstanceOf(PersonMcpReconnectRequiredError)
  })
})

describe('refresh failures', () => {
  const now = 50_000_000
  const expiredToken = (refresh: string) => ({
    access: 'old-access',
    expires: now - 1,
    refresh,
    tokenEndpoint: 'https://auth.example.com/oauth/token',
    clientId: 'client',
  })
  const noSleep = async () => {}

  test('a timed-out refresh is retried with the same token and succeeds', async () => {
    const personKey = 'wp:timeout'
    await setPersonMcpToken({ dataDir, personKey, credential: 'slow', token: expiredToken('refresh-1') })
    const bodies: string[] = []
    let attempt = 0
    const fetchImpl = async (_url: string, init: { body: string }) => {
      bodies.push(init.body)
      attempt++
      if (attempt === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      return { ok: true, status: 200, json: async () => ({ access_token: 'fresh', refresh_token: 'refresh-2', expires_in: 3600 }) }
    }
    expect(await getPersonMcpAccessToken({ dataDir, personKey, credential: 'slow', now, fetchImpl, sleep: noSleep })).toBe('fresh')
    expect(bodies).toHaveLength(2)
    expect(bodies.every((body) => body.includes('refresh_token=refresh-1'))).toBe(true)
    expect(readPersonMcpToken({ dataDir, personKey, credential: 'slow' })).toMatchObject({ access: 'fresh', refresh: 'refresh-2' })
  })

  test('a server error is retried; a second failure is transient and leaves the record usable', async () => {
    const personKey = 'wp:5xx'
    await setPersonMcpToken({ dataDir, personKey, credential: 'busy', token: expiredToken('refresh-1') })
    let calls = 0
    const fetchImpl = async () => {
      calls++
      return { ok: false, status: 503, json: async () => ({}) }
    }
    const result = await getPersonMcpAccessToken({ dataDir, personKey, credential: 'busy', now, fetchImpl, sleep: noSleep })
    expect(result).toBeInstanceOf(Error)
    expect(result).not.toBeInstanceOf(PersonMcpReconnectRequiredError)
    expect(calls).toBe(2)
    const stored = readPersonMcpToken({ dataDir, personKey, credential: 'busy' })!
    expect(stored.reconnectRequired).toBeUndefined()
    expect(personMcpTokenNeedsReconnect(stored, now)).toBe(false)
  })

  test('invalid_grant marks the record for reconnect and stops calling the token endpoint', async () => {
    const personKey = 'wp:revoked'
    await setPersonMcpToken({ dataDir, personKey, credential: 'extrachill', token: expiredToken('refresh-stale') })
    let calls = 0
    const fetchImpl = async () => {
      calls++
      return {
        ok: false,
        status: 400,
        json: async () => ({ error: 'invalid_grant', error_description: 'Refresh token reuse detected. Please log in again.' }),
      }
    }
    const first = await getPersonMcpAccessToken({ dataDir, personKey, credential: 'extrachill', now, fetchImpl, sleep: noSleep })
    expect(first).toBeInstanceOf(PersonMcpReconnectRequiredError)
    expect((first as Error).message).toBe('MCP token refresh refused (HTTP 400 invalid_grant)')
    // Permanent: not retried.
    expect(calls).toBe(1)
    const stored = readPersonMcpToken({ dataDir, personKey, credential: 'extrachill' })!
    expect(stored.reconnectRequired?.reason).toContain('invalid_grant')
    expect(personMcpTokenNeedsReconnect(stored, now)).toBe(true)

    // Later turns do not hit the token endpoint again.
    const second = await getPersonMcpAccessToken({ dataDir, personKey, credential: 'extrachill', now: now + 60_000, fetchImpl, sleep: noSleep })
    expect(second).toBeInstanceOf(PersonMcpReconnectRequiredError)
    expect(calls).toBe(1)

    // The /connect status says so and offers Connect again.
    const servers = [{ name: 'extrachill', url: MCP_URL, credential: 'extrachill' }]
    expect(personMcpConnectionStates({ dataDir, personKey, servers })).toEqual([{ server: servers[0], connected: false, expired: true }])

    // Reconnecting stores a new record, which clears the mark.
    await setPersonMcpToken({ dataDir, personKey, credential: 'extrachill', token: { access: 'reconnected' } })
    expect(await getPersonMcpAccessToken({ dataDir, personKey, credential: 'extrachill', now, fetchImpl, sleep: noSleep })).toBe('reconnected')
    expect(personMcpConnectionStates({ dataDir, personKey, servers })).toEqual([{ server: servers[0], connected: true }])
  })
})

test('speaker registration refreshes at turn start and again before queued input', async () => {
  const { backend, calls } = fakeBackend()
  const issuedAt = Date.now()
  const ref = { dataDir: getDataDir(), personKey: 'wp:1', credential: 'extrachill' }
  const refresh = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'turn-token', refresh_token: 'turn-refresh', expires_in: 900 })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'queued-token', refresh_token: 'queued-refresh', expires_in: 900 })))
  vi.spyOn(Date, 'now').mockReturnValue(issuedAt + 11 * 60_000)
  vi.stubGlobal('fetch', refresh)
  try {
    await setPersonMcpToken({ ...ref, now: new Date(issuedAt), token: {
      access: 'old-token', expires: issuedAt + 15 * 60_000, refresh: 'old-refresh', tokenEndpoint: 'https://auth.example.com/token',
    } })
    // The runtime uses this same speaker registration before a turn and before a steer.
    const register = () => registerSpeakerMcpServers(backend, 'discord', '/proj', { userId: 'alice' })
    const name = personMcpServerName({ personKey: ref.personKey, name: ref.credential })
    expect((await register())?.registered).toEqual([name])
    vi.mocked(Date.now).mockReturnValue(issuedAt + 22 * 60_000)
    expect((await register())?.registered).toEqual([name])
    expect((await register())?.registered).toEqual([name])
    expect(calls.map(({ headers }) => headers.Authorization)).toEqual(['Bearer turn-token', 'Bearer queued-token'])
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(readPersonMcpToken(ref)?.refresh).toBe('queued-refresh')
  } finally {
    vi.mocked(Date.now).mockRestore()
    vi.unstubAllGlobals()
    await removePersonMcpToken(ref)
  }
})

describe('expired connections', () => {
  test('stay registered as unavailable with reconnect instructions instead of vanishing', async () => {
    const personKey = 'wp:expired'
    const servers = [{ name: 'extrachill', url: MCP_URL, credential: 'extrachill' }]
    await setPersonMcpToken({ dataDir, personKey, credential: 'extrachill', token: { access: 'live' } })
    const { backend, calls, toggles } = fakeBackend()
    const name = personMcpServerName({ personKey, name: 'extrachill' })
    const reconnect: string[] = []
    const register = () => registerPersonMcpServers({
      backend,
      directory: '/proj',
      dataDir,
      personKey,
      servers,
      onReconnectRequired: (server) => reconnect.push(server.name),
    })
    expect(await register()).toEqual([name])
    expect(calls.at(-1)?.unavailable).toBeUndefined()

    // The server revoked the token family; the stored record is marked.
    await setPersonMcpToken({ dataDir, personKey, credential: 'extrachill', token: { access: 'dead', expires: 1 } })
    expect(await register()).toEqual([name])
    expect(calls.at(-1)).toMatchObject({ name, headers: {}, unavailable: personMcpReconnectMessage('extrachill') })
    expect(calls.at(-1)?.unavailable).toContain('/connect')
    expect(toggles).toEqual([])
    expect(reconnect).toEqual(['extrachill'])

    // Unchanged on the next turn: not re-added, still reported.
    const added = calls.length
    expect(await register()).toEqual([name])
    expect(calls).toHaveLength(added)
    expect(reconnect).toEqual(['extrachill', 'extrachill'])

    // Reconnecting brings the real server back.
    await setPersonMcpToken({ dataDir, personKey, credential: 'extrachill', token: { access: 'again' } })
    expect(await register()).toEqual([name])
    expect(calls.at(-1)).toMatchObject({ headers: { Authorization: 'Bearer again' } })
    expect(calls.at(-1)?.unavailable).toBeUndefined()
  })

  test('the turn context tells the agent to have the speaker run /connect', () => {
    const context = getPromptContext({ platform: 'discord', personMcpScope: personMcpScope('wp:1'), personMcpReconnect: ['extrachill'] })
    expect(context).toContain('extrachill connection has expired')
    expect(context).toContain('/connect')
    expect(getPromptContext({ platform: 'discord', personMcpScope: personMcpScope('wp:1') })).not.toContain('expired')
  })
})

describe('two people in one channel', () => {
  test('each person is registered with their own token under their own scoped server', async () => {
    await setPersonMcpToken({ dataDir, personKey: 'wp:1', credential: 'extrachill', token: { access: 'alice-token' } })
    await setPersonMcpToken({ dataDir, personKey: 'wp:2', credential: 'extrachill', token: { access: 'bob-token' } })
    const { backend, calls } = fakeBackend()

    const aliceNames = await registerFor('alice', backend)
    const bobNames = await registerFor('bob', backend)

    const aliceName = personMcpServerName({ personKey: 'wp:1', name: 'extrachill' })
    const bobName = personMcpServerName({ personKey: 'wp:2', name: 'extrachill' })
    expect(aliceName).not.toBe(bobName)
    expect(aliceNames).toEqual([aliceName])
    expect(bobNames).toEqual([bobName])
    expect(calls.map((call) => [call.name, call.headers.Authorization])).toEqual([
      [aliceName, 'Bearer alice-token'],
      [bobName, 'Bearer bob-token'],
    ])

    // Same token again: no reconnect. A rotated token: re-registered.
    await registerFor('alice', backend)
    expect(calls).toHaveLength(2)
    await setPersonMcpToken({ dataDir, personKey: 'wp:1', credential: 'extrachill', token: { access: 'alice-token-2' } })
    await registerFor('alice', backend)
    expect(calls).toHaveLength(3)
    expect(calls[2]?.headers.Authorization).toBe('Bearer alice-token-2')
  })

  test('a disconnected token takes the server down; reconnecting brings it back', async () => {
    await setPersonMcpToken({ dataDir, personKey: 'wp:1', credential: 'extrachill', token: { access: 'alice-a' } })
    const { backend, calls, toggles } = fakeBackend()
    const name = personMcpServerName({ personKey: 'wp:1', name: 'extrachill' })
    expect(await registerFor('alice', backend)).toEqual([name])

    await removePersonMcpToken({ dataDir, personKey: 'wp:1', credential: 'extrachill' })
    expect(await registerFor('alice', backend)).toEqual([])
    expect(toggles).toEqual([`off:${name}`])
    // Still disconnected: not toggled again.
    await registerFor('alice', backend)
    expect(toggles).toEqual([`off:${name}`])

    await setPersonMcpToken({ dataDir, personKey: 'wp:1', credential: 'extrachill', token: { access: 'alice-b' } })
    expect(await registerFor('alice', backend)).toEqual([name])
    expect(calls.at(-1)?.headers.Authorization).toBe('Bearer alice-b')
    expect(toggles).toEqual([`off:${name}`, `on:${name}`])
  })

  test('turn permissions allow only the speaker scope; the backend denies the rest', async () => {
    const base: IngressInput = { prompt: 'hi', userId: 'alice', username: 'Alice', mode: 'direct' }
    await actorPerson('alice')
    await actorPerson('bob')
    await actorPerson('carol')
    const rulesFor = (userId: string) =>
      parsePermissionRules(applyPersonToIngress({ ...base, userId }).permissions)
    const aliceTool = `${personMcpServerName({ personKey: 'wp:1', name: 'extrachill' })}_ability-call`
    const bobTool = `${personMcpServerName({ personKey: 'wp:2', name: 'extrachill' })}_ability-call`
    const decide = (userId: string, tool: string) =>
      evaluatePermission({
        // The backend's default deny first, then the speaker's session rules.
        rules: [{ permission: PERSON_MCP_TOOL_GLOB, pattern: '*', action: 'deny' }, ...rulesFor(userId)],
        permission: tool,
        targets: ['*'],
        fallback: 'allow',
      })

    expect(decide('alice', aliceTool)).toBe('allow')
    expect(decide('alice', bobTool)).toBe('deny')
    expect(decide('bob', bobTool)).toBe('allow')
    expect(decide('bob', aliceTool)).toBe('deny')
    // A person without config gets no person-scoped tools at all.
    expect(decide('carol', aliceTool)).toBe('deny')
    expect(decide('carol', bobTool)).toBe('deny')
    // Bob speaking later in Alice's thread: the session still carries Alice's
    // earlier allow, but Bob's turn appends a reset that comes later.
    const sessionRules = [
      { permission: PERSON_MCP_TOOL_GLOB, pattern: '*', action: 'deny' as const },
      ...rulesFor('alice'),
      ...rulesFor('bob'),
    ]
    const afterBob = (tool: string) =>
      evaluatePermission({ rules: sessionRules, permission: tool, targets: ['*'], fallback: 'allow' })
    expect(afterBob(aliceTool)).toBe('deny')
    expect(afterBob(bobTool)).toBe('allow')
    // The turn also tells the model which scope it may use (issue #458).
    expect(applyPersonToIngress({ ...base, userId: 'alice' }).personMcpScope).toBe(personMcpScope('wp:1'))
    expect(applyPersonToIngress({ ...base, userId: 'carol' }).personMcpScope).toBe('')
  })

  test('scopes are unique per person key', () => {
    expect(personMcpScope('wp:1')).not.toBe(personMcpScope('wp:2'))
    expect(personMcpScope('wp:1')).toBe(personMcpScope('wp:1'))
  })
})

describe('people without config or access', () => {
  test('a person without mcp_servers registers nothing, even with a token on disk', async () => {
    await setPersonMcpToken({ dataDir, personKey: 'wp:3', credential: 'extrachill', token: { access: 'carol-token' } })
    const { backend, calls } = fakeBackend()
    expect(await registerFor('carol', backend)).toEqual([])
    expect(calls).toEqual([])
  })

  test('a denied person registers nothing and gets no allow rule', async () => {
    await setPersonMcpToken({ dataDir, personKey: 'wp:4', credential: 'extrachill', token: { access: 'mallory-token' } })
    const { backend, calls } = fakeBackend()
    expect(await registerFor('mallory', backend)).toEqual([])
    expect(calls).toEqual([])
    const base: IngressInput = { prompt: 'hi', userId: 'mallory', username: 'Mallory', mode: 'direct' }
    expect(applyPersonToIngress(base)).toEqual(base)
  })

  test('a configured server without a stored token for that person is skipped', async () => {
    const { backend, calls } = fakeBackend()
    // wp:2 only has a token for extrachill in the previous tests; use a fresh key.
    const names = await registerPersonMcpServers({
      backend,
      directory: '/proj',
      dataDir,
      personKey: 'wp:no-token',
      servers: [{ name: 'extrachill', url: MCP_URL, credential: 'extrachill' }],
    })
    expect(names).toEqual([])
    expect(calls).toEqual([])
  })

  test('a backend without MCP support registers nothing', async () => {
    const names = await registerPersonMcpServers({
      backend: {} as AgentBackend,
      directory: '/proj',
      dataDir,
      personKey: 'wp:1',
      servers: [{ name: 'extrachill', url: MCP_URL, credential: 'extrachill' }],
    })
    expect(names).toEqual([])
  })
})
