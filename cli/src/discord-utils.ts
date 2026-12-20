// Discord-specific utility functions.
// Handles markdown splitting for Discord's 2000-char limit, code block escaping,
// thread message sending, and channel metadata extraction from topic tags.

// Use namespace import for CJS interop — discord.js is CJS and its named
// exports aren't detectable by all ESM loaders (e.g. tsx/esbuild) because
// discord.js uses tslib's __exportStar which is opaque to static analysis.
import * as discord from 'discord.js'
import {
  getCachedPerson,
  isIdentityConfigured,
  personHas,
  type Capability,
} from './identity.js'
import { applicationDirectory, channelAllowsCapability, channelPolicyOverrides, resolveChannelPolicy, resolveSendChannel } from './channel-policy.js'
import type {
  APIInteractionGuildMember,
  AutocompleteInteraction,
  GuildMember as GuildMemberType,
  Guild,
  Message,
  REST as RESTType,
  TextChannel,
  DMChannel,
  PartialDMChannel,
  ThreadChannel,
} from 'discord.js'
const { ChannelType, GuildMember, MessageFlags, PermissionsBitField, REST, Routes } = discord
import { AgentRequestError, type AgentBackend } from './agent-backend/types.js'
import { discordApiUrl } from './discord-urls.js'
import { Lexer } from 'marked'
import { splitTablesFromMarkdown } from './format-tables.js'
import {
  sessionPartContent,
} from './message-formatting.js'
import { getChannelDirectory, getThreadIdBySessionId, getThreadWorkingDirectory } from './database.js'
import { DiscordOperationError } from './errors.js'
import type { ThreadStartMarker } from './system-message.js'
import YAML from 'yaml'
import { limitHeadingDepth } from './limit-heading-depth.js'
import { unnestCodeBlocksFromLists } from './unnest-code-blocks.js'
import { createLogger, LogPrefix } from './logger.js'
import { store } from './store.js'
import mime from 'mime'
import fs from 'node:fs'
import path from 'node:path'

const discordLogger = createLogger(LogPrefix.DISCORD)

/** Starter embed with the YAML marker. Links the parent thread when the parent session is known locally. */
export async function buildThreadStartEmbeds(marker: ThreadStartMarker) {
  const parentThreadId = marker.parentSessionId
    ? await getThreadIdBySessionId(marker.parentSessionId)
    : undefined
  return [
    {
      color: 0x2b2d31,
      ...(parentThreadId && { description: `Parent thread: <#${parentThreadId}>` }),
      footer: { text: YAML.stringify(marker) },
    },
  ]
}

function memberUserId(member: GuildMemberType | APIInteractionGuildMember): string {
  return member instanceof GuildMember ? member.id : member.user.id
}

/**
 * When a person filter is configured, the filter decides. Entry points call
 * resolvePerson() first, so the person is cached by the time these synchronous
 * checks run; an uncached actor is denied (fail closed). Returns undefined
 * when no person filter is configured, so callers keep the built-in role checks.
 */
function hookCapability(
  member: GuildMemberType | APIInteractionGuildMember,
  capability: Capability,
): boolean | undefined {
  if (!isIdentityConfigured()) return undefined
  const person = getCachedPerson({ platform: 'discord', id: memberUserId(member) })
  return person ? personHas(person, capability) : false
}

/**
 * Whether this member may run raw shell commands (`!cmd`, /run-shell-command).
 * With a person filter this is its own capability. Without one, Roadie keeps
 * its built-in behavior: anyone with bot permission may run shell commands.
 */
export function hasRoadieShellPermission(
  member: GuildMemberType | APIInteractionGuildMember | null,
  guild?: Guild | null,
): boolean {
  if (!member) return false
  const hooked = hookCapability(member, 'shell')
  if (hooked !== undefined) return hooked
  return hasRoadieBotPermission(member, guild)
}

/**
 * Centralized permission check for Roadie bot access.
 * Returns true if the member has permission to use the bot:
 * - Server owner, Administrator, Manage Server, or the configured access role (case-insensitive).
 * With Discord role-based access, the per-bot deny role and "no-roadie" override all of these.
 */
