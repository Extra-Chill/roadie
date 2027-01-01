// Roadie's own agent tools, independent of the agent backend:
// - roadie_file_upload: prompts the chat user to upload files via native picker
// - roadie_action_buttons: shows clickable action buttons in the thread
// - roadie_sleep: persist a wake time so the session can sleep hours or days
// - roadie_user_lookup: find guild members' mention IDs without a shell
// - roadie_thread_lookup: find channels and threads by name without a shell
// - roadie_thread_messages: read the session's own Discord thread
// - roadie_thread_attachment: open a file from that thread without a filesystem tool
// - roadie_report_issue: start a report in the configured intake channel
//
// IPC tools talk to the bot via SQLite rows; sleep writes session_sleeps.
// Pi forwards each call to the bot process (./agent-backend/pi/backend.ts).

import dedent from 'string-dedent'
import { z } from 'zod'
import type { DiscordReadMessage } from './discord-channel-reads.js'

const FILE_UPLOAD_TIMEOUT_MS = 6 * 60 * 1000
const DEFAULT_FILE_UPLOAD_MAX_FILES = 5
const ACTION_BUTTON_TIMEOUT_MS = 30 * 1000

/** Plain output, or a titled result with optional base64 image content. */
export type RoadieToolResult = string | { title: string; output: string; images?: Array<{ data: string; mimeType: string }> }

export type RoadieToolContext = { sessionId: string; directory: string }

export type RoadieTool<Args extends z.ZodRawShape = z.ZodRawShape> = {
  name: string
  description: string
  args: Args
  execute(args: z.infer<z.ZodObject<Args>>, context: RoadieToolContext): Promise<RoadieToolResult>
}

function defineTool<Args extends z.ZodRawShape>(tool: RoadieTool<Args>): RoadieTool<Args> {
  return tool
}

async function loadDatabaseModule() {
  // Lazy: tool definitions can load before bot-side Hrana configuration.
  return import('./database.js')
}

async function pollIpcResponse({ id, timeoutMs, intervalMs }: { id: string; timeoutMs: number; intervalMs: number }) {
  const { getIpcRequestById } = await loadDatabaseModule()
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise((resolve) => {
      setTimeout(resolve, intervalMs)
    })
    const updated = await getIpcRequestById({ id })
    if (!updated || updated.status === 'cancelled') return 'cancelled' as const
    if (updated.response) return updated.response
  }
  return 'timeout' as const
}

export const roadieFileUpload = defineTool({
  name: 'roadie_file_upload',
  description:
    'Prompt the chat user to upload files using a native file picker modal. ' +
    'The user sees a button, clicks it, and gets a file upload dialog. ' +
    'Returns the local attachment paths of downloaded files. ' +
    'Use this when you need the user to provide files (images, documents, configs, etc.). ' +
    'You MUST call roadie_file_upload LAST, after ALL text.',
  args: {
    prompt: z.string().describe('Message shown to the user explaining what files to upload'),
    maxFiles: z.number().min(1).max(10).optional().describe('Maximum number of files the user can upload (1-10, default 5)'),
  },
  async execute({ prompt, maxFiles }, context) {
    const { getThreadIdBySessionId, createIpcRequest } = await loadDatabaseModule()
    const threadId = await getThreadIdBySessionId(context.sessionId)
    if (!threadId) return 'Could not find thread for current session'
    const ipcRow = await createIpcRequest({
      type: 'file_upload',
      sessionId: context.sessionId,
      threadId,
      payload: JSON.stringify({ prompt, maxFiles: maxFiles || DEFAULT_FILE_UPLOAD_MAX_FILES, directory: context.directory }),
    })
    const response = await pollIpcResponse({ id: ipcRow.id, timeoutMs: FILE_UPLOAD_TIMEOUT_MS, intervalMs: 300 })
    if (response === 'cancelled') return 'File upload was cancelled'
    if (response === 'timeout') return 'File upload timed out - user did not upload files within the time limit'
    const parsed = JSON.parse(response) as { filePaths?: string[]; error?: string }
    if (parsed.error) return `File upload failed: ${parsed.error}`
    const filePaths = parsed.filePaths || []
    if (filePaths.length === 0) return 'No files were uploaded (user may have cancelled or sent a new message)'
    return `Files uploaded successfully:\n${filePaths.join('\n')}`
  },
})

