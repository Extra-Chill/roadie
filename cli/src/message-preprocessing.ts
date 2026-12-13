// Message pre-processing pipeline for incoming Discord messages.
// Extracts prompt text, file/text attachments, replied-message context and
// thread starter context from a Discord Message before handing off to the
// runtime.
//
// This module exists so discord-bot.ts stays a thin event router and the
// async work (attachment download, starter message fetch) runs inside the
// runtime's serialized preprocessChain, preserving arrival order without a
// separate threadIngressQueue.

import type { Message, ThreadChannel } from 'discord.js'
import { DiscordOperationError } from './errors.js'
import type { DiscordFileAttachment } from './message-formatting.js'
import type { PreprocessResult } from './session-handler/ingress-input.js'
import type { RepliedMessageContext } from './system-message.js'
import {
  resolveMentions,
  resolveContentMentions,
  serializeMessageExtras,
  getFileAttachments,
  getTextAttachments,
} from './message-formatting.js'
import { getThreadSession } from './database.js'
import { resolveVoiceMessage } from './voice-message.js'
import { channelAllowsSpeaker } from './channel-policy.js'
import { getCachedPerson, resolvePerson } from './identity.js'
import { hasNoRoadieRole, hasRoadieBotPermission, resolveGuildMessageMember } from './discord-utils.js'
import { createLogger, LogPrefix } from './logger.js'
import { cacheInboundAttachments, findInboundAttachment, type AttachmentScope } from './inbound-attachments.js'

const logger = createLogger(LogPrefix.SESSION)

export type { PreprocessResult }

/** Start the cache before ordinary preprocessing; never wait for its downloads. */
export async function preprocessWithInboundCache({ message, scope, preprocess }: {
  message: Message
  scope: AttachmentScope
  preprocess: () => Promise<PreprocessResult>
}): Promise<PreprocessResult> {
  if (message.author.bot || !message.attachments.size) return preprocess()
  const files = [...message.attachments.values()].map(({ id, name, url, size, contentType }) => ({ id, filename: name, url, size, contentType }))
  const { paths } = cacheInboundAttachments({ scope, messageId: message.id, files })
  const result = await preprocess()
  if (result.skip) return result
  const cached = await Promise.all(files.map(async (file) => {
    const localPath = paths.get(file.id) ?? await findInboundAttachment(scope, message.id, file).catch(() => undefined)
    return localPath ? { filename: file.filename, localPath } : undefined
  }))
  const available = cached.filter(Boolean)
  if (available.length === 0) return result
  return { ...result, prompt: [result.prompt, `Cached Discord attachments: ${JSON.stringify(available)}`].filter(Boolean).join('\n\n') }
}

const REPLIED_MESSAGE_TEXT_LIMIT = 1_000
const THREAD_HISTORY_LIMIT = 20
const THREAD_HISTORY_TEXT_LIMIT = 8_000

/** Apply live Discord ingress permissions without sending denial replies. */
export async function admitsDiscordContextAuthor(message: Message): Promise<boolean> {
  if (message.author.bot || message.system || !message.guild) return false
  const member = await resolveGuildMessageMember(message)
  if (!member) return false
  await resolvePerson({
    actor: {
      platform: 'discord', id: message.author.id,
      name: member.displayName || message.author.displayName,
    },
    context: { guildId: message.guild.id, channelId: message.channelId },
  })
  return channelAllowsSpeaker(message.channelId, {
    userId: message.author.id,
    isGuildOwner: message.guild.ownerId === message.author.id,
    roleNames: member.roles.cache.map((role) => role.name),
    roleIds: [...member.roles.cache.keys()],
    personId: getCachedPerson({ platform: 'discord', id: message.author.id })?.personId,
  }) && !hasNoRoadieRole(member) && hasRoadieBotPermission(member, message.guild)
}

