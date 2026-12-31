// Pure event-stream derivation functions for session lifecycle state.
// These functions derive lifecycle decisions from an event buffer array of
// Roadie agent events (../agent-backend/events.ts), independent of which
// agent backend produced them.
// Zero imports from thread-session-runtime.ts, store.ts, or state.ts.

import {
  agentEventSessionId,
  type AgentEvent,
  type AgentMessage,
  type AgentPart,
  type AgentUsage,
} from '../agent-backend/events.js'

/** Legacy buffer marker, retained only to read persisted event streams. */
export type QueueQuestionHandoffStartedEvent = {
  type: 'queue.question-handoff-started'
  sessionId: string
}

export type EventBufferEvent = AgentEvent | QueueQuestionHandoffStartedEvent

export type EventBufferEntry = {
  event: EventBufferEvent
  timestamp: number
  eventIndex?: number
}

export function getEventBufferSessionId(event: EventBufferEvent): string | undefined {
  if (event.type === 'queue.question-handoff-started') {
    return event.sessionId
  }
  return agentEventSessionId(event)
}

type AssistantMessage = AgentMessage & { role: 'assistant' }
type UserMessage = AgentMessage & { role: 'user' }

function isCompactionContinuePart(part: AgentPart): boolean {
  if (part.kind !== 'text') {
    return false
  }
  return part.synthetic === true && part.metadata?.compaction_continue === true
}

type UserPartEvidence = 'internal' | 'ignored' | 'input'

function getUserPartEvidence(part: AgentPart): UserPartEvidence | undefined {
  if ((part.kind === 'other' && part.type === 'compaction') || isCompactionContinuePart(part)) {
    return 'internal'
  }
  if (part.kind !== 'text') return 'input'
  if (part.synthetic === true) return undefined
  if (part.ignored === true) return 'ignored'
  return part.text?.trim() ? 'input' : undefined
}

function isInternalUserMessageId({
  events,
  sessionId,
  messageId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  messageId: string
  upToIndex?: number
}): boolean {
  const end = upToIndex ?? events.length - 1
  let hasUserTurnInput = false
  let hasIgnoredNotice = false
  for (let i = 0; i <= end; i++) {
    const event = events[i]?.event
    if (event?.type !== 'part') {
      continue
    }
    const part = event.part
    if (part.sessionId !== sessionId || part.messageId !== messageId) {
      continue
    }
    const evidence = getUserPartEvidence(part)
    if (evidence === 'internal') return true
    if (evidence === 'ignored') hasIgnoredNotice = true
    if (evidence === 'input') hasUserTurnInput = true
  }
  return hasIgnoredNotice && !hasUserTurnInput
}

function isUserFacingAssistantMessage(message: AgentMessage): boolean {
  return message.summary !== true
}

export type AssistantMessageKind = 'user-facing' | 'summary' | 'unknown'

export function getAssistantMessageKind({
  events,
  sessionId,
  messageId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  messageId: string
  upToIndex?: number
}): AssistantMessageKind {
  const end = upToIndex ?? events.length - 1
  for (let i = end; i >= 0; i--) {
    const event = events[i]?.event
    if (event?.type !== 'message') {
      continue
    }
    const info = event.message
    if (info.sessionId !== sessionId || info.role !== 'assistant' || info.id !== messageId) {
      continue
    }
    return info.summary === true ? 'summary' : 'user-facing'
  }
  return 'unknown'
}

// Delegation candidate: a child_session_started/finished event scoped to the
// main session. The backend translator (../agent-backend) emits these from its
// delegation tool calls, so derivation never inspects backend tool names.
function getChildSessionCandidateFromEvent({
  event,
  mainSessionId,
}: {
  event: EventBufferEvent
  mainSessionId: string
}): {
  assistantMessageId?: string
  childSessionId: string
  agent?: string
  description?: string
} | undefined {
  if (event.type !== 'child_session_started' && event.type !== 'child_session_finished') {
    return undefined
  }
  if (event.parentSessionId !== mainSessionId) {
    return undefined
  }
  return {
    childSessionId: event.childSessionId,
    ...(event.messageId && { assistantMessageId: event.messageId }),
    ...(event.agent && { agent: event.agent }),
    ...(event.description && { description: event.description }),
  }
}

export type DerivedSubagentSession = {
  childSessionId: string
  subagentType?: string
  description?: string
  timestamp: number
}

// Scans backward for most recent session-scoped lifecycle event.
// Returns true if the latest lifecycle event for sessionId is session.status busy.
// Without a lifecycle event, a pending or running delegation also counts as
// busy. That stops the local command queue from draining during delegation.
export function isSessionBusy({
  events,
  sessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  upToIndex?: number
}): boolean {
  const end = upToIndex ?? events.length - 1
  // Latest status per delegation call. Read from the delegation tool part
  // (part.subagent), not child_session_* events: a delegation queued behind
  // others is `pending` with no child session yet, and must still count.
  const latestDelegationStatusByCallId = new Map<string, string>()
  for (let i = end; i >= 0; i--) {
    const entry = events[i]
    if (!entry) {
      continue
    }
    const e = entry.event
    const eid = getEventBufferSessionId(e)
    if (eid !== sessionId) {
      continue
    }
    if (e.type === 'idle') {
      return false
    }
    if (e.type === 'status') {
      return e.status.state === 'busy' || e.status.state === 'compacting'
    }
    const delegation = getDelegationPartStatus(e)
    if (delegation && !latestDelegationStatusByCallId.has(delegation.callId)) {
      latestDelegationStatusByCallId.set(delegation.callId, delegation.status)
    }
  }
  return [...latestDelegationStatusByCallId.values()].some((status) => {
    return status === 'running' || status === 'pending'
  })
}

function getDelegationPartStatus(
  event: EventBufferEvent,
): { callId: string; status: string } | undefined {
  if (event.type !== 'part') {
    return undefined
  }
  const part = event.part
  if (part.kind !== 'tool' || !part.subagent) {
    return undefined
  }
  const callId = part.callId || part.id
  if (!callId) {
    return undefined
  }
  return { callId, status: part.status }
}