export const roadieActionButtons = defineTool({
  name: 'roadie_action_buttons',
  description: dedent`
    Show action buttons in the current chat thread for quick confirmations.
    Use this when the user can respond by clicking one of up to 3 buttons.
    Prefer a single button whenever possible.
    Default color is white (same visual style as permission deny button).
    Use \`question\` for more than 3 options.
    Put everything the user should read before clicking (explanation, links,
    codes, instructions) exclusively in \`message\`. Roadie posts it verbatim
    ahead of the buttons. Call roadie_action_buttons LAST.

    Examples:
    - message: "Deploy **v2.3** to production?"
      buttons: [{"label":"Yes, proceed"}]
    - message: "Open https://example.com/approve and approve the request, then click below."
      buttons: [{"label":"Approved","color":"green"}]
  `,
  args: {
    message: z.string().min(1).describe('Markdown the user reads with the buttons, posted verbatim. Put the complete button explanation, including every link, code and instruction, exclusively in this argument.'),
    buttons: z
      .array(
        z.object({
          label: z.string().min(1).max(80).describe('Button label shown to the user (1-80 chars)'),
          color: z.enum(['white', 'blue', 'green', 'red']).optional().describe('Optional button color. white is default and preferred for most confirmations.'),
        }),
      )
      .min(1)
      .max(3)
      .describe('Array of 1-3 action buttons. Prefer one button whenever possible.'),
  },
  async execute({ buttons }, context) {
    const { getThreadIdBySessionId, createIpcRequest } = await loadDatabaseModule()
    const threadId = await getThreadIdBySessionId(context.sessionId)
    if (!threadId) return 'Could not find thread for current session'
    const ipcRow = await createIpcRequest({
      type: 'action_buttons',
      sessionId: context.sessionId,
      threadId,
      payload: JSON.stringify({ buttons, directory: context.directory }),
    })
    const response = await pollIpcResponse({ id: ipcRow.id, timeoutMs: ACTION_BUTTON_TIMEOUT_MS, intervalMs: 200 })
    if (response === 'cancelled') return 'Action button request was cancelled'
    if (response === 'timeout') return 'Action button request timed out'
    const parsed = JSON.parse(response) as { ok?: boolean; error?: string }
    if (parsed.error) return `Action button request failed: ${parsed.error}`
    return `Action button(s) shown: ${buttons.map((button) => button.label).join(', ')}`
  },
})

export const roadieSleep = defineTool({
  name: 'roadie_sleep',
  description: dedent`
    Sleep this session until a future time. Roadie wakes the same session later.
    Scheduling again replaces the pending wait.
    Use this to wait hours or days for CI, a deploy, a date, or any later event.
    The sleep is stored in SQLite and survives bot restarts.

    Pass exactly one timing argument: duration (2h, 30m, 1d) or until
    (UTC ISO ending with Z). You MUST call roadie_sleep LAST, after ALL text.
    End the turn immediately after the call.

    Resume the waited work only on a wake prompt starting with
    "Woke after sleeping until". New messages do not cancel the wait.
    Use roadie_cancel_sleep if the wake is no longer needed.
  `,
  args: {
    duration: z.string().optional().describe('Relative wait. Examples: 30s, 2h, 1d. Use duration as the sole timing argument for a relative wait.'),
    until: z.string().optional().describe('UTC ISO date ending with Z. Example: 2026-08-20T09:00:00Z. Use until as the sole timing argument for an absolute wake time.'),
    reason: z.string().optional().describe('Short, public reason for the wait.'),
    notes: z.string().optional().describe('Private continuation notes returned only to the agent at wake time.'),
  },
  async execute({ duration, until, reason, notes }, context) {
    const { parseSleepWakeAt, formatSessionSleepToolOutput } = await import('./task-schedule.js')
    const { formatChatTime } = await import('./message-formatting.js')
    const wakeAt = parseSleepWakeAt({ duration, until, now: new Date() })
    if (wakeAt instanceof Error) return wakeAt.message
    const { getThreadIdBySessionId, upsertSessionSleep } = await loadDatabaseModule()
    // Only a check that a thread owns this session: subagents have none.
    // The wake resolves the thread again at delivery time, so nothing
    // here can go stale if the session is rebound later.
    const threadId = await getThreadIdBySessionId(context.sessionId)
    if (!threadId) return 'sleep is only available in the main session'
    reason = reason?.trim().replace(/\s+/g, ' ').slice(0, 80)
    await upsertSessionSleep({ sessionId: context.sessionId, wakeAt, reason, notes })
    // The title carries the resolved absolute time so the chat shows the
    // real wake instant instead of a relative input like "2h".
    return { title: `until ${formatChatTime(wakeAt)}`, output: formatSessionSleepToolOutput({ wakeAt, reason }) }
  },
})

