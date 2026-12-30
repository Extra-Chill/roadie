import { expect, test, vi } from 'vitest'
import type { AgentEvent, AgentPart } from '../agent-backend/events.js'
import type { ChatThread } from '../chat-platform/types.js'
import { setThreadSession } from '../database.js'
import type { EventBufferEntry } from './event-stream-state.js'
import { ensureThread, removeThread, setSessionId } from './thread-runtime-state.js'
import { ThreadSessionRuntime } from './thread-session-runtime.js'

type RuntimeInternals = {
  sendNewSessionModelInfo(input: {
    createdNewSession: boolean
    model: { providerID: string; modelID: string }
  }): Promise<void>
  handleNaturalAssistantCompletion(input: { completedMessageId: string; completedAt: number }): Promise<void>
  handleAgentEvent(input: { agentEvent: AgentEvent }): Promise<void>
  persistSessionEventsToDatabase(): Promise<void>
  hydrateSessionEventsFromDatabase(input: { sessionId: string }): Promise<void>
}

test.each([
  { mode: 'disabled', capabilities: { rename: false, typing: false, footers: false } },
  { mode: 'default', capabilities: { rename: false, typing: false } },
])('delivers the reply with $mode status footers', async ({ mode, capabilities }) => {
  const threadId = `thread-footers-${mode}`
  const sessionId = `session-footers-${mode}`
  const part: AgentPart = { id: `part-${mode}`, sessionId, messageId: 'assistant', kind: 'text', text: 'pong' }
  const completedAt = 2000
  const eventBuffer: EventBufferEntry[] = [
    { timestamp: 1000, event: { type: 'message', message: { id: 'user', sessionId, role: 'user', createdAt: 1000 } } },
    {
      timestamp: completedAt,
      event: {
        type: 'message',
        message: {
          id: part.messageId,
          sessionId,
          parentId: 'user',
          role: 'assistant',
          createdAt: 1001,
          completedAt,
          finish: 'stop',
          model: { providerId: 'test-provider', modelId: 'test-model' },
        },
      },
    },
  ]
  const delivered: string[] = []
  const send = async (content: string) => {
    delivered.push(content)
    return { id: `message-${delivered.length}` }
  }
  const chat = {
    capabilities,
    sendMessage: send,
    sendPart: send,
    readMessageText: async () => 'pong',
    footerMentionUserId: async () => undefined,
  } satisfies Pick<ChatThread, 'capabilities' | 'sendMessage' | 'sendPart' | 'readMessageText' | 'footerMentionUserId'>
  const stopTyping = vi.fn()
  const runtime = Object.assign(Object.create(ThreadSessionRuntime.prototype) as RuntimeInternals, {
    threadId,
    thread: { id: threadId },
    chat,
    sdkDirectory: process.cwd(),
    eventBuffer,
    partBuffer: new Map([[part.messageId, new Map([[part.id, part]])]]),
    getVerbosity: async () => 'text_only',
    typing: { stopTyping },
    activity: { settle: async () => {} },
    messageQueue: { getQueueLength: () => 0 },
  })

  await setThreadSession(threadId, sessionId)
  ensureThread(threadId)
  setSessionId(threadId, sessionId)
  try {
    await runtime.sendNewSessionModelInfo({ createdNewSession: true, model: { providerID: 'test-provider', modelID: 'test-model' } })
    await runtime.handleNaturalAssistantCompletion({ completedMessageId: part.messageId, completedAt })

    expect(delivered).toEqual(mode === 'disabled' ? ['pong'] : [
      '-# *using test-provider/test-model*',
      'pong',
      expect.stringMatching(/^-# \*.+ ⋅ 1s ⋅ test-model\*$/),
    ])
    expect(stopTyping).toHaveBeenCalled()
  } finally {
    removeThread(threadId)
  }
})

test('posts progress and the final answer after a long turn outgrows its saved event history', async () => {
  const threadId = 'thread-long-turn'
  const sessionId = 'session-long-turn'
  const delivered: string[] = []
  const send = async (content: string) => {
    delivered.push(content)
    return { id: `long-turn-post-${delivered.length}` }
  }
  const settle = vi.fn()
  const add = vi.fn(async () => undefined)
  const tryDrainQueue = vi.fn()
  const makeRuntime = () => Object.assign(Object.create(ThreadSessionRuntime.prototype) as RuntimeInternals & Pick<ThreadSessionRuntime, 'isBusy'>, {
    threadId,
    thread: { id: threadId },
    chat: {
      capabilities: { rename: false, typing: false },
      sendMessage: send,
      sendPart: send,
      readMessageText: async () => '',
      footerMentionUserId: async () => undefined,
    },
    sdkDirectory: process.cwd(),
    eventBuffer: [],
    nextEventIndex: 0,
    partBuffer: new Map(),
    seenUserMessageIds: new Set(),
    pendingDeliveryMessageIds: [],
    getVerbosity: async () => 'collapsed',
    typing: { ensureTypingNow: vi.fn(), requestTypingRepulse: vi.fn(), stopTyping: vi.fn() },
    activity: { has: () => false, add, settle },
    interactiveUi: { tryShowPendingQuestion: vi.fn() },
    toolWatchdog: { markBusy: vi.fn(), stop: vi.fn(), toolStarted: vi.fn() },
    messageQueue: { getQueueLength: () => 0, tryDrainQueue },
    persistEventBufferDebounced: { trigger: vi.fn(), flush: vi.fn() },
  })

  await setThreadSession(threadId, sessionId)
  ensureThread(threadId)
  setSessionId(threadId, sessionId)
  try {
    const live = makeRuntime()
    const emitLive = (agentEvent: AgentEvent) => live.handleAgentEvent({ agentEvent })
    await emitLive({ type: 'status', sessionId, status: { state: 'busy' } })
    await emitLive({ type: 'message', message: { id: 'user', sessionId, role: 'user', createdAt: 1000 } })
    const assistant = { id: 'assistant', sessionId, role: 'assistant', parentId: 'user', createdAt: 1100 } as const
    await emitLive({ type: 'message', message: assistant })
    await live.persistSessionEventsToDatabase()
    // Retained but otherwise inert events cross the production cap without model calls or chat I/O.
    for (let i = 0; i < 1020; i++) {
      await emitLive({ type: 'part.removed', sessionId, messageId: `old-${i}`, partId: `part-${i}` })
    }
    await live.persistSessionEventsToDatabase()

    const resumed = makeRuntime()
    await resumed.hydrateSessionEventsFromDatabase({ sessionId })
    const emit = (agentEvent: AgentEvent) => resumed.handleAgentEvent({ agentEvent })
    await emit({ type: 'part', part: { id: 'long-turn-progress', sessionId, messageId: assistant.id, kind: 'text', text: 'Still working', endedAt: 1200 } })
    await emit({ type: 'part', part: { id: 'long-turn-tool', sessionId, messageId: assistant.id, kind: 'tool', callId: 'tool-call', tool: 'read', status: 'running', input: { path: 'README.md' } } })
    expect(delivered).toEqual([expect.stringContaining('Still working')])
    expect(settle).toHaveBeenCalled()
    expect(add).toHaveBeenCalled()
    expect(resumed.isBusy()).toBe(true)

    settle.mockClear()
    const next = { ...assistant, id: 'final', createdAt: 1500 }
    await emit({ type: 'message', message: next })
    await emit({ type: 'part', part: { id: 'long-turn-answer', sessionId, messageId: next.id, kind: 'text', text: 'Finished the work' } })
    await emit({ type: 'message', message: { ...next, finish: 'stop', completedAt: 3000 } })
    expect(delivered).toEqual([
      expect.stringContaining('Still working'),
      'Finished the work',
      expect.stringMatching(/^-# \*.+ ⋅ 2s\*$/),
    ])
    expect(settle).toHaveBeenCalled()
    await emit({ type: 'idle', sessionId })
    expect(resumed.isBusy()).toBe(false)
    expect(tryDrainQueue).toHaveBeenCalled()
  } finally {
    removeThread(threadId)
  }
})