// Parent session reported to plugin actions (session_idle, session_error).
// A delegated child reports the main session that spawned it; the thread's own
// session reports the cross-thread parent it was started with
// (`roadie send --parent-session`). Anything else has no parent.
export function resolveActionParentSessionId({
  eventSessionId,
  mainSessionId,
  threadParentSessionId,
  isChildSession,
}: {
  eventSessionId: string | undefined
  mainSessionId: string | undefined
  threadParentSessionId: string | undefined
  isChildSession: (sessionId: string) => boolean
}): string | undefined {
  if (!eventSessionId || !mainSessionId) {
    return undefined
  }
  if (eventSessionId === mainSessionId) {
    return threadParentSessionId
  }
  return isChildSession(eventSessionId) ? mainSessionId : undefined
}

export type DerivedUnansweredQuestion = {
  id: string
  questions: Array<{
    question: string
    header: string
    options: Array<{
      label: string
      description: string
    }>
    multiple?: boolean
  }>
  tool?: {
    messageID: string
    callID: string
  }
}

// Pi emits question.asked when the tool starts, often before the
// preceding text part gets time.end. Discord must wait for that end event
// or the question UI posts first and the text dumps later.
export function isAssistantTextReadyForQuestion({
  events,
  sessionId,
  messageId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  messageId: string
  upToIndex?: number
}): boolean {
  const end = upToIndex ?? events.length - 1
  for (let i = end; i >= 0; i--) {
    const event = events[i]?.event
    if (!event || event.type !== 'part') {
      continue
    }
    const part = event.part
    if (part.sessionId !== sessionId) {
      continue
    }
    if (part.messageId !== messageId) {
      continue
    }
    if (part.kind !== 'text') {
      continue
    }
    return Boolean(part.endedAt)
  }
  return true
}

export function deriveLatestUnansweredQuestion({
  events,
  sessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  upToIndex?: number
}): DerivedUnansweredQuestion | undefined {
  const end = upToIndex ?? events.length - 1
  for (let i = end; i >= 0; i--) {
    const entry = events[i]
    if (!entry) {
      continue
    }
    const event = entry.event
    if (getEventBufferSessionId(event) !== sessionId) {
      continue
    }
    if (event.type === 'question.replied' || event.type === 'question.rejected') {
      return undefined
    }
    if (event.type === 'part') {
      const part = event.part
      if (
        part.kind === 'tool'
        && part.tool === 'question'
        && (part.status === 'error' || part.status === 'completed')
      ) {
        return undefined
      }
    }
    if (event.type === 'question.asked') {
      const messageId = event.request.toolCall?.messageId
      const latestUserMessage = getLatestUserMessage({
        events,
        sessionId,
        upToIndex: end,
      })
      if (
        messageId
        && latestUserMessage
        && !isAssistantMessageInLatestUserTurn({
          events,
          sessionId,
          messageId,
          upToIndex: end,
        })
      ) {
        return undefined
      }
      const { request } = event
      return {
        id: request.id,
        questions: request.questions,
        ...(request.toolCall && {
          tool: { messageID: request.toolCall.messageId, callID: request.toolCall.callId },
        }),
      }
    }
  }
  return undefined
}

export function derivePendingPermissionRequests({
  events,
  sessionId,
}: {
  events: EventBufferEntry[]
  sessionId: string
}): string[] {
  const permissions = new Set<string>()

  for (const entry of events) {
    const event = entry.event
    const eventSessionId = getEventBufferSessionId(event)
    if (eventSessionId !== sessionId) {
      continue
    }

    if (event.type === 'permission.asked') {
      permissions.add(event.request.id)
      continue
    }

    if (event.type === 'permission.replied') {
      permissions.delete(event.requestId)
    }
  }

  return [...permissions]
}

export function isAssistantMessageNaturalCompletion({
  message,
}: {
  message: AgentMessage
}): boolean {
  if (!isUserFacingAssistantMessage(message)) {
    return false
  }
  if (typeof message.completedAt !== 'number') {
    return false
  }
  if (message.error) {
    return false
  }
  // finish="tool-calls" means the model's last step was tool execution.
  // Mid-turn tool-call steps don't get footers — the footer comes from the
  // final text response (finish="stop") that follows. If the turn ends with
  // only tool-calls and no text follow-up, no footer is emitted. This is
  // acceptable since models almost always follow up with text after tools.
  return message.finish !== 'tool-calls'
}

export function hasAssistantMessageCompletedBefore({
  events,
  sessionId,
  messageId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  messageId: string
  upToIndex?: number
}): boolean {
  const end = upToIndex ?? events.length - 1
  for (let i = end; i >= 0; i--) {
    const entry = events[i]
    if (!entry) {
      continue
    }
    const event = entry.event
    if (event.type !== 'message') {
      continue
    }
    const info = event.message
    if (info.sessionId !== sessionId || info.role !== 'assistant' || info.id !== messageId) {
      continue
    }
    if (typeof info.completedAt === 'number') {
      return true
    }
  }
  return false
}

export function getLatestUserMessage({
  events,
  sessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  upToIndex?: number
}): UserMessage | undefined {
  const end = upToIndex ?? events.length - 1
  let latestUserMessage: UserMessage | undefined
  for (let i = end; i >= 0; i--) {
    const entry = events[i]
    if (!entry) {
      continue
    }
    const event = entry.event
    if (event.type !== 'message') {
      continue
    }
    const info = event.message
    if (info.sessionId !== sessionId || info.role !== 'user' || info.contextOnly) {
      continue
    }
    if (isInternalUserMessageId({
      events,
      sessionId,
      messageId: info.id,
      upToIndex: end,
    })) {
      continue
    }
    if (!latestUserMessage) {
      latestUserMessage = info as UserMessage
      continue
    }
    if (info.createdAt > latestUserMessage.createdAt) {
      latestUserMessage = info as UserMessage
    }
  }
  return latestUserMessage
}

export function getCurrentTurnStartTime({
  events,
  sessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  upToIndex?: number
}): number | undefined {
  const latestUserMessage = getLatestUserMessage({
    events,
    sessionId,
    upToIndex,
  })
  return latestUserMessage?.createdAt
}

// Token total helper — sum of input + output + reasoning + cache read + cache write
function getTokenTotal(usage: AgentUsage): number {
  return usage.input + usage.output + usage.reasoning + usage.cacheRead + usage.cacheWrite
}

export type TurnTokenUsage = {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
  cost: number
  model: string | undefined
  providerID: string | undefined
  assistantMessageCount: number
  userMessageId: string | undefined
}

function emptyTurnTokenUsage(): TurnTokenUsage {
  return {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    cost: 0,
    model: undefined,
    providerID: undefined,
    assistantMessageCount: 0,
    userMessageId: undefined,
  }
}