export function hasRoadieBotPermission(
  member: GuildMemberType | APIInteractionGuildMember | null,
  guild?: Guild | null,
): boolean {
  if (!member) {
    return false
  }
  const hooked = hookCapability(member, 'sessions')
  if (hooked !== undefined) return hooked
  if (hasNoRoadieRole(member, guild)) {
    return false
  }
  if (store.getState().allowAllUsers) {
    return true
  }
  const memberPermissions =
    member instanceof GuildMember
      ? member.permissions
      : new PermissionsBitField(BigInt(member.permissions))
  const ownerId = member instanceof GuildMember ? member.guild.ownerId : guild?.ownerId
  const memberId = member instanceof GuildMember ? member.id : member.user.id
  const isOwner = ownerId ? memberId === ownerId : false
  const isAdmin = memberPermissions.has(PermissionsBitField.Flags.Administrator)
  const canManageServer = memberPermissions.has(PermissionsBitField.Flags.ManageGuild)
  return isOwner || isAdmin || canManageServer || hasAnyRoleByName(member, guild, store.getState().accessRole)
}

/**
 * Stricter permission check that ignores allowAllUsers.
 * With Discord role-based access, shared-state commands require owner,
 * Administrator, Manage Server, or the configured access role.
 */
export function hasRoadieAdminPermission(
  member: GuildMemberType | APIInteractionGuildMember | null,
  guild?: Guild | null,
  channelId?: string | null,
): boolean {
  if (!member) {
    return false
  }
  if (channelId && !channelAllowsCapability(channelId, 'admin')) return false
  const hooked = hookCapability(member, 'admin')
  if (hooked !== undefined) return hooked
  if (hasNoRoadieRole(member, guild)) {
    return false
  }
  const memberPermissions =
    member instanceof GuildMember
      ? member.permissions
      : new PermissionsBitField(BigInt(member.permissions))
  const ownerId = member instanceof GuildMember ? member.guild.ownerId : guild?.ownerId
  const memberId = member instanceof GuildMember ? member.id : member.user.id
  const isOwner = ownerId ? memberId === ownerId : false
  const isAdmin = memberPermissions.has(PermissionsBitField.Flags.Administrator)
  const canManageServer = memberPermissions.has(PermissionsBitField.Flags.ManageGuild)
  return isOwner || isAdmin || canManageServer || hasAnyRoleByName(member, guild, store.getState().accessRole)
}

/**
 * Strictest admin check, for writes to the shared credential pool (/credentials
 * pool:shared): the person filter's `admin` capability when one is
 * configured, otherwise Discord Administrator or Manage Server (the guild
 * owner passes, as in every other Roadie permission gate). Unlike
 * hasRoadieAdminPermission this never accepts the configured access role
 * and ignores allowAllUsers: the shared pool holds everyone's billing credentials.
 * Uncached actors under a person filter are denied (fail closed).
 */
export function hasCredentialPoolAdminPermission(
  member: GuildMemberType | APIInteractionGuildMember | null,
  guild?: Guild | null,
  channelId?: string | null,
): boolean {
  if (!member) {
    return false
  }
  if (channelId && !channelAllowsCapability(channelId, 'admin')) return false
  const hooked = hookCapability(member, 'admin')
  if (hooked !== undefined) return hooked
  const memberPermissions =
    member instanceof GuildMember
      ? member.permissions
      : new PermissionsBitField(BigInt(member.permissions))
  const ownerId = member instanceof GuildMember ? member.guild.ownerId : guild?.ownerId
  const memberId = member instanceof GuildMember ? member.id : member.user.id
  const isOwner = ownerId ? memberId === ownerId : false
  const isAdmin = memberPermissions.has(PermissionsBitField.Flags.Administrator)
  const canManageServer = memberPermissions.has(PermissionsBitField.Flags.ManageGuild)
  return isOwner || isAdmin || canManageServer
}

export async function resolveGuildMessageMember(
  message: Message,
): Promise<GuildMemberType | null> {
  if (!message.guild) return null
  if (message.member) return message.member
  // Webhook posts (GitHub, CI, alerts) have no guild member behind them, so
  // they can never hold a role. Not a denial worth a warning.
  if (message.webhookId) return null

  const fetchedMember = await message.guild.members
    .fetch(message.author.id)
    .catch((e) => new Error('Failed to fetch guild member', { cause: e }))
  if (fetchedMember instanceof Error) {
    discordLogger.warn(
      `[PERMISSION] Denying message ${message.id}: ${fetchedMember.message} (${describeFetchError(fetchedMember.cause)})`,
    )
    return null
  }

  return fetchedMember
}

/** Status and code of a failed Discord REST call, so a transient failure is distinguishable from "not a member". */
export function describeFetchError(cause: unknown): string {
  if (!cause || typeof cause !== 'object') return String(cause)
  const { status, code, message } = cause as { status?: unknown; code?: unknown; message?: unknown }
  const parts = [status !== undefined && `status ${status}`, code !== undefined && `code ${code}`, typeof message === 'string' && message]
  return parts.filter(Boolean).join(', ') || 'unknown error'
}

