import { expect, test, vi } from 'vitest'
import type { AgentPart } from '../agent-backend/events.js'
import { ThreadSessionRuntime } from './thread-session-runtime.js'

const base = { sessionId: 'session', messageId: 'assistant' }
const reasoning: AgentPart = { ...base, id: 'thought', kind: 'reasoning', text: 'Not my question' }
const tool: AgentPart = { ...base, id: 'tool', kind: 'tool', tool: 'example', callId: 'call', status: 'pending', input: {} }

test.each([
  { text: '<roadie:skip/>', toolCalled: false, parts: [], judge: true, skips: true },
  { text: '<roadie:skip/>', toolCalled: true, parts: [], judge: true, skips: false },
  { text: '<roadie:skip/>', toolCalled: false, parts: [tool], judge: true, skips: false },
  { text: '<roadie:skip/>', toolCalled: false, parts: [], judge: false, skips: false },
  { text: '<roadie:skip/>\n', toolCalled: false, parts: [], judge: true, skips: false },
])('judge completion: $text (active=$judge, tool=$toolCalled, skip=$skips)', async ({ text, toolCalled, parts, judge, skips }) => {
  // Exercise the same progress and completion paths used by backend events.
  const runtime = Object.assign(Object.create(ThreadSessionRuntime.prototype), {
    judgedTurn: judge ? { toolCalled, settled: false } : undefined,
    getAssistantMessageIdsForCurrentTurn: () => ['assistant'],
    getCurrentTurnParts: (): AgentPart[] => [reasoning, ...parts, { ...base, id: 'text', kind: 'text', text, endedAt: 2 }],
    getBufferedParts: () => [reasoning],
    shouldSendPlannedPart: () => true,
    sendPartMessage: vi.fn(),
    unquoteFinalTextPart: vi.fn(),
    activity: { settle: vi.fn() },
    chat: { capabilities: { rename: false, typing: false }, setReplyAnchor: vi.fn() },
    maybeNotifyPromptCacheClear: vi.fn(),
    typing: { stopTyping: vi.fn() },
    resetPerRunState: vi.fn(),
    clearBufferedPartsForMessages: vi.fn(),
    eventBuffer: [{ timestamp: 1, event: { type: 'message', message: { id: 'user', role: 'user', sessionId: 'session', createdAt: 1 } } }],
    emitFooter: vi.fn(),
  })
  Object.defineProperty(runtime, 'state', { value: { sessionId: 'session', sentPartIds: new Set() } })

  await runtime.flushCurrentTurnParts({ mode: 'progress' })
  if (skips) expect(runtime.sendPartMessage).not.toHaveBeenCalled()
  await runtime.handleNaturalAssistantCompletion({ completedMessageId: 'assistant', completedAt: 2 })
  if (skips) expect(runtime.sendPartMessage).not.toHaveBeenCalled()
  else expect(runtime.sendPartMessage).toHaveBeenCalled()
  expect(runtime.emitFooter).toHaveBeenCalledTimes(skips ? 0 : 1)
  expect(runtime.activity.settle).toHaveBeenCalledTimes(skips ? 0 : 1)
})
