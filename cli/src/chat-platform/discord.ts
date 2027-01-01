// Discord implementation of the chat platform seam. Each method performs the
// exact Discord call the session runtime made before the seam existed.

import { ChannelType, Routes, type Client, type DMChannel, type Message, type PartialDMChannel, type TextChannel, type ThreadChannel } from 'discord.js'
import {
  DISCORD_THREAD_RENAME_TIMEOUT_MS,
  NOTIFY_MESSAGE_FLAGS,
  raceDiscordRename,
  resolveWorkingDirectory,
  SILENT_MESSAGE_FLAGS,
  sendSessionPartMessage,
  sendThreadMessage,
  resolveThreadFooterMentionUserId,
} from '../discord-utils.js'
import { showPermissionButtons, addPermissionRequestToContext, pendingPermissionContexts } from '../commands/permissions.js'
import { showAskUserQuestionDropdowns, hasPendingQuestionForThread, cancelPendingQuestion } from '../commands/ask-question.js'
import { cancelPendingMcpFormsForRequest, showMcpFormDialog, pendingMcpFormContexts } from '../commands/mcp-form.js'
import { showActionButtons } from '../commands/action-buttons.js'
import { pendingFileUploadContexts, showFileUploadButton } from '../commands/file-upload.js'
import { DiscordOperationError } from '../errors.js'
import { rewriteDiscordMentions } from '../discord-mentions.js'
import type { ChatMessage, ChatPostedMessage, ChatThread } from './types.js'
import type { ReceivedMessage } from '../conversation-actions.js'
import { createDiscordActivityCards } from '../activity-cards.js'
import { promptCardLayout } from '../prompt-card-layout.js'
import { postDiscordTurnMarker } from '../discord-turn-order.js'
import { asDiscordQuote, asSubtext, quotedTextFitsOneDiscordMessage } from '../message-formatting.js'
import { resolveAutoThreadRename } from './discord/thread-name.js'
import { cleanupDiscordUiForThread } from './discord/pending-ui.js'
import { getThreadLastSyncedName, getThreadSession } from '../database.js'
import { channelUsesChannelConversation } from '../channel-policy.js'
import { isSnowflake, snowflakeTimestamp } from '../thread-backfill.js'
import { getOrCreateRuntime } from '../session-handler/runtime-registry.js'

const staleRestartNotice = asSubtext('Roadie restarted while this session was running. It was too long ago to resume automatically; send a message to continue.')

function formatNarration(text: string): string | undefined {
  return quotedTextFitsOneDiscordMessage(text) ? asDiscordQuote(text.trim()) : undefined
}

function createdAt(channel: { id: string; createdTimestamp: number | null }): number | null {
  const timestamp = channel.createdTimestamp
  if (timestamp && Number.isFinite(timestamp) && timestamp > 0) return timestamp
  return isSnowflake(channel.id) ? snowflakeTimestamp(channel.id) : null
}

/** Resolve existing Discord conversations for startup recovery. */
export function createDiscordRuntimeResolver(client: Client, appId?: string) {
  return async (threadId: string) => {
    if (!isSnowflake(threadId)) return new Error('Not a Discord snowflake')
    const channel = await client.channels.fetch(threadId)
    // An inline conversation (`threads: none`) is keyed by its text channel.
    if (!channel || !(channel.isThread() ||
      (channel.type === ChannelType.GuildText && channelUsesChannelConversation(channel.id)))) return undefined
    const resolved = await resolveWorkingDirectory({ channel })
    if (!resolved) return new Error('No project directory')
    return getOrCreateRuntime({
      threadId,
      chat: channel.isThread() ? createDiscordChatThread(channel) : createDiscordChatChannel(channel),
      projectDirectory: resolved.projectDirectory,
      sdkDirectory: resolved.workingDirectory,
      channelId: channel.isThread() ? channel.parentId || channel.id : channel.id,
      appId,
      sessionId: await getThreadSession(threadId),
    })
  }
}

/** The bot's display name where the conversation lives, for activity card headers. */
function botDisplayName(channel: ThreadChannel | TextChannel | DMChannel | PartialDMChannel): string | undefined {
  const guildMe = 'guild' in channel ? channel.guild?.members.me?.displayName : undefined
  const user = channel.client.user
  return guildMe || user?.displayName || user?.username || undefined
}

function flagsFor(notify: boolean | undefined): number {
  return notify ? NOTIFY_MESSAGE_FLAGS : SILENT_MESSAGE_FLAGS
}

/**
 * Run a send that may split into several Discord messages and report each
 * one (`ChatMessage.parts`), so conversation records see every message id.
 */
async function collectParts(
  send: (onSent: (message: { id: string }, text: string) => void) => Promise<{ id: string }>,
): Promise<ChatMessage> {
  const parts: ChatPostedMessage[] = []
  const first = await send((message, text) => { parts.push({ id: message.id, text }) })
  return { id: first.id, parts }
}