function hasAnyRoleByName(
  member: GuildMemberType | APIInteractionGuildMember,
  guild: Guild | null | undefined,
  ...roleNames: string[]
): boolean {
  const names = new Set(roleNames.map((name) => name.toLowerCase()))

  if (member instanceof GuildMember) {
    return member.roles.cache.some((role) => names.has(role.name.toLowerCase()))
  }

  if (!guild) {
    return false
  }

  const roleIds = Array.isArray(member.roles) ? member.roles : []
  for (const roleId of roleIds) {
    const role = guild.roles.cache.get(roleId)
    if (role && names.has(role.name.toLowerCase())) {
      return true
    }
  }
  return false
}

/**
 * Check for the global or per-bot deny role so callers can distinguish a block
 * from a missing access role.
 */
export function hasNoRoadieRole(
  member: GuildMemberType | APIInteractionGuildMember | null,
  guild?: Guild | null,
): boolean {
  return !!member && hasAnyRoleByName(member, guild, 'no-roadie', `no-${store.getState().accessRole}`)
}

/**
 * React to a thread's starter message with an emoji.
 * Thread ID equals the starter message ID in Discord.
 */
export async function reactToThread({
  rest,
  threadId,
  channelId,
  emoji,
}: {
  rest: RESTType
  threadId: string
  /** Parent channel ID where the thread starter message lives.
   * If not provided, fetches the thread info from Discord API to resolve it. */
  channelId?: string
  emoji: string
}): Promise<void> {
  const parentChannelId = await (async () => {
    if (channelId) {
      return channelId
    }
    // Fetch the thread to get its parent channel ID
    const threadResult = await (rest.get(Routes.channel(threadId)) as Promise<{
        parent_id?: string
      }>).catch((e) => new DiscordOperationError({ operation: 'fetchThreadStarter', cause: e }))
    if (threadResult instanceof Error) {
      discordLogger.warn(
        `Failed to fetch thread ${threadId}:`,
        threadResult.message,
      )
      return null
    }
    return threadResult.parent_id || null
  })()

  if (!parentChannelId) {
    discordLogger.warn(
      `Could not resolve parent channel for thread ${threadId}`,
    )
    return
  }

  // React to the thread starter message in the parent channel.
  // Thread ID equals the starter message ID for threads created from messages.
  const result = await rest.put(
    Routes.channelMessageOwnReaction(
      parentChannelId,
      threadId,
      encodeURIComponent(emoji),
    ),
  ).catch((e) => new DiscordOperationError({ operation: 'addReaction', cause: e }))
  if (result instanceof Error) {
    discordLogger.warn(
      `Failed to react to thread ${threadId} with ${emoji}:`,
      result.message,
    )
  }
}

export async function archiveThread({
  rest,
  threadId,
  parentChannelId,
  sessionId,
  client,
  archiveDelay = 0,
}: {
  rest: RESTType
  threadId: string
  parentChannelId?: string
  sessionId?: string
  client?: AgentBackend | null
  archiveDelay?: number
}): Promise<void> {
  await reactToThread({
    rest,
    threadId,
    channelId: parentChannelId,
    emoji: '📁',
  })

  if (client && sessionId) {
    const updateResult = await (async () => {
        // Rejections were ignored here before; only transport failures warned.
        const session = await client.sessions.get({ sessionId })
        if (session instanceof Error) {
          if (session instanceof AgentRequestError) return
          throw session
        }
        if (!session) {
          return
        }
        const currentTitle = session.title || ''
        const newTitle = currentTitle.startsWith('📁')
          ? currentTitle
          : `📁 ${currentTitle}`.trim()
        const updated = await client.sessions.setTitle?.({ sessionId, title: newTitle })
        if (updated instanceof Error && !(updated instanceof AgentRequestError)) throw updated
    })().catch((e) => new Error('Failed to update session title', { cause: e }))
    if (updateResult instanceof Error) {
      discordLogger.warn(`[archive-thread] ${updateResult.message}`)
    }
  }

  if (archiveDelay > 0) {
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        resolve()
      }, archiveDelay)
    })
  }

  await rest.patch(Routes.channel(threadId), {
    body: { archived: true },
  })
}

export const DISCORD_THREAD_RENAME_TIMEOUT_MS = 3000

// Discord rename can hang on the 3rd call (~2 per 10 min). Race so it never blocks.
export async function raceDiscordRename<T>({
  rename,
  timeoutMs = DISCORD_THREAD_RENAME_TIMEOUT_MS,
}: {
  rename: Promise<T>
  timeoutMs?: number
}): Promise<T | 'timeout'> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return Promise.race([
    rename,
    new Promise<'timeout'>((resolve) => {
      timeoutSignal.addEventListener('abort', () => {
        resolve('timeout')
      })
    }),
  ])
}