function addAssistantTokens({
  usage,
  message,
}: {
  usage: TurnTokenUsage
  message: AssistantMessage
}): void {
  if (message.usage) {
    usage.input += message.usage.input
    usage.output += message.usage.output
    usage.reasoning += message.usage.reasoning
    usage.cacheRead += message.usage.cacheRead
    usage.cacheWrite += message.usage.cacheWrite
    usage.total += message.usage.total ?? getTokenTotal(message.usage)
  }
  usage.cost += message.cost ?? 0
  usage.model = message.model?.modelId
  usage.providerID = message.model?.providerId
}

function sumAssistantMessages({
  messages,
  userMessageId,
}: {
  messages: Map<string, AssistantMessage>
  userMessageId?: string
}): TurnTokenUsage {
  if (messages.size === 0) {
    return {
      ...emptyTurnTokenUsage(),
      userMessageId,
    }
  }
  const usage = emptyTurnTokenUsage()
  usage.userMessageId = userMessageId
  usage.assistantMessageCount = messages.size
  for (const message of messages.values()) {
    addAssistantTokens({ usage, message })
  }
  return usage
}

function collectAssistantMessages({
  events,
  sessionId,
  upToIndex,
  parentIds,
}: {
  events: EventBufferEntry[]
  sessionId: string
  upToIndex: number
  parentIds?: ReadonlySet<string>
}): Map<string, AssistantMessage> {
  const latestByMessageId = new Map<string, AssistantMessage>()
  for (let i = 0; i <= upToIndex; i++) {
    const event = events[i]?.event
    if (event?.type !== 'message') {
      continue
    }
    const info = event.message
    if (info.sessionId !== sessionId || info.role !== 'assistant') {
      continue
    }
    if (parentIds && (!info.parentId || !parentIds.has(info.parentId))) {
      continue
    }
    latestByMessageId.set(info.id, info as AssistantMessage)
  }
  return latestByMessageId
}

function getSessionInfoTokenUsage({
  events,
  sessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  upToIndex: number
}): TurnTokenUsage | undefined {
  for (let i = upToIndex; i >= 0; i--) {
    const event = events[i]?.event
    if (event?.type !== 'session.updated' && event?.type !== 'session.created') {
      continue
    }
    const info = event.session
    if (info.id !== sessionId) {
      continue
    }
    if (!info.usage) {
      continue
    }
    const usage = emptyTurnTokenUsage()
    usage.input = info.usage.input
    usage.output = info.usage.output
    usage.reasoning = info.usage.reasoning
    usage.cacheRead = info.usage.cacheRead
    usage.cacheWrite = info.usage.cacheWrite
    usage.total = getTokenTotal(info.usage)
    usage.cost = info.cost ?? 0
    usage.model = info.model?.modelId
    usage.providerID = info.model?.providerId
    return usage.total > 0 || usage.cost > 0 ? usage : undefined
  }
  return undefined
}

// Latest billed token snapshot for the current user turn.
// Sums the last message.updated tokens per assistant message id so streaming
// updates are not double-counted. Scoped to sessionId so subagent idles
// report their own usage. Child task sessions often have no user message in
// the buffer; fall back to all assistant messages, then Session.tokens on
// session.updated (per-session usage snapshots).
export function getLatestTurnTokenUsage({
  events,
  sessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  upToIndex?: number
}): TurnTokenUsage {
  const end = upToIndex ?? events.length - 1
  const latestUserMessage = getLatestUserMessage({
    events,
    sessionId,
    upToIndex,
  })
  if (latestUserMessage) {
    return sumAssistantMessages({
      messages: collectAssistantMessages({
        events,
        sessionId,
        upToIndex: end,
        parentIds: getLatestUserTurnParentIds({ events, sessionId, userMessageId: latestUserMessage.id, end: end + 1 }),
      }),
      userMessageId: latestUserMessage.id,
    })
  }

  const sessionAssistants = sumAssistantMessages({
    messages: collectAssistantMessages({
      events,
      sessionId,
      upToIndex: end,
    }),
  })
  if (sessionAssistants.total > 0 || sessionAssistants.assistantMessageCount > 0) {
    return sessionAssistants
  }

  return getSessionInfoTokenUsage({
    events,
    sessionId,
    upToIndex: end,
  }) ?? emptyTurnTokenUsage()
}

function findFirstUserMessageIndex({
  events,
  userMessageId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  userMessageId: string
  upToIndex: number
}): number | undefined {
  for (let i = 0; i <= upToIndex; i++) {
    const event = events[i]?.event
    if (event?.type !== 'message') {
      continue
    }
    if (event.message.id === userMessageId) {
      return i
    }
  }
  return undefined
}

function findPreviousIdleIndexInTurn({
  events,
  sessionId,
  firstUserMessageIndex,
  beforeIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  firstUserMessageIndex: number
  beforeIndex: number
}): number | undefined {
  for (let i = beforeIndex - 1; i > firstUserMessageIndex; i--) {
    const event = events[i]?.event
    if (event?.type === 'idle' && event.sessionId === sessionId) {
      return i
    }
  }
  return undefined
}

function subtractTokenUsage({
  current,
  previous,
}: {
  current: TurnTokenUsage
  previous: TurnTokenUsage
}): TurnTokenUsage {
  return {
    input: current.input - previous.input,
    output: current.output - previous.output,
    reasoning: current.reasoning - previous.reasoning,
    cacheRead: current.cacheRead - previous.cacheRead,
    cacheWrite: current.cacheWrite - previous.cacheWrite,
    total: current.total - previous.total,
    cost: current.cost - previous.cost,
    model: current.model,
    providerID: current.providerID,
    assistantMessageCount: current.assistantMessageCount,
    userMessageId: current.userMessageId,
  }
}

function findFirstSessionEventIndex({
  events,
  sessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  upToIndex: number
}): number {
  for (let i = 0; i <= upToIndex; i++) {
    const event = events[i]?.event
    if (!event) {
      continue
    }
    if (getEventBufferSessionId(event) === sessionId) {
      return i
    }
  }
  return 0
}