async function getEarlierThreadMessages(message: Message, thread: ThreadChannel, starterId?: string): Promise<string> {
  try {
    const messages = await thread.messages.fetch({ before: message.id, limit: THREAD_HISTORY_LIMIT })
    const lines: string[] = []
    let remaining = THREAD_HISTORY_TEXT_LIMIT
    // Prefer the most recent context within the budget, then render chronologically.
    const recent = [...messages.values()].sort((a, b) => a.id === b.id ? 0 : BigInt(a.id) > BigInt(b.id) ? -1 : 1)
    for (const earlier of recent) {
      if (remaining <= 0) break
      if (earlier.id === starterId || earlier.id === thread.id || BigInt(earlier.id) >= BigInt(message.id)) continue
      if (!await admitsDiscordContextAuthor(earlier)) continue
      const text = [resolveMentions(earlier), await getTextAttachments(earlier)].filter(Boolean).join('\n\n')
      if (!text.trim()) continue
      const name = earlier.member?.displayName || earlier.author.displayName || earlier.author.username
      const line = `[${name}]: ${text}`.slice(0, remaining)
      lines.unshift(line)
      remaining -= line.length + 1
    }
    return lines.join('\n')
  } catch (error) {
    logger.warn(`[SESSION] Failed to fetch thread history for thread ${thread.id}:`, error)
    return ''
  }
}

/**
 * Shared ingress step for every Discord message that becomes a prompt: user
 * messages, `roadie send --thread` injections and `roadie send --channel`
 * starter messages. Appends embeds and text attachments. Every message goes
 * to the agent directly; a busy session takes it at its next step boundary.
 *
 * `text` must not contain embeds or attachments yet.
 */
export async function resolveMessagePrompt({
  message,
  text,
  includeExtras = true,
  excludeTextAttachment,
  thread,
}: {
  message: Message
  text: string
  /** Append serialized embeds, polls and forwards of `message`. */
  includeExtras?: boolean
  /** A display-only attachment whose text is already the prompt. */
  excludeTextAttachment?: string
  thread?: ThreadChannel
}): Promise<Pick<PreprocessResult, 'prompt' | 'images' | 'mode'>> {
  const voice = await resolveVoiceMessage(message, thread)
  if (voice.failed) return { prompt: '', mode: 'direct' }
  const [images, textAttachments] = await Promise.all([
    getFileAttachments(message),
    getTextAttachments(message, excludeTextAttachment),
  ])
  const prompt = [
    text,
    voice.text,
    includeExtras ? serializeMessageExtras(message) : '',
    textAttachments,
  ]
    .filter(Boolean)
    .join('\n\n')
  return {
    prompt,
    images: images.length > 0 ? images : undefined,
    mode: 'direct',
  }
}

/** Append a paired forward's rendered content and files to the comment's prompt. */
async function withForwarded(
  forwarded: Message | undefined,
  resolved: Pick<PreprocessResult, 'prompt' | 'images' | 'mode'>,
): Promise<Pick<PreprocessResult, 'prompt' | 'images' | 'mode'>> {
  if (!forwarded) return resolved
  const forward = await resolveMessagePrompt({ message: forwarded, text: '' })
  const images = [...(resolved.images ?? []), ...(forward.images ?? [])]
  return {
    prompt: [resolved.prompt, forward.prompt].filter(Boolean).join('\n\n'),
    images: images.length > 0 ? images : undefined,
    mode: resolved.mode,
  }
}

function shouldSkipEmptyPrompt({
  message,
  prompt,
  images,
}: {
  message: Message
  prompt: string
  images?: DiscordFileAttachment[]
}): boolean {
  if (prompt.trim()) {
    return false
  }
  if ((images?.length || 0) > 0) {
    return false
  }
  if (message.attachments.size === 0) {
    return false
  }
  logger.warn(
    `[INGRESS] Skipping empty prompt after preprocessing attachments=${message.attachments.size}`,
  )
  return true
}

async function getRepliedMessageContext({
  message,
}: {
  message: Message
}): Promise<RepliedMessageContext | undefined> {
  if (!message.reference?.messageId) {
    return undefined
  }

  const referencedMessage = await message.fetchReference()
    .catch((e) => new DiscordOperationError({ operation: 'fetchReference', cause: e }))
  if (referencedMessage instanceof Error) {
    logger.warn(
      `[INGRESS] Failed to fetch replied message ${message.reference.messageId} for ${message.id}: ${referencedMessage.message}`,
    )
    return undefined
  }

  const repliedText = resolveMentions(referencedMessage)
    .trim()
    .slice(0, REPLIED_MESSAGE_TEXT_LIMIT)
  if (!repliedText) {
    return undefined
  }

  return {
    authorUsername: referencedMessage.author.username,
    text: repliedText,
  }
}

/**
 * Pre-process a message in an existing thread. Threads without a session yet
 * are handled as new sessions (see preprocessNewSessionMessage).
 */