export function createDiscordChatThread(thread: ThreadChannel): ChatThread {
  return {
    platform: 'discord',
    capabilities: { rename: true, typing: true },
    formatNarration,
    staleRestartNotice,
    publishTurn: (turn) => postDiscordTurnMarker(thread, turn),
    activityCards: createDiscordActivityCards(thread),
    get agentName() {
      return botDisplayName(thread)
    },
    footerMentionUserId: (sessionUserId) => resolveThreadFooterMentionUserId({ thread, sessionUserId }),
    interactions: {
      permission: (input) => showPermissionButtons({ thread, ...input }),
      addPermissionRequest: addPermissionRequestToContext,
      clearPermission: (hash) => { pendingPermissionContexts.delete(hash) },
      question: (input) => showAskUserQuestionDropdowns({ thread, ...input }),
      form: (input) => showMcpFormDialog({ thread, ...input }),
      retireForm: async (input) => { await cancelPendingMcpFormsForRequest({ threadId: thread.id, ...input }) },
      actions: async (input) => {
        await showActionButtons({ thread, ...input }).catch((cause) => {
          throw new DiscordOperationError({ operation: 'showActionButtons', cause })
        })
      },
      upload: (input) => showFileUploadButton({ thread, ...input }),
      hasQuestion: () => hasPendingQuestionForThread(thread.id),
      hasPending: () => [
        ...pendingFileUploadContexts.values(),
        ...pendingPermissionContexts.values(),
        ...pendingMcpFormContexts.values(),
      ].some((context) => context.thread.id === thread.id),
      cancelQuestion: async () => { await cancelPendingQuestion(thread.id) },
      dispose: () => cleanupDiscordUiForThread(thread.id),
    },
    get id() {
      return thread.id
    },
    get name() {
      return thread.name
    },
    get parentId() {
      return thread.parentId
    },
    get spaceId() {
      return thread.guildId
    },
    get createdAt() {
      return createdAt(thread)
    },
    get botUserId() {
      return thread.client.user?.id
    },

    async sendNotice(content, options) {
      return thread.send({
        content,
        flags: SILENT_MESSAGE_FLAGS,
        ...(options?.replyTo && {
          allowedMentions: { parse: [], repliedUser: false },
          reply: { messageReference: options.replyTo, failIfNotExists: false },
        }),
      }).catch((e) => new DiscordOperationError({ operation: 'sendMessage', cause: e }))
    },

    async sendMessage(content, options) {
      return collectParts((onSent) => sendThreadMessage(thread, content, { flags: flagsFor(options?.notify), onSent }))
    },

    async sendFiles(files) {
      const sent = await thread.send({
        files: files.map((file) => ({ attachment: file.data, name: file.name })),
        flags: SILENT_MESSAGE_FLAGS,
      }).catch((e) => new DiscordOperationError({ operation: 'sendMessage', cause: e }))
      return sent instanceof Error ? sent : undefined
    },

    async sendPart(content, options) {
      // Agent text: turn plain @name into a real <@id> ping when the name is
      // a known participant (in-memory lookup only).
      return collectParts((onSent) => sendSessionPartMessage(thread, rewriteDiscordMentions(content, thread), {
        leadWithBlankLine: options?.leadWithBlankLine,
        flags: flagsFor(options?.notify),
        onSent,
      }))
    },

    async readMessageText(messageId) {
      const message = await thread.messages.fetch(messageId)
        .catch((e) => new DiscordOperationError({ operation: 'fetchMessage', cause: e }))
      return message instanceof Error ? message : (message.content || promptCardLayout(message)?.summary || '')
    },

    async readRecentMessages(limit) {
      const messages = await thread.messages.fetch({ limit: Math.min(100, Math.max(1, limit)) })
        .catch((e) => new DiscordOperationError({ operation: 'fetchMessages', cause: e }))
      if (messages instanceof Error) return messages
      return [...messages.values()]
        .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
        .map((message) => ({
          id: message.id,
          author: message.member?.displayName || message.author.displayName || message.author.username,
          fromBot: message.author.id === thread.client.user?.id,
          text: message.content || promptCardLayout(message)?.summary || '',
        }))
    },

    async editMessageText(messageId, content) {
      const result = await thread.messages.edit(messageId, { content })
        .catch((e) => new DiscordOperationError({ operation: 'editMessage', cause: e }))
      return result instanceof Error ? result : undefined
    },

    async setPendingMarker(messageId, on) {
      const route = Routes.channelMessageOwnReaction(thread.id, messageId, encodeURIComponent('⏳'))
      const result = await (on ? thread.client.rest.put(route) : thread.client.rest.delete(route))
        .catch((e) => new DiscordOperationError({ operation: on ? 'addReaction' : 'removeReaction', cause: e }))
      return result instanceof Error ? result : undefined
    },

    async sendTyping() {
      const result = await thread.sendTyping()
        .catch((e) => new DiscordOperationError({ operation: 'sendTyping', cause: e }))
      return result instanceof Error ? result : undefined
    },

    async rename(name, options) {
      const desiredName = options?.automatic ? resolveAutoThreadRename({
        sessionTitle: name,
        currentName: thread.name,
        lastSyncedName: await getThreadLastSyncedName(thread.id),
      }) : name
      if (!desiredName) return false
      // Discord can leave a rate-limited setName pending for minutes.
      const result = await raceDiscordRename({ rename: thread.setName(desiredName) })
      if (result === 'timeout') {
        throw new Error(`setName timed out after ${DISCORD_THREAD_RENAME_TIMEOUT_MS}ms (likely rate-limited)`)
      }
      return desiredName
    },

    async channelTopic(channelId) {
      const topicTypes = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum]
      if (thread.parent && topicTypes.includes(thread.parent.type)) {
        return ('topic' in thread.parent ? thread.parent.topic?.trim() : undefined) || undefined
      }
      if (!channelId) {
        return undefined
      }
      const fetched = await thread.guild.channels.fetch(channelId)
        .catch((e) => new DiscordOperationError({ operation: 'fetchChannel', cause: e }))
      if (fetched instanceof Error || !fetched || !topicTypes.includes(fetched.type)) {
        return undefined
      }
      return ('topic' in fetched ? fetched.topic?.trim() : undefined) || undefined
    },
  }
}