// Tokens billed since the previous session.idle in this user turn.
// A previous idle can serve as a baseline while it is in the saved history.
// Child task sessions may have no user message.updated; scope from the first
// event for that sessionId instead so their tokens still emit.
export function getIdleTokenUsageDelta({
  events,
  sessionId,
  idleEventIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  idleEventIndex: number
}): TurnTokenUsage | undefined {
  const current = getLatestTurnTokenUsage({
    events,
    sessionId,
    upToIndex: idleEventIndex,
  })
  if (current.total <= 0) {
    return undefined
  }
  const firstUserMessageIndex = current.userMessageId
    ? findFirstUserMessageIndex({
      events,
      userMessageId: current.userMessageId,
      upToIndex: idleEventIndex,
    })
    : findFirstSessionEventIndex({
      events,
      sessionId,
      upToIndex: idleEventIndex,
    })
  if (firstUserMessageIndex === undefined) {
    return current
  }
  const previousIdleIndex = findPreviousIdleIndexInTurn({
    events,
    sessionId,
    firstUserMessageIndex,
    beforeIndex: idleEventIndex,
  })
  if (previousIdleIndex === undefined) {
    return current
  }
  const previous = getLatestTurnTokenUsage({
    events,
    sessionId,
    upToIndex: previousIdleIndex,
  })
  const delta = subtractTokenUsage({ current, previous })
  if (delta.total <= 0) {
    return undefined
  }
  return delta
}

const MIN_PROMPT_CACHE_READ_TO_TRACK = 1024
const PROMPT_CACHE_DROP_RATIO = 0.5

export type PromptCacheClear = {
  // Tokens that should have been read from cache: the smaller of the previous cached prefix and the current prompt.
  expectedCacheRead: number
  currentCacheRead: number
  previousMessageId: string
  currentMessageId: string
  minutesSincePreviousMessage: number
  toolRuntimeMinutes?: number
}

function hasPruneBetween({
  events,
  sessionId,
  fromIndex,
  toIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  fromIndex: number
  toIndex: number
}): boolean {
  for (let i = fromIndex + 1; i <= toIndex; i++) {
    const event = events[i]?.event
    if (event?.type !== 'part') {
      continue
    }
    const part = event.part
    if (part.sessionId !== sessionId || part.kind !== 'tool') {
      continue
    }
    if (part.status !== 'completed') {
      continue
    }
    if (typeof part.compactedAt === 'number') {
      return true
    }
  }
  return false
}

function getCompletedAssistantAt({
  events,
  sessionId,
  messageId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  messageId: string
  upToIndex: number
}): AssistantMessage | undefined {
  for (let i = upToIndex; i >= 0; i--) {
    const event = events[i]?.event
    if (event?.type !== 'message') {
      continue
    }
    const info = event.message
    if (info.sessionId !== sessionId || info.role !== 'assistant' || info.id !== messageId) {
      continue
    }
    if (typeof info.completedAt !== 'number') {
      return undefined
    }
    return info as AssistantMessage
  }
  return undefined
}

function isComparableCacheAssistant(message: AssistantMessage): boolean {
  if (!isUserFacingAssistantMessage(message)) {
    return false
  }
  if (message.error) {
    return false
  }
  if (!message.usage || !message.model?.modelId || !message.model.providerId) {
    return false
  }
  return true
}

// Same-model cache drop vs the previous completed assistant. Aborted/errored replies are skipped,
// compaction summaries and pruned tool output block the pair since they rewrite the prompt.
export function getPromptCacheClear({
  events,
  sessionId,
  currentMessageId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  currentMessageId: string
  upToIndex?: number
}): PromptCacheClear | undefined {
  const end = upToIndex ?? events.length - 1
  const current = getCompletedAssistantAt({
    events,
    sessionId,
    messageId: currentMessageId,
    upToIndex: end,
  })
  if (!current || !isComparableCacheAssistant(current) || !current.usage) {
    return undefined
  }
  const currentUsage = current.usage

  const seen = new Set<string>([currentMessageId])
  for (let i = end; i >= 0; i--) {
    const event = events[i]?.event
    if (event?.type !== 'message') {
      continue
    }
    const info = event.message
    if (info.sessionId !== sessionId || info.role !== 'assistant') {
      continue
    }
    if (seen.has(info.id) || info.parentId === current.parentId) {
      continue
    }
    if (typeof info.completedAt !== 'number') {
      continue
    }
    seen.add(info.id)
    if (!isUserFacingAssistantMessage(info as AssistantMessage)) {
      return undefined
    }
    if (!isComparableCacheAssistant(info as AssistantMessage) || !info.usage) {
      continue
    }
    if (info.model?.modelId !== current.model?.modelId || info.model?.providerId !== current.model?.providerId) {
      return undefined
    }
    if (hasPruneBetween({
      events,
      sessionId,
      fromIndex: i,
      toIndex: end,
    })) {
      return undefined
    }
    // Anthropic reports a fresh cache as write only, so read alone misses the turn after a miss.
    const previousCached = info.usage.cacheRead + info.usage.cacheWrite
    const currentPrompt = currentUsage.input + currentUsage.cacheRead + currentUsage.cacheWrite
    // A reverted (shorter) prompt can only reuse its own length from cache.
    const expectedCacheRead = Math.min(previousCached, currentPrompt)
    if (expectedCacheRead < MIN_PROMPT_CACHE_READ_TO_TRACK) {
      return undefined
    }
    if (currentUsage.cacheRead > expectedCacheRead * PROMPT_CACHE_DROP_RATIO) {
      return undefined
    }
    let toolRuntimeMs = 0
    for (let index = 0; index <= end; index++) {
      const event = events[index]?.event
      if (event?.type !== 'part') continue
      const part = event.part
      if (part.sessionId === sessionId && part.messageId === info.id && part.kind === 'tool'
        && typeof part.startedAt === 'number' && typeof part.endedAt === 'number') {
        toolRuntimeMs += Math.max(0, part.endedAt - part.startedAt)
      }
    }
    const minutesSincePreviousMessage = Math.max(0, Math.round((current.createdAt - info.createdAt) / 60_000))
    return {
      expectedCacheRead,
      currentCacheRead: currentUsage.cacheRead,
      previousMessageId: info.id,
      currentMessageId: current.id,
      minutesSincePreviousMessage,
      ...(minutesSincePreviousMessage > 5 && toolRuntimeMs > 0
        ? { toolRuntimeMinutes: Math.max(1, Math.round(toolRuntimeMs / 60_000)) }
        : {}),
    }
  }
  return undefined
}

