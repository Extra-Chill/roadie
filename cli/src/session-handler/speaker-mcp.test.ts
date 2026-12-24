import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { AgentBackend } from '../agent-backend/types.js'
import { personMcpScope, personMcpServerName, registerSpeakerMcpServers, speakerMcpTurn } from '../person-mcp.js'
import { getKnownPerson, isIdentityConfigured, resolvePerson } from '../identity.js'
import { getPersonMcpAccessToken } from '../credentials/person-mcp-store.js'

vi.mock('../identity.js', () => ({ getKnownPerson: vi.fn(), isIdentityConfigured: vi.fn(), resolvePerson: vi.fn() }))
vi.mock('../config.js', () => ({ getDataDir: () => '/data' }))
vi.mock('../credentials/person-mcp-store.js', () => ({
  MCP_NAME_PATTERN: /^[a-z]+$/,
  isAllowedMcpUrl: () => true,
  getPersonMcpAccessToken: vi.fn(async () => 'token'),
  isPersonMcpReconnectRequired: () => false,
}))

const servers = [{ name: 'tools', url: 'https://example.com/mcp', credential: 'tools' }]
const person = { allowed: true, personId: 'person', capabilities: new Set(['sessions'] as const), permissions: [], mcpServers: servers }

beforeEach(() => {
  vi.mocked(isIdentityConfigured).mockReturnValue(true)
  vi.mocked(getKnownPerson).mockReturnValue(person)
  vi.mocked(resolvePerson).mockReset().mockResolvedValue(null)
  vi.mocked(getPersonMcpAccessToken).mockReset().mockResolvedValue('token')
})

test.each([
  { input: {}, configured: true, cached: person },
  { input: { userId: 'speaker', actorVia: 'cli' as const }, configured: true, cached: person },
  { input: { userId: 'speaker' }, configured: false, cached: person },
  { input: { userId: 'speaker' }, configured: true, cached: undefined },
  { input: { userId: 'speaker' }, configured: true, cached: { ...person, allowed: false } },
  { input: { userId: 'speaker' }, configured: true, cached: { ...person, mcpServers: [] } },
])('skips speakers without eligible cached chat identity: %j', async ({ input, configured, cached }) => {
  vi.mocked(isIdentityConfigured).mockReturnValue(configured)
  vi.mocked(getKnownPerson).mockReturnValue(cached)
  const addRemote = vi.fn()
  await registerSpeakerMcpServers({ mcp: { addRemote } } as unknown as AgentBackend, 'slack', '/checkout', input)
  expect(addRemote).not.toHaveBeenCalled()
})

test('uses the cached platform identity and checkout, not the ingress person hint', async () => {
  const addRemote = vi.fn(async () => undefined)
  const client = { mcp: { addRemote } } as unknown as AgentBackend
  await registerSpeakerMcpServers(client, 'slack', '/checkout', { userId: 'speaker', personId: 'untrusted' }, { channelId: 'c' })
  expect(getKnownPerson).toHaveBeenCalledWith({ platform: 'slack', id: 'speaker' }, 'c')
  expect(addRemote).toHaveBeenCalledWith({
    directory: '/checkout', name: personMcpServerName({ personKey: 'person', name: 'tools' }),
    url: servers[0]!.url, headers: { Authorization: 'Bearer token' }, owner: 'person',
  })
})

test('registration failures do not stop the turn', async () => {
  const addRemote = vi.fn(async () => { throw new Error('unavailable') })
  await expect(registerSpeakerMcpServers(
    { mcp: { addRemote } } as unknown as AgentBackend, 'discord', '/checkout', { userId: 'speaker' },
  )).resolves.toEqual({ personKey: 'person', registered: [], reconnect: [], missingCredential: [] })
})

test('a speaker with no known identity is skipped with a warning, not silently (issue #412)', async () => {
  vi.mocked(getKnownPerson).mockReturnValue(undefined)
  const addRemote = vi.fn()
  await registerSpeakerMcpServers({ mcp: { addRemote } } as unknown as AgentBackend, 'discord', '/checkout', { userId: 'speaker' })
  expect(addRemote).not.toHaveBeenCalled()
})