export const roadieCancelSleep = defineTool({
  name: 'roadie_cancel_sleep',
  description: 'Cancel the pending wake for this session, if it is no longer needed.',
  args: {},
  async execute(_args, context) {
    const { getThreadIdBySessionId, getSessionSleep, cancelSessionSleepForThread } = await loadDatabaseModule()
    const threadId = await getThreadIdBySessionId(context.sessionId)
    const sleep = threadId && await getSessionSleep({ sessionId: context.sessionId })
    const cancelled = sleep && await cancelSessionSleepForThread({ threadId, deliveryId: sleep.delivery_id })
    return cancelled ? 'Pending wake cancelled.' : 'No pending wake to cancel.'
  },
})

const USER_LOOKUP_LIMIT = 20

/**
 * Side effects of roadie_user_lookup, injectable for tests. The guild always
 * comes from the session's own thread, never from model input, so a lookup
 * stays scoped to the guild the session lives in.
 */
export type UserLookupDeps = {
  getThreadId(sessionId: string): Promise<string | undefined>
  getGuildId(threadId: string): Promise<string | undefined | Error>
  searchMembers(args: { guildId: string; query: string; limit: number }): Promise<unknown | Error>
}

/**
 * Bot-side Discord REST access shared by the lookup tools. Tool calls run
 * inside the bot process (the backend forwards them there), so the bot's own
 * credentials do the lookup, same as the `roadie user|thread|channel list`
 * commands.
 */
async function guildLookupClient() {
  const { Routes, createDiscordRest } = await import('./discord-urls.js')
  const { readRoadieSecret } = await import('./config.js')
  const { getThreadIdBySessionId, getBotToken } = await loadDatabaseModule()
  let rest: ReturnType<typeof createDiscordRest> | undefined
  const getRest = async () => {
    if (rest) return rest
    const token = readRoadieSecret('ROADIE_BOT_TOKEN') || (await getBotToken().catch(() => undefined))?.token
    if (!token) return new Error('No bot token available for lookup')
    rest = createDiscordRest(token)
    return rest
  }
  return {
    Routes,
    getRest,
    getThreadId: async (sessionId: string) => (await getThreadIdBySessionId(sessionId)) ?? undefined,
    async getGuildId(threadId: string): Promise<string | undefined | Error> {
      const client = await getRest()
      if (client instanceof Error) return client
      const channel = await client.get(Routes.channel(threadId)).catch((cause: unknown) => new Error('Could not fetch thread', { cause }))
      if (channel instanceof Error) return channel
      const guildId = typeof channel === 'object' && channel !== null ? Reflect.get(channel, 'guild_id') : undefined
      return typeof guildId === 'string' ? guildId : undefined
    },
  }
}

async function defaultUserLookupDeps(): Promise<UserLookupDeps> {
  const { Routes, getRest, getThreadId, getGuildId } = await guildLookupClient()
  return {
    getThreadId,
    getGuildId,
    async searchMembers({ guildId, query, limit }) {
      const client = await getRest()
      if (client instanceof Error) return client
      return client
        .get(Routes.guildMembersSearch(guildId), { query: new URLSearchParams({ query, limit: String(limit) }) })
        .catch((cause: unknown) => new Error('Discord member search failed', { cause }))
    },
  }
}