export function formatCompactTokenCount(count: number): string {
  if (count >= 1000) {
    const thousands = count / 1000
    const rounded = thousands >= 10 ? thousands.toFixed(0) : thousands.toFixed(1)
    return `${rounded.replace(/\.0$/, '')}k`
  }
  return String(count)
}

export function formatPromptCacheClearMessage(
  clear: PromptCacheClear,
  systemDiff?: { additions: number; deletions: number },
): string {
  const gap = clear.minutesSincePreviousMessage > 5
    ? `${clear.minutesSincePreviousMessage} mins since last request${clear.toolRuntimeMinutes ? `, tool ran ${clear.toolRuntimeMinutes} mins` : ''}`
    : `${clear.minutesSincePreviousMessage} mins passed`
  const tokens = `prompt cache missed (${formatCompactTokenCount(clear.expectedCacheRead)} → ${formatCompactTokenCount(clear.currentCacheRead)}) (${gap})`
  if (!systemDiff || (systemDiff.additions === 0 && systemDiff.deletions === 0)) {
    return tokens
  }
  return `${tokens}, system +${systemDiff.additions} -${systemDiff.deletions}`
}

// Scans backward for most recent message.updated with role=assistant for sessionId.
// Extracts model, providerID, agent, tokensUsed.
export function getLatestRunInfo({
  events,
  sessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  upToIndex?: number
}): {
  model: string | undefined
  providerID: string | undefined
  agent: string | undefined
  tokensUsed: number
} {
  const result = {
    model: undefined as string | undefined,
    providerID: undefined as string | undefined,
    agent: undefined as string | undefined,
    tokensUsed: 0,
  }
  const end = upToIndex ?? events.length - 1
  for (let i = end; i >= 0; i--) {
    const entry = events[i]
    if (!entry) {
      continue
    }
    const e = entry.event
    if (e.type !== 'message') {
      continue
    }
    const msg = e.message
    if (msg.sessionId !== sessionId || msg.role !== 'assistant') {
      continue
    }
    if (!isUserFacingAssistantMessage(msg as AssistantMessage)) {
      continue
    }
    return {
      model: msg.model?.modelId,
      providerID: msg.model?.providerId,
      agent: msg.agent,
      tokensUsed: msg.usage
        ? getTokenTotal(msg.usage)
        : 0,
    }
  }
  return result
}

function getLatestUserTurnParentIds({
  events,
  sessionId,
  userMessageId,
  end,
}: {
  events: EventBufferEntry[]
  sessionId: string
  userMessageId: string
  end: number
}): Set<string> {
  const firstUserMessageIndexes = new Map<string, number>()
  for (let i = 0; i < end; i++) {
    const event = events[i]?.event
    if (event?.type !== 'message') {
      continue
    }
    const message = event.message
    if (
      message.sessionId === sessionId
      && message.role === 'user'
      && !firstUserMessageIndexes.has(message.id)
    ) {
      firstUserMessageIndexes.set(message.id, i)
    }
  }

  const latestUserMessageIndex = firstUserMessageIndexes.get(userMessageId)
  const turnParentMessageIds = new Set([userMessageId])
  if (latestUserMessageIndex !== undefined) {
    for (const [messageId, messageIndex] of firstUserMessageIndexes) {
      if (messageIndex < latestUserMessageIndex) {
        continue
      }
      if (isInternalUserMessageId({
        events,
        sessionId,
        messageId,
        upToIndex: end - 1,
      })) {
        turnParentMessageIds.add(messageId)
      }
    }
  }
  return turnParentMessageIds
}

export function getAssistantMessageIdsForLatestUserTurn({
  events,
  sessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  upToIndex?: number
}): Set<string> {
  const latestUserMessage = getLatestUserMessage({ events, sessionId, upToIndex })
  if (!latestUserMessage) return new Set<string>()
  const end = upToIndex === undefined ? events.length : upToIndex + 1
  const turnParentMessageIds = getLatestUserTurnParentIds({ events, sessionId, userMessageId: latestUserMessage.id, end })
  const assistantMessageIds = new Set<string>()
  for (let i = 0; i < end; i++) {
    const entry = events[i]
    if (!entry) {
      continue
    }
    const e = entry.event
    if (e.type !== 'message') {
      continue
    }
    const msg = e.message
    if (msg.sessionId !== sessionId || msg.role !== 'assistant') {
      continue
    }
    if (!isUserFacingAssistantMessage(msg as AssistantMessage)) {
      continue
    }
    if (msg.parentId && turnParentMessageIds.has(msg.parentId)) {
      assistantMessageIds.add(msg.id)
    }
  }
  return assistantMessageIds
}

export function didLatestUserTurnUseSleepTool({
  events,
  sessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  upToIndex?: number
}): boolean {
  const assistantMessageIds = getAssistantMessageIdsForLatestUserTurn({
    events,
    sessionId,
    upToIndex,
  })
  const end = upToIndex ?? events.length - 1
  for (let i = end; i >= 0; i--) {
    const event = events[i]?.event
    if (event?.type !== 'part') continue
    const part = event.part
    if (part.sessionId !== sessionId || part.kind !== 'tool') continue
    if (part.tool === 'roadie_sleep' && assistantMessageIds.has(part.messageId)) {
      return true
    }
  }
  return false
}

export function getLatestAssistantMessageIdForLatestUserTurn({
  events,
  sessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  upToIndex?: number
}): string | undefined {
  const assistantMessageIds = getAssistantMessageIdsForLatestUserTurn({
    events,
    sessionId,
    upToIndex,
  })
  if (assistantMessageIds.size === 0) {
    return undefined
  }
  const end = upToIndex ?? events.length - 1
  let latestAssistantMessage: AgentMessage | undefined
  for (let i = end; i >= 0; i--) {
    const entry = events[i]
    if (!entry) {
      continue
    }
    const event = entry.event
    if (event.type !== 'message') {
      continue
    }
    const info = event.message
    if (info.sessionId !== sessionId || info.role !== 'assistant') {
      continue
    }
    if (!isUserFacingAssistantMessage(info as AssistantMessage)) {
      continue
    }
    if (!assistantMessageIds.has(info.id)) {
      continue
    }
    if (!latestAssistantMessage) {
      latestAssistantMessage = info
      continue
    }
    if (info.createdAt > latestAssistantMessage.createdAt) {
      latestAssistantMessage = info
    }
  }
  return latestAssistantMessage?.id
}