/**
 * A text channel answered inline (channel policy `threads: none`). The channel
 * itself is the conversation container: one long-running session keyed by the
 * channel id. It is never renamed, and each turn's first reply is anchored to
 * the message that started it so answers stay legible in a busy channel.
 */
export function createDiscordChatChannel(channel: TextChannel | DMChannel | PartialDMChannel): ChatThread {
  // The interactive prompt helpers only use the members a text channel shares
  // with a thread (id, send, messages, client); thread-only fields such as
  // ownerId read as undefined.
  const container = channel as unknown as ThreadChannel
  const base = createDiscordChatThread(container)
  let replyAnchor: string | undefined
  const takeAnchor = () => {
    const anchor = replyAnchor
    replyAnchor = undefined
    return anchor
  }
  return {
    platform: 'discord',
    capabilities: { rename: false, typing: true },
    formatNarration,
    staleRestartNotice,
    interactions: base.interactions,
    activityCards: createDiscordActivityCards(channel),
    get agentName() {
      return botDisplayName(channel)
    },
    footerMentionUserId: async (sessionUserId) => {
      const botUserId = channel.client.user?.id
      return sessionUserId && sessionUserId !== botUserId ? sessionUserId : undefined
    },
    get id() {
      return channel.id
    },
    get name() {
      return channel.type === ChannelType.DM ? 'DM' : channel.name
    },
    get parentId() {
      return channel.id
    },
    get spaceId() {
      return channel.type === ChannelType.DM ? channel.id : channel.guildId
    },
    get createdAt() {
      return createdAt(channel)
    },
    get botUserId() {
      return channel.client.user?.id
    },
    publishTurn: (turn) => postDiscordTurnMarker(channel, turn),
    setReplyAnchor(messageId) {
      replyAnchor = messageId
    },
    async syncTitle() {
      // Session titles are not shown on a channel; never rename it.
    },
    async sendMessage(content, options) {
      return collectParts((onSent) => sendThreadMessage(channel, content, { flags: flagsFor(options?.notify), replyTo: takeAnchor(), onSent }))
    },
    async sendPart(content, options) {
      return collectParts((onSent) => sendSessionPartMessage(channel, rewriteDiscordMentions(content, channel), {
        leadWithBlankLine: options?.leadWithBlankLine,
        flags: flagsFor(options?.notify),
        replyTo: takeAnchor(),
        onSent,
      }))
    },
    async rename() {
      // Never rename a channel from a session title.
    },
    async channelTopic() {
      return channel.type === ChannelType.DM ? undefined : channel.topic?.trim() || undefined
    },
    sendNotice: base.sendNotice,
    sendFiles: base.sendFiles,
    readMessageText: base.readMessageText,
    editMessageText: base.editMessageText,
    setPendingMarker: base.setPendingMarker,
    sendTyping: base.sendTyping,
  }
}

/** A Discord message as `message_received` reports it (`IngressInput.received`). */
export function discordReceivedMessage({
  message,
  text,
  displayName,
  channelId,
}: {
  message: Pick<Message, 'id' | 'author' | 'attachments' | 'createdAt'>
  /** The words Roadie took from the message (a prompt card's prompt, a transcript). */
  text: string
  displayName?: string
  /** Channel holding the conversation, when it differs from the runtime's. */
  channelId?: string
}): ReceivedMessage {
  return {
    messageId: message.id,
    author: {
      id: message.author.id,
      displayName: displayName || message.author.displayName || message.author.username,
      isBot: message.author.bot,
    },
    text,
    attachments: [...message.attachments.values()].map((attachment) => ({
      url: attachment.url,
      ...(attachment.name && { name: attachment.name }),
      ...(attachment.contentType && { contentType: attachment.contentType }),
    })),
    createdAt: message.createdAt,
    ...(channelId && { channelId }),
  }
}