/** Resolve guild members matching `query` in the guild of the session's thread. */
export async function lookupThreadGuildUsers({ query, sessionId, deps }: { query: string; sessionId: string; deps: UserLookupDeps }): Promise<string> {
  const { isDiscordMemberLookupUnavailable, formatMemberLookupUnavailableMessage, isGuildMemberSearchResult } = await import('./cli-runner.js')
  const trimmed = query.trim()
  if (!trimmed) return 'Provide a non-empty name fragment to search for'
  const threadId = await deps.getThreadId(sessionId)
  if (!threadId) return 'Could not find thread for current session; user lookup is only available in a chat thread'
  const guildId = await deps.getGuildId(threadId)
  if (guildId instanceof Error) return `User lookup failed: ${guildId.message}`
  if (!guildId) return 'This thread is not in a Discord server, so there are no guild members to look up'
  const result = await deps.searchMembers({ guildId, query: trimmed, limit: USER_LOOKUP_LIMIT })
  if (result instanceof Error) {
    if (isDiscordMemberLookupUnavailable(result) || (result.cause instanceof Error && isDiscordMemberLookupUnavailable(result.cause))) {
      return `${formatMemberLookupUnavailableMessage()}\nIn chat, mention a known user ID from chat metadata as <@ID>.`
    }
    return `User lookup failed: ${result.message}`
  }
  const members = (Array.isArray(result) ? result : [])
    .filter((member): member is object => typeof member === 'object' && member !== null)
    .filter(isGuildMemberSearchResult)
    .slice(0, USER_LOOKUP_LIMIT)
  if (members.length === 0) return `No users found matching "${trimmed}"`
  const lines = members.map((member) => {
    const displayName = member.nick || member.user.global_name || member.user.username
    return `${displayName} (ID: ${member.user.id}) - mention: <@${member.user.id}>`
  })
  return `Found ${members.length} users matching "${trimmed}":\n${lines.join('\n')}`
}

export const roadieUserLookup = defineTool({
  name: 'roadie_user_lookup',
  description: dedent`
    Look up members of this thread's Discord server by name to get their
    user ID and mention. Use it to ping someone who has not spoken in the
    thread: put the returned <@ID> mention in your reply.
    Prefer IDs already in chat metadata. Returns at most 20 matches.
  `,
  args: {
    query: z.string().min(1).describe('Name fragment to search for (username, display name or nickname).'),
  },
  async execute({ query }, context) {
    return lookupThreadGuildUsers({ query, sessionId: context.sessionId, deps: await defaultUserLookupDeps() })
  },
})

const THREAD_LOOKUP_LIMIT = 25

/** Discord channel types the lookup reports. Private threads are never listed. */
const CHANNEL_KIND: Record<number, string> = { 0: 'text', 2: 'voice', 5: 'announcement', 13: 'stage', 15: 'forum', 16: 'media' }
const PUBLIC_THREAD_TYPES = new Set([10, 11])

/**
 * Side effects of roadie_thread_lookup, injectable for tests. Like
 * roadie_user_lookup, the guild always comes from the session's own thread.
 */
export type ThreadLookupDeps = {
  getThreadId(sessionId: string): Promise<string | undefined>
  getGuildId(threadId: string): Promise<string | undefined | Error>
  listChannels(guildId: string): Promise<unknown | Error>
  listActiveThreads(guildId: string): Promise<unknown | Error>
}

async function defaultThreadLookupDeps(): Promise<ThreadLookupDeps> {
  const { Routes, getRest, getThreadId, getGuildId } = await guildLookupClient()
  return {
    getThreadId,
    getGuildId,
    async listChannels(guildId) {
      const client = await getRest()
      if (client instanceof Error) return client
      return client.get(Routes.guildChannels(guildId)).catch((cause: unknown) => new Error('Could not list channels', { cause }))
    },
    async listActiveThreads(guildId) {
      const client = await getRest()
      if (client instanceof Error) return client
      return client.get(Routes.guildActiveThreads(guildId)).catch((cause: unknown) => new Error('Could not list active threads', { cause }))
    },
  }
}