function hasRenderablePartSummary(message: AgentMessage): boolean {
  if (!Array.isArray(message.partsSummary)) {
    return false
  }
  return message.partsSummary.some((part) => {
    return part.type === 'text' || part.type === 'tool'
  })
}

function hasAssistantPartEvidence({
  events,
  sessionId,
  messageId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  messageId: string
  upToIndex?: number
}): boolean {
  const end = upToIndex ?? events.length - 1
  for (let i = end; i >= 0; i--) {
    const entry = events[i]
    if (!entry) {
      continue
    }
    const event = entry.event
    if (event.type === 'message') {
      const info = event.message
      if (info.sessionId !== sessionId || info.role !== 'assistant' || info.id !== messageId) {
        continue
      }
      if (hasRenderablePartSummary(info)) {
        return true
      }
      continue
    }
    if (event.type !== 'part') {
      continue
    }
    const { part } = event
    if (part.messageId !== messageId) {
      continue
    }
    if (part.kind === 'text' || part.kind === 'tool') {
      return true
    }
  }
  return false
}

function hasAssistantStepFinished({
  events,
  messageId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  messageId: string
  upToIndex?: number
}): boolean {
  const end = upToIndex ?? events.length - 1
  for (let i = end; i >= 0; i--) {
    const entry = events[i]
    if (!entry || entry.event.type !== 'part') {
      continue
    }
    const { part } = entry.event
    if (part.messageId !== messageId) {
      continue
    }
    if (part.kind === 'step-finish') {
      return true
    }
  }
  return false
}

export function doesLatestUserTurnHaveNaturalCompletion({
  events,
  sessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  upToIndex?: number
}): boolean {
  const latestAssistantMessageId = getLatestAssistantMessageIdForLatestUserTurn({
    events,
    sessionId,
    upToIndex,
  })
  if (!latestAssistantMessageId) {
    return false
  }

  const end = upToIndex ?? events.length - 1
  let latestAssistantMessage: AssistantMessage | undefined
  for (let i = end; i >= 0; i--) {
    const entry = events[i]
    if (!entry) {
      continue
    }
    const event = entry.event
    if (event.type !== 'message') {
      continue
    }
    const info = event.message
    if (info.sessionId !== sessionId || info.role !== 'assistant') {
      continue
    }
    if (info.id !== latestAssistantMessageId) {
      continue
    }
    latestAssistantMessage = info as AssistantMessage
    if (isAssistantMessageNaturalCompletion({ message: latestAssistantMessage })) {
      return true
    }
    break
  }

  if (!latestAssistantMessage) {
    return false
  }
  if (latestAssistantMessage.error) {
    return false
  }
  if (latestAssistantMessage.finish === 'tool-calls') {
    return false
  }
  return hasAssistantStepFinished({
    events,
    messageId: latestAssistantMessageId,
    upToIndex,
  }) && hasAssistantPartEvidence({
    events,
    sessionId,
    messageId: latestAssistantMessageId,
    upToIndex,
  })
}

export function isAssistantMessageInLatestUserTurn({
  events,
  sessionId,
  messageId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  messageId: string
  upToIndex?: number
}): boolean {
  const assistantMessageIds = getAssistantMessageIdsForLatestUserTurn({
    events,
    sessionId,
    upToIndex,
  })
  return assistantMessageIds.has(messageId)
}

export function isSummaryAssistantMessage({
  events,
  sessionId,
  messageId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  sessionId: string
  messageId: string
  upToIndex?: number
}): boolean {
  return getAssistantMessageKind({
    events,
    sessionId,
    messageId,
    upToIndex,
  }) === 'summary'
}

// Returns a stable 1-based subtask index for candidateSessionId.
// Indexing scope is the parent assistant message that spawned the delegation,
// so numbering restarts at 1 for each assistant message.
export function getDerivedSubtaskIndex({
  events,
  mainSessionId,
  candidateSessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  mainSessionId: string
  candidateSessionId: string
  upToIndex?: number
}): number | undefined {
  const end = upToIndex ?? events.length - 1
  let parentAssistantMessageId: string | undefined

  for (let i = end; i >= 0; i--) {
    const entry = events[i]
    if (!entry) {
      continue
    }
    const candidate = getChildSessionCandidateFromEvent({
      event: entry.event,
      mainSessionId,
    })
    if (!candidate || candidate.childSessionId !== candidateSessionId) {
      continue
    }
    parentAssistantMessageId = candidate.assistantMessageId
    break
  }

  if (!parentAssistantMessageId) {
    return undefined
  }

  const indexByChildSessionId = new Map<string, number>()
  for (let i = 0; i <= end; i++) {
    const entry = events[i]
    if (!entry) {
      continue
    }
    const candidate = getChildSessionCandidateFromEvent({
      event: entry.event,
      mainSessionId,
    })
    if (!candidate || candidate.assistantMessageId !== parentAssistantMessageId) {
      continue
    }
    if (!indexByChildSessionId.has(candidate.childSessionId)) {
      indexByChildSessionId.set(
        candidate.childSessionId,
        indexByChildSessionId.size + 1,
      )
    }
  }

  return indexByChildSessionId.get(candidateSessionId)
}

// Returns the delegated agent (e.g. "explore", "general") for a given child
// session. Used to build labels like "explore-1" instead of generic "task-1".
export function getDerivedSubtaskAgentType({
  events,
  mainSessionId,
  candidateSessionId,
}: {
  events: EventBufferEntry[]
  mainSessionId: string
  candidateSessionId: string
}): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const entry = events[i]
    if (!entry) {
      continue
    }
    const candidate = getChildSessionCandidateFromEvent({
      event: entry.event,
      mainSessionId,
    })
    if (!candidate || candidate.childSessionId !== candidateSessionId || !candidate.agent) {
      continue
    }
    return candidate.agent
  }
  return undefined
}

export function getDerivedSubtaskLabel({
  events,
  mainSessionId,
  candidateSessionId,
}: {
  events: EventBufferEntry[]
  mainSessionId: string
  candidateSessionId: string
}): string | undefined {
  const index = getDerivedSubtaskIndex({ events, mainSessionId, candidateSessionId })
  if (!index) return undefined
  const agent = getDerivedSubtaskAgentType({ events, mainSessionId, candidateSessionId })
  return `${agent || 'task'}-${index}`
}