test('a speaker missing from the cache after a restart is looked up again (issue #525)', async () => {
  vi.mocked(getKnownPerson).mockReturnValue(undefined)
  vi.mocked(resolvePerson).mockResolvedValue(person)
  const addRemote = vi.fn(async () => undefined)
  const result = await registerSpeakerMcpServers(
    { mcp: { addRemote } } as unknown as AgentBackend, 'discord', '/restart', { userId: 'speaker' }, { channelId: 'c' },
  )
  expect(resolvePerson).toHaveBeenCalledWith({ actor: { platform: 'discord', id: 'speaker' }, context: { channelId: 'c' } })
  expect(addRemote).toHaveBeenCalledOnce()
  expect(result?.registered).toEqual([personMcpServerName({ personKey: 'person', name: 'tools' })])
})

test('a looked-up speaker who is not allowed gets no servers', async () => {
  vi.mocked(getKnownPerson).mockReturnValue(undefined)
  vi.mocked(resolvePerson).mockResolvedValue({ ...person, allowed: false })
  const addRemote = vi.fn()
  const result = await registerSpeakerMcpServers({ mcp: { addRemote } } as unknown as AgentBackend, 'discord', '/denied', { userId: 'speaker' })
  expect(addRemote).not.toHaveBeenCalled()
  expect(result).toEqual({ registered: [], reconnect: [], missingCredential: [] })
})

test('a server without a stored credential is reported, not registered (issue #525)', async () => {
  vi.mocked(getPersonMcpAccessToken).mockResolvedValue(null)
  const addRemote = vi.fn()
  const result = await registerSpeakerMcpServers({ mcp: { addRemote } } as unknown as AgentBackend, 'discord', '/missing', { userId: 'speaker' })
  expect(addRemote).not.toHaveBeenCalled()
  expect(result).toEqual({ personKey: 'person', registered: [], reconnect: [], missingCredential: ['tools'] })
})

describe('speakerMcpTurn (issue #525)', () => {
  const scope = personMcpScope('person')
  const ingress = ['bash:deny', 'rpm_*:deny', `${scope}_*:allow`, 'edit:deny']
  const registered = { personKey: 'person', registered: [`${scope}_tools`], reconnect: [], missingCredential: [] }

  test('keeps the ingress values for turns without a chat person', () => {
    expect(speakerMcpTurn({ ingressScope: scope, permissions: ingress, registration: null }))
      .toEqual({ personMcpScope: scope, permissions: ingress, personMcpMissing: [] })
  })

  test('names and allows the scope when a server was registered', () => {
    expect(speakerMcpTurn({ ingressScope: scope, permissions: ingress, registration: registered }))
      .toEqual({ personMcpScope: scope, permissions: ingress, personMcpMissing: [] })
  })

  test('adds the pair for a speaker resolved only at dispatch (after a restart)', () => {
    expect(speakerMcpTurn({ permissions: ['bash:deny'], registration: registered }))
      .toEqual({ personMcpScope: scope, permissions: ['bash:deny', 'rpm_*:deny', `${scope}_*:allow`], personMcpMissing: [] })
  })

  test('drops the scope and its allow rule when nothing was registered', () => {
    const none = { personKey: 'person', registered: [], reconnect: [], missingCredential: ['tools'] }
    expect(speakerMcpTurn({ ingressScope: scope, permissions: ingress, registration: none }))
      .toEqual({ personMcpScope: '', permissions: ['bash:deny', 'rpm_*:deny', 'edit:deny'], personMcpMissing: ['tools'] })
  })

  test('an unresolved speaker loses an ingress scope, and an unknown one stays unknown', () => {
    const unresolved = { registered: [], reconnect: [], missingCredential: [] }
    expect(speakerMcpTurn({ ingressScope: scope, permissions: ingress, registration: unresolved }))
      .toMatchObject({ personMcpScope: '', permissions: ['bash:deny', 'rpm_*:deny', 'edit:deny'] })
    expect(speakerMcpTurn({ permissions: ['bash:deny'], registration: unresolved }))
      .toEqual({ personMcpScope: undefined, permissions: ['bash:deny'], personMcpMissing: [] })
  })
})