type GuildChannel = { id: string; name: string; type: number; parent_id?: string | null }

function asGuildChannels(value: unknown): GuildChannel[] {
  return (Array.isArray(value) ? value : []).filter((entry): entry is GuildChannel => {
    return typeof entry === 'object' && entry !== null
      && typeof Reflect.get(entry, 'id') === 'string'
      && typeof Reflect.get(entry, 'name') === 'string'
      && typeof Reflect.get(entry, 'type') === 'number'
  })
}

/**
 * Find channels and active public threads whose name contains every word of
 * `query`, in the guild of the session's thread. Returns names and mentions
 * only, never message content.
 */
export async function lookupThreadGuildChannels({ query, sessionId, deps }: { query: string; sessionId: string; deps: ThreadLookupDeps }): Promise<string> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return 'Provide a non-empty name fragment to search for'
  const threadId = await deps.getThreadId(sessionId)
  if (!threadId) return 'Could not find thread for current session; thread lookup is only available in a chat thread'
  const guildId = await deps.getGuildId(threadId)
  if (guildId instanceof Error) return `Thread lookup failed: ${guildId.message}`
  if (!guildId) return 'This thread is not in a Discord server, so there are no channels to look up'
  const [channelsResult, threadsResult] = await Promise.all([deps.listChannels(guildId), deps.listActiveThreads(guildId)])
  if (channelsResult instanceof Error) return `Thread lookup failed: ${channelsResult.message}`
  const channels = asGuildChannels(channelsResult)
  const names = new Map(channels.map((channel) => [channel.id, channel.name]))
  const threads = threadsResult instanceof Error ? [] : asGuildChannels(
    typeof threadsResult === 'object' && threadsResult !== null ? Reflect.get(threadsResult, 'threads') : [],
  )
  const matches = (name: string) => {
    const lower = name.toLowerCase()
    return words.every((word) => lower.includes(word))
  }
  const lines = [
    ...channels
      .filter((channel) => CHANNEL_KIND[channel.type] && matches(channel.name))
      .map((channel) => `#${channel.name} (${CHANNEL_KIND[channel.type]} channel, ID: ${channel.id}) - link: <#${channel.id}>`),
    ...threads
      .filter((thread) => PUBLIC_THREAD_TYPES.has(thread.type) && matches(thread.name))
      .map((thread) => {
        const parent = thread.parent_id ? names.get(thread.parent_id) : undefined
        const where = parent ? ` in #${parent}` : ''
        return `${thread.name} (thread${where}, ID: ${thread.id}${thread.parent_id ? `, channel ID: ${thread.parent_id}` : ''}) - link: <#${thread.id}>`
      }),
  ]
  const note = threadsResult instanceof Error ? `\n(Active threads could not be listed: ${threadsResult.message})` : ''
  if (lines.length === 0) return `No channels or active threads found matching "${query.trim()}". Archived threads are not searched.${note}`
  const shown = lines.slice(0, THREAD_LOOKUP_LIMIT)
  const more = lines.length > shown.length ? `\n(${lines.length - shown.length} more; narrow the query)` : ''
  return `Found ${lines.length} matching "${query.trim()}":\n${shown.join('\n')}${more}${note}`
}

export const roadieThreadLookup = defineTool({
  name: 'roadie_thread_lookup',
  description: dedent`
    Find channels and active threads in this thread's Discord server by
    name, to get their IDs and <#ID> links. Every word of the query must
    appear in the name (case-insensitive). Put the <#ID> link in your reply
    so people can click through. Archived and private
    threads are outside the search scope. Returns at most 25 matches.
  `,
  args: {
    query: z.string().min(1).describe('Words from the channel or thread name, e.g. "fully loaded".'),
  },
  async execute({ query }, context) {
    return lookupThreadGuildChannels({ query, sessionId: context.sessionId, deps: await defaultThreadLookupDeps() })
  },
})

const THREAD_MESSAGES_MAX_LIMIT = 50