export function getDerivedSubagentSessions({
  events,
  mainSessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  mainSessionId: string
  upToIndex?: number
}): DerivedSubagentSession[] {
  const end = upToIndex ?? events.length - 1
  const seenChildSessionIds = new Set<string>()
  const sessions: DerivedSubagentSession[] = []

  for (let i = end; i >= 0; i--) {
    const entry = events[i]
    if (!entry) {
      continue
    }
    const candidate = getChildSessionCandidateFromEvent({
      event: entry.event,
      mainSessionId,
    })
    if (!candidate || seenChildSessionIds.has(candidate.childSessionId)) {
      continue
    }

    seenChildSessionIds.add(candidate.childSessionId)
    sessions.push({
      childSessionId: candidate.childSessionId,
      subagentType: candidate.agent,
      description: candidate.description,
      timestamp: entry.timestamp,
    })
  }

  return sessions
}

function getParentIdFromSessionEvent(event: EventBufferEvent): {
  sessionId: string
  parentID: string
} | undefined {
  if (event.type !== 'session.created' && event.type !== 'session.updated') {
    return undefined
  }
  const parentID = event.session.parentId
  if (typeof parentID !== 'string' || parentID.length === 0) {
    return undefined
  }
  return {
    sessionId: event.session.id,
    parentID,
  }
}

// Global SSE is broadcast to every thread. Buffer only this thread's session
// plus its task/subagent children. /fork clones history onto a new
// sessionId; those events must not evict the parent's latest-turn buffer.
export function shouldBufferSessionEvent({
  event,
  mainSessionId,
  isKnownChildSession,
}: {
  event: EventBufferEvent
  mainSessionId?: string
  isKnownChildSession: (sessionId: string) => boolean
}): boolean {
  if (event.type === 'session.diff' || event.type === 'part.delta') {
    return false
  }
  if (event.type === 'notice') {
    return true
  }

  const eventSessionId = getEventBufferSessionId(event)
  if (!eventSessionId) {
    return true
  }
  // A new fork thread registers the SSE listener before ensureSession.
  // Until the child session id is bound, drop every scoped event so the
  // parent clone flood cannot fill this buffer first.
  if (!mainSessionId) {
    return false
  }
  if (eventSessionId === mainSessionId) {
    return true
  }
  if (isKnownChildSession(eventSessionId)) {
    return true
  }

  const parented = getParentIdFromSessionEvent(event)
  if (!parented) {
    return false
  }
  return parented.parentID === mainSessionId || isKnownChildSession(parented.parentID)
}

// Child task sessions can emit thousands of parts. Handle them live for chat
// display without letting them crowd out the main session's recent history.
// Keep child session/message lifecycle for token tracking and subtask identity.
export function shouldRetainSessionEvent({
  event,
  mainSessionId,
  isKnownChildSession,
}: {
  event: EventBufferEvent
  mainSessionId?: string
  isKnownChildSession: (sessionId: string) => boolean
}): boolean {
  if (!shouldBufferSessionEvent({ event, mainSessionId, isKnownChildSession })) {
    return false
  }
  const eventSessionId = getEventBufferSessionId(event)
  if (!eventSessionId || eventSessionId === mainSessionId) {
    return true
  }
  return event.type !== 'part'
}

// Keep the turn anchor and latest lifecycle event outside the recent-history budget.
export function trimEventBuffer({
  events,
  mainSessionId,
  max,
  isKnownChildSession,
}: {
  events: EventBufferEntry[]
  mainSessionId?: string
  max: number
  isKnownChildSession: (sessionId: string) => boolean
}): EventBufferEntry[] {
  const retained = events.filter((entry) => {
    return shouldRetainSessionEvent({
      event: entry.event,
      mainSessionId,
      isKnownChildSession,
    })
  })
  if (retained.length <= max) {
    return retained
  }
  const anchors = mainSessionId ? getTurnAnchors(retained, mainSessionId) : undefined
  const assistant = max > 1 ? anchors?.assistant : undefined
  const trimmed: EventBufferEntry[] = []
  let remaining = assistant === undefined ? max : max - 1
  for (let i = retained.length - 1; i >= 0; i--) {
    if (anchors?.pinned.has(i) || i === assistant) {
      trimmed.push(retained[i]!)
    } else if (remaining > 0) {
      trimmed.push(retained[i]!)
      remaining--
    }
  }
  return trimmed.reverse()
}

// Keep one witness per kind of evidence, not every update to those parts.
// Index evidence once so a turn with many internal messages is still linear.
function getTurnAnchors(events: EventBufferEntry[], sessionId: string): { pinned: Set<number>; assistant?: number } {
  type UserAnchor = {
    first: number
    latest: number
    createdAt: number
    evidence: Partial<Record<UserPartEvidence, number>>
  }
  const users = new Map<string, UserAnchor>()
  const pinned = new Set<number>()
  let lifecycle: number | undefined
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!.event
    if ((event.type === 'idle' || event.type === 'status') && event.sessionId === sessionId) {
      lifecycle = i
    } else if (event.type === 'message' && event.message.sessionId === sessionId && event.message.role === 'user') {
      const { id, createdAt } = event.message
      const user = users.get(id)
      if (!user) users.set(id, { first: i, latest: i, createdAt, evidence: {} })
      else if (createdAt >= user.createdAt) {
        user.latest = i
        user.createdAt = createdAt
      }
    }
  }
  if (lifecycle !== undefined) pinned.add(lifecycle)
  if (users.size === 0) return { pinned }

  for (let i = 0; i < events.length; i++) {
    const event = events[i]!.event
    if (event.type !== 'part' || event.part.sessionId !== sessionId) continue
    const user = users.get(event.part.messageId)
    if (!user) continue
    const kind = getUserPartEvidence(event.part)
    if (kind) user.evidence[kind] ??= i
  }

  const isInternal = ({ evidence }: UserAnchor) =>
    evidence.internal !== undefined || (evidence.ignored !== undefined && evidence.input === undefined)
  const isNewer = (user: UserAnchor, other: UserAnchor | undefined) =>
    !other || user.createdAt > other.createdAt || (user.createdAt === other.createdAt && user.latest > other.latest)
  let anchor: UserAnchor | undefined
  let previous: UserAnchor | undefined
  for (const user of users.values()) {
    if (isInternal(user)) continue
    if (isNewer(user, anchor)) {
      previous = anchor
      anchor = user
    } else if (isNewer(user, previous)) {
      previous = user
    }
  }
  // The backend can emit a user message before emitting its internal marker.
  // Until the new prompt has input evidence, don't lose the preceding anchor.
  const fallback = anchor?.evidence.input === undefined ? previous : undefined
  const start = (fallback ?? anchor)?.first ?? -1
  const turnParents = new Set<string>()
  for (const [id, user] of users) {
    if (user === anchor || (anchor && user.first > anchor.first && isInternal(user))) turnParents.add(id)
    if (user !== anchor && user !== fallback && !(user.first > start && isInternal(user))) continue
    pinned.add(user.first)
    pinned.add(user.latest)
    const evidence = user.evidence.internal ?? user.evidence.input ?? user.evidence.ignored
    if (evidence !== undefined) pinned.add(evidence)
  }
  // A single reply can itself emit more parts than fit in the buffer. Reserve
  // one ordinary slot for its message so later parts can still be attributed.
  if (turnParents.size > 0) {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!.event
      if (event.type !== 'message') continue
      const msg = event.message
      if (msg.sessionId === sessionId && msg.role === 'assistant' && isUserFacingAssistantMessage(msg)
        && msg.parentId && turnParents.has(msg.parentId)) return { pinned, assistant: i }
    }
  }
  return { pinned }
}