/**
 * Add a user as a thread member so the thread shows up in their Discord left
 * sidebar. Discord only lists threads you are a member of, so a scheduled
 * reminder posted into a thread the user never joined (or already left) can
 * fire completely unnoticed.
 *
 * Do NOT add unarchive logic here. The Discord docs imply archived threads
 * reject member changes with `50083: Thread is archived`, but that was verified
 * against the real API and it is wrong for unlocked threads:
 *   - PUT thread-members on an archived unlocked thread succeeds
 *   - POST message to an archived unlocked thread succeeds and auto-unarchives
 * So callers that add the member and then post get an active thread for free.
 * Locked threads fail either way without MANAGE_THREADS, and unarchiving them
 * needs that same permission, so a pre-emptive PATCH buys nothing but latency.
 *
 * PUT returns 204 both when the user is newly added and when they were already
 * a member, so calling this repeatedly is safe.
 */
export async function ensureThreadMember({
  rest,
  threadId,
  userId,
}: {
  rest: RESTType
  threadId: string
  userId: string
}): Promise<void | Error> {
  const addMemberResult = await rest
    .put(Routes.threadMembers(threadId, userId))
    .catch((error) => {
      return new Error(`Failed to add user ${userId} to thread ${threadId}`, {
        cause: error,
      })
    })
  if (addMemberResult instanceof Error) return addMemberResult
}

export type FooterMentionMember = {
  id: string
  bot?: boolean
  joinedTimestamp?: number | null
}

export function resolveFooterMentionUserId({
  sessionUserId,
  botUserId,
  threadOwnerId,
  members,
}: {
  sessionUserId: string | undefined
  botUserId: string | undefined
  threadOwnerId: string | undefined
  members: FooterMentionMember[]
}): string | undefined {
  if (sessionUserId && sessionUserId !== botUserId) return sessionUserId
  if (!botUserId || threadOwnerId !== botUserId) return undefined
  const humans = members
    .filter((member) => member.id && member.id !== botUserId && member.bot === false)
    .sort((a, b) => {
      const aJoined = a.joinedTimestamp ?? Number.POSITIVE_INFINITY
      const bJoined = b.joinedTimestamp ?? Number.POSITIVE_INFINITY
      if (aJoined !== bJoined) return aJoined - bJoined
      return a.id.localeCompare(b.id)
    })
  return humans[0]?.id
}

function footerMentionMembersFromCache(thread: ThreadChannel): FooterMentionMember[] {
  return [...thread.members.cache.values()].map((member) => ({
    id: member.id,
    bot: member.user?.bot,
    joinedTimestamp: member.joinedTimestamp ?? null,
  }))
}

export async function resolveThreadFooterMentionUserId({
  sessionUserId,
  thread,
}: {
  sessionUserId: string | undefined
  thread: ThreadChannel
}): Promise<string | undefined> {
  const botUserId = thread.client.user?.id
  if (sessionUserId && sessionUserId !== botUserId) return sessionUserId
  if (!botUserId || thread.ownerId !== botUserId) return undefined

  const cached = footerMentionMembersFromCache(thread)
  if (cached.some((member) => member.bot === false && member.id !== botUserId)) {
    return resolveFooterMentionUserId({
      sessionUserId,
      botUserId,
      threadOwnerId: thread.ownerId ?? undefined,
      members: cached,
    })
  }

  const fetched = await thread.members.fetch().catch((e) => {
    return new DiscordOperationError({ operation: 'fetchThreadMembers', cause: e })
  })
  if (fetched instanceof Error) {
    discordLogger.warn(`[FOOTER] Failed to fetch thread members: ${fetched.message}`)
    return resolveFooterMentionUserId({
      sessionUserId,
      botUserId,
      threadOwnerId: thread.ownerId ?? undefined,
      members: cached,
    })
  }

  const members = [...fetched.values()].map((member) => ({
    id: member.id,
    bot: member.user?.bot,
    joinedTimestamp: member.joinedTimestamp ?? null,
  }))
  return resolveFooterMentionUserId({
    sessionUserId,
    botUserId,
    threadOwnerId: thread.ownerId ?? undefined,
    members,
  })
}

