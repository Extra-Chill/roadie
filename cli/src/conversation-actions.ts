// Platform-neutral conversation actions (#547): thread_created,
// message_received, message_sent, message_edited, message_deleted. Plugins use
// them to keep their own record of conversations.
//
// Every emit is fire-and-forget like `session_idle`: `doAction` logs and skips
// a throwing listener, nothing here is awaited by delivery, and each listener
// gets a frozen payload so it cannot change what the next one sees.

import { doAction, type ConversationAttachment, type RoadieActions } from './hooks.js'
import type { ChatMessage, ChatThread } from './chat-platform/types.js'

type ConversationActionName = 'thread_created' | 'thread_renamed' | 'message_received' | 'message_sent' | 'message_edited' | 'message_deleted'

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value)) deepFreeze(nested)
  }
  return value
}

function emit<N extends ConversationActionName>(name: N, payload: RoadieActions[N]): void {
  // RoadieActions[N] is ActionContext<N>; TypeScript cannot see through the generic.
  void doAction(name, deepFreeze(payload) as never)
}

function isoTime(time?: string | number | Date | null): string {
  if (time === undefined || time === null) return new Date().toISOString()
  const date = time instanceof Date ? time : new Date(time)
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
}

/** Where a chat thread's messages live, as the actions name it. */
export type ConversationTarget = { platform: string; channelId: string; threadId: string }

export function chatTarget(chat: ChatThread): ConversationTarget {
  return { platform: chat.platform, channelId: chat.parentId ?? chat.id, threadId: chat.id }
}

// A thread is reported once per process even when several paths see it start
// (a bot-created thread whose first message also looks like an adoption).
const reportedThreads = new Set<string>()
const REPORTED_THREADS_LIMIT = 10_000

export function emitThreadCreated(
  input: Omit<RoadieActions['thread_created'], 'createdAt'> & { createdAt?: string | number | Date | null },
): void {
  const key = `${input.platform}:${input.threadId}`
  if (reportedThreads.has(key)) return
  if (reportedThreads.size >= REPORTED_THREADS_LIMIT) reportedThreads.clear()
  reportedThreads.add(key)
  emit('thread_created', {
    platform: input.platform,
    channelId: input.channelId,
    threadId: input.threadId,
    ...(input.channelName && { channelName: input.channelName }),
    ...(input.channelKind && { channelKind: input.channelKind }),
    ...(input.server && {
      server: { id: input.server.id, ...(input.server.name && { name: input.server.name }) },
    }),
    ...(input.parentThreadId && { parentThreadId: input.parentThreadId }),
    ...(input.title && { title: input.title }),
    ...(input.createdBy && {
      createdBy: { id: input.createdBy.id, ...(input.createdBy.displayName && { displayName: input.createdBy.displayName }) },
    }),
    createdAt: isoTime(input.createdAt),
  })
}

/**
 * An admitted message, as a platform hands it to `runtime.enqueueIncoming`
 * (`IngressInput.received`). The runtime fills in platform and thread.
 */
export type ReceivedMessage = {
  messageId: string
  author: { id: string; displayName?: string; isBot: boolean }
  text: string
  attachments?: ConversationAttachment[]
  createdAt?: string | number | Date
  /** Channel holding the thread; defaults to the runtime's channel. */
  channelId?: string
}

export function emitMessageReceived(target: ConversationTarget, message: ReceivedMessage): void {
  emit('message_received', {
    platform: target.platform,
    channelId: message.channelId ?? target.channelId,
    threadId: target.threadId,
    messageId: message.messageId,
    author: {
      id: message.author.id,
      ...(message.author.displayName && { displayName: message.author.displayName }),
      isBot: message.author.isBot,
    },
    text: message.text,
    attachments: (message.attachments ?? []).map((attachment) => ({ ...attachment })),
    createdAt: isoTime(message.createdAt),
  })
}

/**
 * One `message_sent` per platform message a send produced: a split send
 * reports each part (`ChatMessage.parts`) with its own id and text.
 */
export function emitMessageSent(
  target: ConversationTarget,
  input: {
    message: ChatMessage | Error | undefined
    text: string
    footer: boolean
    sessionId?: string
    attachments?: ConversationAttachment[]
  },
): void {
  const { message } = input
  if (!message || message instanceof Error) return
  const parts = message.parts?.length ? message.parts : [{ id: message.id, text: input.text }]
  for (const part of parts) {
    emit('message_sent', {
      ...target,
      messageId: part.id,
      ...(input.sessionId && { sessionId: input.sessionId }),
      text: part.text,
      attachments: (input.attachments ?? []).map((attachment) => ({ ...attachment })),
      footer: input.footer,
      createdAt: new Date().toISOString(),
    })
  }
}

export function emitThreadRenamed(target: ConversationTarget, input: { title: string; renamedAt?: string | number | Date | null }): void {
  const title = input.title.trim()
  if (!title) return
  emit('thread_renamed', { ...target, title, renamedAt: isoTime(input.renamedAt) })
}

export function emitMessageEdited(
  target: ConversationTarget,
  input: { messageId: string; text: string; editedAt?: string | number | Date | null },
): void {
  emit('message_edited', { ...target, messageId: input.messageId, text: input.text, editedAt: isoTime(input.editedAt) })
}

export function emitMessageDeleted(
  target: ConversationTarget,
  input: { messageId: string; deletedAt?: string | number | Date | null },
): void {
  emit('message_deleted', { ...target, messageId: input.messageId, deletedAt: isoTime(input.deletedAt) })
}

/** Post a status line and report it as `message_sent` with `footer: true`. */
export async function sendStatusNotice(
  chat: ChatThread,
  content: string,
  options?: { replyTo?: string; sessionId?: string },
): Promise<Error | ChatMessage> {
  const result = options?.replyTo
    ? await chat.sendNotice(content, { replyTo: options.replyTo })
    : await chat.sendNotice(content)
  emitMessageSent(chatTarget(chat), { message: result, text: content, footer: true, sessionId: options?.sessionId })
  return result
}