export async function preprocessExistingThreadMessage({
  message,
  thread,
  isCliInjected,
}: {
  message: Message
  thread: ThreadChannel
  isCliInjected: boolean
}): Promise<PreprocessResult> {
  const sessionId = await getThreadSession(thread.id)
  if (!sessionId) {
    return preprocessNewSessionMessage({ message, thread })
  }

  logger.log(`[SESSION] Found session ${sessionId} for thread ${thread.id}`)
  const messageContent = isCliInjected
    ? (message.content || '')
    : resolveContentMentions(message)
  const repliedMessage = await getRepliedMessageContext({ message })

  const resolved = await resolveMessagePrompt({
    message,
    text: messageContent,
    // The roadie marker embed of CLI injections is metadata, not prompt text.
    includeExtras: !isCliInjected,
    thread,
  })
  if (shouldSkipEmptyPrompt({ message, ...resolved })) {
    return { prompt: '', mode: 'direct', skip: true }
  }
  return { ...resolved, repliedMessage }
}

/**
 * Pre-process a message that starts a new session in a thread (no existing
 * session). Adds the thread starter message as context.
 */
export async function preprocessNewSessionMessage({
  message,
  thread,
}: {
  message: Message
  thread: ThreadChannel
}): Promise<PreprocessResult> {
  logger.log(`No session for thread ${thread.id}, starting new session`)

  let prompt = resolveContentMentions(message)
  const repliedMessage = await getRepliedMessageContext({ message })

  // Fetch starter message for thread context
  const starterMessage = await thread
    .fetchStarterMessage()
    .catch((error) => {
      logger.warn(
        `[SESSION] Failed to fetch starter message for thread ${thread.id}:`,
        error instanceof Error ? error.stack : String(error),
      )
      return null
    })
  let context = ''
  if (starterMessage && starterMessage.content !== message.content) {
    const starterTextAttachments = await getTextAttachments(starterMessage)
    const starterContent = resolveMentions(starterMessage)
    const starterText = starterTextAttachments
      ? `${starterContent}\n\n${starterTextAttachments}`
      : starterContent
    if (starterText) {
      context = starterText
    }
  }

  const earlierMessages = await getEarlierThreadMessages(message, thread, starterMessage?.id)
  if (earlierMessages) {
    context = [context, `Earlier messages in thread:\n${earlierMessages}`].filter(Boolean).join('\n\n')
  }
  if (context) {
    prompt = `Context from thread:\n${context}\n\nUser request:\n${prompt}`
  }

  const resolved = await resolveMessagePrompt({ message, text: prompt, thread })
  if (shouldSkipEmptyPrompt({ message, ...resolved })) {
    return { prompt: '', mode: 'direct', skip: true }
  }
  return { ...resolved, repliedMessage }
}

/**
 * Pre-process a message in a channel answered inline (`threads: none`). The
 * channel has no starter message; every turn is just the message itself.
 */
export async function preprocessChannelMessage({
  message,
  isCliInjected,
  forwarded,
}: {
  message: Message
  isCliInjected: boolean
  /** Forward the user sent together with this comment. */
  forwarded?: Message
}): Promise<PreprocessResult> {
  const messageContent = isCliInjected
    ? (message.content || '')
    : resolveContentMentions(message)
  const repliedMessage = await getRepliedMessageContext({ message })
  const resolved = await withForwarded(forwarded, await resolveMessagePrompt({
    message,
    text: messageContent,
    includeExtras: !isCliInjected,
  }))
  if (shouldSkipEmptyPrompt({ message, ...resolved })) {
    return { prompt: '', mode: 'direct', skip: true }
  }
  return { ...resolved, repliedMessage }
}

/**
 * Pre-process a message from a text channel (creates a new thread).
 */
export async function preprocessNewThreadMessage({
  message,
  thread,
  forwarded,
}: {
  message: Message
  thread: ThreadChannel
  /** Forward the user sent together with this comment. */
  forwarded?: Message
}): Promise<PreprocessResult> {
  const messageContent = resolveContentMentions(message)
  const repliedMessage = await getRepliedMessageContext({ message })
  const resolved = await withForwarded(
    forwarded,
    await resolveMessagePrompt({ message, text: messageContent, thread }),
  )
  if (shouldSkipEmptyPrompt({ message, ...resolved })) {
    return { prompt: '', mode: 'direct', skip: true }
  }
  return { ...resolved, repliedMessage }
}