/** Remove Discord mentions from text so they don't appear in thread titles */
export function stripMentions(text: string): string {
  return text
    .replace(/<@!?\d+>/g, '') // user mentions
    .replace(/<@&\d+>/g, '') // role mentions
    .replace(/<#\d+>/g, '') // channel mentions
    .replace(/\s+/g, ' ')
    .trim()
}

export const SILENT_MESSAGE_FLAGS = 4 | 4096
// Same as SILENT but without SuppressNotifications - triggers badge/notification
export const NOTIFY_MESSAGE_FLAGS = 4

export function escapeBackticksInCodeBlocks(markdown: string): string {
  const lexer = new Lexer()
  const tokens = lexer.lex(markdown)

  let result = ''

  for (const token of tokens) {
    if (token.type === 'code') {
      const escapedCode = token.text.replace(/`/g, '\\`')
      result += '```' + (token.lang || '') + '\n' + escapedCode + '\n```\n'
    } else {
      result += token.raw
    }
  }

  return result
}

type LineInfo = {
  text: string
  inCodeBlock: boolean
  lang: string
  isOpeningFence: boolean
  isClosingFence: boolean
}

export function splitMarkdownForDiscord({
  content,
  maxLength,
}: {
  content: string
  maxLength: number
}): string[] {
  if (content.length <= maxLength) {
    return [content]
  }

  const lexer = new Lexer()
  const tokens = lexer.lex(content)

  const lines: LineInfo[] = []
  const ensureNewlineBeforeCode = (): void => {
    const last = lines[lines.length - 1]
    if (!last) {
      return
    }
    if (last.text.endsWith('\n')) {
      return
    }
    lines.push({
      text: '\n',
      inCodeBlock: false,
      lang: '',
      isOpeningFence: false,
      isClosingFence: false,
    })
  }
  for (const token of tokens) {
    if (token.type === 'code') {
      ensureNewlineBeforeCode()
      const lang = token.lang || ''
      lines.push({
        text: '```' + lang + '\n',
        inCodeBlock: false,
        lang,
        isOpeningFence: true,
        isClosingFence: false,
      })
      const codeLines = token.text.split('\n')
      for (const codeLine of codeLines) {
        lines.push({
          text: codeLine + '\n',
          inCodeBlock: true,
          lang,
          isOpeningFence: false,
          isClosingFence: false,
        })
      }
      lines.push({
        text: '```\n',
        inCodeBlock: false,
        lang: '',
        isOpeningFence: false,
        isClosingFence: true,
      })
    } else {
      const rawLines = token.raw.split('\n')
      for (let i = 0; i < rawLines.length; i++) {
        const isLast = i === rawLines.length - 1
        const text = isLast ? rawLines[i]! : rawLines[i]! + '\n'
        if (text) {
          lines.push({
            text,
            inCodeBlock: false,
            lang: '',
            isOpeningFence: false,
            isClosingFence: false,
          })
        }
      }
    }
  }

  const chunks: string[] = []
  let currentChunk = ''
  let currentLang: string | null = null

  // helper to split a long line into smaller pieces at word boundaries or hard breaks
  const splitLongLine = (
    text: string,
    available: number,
    inCode: boolean,
  ): string[] => {
    const pieces: string[] = []
    let remaining = text

    while (remaining.length > available) {
      let splitAt = available
      // for non-code, try to split at word boundary
      if (!inCode) {
        const lastSpace = remaining.lastIndexOf(' ', available)
        if (lastSpace > available * 0.5) {
          splitAt = lastSpace + 1
        }
      }
      pieces.push(remaining.slice(0, splitAt))
      remaining = remaining.slice(splitAt)
    }
    if (remaining) {
      pieces.push(remaining)
    }
    return pieces
  }

  const closingFence = '```\n'

  for (const line of lines) {
    // openingFenceSize accounts for the fence text when starting a fresh chunk
    const openingFenceSize =
      currentChunk.length === 0 && (line.inCodeBlock || line.isOpeningFence)
        ? ('```' + line.lang + '\n').length
        : 0
    // When opening fence starts a fresh chunk, its size is in openingFenceSize.
    // Otherwise count it normally so the overflow check doesn't miss the fence text.
    const lineLength =
      line.isOpeningFence && currentChunk.length === 0 ? 0 : line.text.length
    const activeFenceOverhead =
      currentLang !== null || openingFenceSize > 0 ? closingFence.length : 0
    const wouldExceed =
      currentChunk.length +
        openingFenceSize +
        lineLength +
        activeFenceOverhead >
      maxLength

    if (wouldExceed) {
      // handle case where single line is longer than maxLength
      if (line.text.length > maxLength) {
        // first, flush current chunk if any
        if (currentChunk) {
          if (currentLang !== null) {
            currentChunk += '```\n'
          }
          chunks.push(currentChunk)
          currentChunk = ''
        }

        // calculate overhead for code block markers
        const codeBlockOverhead = line.inCodeBlock
          ? ('```' + line.lang + '\n').length + '```\n'.length
          : 0
        // ensure at least 10 chars available, even if maxLength is very small
        const availablePerChunk = Math.max(
          10,
          maxLength - codeBlockOverhead - 50,
        )

        const pieces = splitLongLine(
          line.text,
          availablePerChunk,
          line.inCodeBlock,
        )

        for (let i = 0; i < pieces.length; i++) {
          const piece = pieces[i]!
          if (line.inCodeBlock) {
            chunks.push('```' + line.lang + '\n' + piece + '```\n')
          } else {
            chunks.push(piece)
          }
        }

        currentLang = null
        continue
      }

      // normal case: line fits in a chunk but current chunk would overflow
      if (currentChunk) {
        if (currentLang !== null) {
          currentChunk += '```\n'
        }
        chunks.push(currentChunk)

        if (line.isClosingFence && currentLang !== null) {
          currentChunk = ''
          currentLang = null
          continue
        }

        if (line.inCodeBlock || line.isOpeningFence) {
          const lang = line.lang
          currentChunk = '```' + lang + '\n'
          if (!line.isOpeningFence) {
            currentChunk += line.text
          }
          currentLang = lang
        } else {
          currentChunk = line.text
          currentLang = null
        }
      } else {
        // currentChunk is empty but line still exceeds - shouldn't happen after above check
        const openingFence = line.inCodeBlock || line.isOpeningFence
        const openingFenceSize = openingFence
          ? ('```' + line.lang + '\n').length
          : 0
        if (
          line.text.length + openingFenceSize + activeFenceOverhead >
          maxLength
        ) {
          const fencedOverhead = openingFence
            ? ('```' + line.lang + '\n').length + closingFence.length
            : 0
          const availablePerChunk = Math.max(
            10,
            maxLength - fencedOverhead - 50,
          )
          const pieces = splitLongLine(
            line.text,
            availablePerChunk,
            line.inCodeBlock,
          )
          for (const piece of pieces) {
            if (openingFence) {
              chunks.push('```' + line.lang + '\n' + piece + closingFence)
            } else {
              chunks.push(piece)
            }
          }
          currentChunk = ''
          currentLang = null
        } else {
          if (openingFence) {
            currentChunk = '```' + line.lang + '\n'
            if (!line.isOpeningFence) {
              currentChunk += line.text
            }
            currentLang = line.lang
          } else {
            currentChunk = line.text
            currentLang = null
          }
        }
      }
    } else {
      currentChunk += line.text
      if (line.inCodeBlock || line.isOpeningFence) {
        currentLang = line.lang
      } else if (line.isClosingFence) {
        currentLang = null
      }
    }
  }

  if (currentChunk) {
    if (currentLang !== null) {
      currentChunk += closingFence
    }
    chunks.push(currentChunk)
  }

  return chunks
}

/** Visible text of Components V2 content (text displays), for conversation records. */
function componentsText(components: unknown): string {
  const lines: string[] = []
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk)
    if (!node || typeof node !== 'object') return
    const record = node as Record<string, unknown>
    if (typeof record.content === 'string') lines.push(record.content)
    if (record.components) walk(record.components)
    if (record.accessory) walk(record.accessory)
  }
  walk(components)
  return lines.join('\n')
}