export type ThreadMessagesDeps = {
  getThreadId(sessionId: string): Promise<string | undefined>
  readMessages(args: { channelId: string; limit: number; before?: string }): Promise<DiscordReadMessage[] | Error>
}

const DISCORD_SNOWFLAKE = /^\d{1,20}$/
const DISCORD_THREAD_ONLY = 'This tool is only available in a Discord thread session'

async function threadReadClient() {
  const { ChannelType } = await import('./discord-urls.js')
  const { Routes, getRest, getThreadId } = await guildLookupClient()
  return {
    Routes,
    getThreadId,
    async getThreadRest(threadId: string) {
      const rest = await getRest()
      if (rest instanceof Error) return rest
      const channel = await rest.get(Routes.channel(threadId))
        .catch((cause: unknown) => new Error('Could not fetch thread', { cause }))
      if (channel instanceof Error) return channel
      const type = typeof channel === 'object' && channel !== null ? Reflect.get(channel, 'type') : undefined
      if (type !== ChannelType.PublicThread && type !== ChannelType.PrivateThread && type !== ChannelType.AnnouncementThread) {
        return new Error('This session is not in a Discord thread')
      }
      return rest
    },
  }
}

async function defaultThreadMessagesDeps(): Promise<ThreadMessagesDeps> {
  const { readChannelMessages } = await import('./discord-channel-reads.js')
  const { getThreadId, getThreadRest } = await threadReadClient()
  return {
    getThreadId,
    async readMessages(args) {
      const rest = await getThreadRest(args.channelId)
      return rest instanceof Error ? rest : readChannelMessages({ rest, ...args })
    },
  }
}

export async function readOwnThreadMessages({ sessionId, limit, before, deps }: {
  sessionId: string; limit?: number; before?: string; deps: ThreadMessagesDeps
}): Promise<string> {
  const { clampReadLimit } = await import('./discord-channel-reads.js')
  const { findInboundAttachment } = await import('./inbound-attachments.js')
  const threadId = await deps.getThreadId(sessionId)
  if (!threadId || !DISCORD_SNOWFLAKE.test(threadId)) return DISCORD_THREAD_ONLY
  const messages = await deps.readMessages({ channelId: threadId, before, limit: Math.min(THREAD_MESSAGES_MAX_LIMIT, clampReadLimit(limit)) })
  if (messages instanceof Error) return `Thread read failed: ${messages.message}`
  return JSON.stringify(await Promise.all(messages.map(async ({ id, author, timestamp, content, files }) => ({
    id, author, timestamp, content,
    attachments: await Promise.all(files.map(async (file) => ({
      id: file.id, filename: file.filename, url: file.url, contentType: file.contentType, size: file.size,
      localPath: await findInboundAttachment({ sessionId, threadId }, id, file),
    }))),
  }))))
}

export const roadieThreadMessages = defineTool({
  name: 'roadie_thread_messages',
  description: dedent`
    Read recent messages and their current attachments in this session's own
    Discord thread. Use this to check what remains after an edit or recover
    missed context. Results are oldest first within each page; pass the oldest
    message ID as before to read an earlier page. Open files with
    roadie_thread_attachment using the message ID and attachment ID.
  `,
  args: {
    limit: z.number().int().min(1).optional().describe('Number of messages (default 20, capped at 50).'),
    before: z.string().regex(/^\d{1,20}$/).optional().describe('Read messages older than this Discord message ID.'),
  },
  async execute({ limit, before }, context) {
    return readOwnThreadMessages({ limit, before, sessionId: context.sessionId, deps: await defaultThreadMessagesDeps() })
  },
})