// Child sessions of the main thread: child_session_started/finished events
// from the backend's delegation tool calls, plus session.created/updated
// parentID (available before the delegation tool reports the child id).
export function getDerivedChildSessionIds({
  events,
  mainSessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  mainSessionId: string
  upToIndex?: number
}): Set<string> {
  const end = upToIndex ?? events.length - 1
  const ids = new Set<string>()
  for (const session of getDerivedSubagentSessions({
    events,
    mainSessionId,
    upToIndex,
  })) {
    ids.add(session.childSessionId)
  }

  let grew = true
  while (grew) {
    grew = false
    for (let i = 0; i <= end; i++) {
      const event = events[i]?.event
      if (!event) {
        continue
      }
      const parented = getParentIdFromSessionEvent(event)
      if (!parented || ids.has(parented.sessionId)) {
        continue
      }
      if (parented.parentID !== mainSessionId && !ids.has(parented.parentID)) {
        continue
      }
      ids.add(parented.sessionId)
      grew = true
    }
  }
  return ids
}

export function isDerivedChildSession({
  events,
  mainSessionId,
  candidateSessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  mainSessionId: string
  candidateSessionId: string
  upToIndex?: number
}): boolean {
  if (candidateSessionId === mainSessionId) {
    return false
  }
  return getDerivedChildSessionIds({
    events,
    mainSessionId,
    upToIndex,
  }).has(candidateSessionId)
}

export function getTokenUsageSessionIdsForIdle({
  events,
  mainSessionId,
  idleSessionId,
  upToIndex,
}: {
  events: EventBufferEntry[]
  mainSessionId: string
  idleSessionId: string
  upToIndex?: number
}): string[] {
  if (idleSessionId !== mainSessionId) {
    return [idleSessionId]
  }
  return [
    mainSessionId,
    ...getDerivedChildSessionIds({
      events,
      mainSessionId,
      upToIndex,
    }),
  ]
}

/**
 * How the latest user turn ended, judged when the session goes idle after a
 * restart continuation prompt was sent.
 * - `pending`: the continuation prompt is not in the event stream yet.
 * - `superseded`: a later user message replaced it; its own turn replies.
 * - `answered`: the agent produced output (text, tools, reasoning).
 * - `aborted-empty`: every assistant message was aborted, or none was
 *   created, and nothing was produced. The thread would stay silent.
 * - `failed`: the turn ended with a non-abort error, which is shown already.
 */
export type ContinuationTurnOutcome = 'pending' | 'superseded' | 'answered' | 'aborted-empty' | 'failed'

export function getContinuationTurnOutcome({
  events,
  sessionId,
  promptText,
  priorUserMessageIds,
}: {
  events: EventBufferEntry[]
  sessionId: string
  promptText: string
  /** User messages that existed before the continuation was sent. */
  priorUserMessageIds: ReadonlySet<string>
}): ContinuationTurnOutcome {
  const continuationIds = new Set<string>()
  for (const entry of events) {
    const event = entry.event
    if (event.type !== 'part') continue
    const part = event.part
    if (part.sessionId !== sessionId || priorUserMessageIds.has(part.messageId)) continue
    // Long texts can be pruned from the buffer, so text may be missing here.
    if (part.kind === 'text' && typeof part.text === 'string' && part.text.includes(promptText)) {
      continuationIds.add(part.messageId)
    }
  }
  const latestUser = getLatestUserMessage({ events, sessionId })
  if (!latestUser || !continuationIds.has(latestUser.id)) {
    // An idle from the turn before the continuation, or a newer message.
    return continuationIds.size > 0 ? 'superseded' : 'pending'
  }

  const assistantIds = getAssistantMessageIdsForLatestUserTurn({ events, sessionId })
  const latestById = new Map<string, AgentMessage>()
  let producedOutput = false
  let seenContinuation = false
  // Pi can report the abort as a session error before the aborted
  // assistant message update arrives, sometimes only after the idle.
  let abortErrorAfterContinuation = false
  for (const entry of events) {
    const event = entry.event
    if (event.type === 'message' && event.message.id === latestUser.id) {
      seenContinuation = true
      continue
    }
    if (event.type === 'error') {
      if (seenContinuation && event.sessionId === sessionId && event.error?.name === 'MessageAbortedError') {
        abortErrorAfterContinuation = true
      }
      continue
    }
    if (event.type === 'message' && assistantIds.has(event.message.id)) {
      latestById.set(event.message.id, event.message)
      continue
    }
    if (event.type !== 'part' || !assistantIds.has(event.part.messageId)) continue
    if (event.part.kind !== 'step-start' && event.part.kind !== 'step-finish') {
      producedOutput = true
    }
  }
  if (producedOutput) {
    return 'answered'
  }
  const messages = [...latestById.values()]
  if (messages.some((message) => message.error && message.error.name !== 'MessageAbortedError')) {
    return 'failed'
  }
  const abortedOrUnfinished = (message: AgentMessage) =>
    message.error?.name === 'MessageAbortedError' || (abortErrorAfterContinuation && !message.finish)
  if (messages.every(abortedOrUnfinished)) {
    return 'aborted-empty'
  }
  return 'answered'
}