export async function sendThreadMessage(
  thread: ThreadChannel | TextChannel | DMChannel | PartialDMChannel,
  content: string,
  options?: {
    flags?: number
    replyTo?: string
    /** Called once per Discord message the send posts, with the text it shows. */
    onSent?: (message: Message, text: string) => void
  },
): Promise<Message> {
  const MAX_LENGTH = 2000

  // Split content into text and CV2 component segments (tables → Container components)
  const segments = splitTablesFromMarkdown(content)
  const baseFlags = options?.flags ?? SILENT_MESSAGE_FLAGS

  let firstMessage: Message | undefined
  // Only the first message of a split send is anchored as a reply; the
  // continuation chunks follow it directly.
  const replyFields = () =>
    !firstMessage && options?.replyTo
      ? {
          allowedMentions: { parse: [], repliedUser: false },
          reply: { messageReference: options.replyTo, failIfNotExists: false },
        }
      : {}

  for (const segment of segments) {
    if (segment.type === 'components') {
      const message = await thread.send({
        components: segment.components,
        flags: MessageFlags.IsComponentsV2 | baseFlags,
        ...replyFields(),
      })
      options?.onSent?.(message, componentsText(segment.components))
      if (!firstMessage) {
        firstMessage = message
      }
      continue
    }

    // Apply text transformations to text segments
    let text = segment.text
    text = unnestCodeBlocksFromLists(text)
    text = limitHeadingDepth(text)
    text = escapeBackticksInCodeBlocks(text)

    if (!text.trim()) {
      continue
    }

    const sendFlags = options?.flags ?? SILENT_MESSAGE_FLAGS
    const chunks = splitMarkdownForDiscord({
      content: text,
      maxLength: MAX_LENGTH,
    })

    if (chunks.length > 1) {
      discordLogger.log(
        `MESSAGE: Splitting ${text.length} chars into ${chunks.length} messages`,
      )
    }

    for (let chunk of chunks) {
      if (!chunk) {
        continue
      }
      // Safety net: hard-truncate if splitting still produced an oversized chunk
      if (chunk.length > MAX_LENGTH) {
        chunk = chunk.slice(0, MAX_LENGTH - 4) + '...'
      }
      const message = await thread.send({ content: chunk, flags: sendFlags, ...replyFields() })
      options?.onSent?.(message, chunk)
      if (!firstMessage) {
        firstMessage = message
      }
    }
  }

  return firstMessage!
}

