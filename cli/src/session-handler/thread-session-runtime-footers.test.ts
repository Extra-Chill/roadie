import { expect, test, vi } from 'vitest'
import type { AgentPart } from '../agent-backend/events.js'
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
