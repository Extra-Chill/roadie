// Issue #525: after a Roadie restart the identity cache and last-known map
// are empty, so a queued chat turn drained afterwards must look the speaker up
// again and register their person-scoped MCP servers, then name the scope only
// for servers that were actually registered.

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { AgentBackend } from '../agent-backend/types.js'
import { addFilter, resetHooks } from '../hooks.js'
import { clearIdentityCache, getKnownPerson } from '../identity.js'
import { personMcpScope, personMcpServerName, registerSpeakerMcpServers, speakerMcpTurn } from '../person-mcp.js'
import { getPersonMcpAccessToken } from '../credentials/person-mcp-store.js'
import { getPromptContext } from '../system-message.js'
import { MessageQueue } from './message-queue.js'
import * as threadState from './thread-runtime-state.js'
import type { QueuedMessage } from './thread-runtime-state.js'

vi.mock('../config.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../config.js')>(),
  getDataDir: () => '/data',
}))
vi.mock('../credentials/person-mcp-store.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../credentials/person-mcp-store.js')>(),
  getPersonMcpAccessToken: vi.fn(async () => 'gardner-token'),
}))

const threadId = 'person-mcp-restart-test'
const actor = { platform: 'discord', id: 'gardner' }
const servers = [{ name: 'extrachill', url: 'https://extrachill.com/mcp', credential: 'extrachill' }]
const personKey = 'wp:7'
const scope = personMcpScope(personKey)

beforeEach(() => {
  addFilter('person', () => ({
    allowed: true, personId: personKey, capabilities: new Set(['sessions'] as const), permissions: [], mcpServers: servers,
  }))
  vi.mocked(getPersonMcpAccessToken).mockResolvedValue('gardner-token')
})

afterEach(() => {
  threadState.removeThread(threadId)
  clearIdentityCache()
  resetHooks()
})

async function drainQueuedTurn(item: QueuedMessage, backend: AgentBackend) {
  threadState.ensureThread(threadId)
  threadState.setSessionId(threadId, 'session')
  threadState.enqueueItem(threadId, item)
  const turns: Array<{ context: string; permissions?: string[] }> = []
  let dispatched!: () => void
  const done = new Promise<void>((resolve) => { dispatched = resolve })
  // Mirrors ThreadSessionRuntime.dispatchPrompt: register, then build the
  // turn's permission rules and prompt context from what was registered.
  const dispatchPrompt = vi.fn(async (input: QueuedMessage) => {
    const registration = await registerSpeakerMcpServers(backend, 'discord', '/checkout', input)
    const turn = speakerMcpTurn({ ingressScope: input.personMcpScope, permissions: input.permissions, registration })
    turns.push({
      permissions: turn.permissions,
      context: getPromptContext({
        platform: 'discord', userId: input.userId, username: input.username,
        personMcpScope: turn.personMcpScope, personMcpMissing: turn.personMcpMissing,
      }),
    })
    dispatched()
    return true
  })
  const queue = new MessageQueue({
    threadId,
    chat: { sendMessage: async () => ({ id: 'indicator' }) } as never,
    isBusy: () => false,
    getEventBuffer: () => [],
    dispatchAction: async (action) => action(),
    markQueueDispatchBusy: vi.fn(),
    markQueueDispatchIdle: vi.fn(),
    dispatchPrompt,
  })
  await queue.tryDrainQueue()
  await done
  expect(dispatchPrompt).toHaveBeenCalledOnce()
  return turns[0]!
}

// A queued item as persisted before the restart, with the ingress person rules.
const queuedItem: QueuedMessage = {
  queueId: 'queued', prompt: 'save this to the wiki', userId: actor.id, username: 'gardner',
  personId: personKey, personMcpScope: scope, permissions: ['rpm_*:deny', `${scope}_*:allow`],
}

test('a queued turn drained after a restart registers the speaker\'s servers', async () => {
  // Simulated restart: nothing cached, nothing last known.
  clearIdentityCache()
  expect(getKnownPerson(actor)).toBeUndefined()
  const addRemote = vi.fn(async () => undefined)
  const backend = { mcp: { addRemote } } as unknown as AgentBackend

  const turn = await drainQueuedTurn(queuedItem, backend)

  expect(addRemote).toHaveBeenCalledWith(expect.objectContaining({
    directory: '/checkout',
    name: personMcpServerName({ personKey, name: 'extrachill' }),
    headers: { Authorization: 'Bearer gardner-token' },
    owner: personKey,
  }))
  expect(turn.context).toContain(`only mcp__${scope}_*`)
  expect(turn.permissions).toEqual(['rpm_*:deny', `${scope}_*:allow`])
})

test('a scope with no registered server is not advertised or allowed', async () => {
  vi.mocked(getPersonMcpAccessToken).mockResolvedValue(null)
  const addRemote = vi.fn(async () => undefined)
  const backend = { mcp: { addRemote } } as unknown as AgentBackend

  const turn = await drainQueuedTurn(queuedItem, backend)

  expect(addRemote).not.toHaveBeenCalled()
  expect(turn.context).not.toContain(`mcp__${scope}_*`)
  expect(turn.context).toContain('Use tools outside the person-scoped MCP namespace (mcp__rpm_*) this turn')
  expect(turn.context).toContain('run /connect and connect extrachill')
  expect(turn.permissions).toEqual(['rpm_*:deny'])
})