export async function sendSessionPartMessage(
  thread: ThreadChannel | TextChannel | DMChannel | PartialDMChannel,
  content: string,
  options?: {
    leadWithBlankLine?: boolean
    flags?: number
    replyTo?: string
    onSent?: (message: Message, text: string) => void
  },
): Promise<Message> {
  return sendThreadMessage(
    thread,
    sessionPartContent({
      content,
      leadWithBlankLine: options?.leadWithBlankLine === true,
    }),
    { flags: options?.flags, replyTo: options?.replyTo, onSent: options?.onSent },
  )
}

export function isThreadChannelType(type: number): boolean {
  return [
    ChannelType.PublicThread,
    ChannelType.PrivateThread,
    ChannelType.AnnouncementThread,
  ].includes(type)
}

/** True for guild text channels and for threads inside them. Commands that
 * only need a guild context should accept both so they also work from threads. */
export function isTextChannelOrThread(type: number): boolean {
  return type === ChannelType.GuildText || isThreadChannelType(type)
}

export async function resolveTextChannel(
  channel: TextChannel | ThreadChannel | null | undefined,
): Promise<TextChannel | null> {
  if (!channel) {
    return null
  }

  if (channel.type === ChannelType.GuildText) {
    return channel
  }

  if (
    channel.type === ChannelType.PublicThread ||
    channel.type === ChannelType.PrivateThread ||
    channel.type === ChannelType.AnnouncementThread
  ) {
    const parentId = channel.parentId
    if (parentId) {
      const parent = await channel.guild.channels.fetch(parentId)
      if (parent?.type === ChannelType.GuildText) {
        return parent
      }
    }
  }

  return null
}