export const roadieThreadAttachment = defineTool({
  name: 'roadie_thread_attachment',
  description: dedent`
    Use this tool to open attachments directly from this session's own Discord
    thread. Pass the message ID and either the attachment ID
    (preferred) or exact filename from roadie_thread_messages. Returns small
    images and a bounded text preview in-band; other files return metadata only.
    For deleted messages, use the attachment ID to check the ingress cache.
  `,
  args: {
    messageId: z.string().regex(DISCORD_SNOWFLAKE).describe('Discord message ID.'),
    attachmentId: z.string().regex(DISCORD_SNOWFLAKE).optional().describe('Discord attachment ID; takes precedence over filename.'),
    filename: z.string().min(1).optional().describe('Exact filename, when the attachment ID is unknown.'),
  },
  async execute({ messageId, attachmentId, filename }, { sessionId }) {
    if (!attachmentId && !filename) return 'Pass either attachmentId or filename.'
    const { Routes, getThreadId, getThreadRest } = await threadReadClient()
    const threadId = await getThreadId(sessionId)
    if (!threadId || !DISCORD_SNOWFLAKE.test(threadId)) return DISCORD_THREAD_ONLY
    const rest = await getThreadRest(threadId)
    if (rest instanceof Error) return `Thread read failed: ${rest.message}`
    const { RESTJSONErrorCodes } = await import('./discord-urls.js')
    const { openThreadAttachment, openDeletedThreadAttachment } = await import('./thread-attachment.js')
    const scope = { sessionId, threadId }
    let payload: unknown
    try {
      payload = await rest.get(Routes.channelMessage(threadId, messageId))
    } catch (cause) {
      if (typeof cause === 'object' && cause !== null && Reflect.get(cause, 'code') === RESTJSONErrorCodes.UnknownMessage) {
        return attachmentId
          ? openDeletedThreadAttachment(scope, messageId, attachmentId)
          : 'Message is unavailable. Pass its attachmentId to check the cache.'
      }
      return 'Thread read failed: Could not fetch message.'
    }
    const { parseChannelMessages } = await import('./discord-channel-reads.js')
    const [message] = parseChannelMessages([payload])
    if (message?.id !== messageId) return 'Thread read failed: Could not fetch message.'
    const matches = message.files.filter((file) => attachmentId ? file.id === attachmentId : file.filename === filename)
    if (matches.length > 1) return 'More than one attachment has that filename. Pass the attachmentId for the desired file.'
    const [file] = matches
    if (!file) return 'No matching attachment on that message in this thread.'
    return openThreadAttachment(scope, messageId, file)
  },
})

export const roadieReportIssue = defineTool({
  name: 'roadie_report_issue',
  description: 'Report a bug or tooling gap directly to the configured intake channel. Limit the report to information suitable for sharing in that channel.',
  args: {
    title: z.string().trim().min(1).max(100).describe('Short report title.'),
    body: z.string().trim().min(1).max(16_000).describe('Report details, including the problem and relevant context.'),
  },
  async execute({ title, body }, { sessionId }) {
    const { reportIssue, botReportIssueDeps } = await import('./roadie-report-issue.js')
    return reportIssue({ title, body, sessionId, deps: botReportIssueDeps() })
  },
})

export const ROADIE_TOOLS: RoadieTool[] = [roadieFileUpload, roadieActionButtons, roadieSleep, roadieCancelSleep, roadieUserLookup, roadieThreadLookup, roadieThreadMessages, roadieThreadAttachment, roadieReportIssue] as unknown as RoadieTool[]

/** Name, description and JSON Schema of each tool, for backends that register tools by schema. */
export function roadieToolSchemas(): Array<{ name: string; description: string; parameters: Record<string, unknown> }> {
  return ROADIE_TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: z.toJSONSchema(z.object(tool.args)) as Record<string, unknown>,
  }))
}

/** Validate and run a tool by name. Unknown tools and bad arguments come back as an Error. */
export async function runRoadieTool({ name, args, context }: { name: string; args: unknown; context: RoadieToolContext }): Promise<RoadieToolResult | Error> {
  const tool = ROADIE_TOOLS.find((candidate) => candidate.name === name)
  if (!tool) return new Error(`Unknown Roadie tool ${name}`)
  const parsed = z.object(tool.args).safeParse(args)
  if (!parsed.success) return new Error(`Invalid arguments for ${name}: ${parsed.error.message}`)
  return tool.execute(parsed.data, context).catch((cause: unknown) => new Error(`${name} failed`, { cause }))
}