export function escapeDiscordFormatting(text: string): string {
  return text.replace(/```/g, '\\`\\`\\`').replace(/````/g, '\\`\\`\\`\\`')
}

export async function getRoadieMetadata(
  textChannel: Pick<TextChannel, 'id'> | null,
  options?: { inboundResponseOverride?: boolean },
): Promise<{
  projectDirectory?: string
}> {
  if (!textChannel) {
    return {}
  }
  if (applicationDirectory()) {
    if (resolveSendChannel(textChannel.id) instanceof Error &&
      !(options?.inboundResponseOverride && resolveChannelPolicy(textChannel.id))) return {}
    return { projectDirectory: applicationDirectory() }
  }
  const policyDirectory = channelPolicyOverrides(textChannel.id).directory
  if (policyDirectory) return { projectDirectory: policyDirectory }

  const channelConfig = await getChannelDirectory(textChannel.id)

  if (!channelConfig) {
    return {}
  }

  return {
    projectDirectory: channelConfig.directory,
  }
}

/**
 * Resolve project directory from an autocomplete interaction.
 * Uses interaction.channelId (always available from raw payload) instead of
 * interaction.channel (cache-based getter, often null with gateway-proxy).
 * Checks the channel ID directly in DB, then the thread's working directory,
 * then falls back to fetching the channel to resolve thread parent.
 */
export async function resolveProjectDirectoryFromAutocomplete(
  interaction: Pick<AutocompleteInteraction, 'channelId' | 'channel' | 'client'>,
): Promise<string | undefined> {
  const channelId = interaction.channelId

  // Direct channel lookup — works when the command is run from a project text channel
  const channelConfig = await getChannelDirectory(channelId)
  if (channelConfig) {
    return channelConfig.directory
  }

  // A thread bound to a working directory records its project root.
  const threadDir = await getThreadWorkingDirectory(channelId)
  if (threadDir) {
    return threadDir.projectDirectory
  }

  // Thread fallback: resolve parent channel ID and look up its directory.
  // Try cached channel first, then fetch if cache misses (gateway-proxy scenario).
  const cachedParentId = interaction.channel?.isThread() ? interaction.channel.parentId : null
  if (cachedParentId) {
    const parentConfig = await getChannelDirectory(cachedParentId)
    if (parentConfig) {
      return parentConfig.directory
    }
  }

  // Last resort: fetch the channel from Discord API to get parentId for threads
  // when the channel isn't cached at all (common with gateway-proxy).
  if (!cachedParentId) {
    const fetched = await interaction.client.channels.fetch(channelId)
      .catch((e) => new DiscordOperationError({ operation: 'fetchChannel', cause: e }))
    if (!(fetched instanceof Error) && fetched?.isThread() && fetched.parentId) {
      const parentConfig = await getChannelDirectory(fetched.parentId)
      if (parentConfig) {
        return parentConfig.directory
      }
    }
  }

  return undefined
}

/**
 * Resolve the working directory for a channel or thread.
 * Returns both the base project directory (for server init) and the working directory
 * (the thread's bound working directory, otherwise the project directory), so
 * commands like /compact run where the thread works rather than the project root.
 */
export async function resolveWorkingDirectory({
  channel,
}: {
  channel: TextChannel | ThreadChannel
}): Promise<
  | {
      projectDirectory: string
      workingDirectory: string
    }
  | undefined
> {
  const isThread = [
    ChannelType.PublicThread,
    ChannelType.PrivateThread,
    ChannelType.AnnouncementThread,
  ].includes(channel.type)

  const textChannel = isThread
    ? await resolveTextChannel(channel as ThreadChannel)
    : (channel as TextChannel)

  const metadata = await getRoadieMetadata(textChannel)
  if (!metadata.projectDirectory) {
    return undefined
  }

  let workingDirectory = metadata.projectDirectory
  if (isThread && !applicationDirectory()) {
    const threadDir = await getThreadWorkingDirectory(channel.id)
    if (threadDir) {
      workingDirectory = threadDir.workingDirectory
    }
  }

  return {
    projectDirectory: metadata.projectDirectory,
    workingDirectory,
  }
}

// Discord upload size limits per server boost tier (bytes).
// Bots default to 25 MB; boosted servers raise the ceiling.
export const DISCORD_DEFAULT_MAX_FILE_SIZE = 25 * 1024 * 1024

/**
 * Upload files to a Discord thread/channel in a single message.
 * Sending all files in one message causes Discord to display images in a grid layout.
 *
 * Files are validated against the Discord upload size limit before reading them
 * into memory. Pass `maxFileSize` if you know the guild's boost tier limit;
 * otherwise the conservative 25 MB bot default is used.
 */
export async function uploadFilesToDiscord({
  threadId,
  botToken,
  files,
  maxFileSize = DISCORD_DEFAULT_MAX_FILE_SIZE,
}: {
  threadId: string
  botToken: string
  files: string[]
  /** Per-file size limit in bytes. Defaults to 25 MB (bot default). */
  maxFileSize?: number
}): Promise<void> {
  if (files.length === 0) {
    return
  }

  // Fail fast: check file sizes before reading anything into memory
  const sizeLimit = maxFileSize ?? DISCORD_DEFAULT_MAX_FILE_SIZE
  for (const file of files) {
    const stat = fs.statSync(file)
    if (stat.size > sizeLimit) {
      const fileMB = (stat.size / 1024 / 1024).toFixed(1)
      const limitMB = (sizeLimit / 1024 / 1024).toFixed(0)
      throw new Error(
        `File "${path.basename(file)}" is ${fileMB} MB, which exceeds Discord's ${limitMB} MB upload limit`,
      )
    }
  }

  // Build attachments array for all files
  const attachments = files.map((file, index) => ({
    id: index,
    filename: path.basename(file),
  }))

  const formData = new FormData()
  formData.append('payload_json', JSON.stringify({ attachments }))

  // Append each file with its array index, with correct MIME type for grid display
  files.forEach((file, index) => {
    const buffer = fs.readFileSync(file)
    const mimeType = mime.getType(file) || 'application/octet-stream'
    formData.append(
      `files[${index}]`,
      new Blob([buffer], { type: mimeType }),
      path.basename(file),
    )
  })

  const response = await fetch(
    discordApiUrl(`/channels/${threadId}/messages`),
    {
      method: 'POST',
      headers: {
        Authorization: `Bot ${botToken}`,
      },
      body: formData,
    },
  )

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`Discord API error: ${response.status} - ${error}`)
  }
}
