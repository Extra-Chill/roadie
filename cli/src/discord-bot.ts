// Core Discord bot module that handles message events and bot lifecycle.
// Bridges Discord messages to agent sessions, manages voice connections,
// and orchestrates the main event loop for the Roadie bot.
import { resolveAgentSendPerson } from './session-handler/agent-send-person.js'
import { readInjectedPromptCard } from './prompt-cards.js'
//
// Shutdown resilience: during self-restart (gateway reconnect limit, SIGUSR2),
// discord.js can still fire errors from pending async operations (DNS lookups,
// WebSocket frames) after the client is destroyed. The uncaughtException handler
// suppresses these when shuttingDown is already set, and we removeAllListeners()
// before destroying the client to prevent late events from becoming uncaught.

declare global {
  // eslint-disable-next-line no-var
  var shuttingDown: boolean | undefined
}

import { doAction } from './hooks.js'
import { createShutdown } from './child-process-lifecycle.js'
import { stopActiveChatPlatforms } from './chat-platform/registry.js'
import { mergeInterruptedSessions, recordInterruptedSessions } from './service-lifecycle.js'
import { operatorRequestContinuations } from './operator-requests.js'
import { DiscordOperationError } from './errors.js'
import { isOrphanedGatewayHandshakeError } from './gateway-handshake-error.js'
import {
  initDatabase,
  closeDatabase,
  getThreadWorkingDirectory,
  getThreadSession,
  getChannelAgent,
  setThreadSession,
  getChannelDirectory,
  cancelAllPendingIpcRequests,
  cleanupDeletedThread,
  clearGuildCategoryByChannelId,
  consumeSessionSleepWake,
  deleteChannelDirectoryById,
  findChannelsByDirectory,
  isCurrentThreadSessionBinding,
  setThreadWorkingDirectory,
} from './database.js'
import { isRetiredSession, disconnectAgentBackend } from './agent-backend/registry.js'
import { resolveSessionWorkingDirectory, git } from './git-utils.js'
import {
  escapeBackticksInCodeBlocks,
  splitMarkdownForDiscord,
  sendThreadMessage,
  SILENT_MESSAGE_FLAGS,
  NOTIFY_MESSAGE_FLAGS,
  reactToThread,
  stripMentions,
  hasRoadieBotPermission,
  hasRoadieShellPermission,
  hasNoRoadieRole,
  resolveGuildMessageMember,
  resolveWorkingDirectory,
} from './discord-utils.js'
import {
  getSystemMessage,
  isInjectedPromptMarker,
  type ThreadStartMarker,
} from './system-message.js'
import YAML from 'yaml'
import { getFileAttachments, getStarterMessageText, getTextAttachments, isMissingReadableMessageContent, resolveContentMentions } from './message-formatting.js'
import {
  admitsDiscordContextAuthor,
  preprocessWithInboundCache,
  preprocessExistingThreadMessage,
  preprocessNewThreadMessage,
  preprocessChannelMessage,
  resolveMessagePrompt,
} from './message-preprocessing.js'
import { cancelPendingQuestion, hasPendingQuestionForThread } from './commands/ask-question.js'
import { cancelPendingFileUpload } from './commands/file-upload.js'
import { cancelPendingPermission } from './commands/permissions.js'
import { cancelHtmlActionsForThread } from './html-actions.js'
import {
  ensureRoadieCategory,
  createProjectChannels,
  getChannelsWithDescriptions,
  type ChannelWithTags,
} from './channel-management.js'
import {
  type SessionStartSourceContext,
} from './session-handler/model-utils.js'
import {
  getRuntime,
  getOrCreateRuntime,
  disposeRuntime,
  getRuntimeThreadIdsForChannel,
  restorePersistedLocalQueues,
  resumeInterruptedSessions,
  snapshotBusyRuntimes,
} from './session-handler/runtime-registry.js'
import {
  reserveThreadIngress,
  runInThreadIngressSlot,
} from './session-handler/thread-ingress.js'
import { rawShellRefusal, runShellCommand } from './commands/run-command.js'
import { getRoadieMetadata } from './discord-utils.js'
import { registerInteractionHandler } from './interaction-handler.js'
import { reportInterruptedOperatorRequests, subscribeToOperatorRequests } from './commands/operator-request.js'
import { getDiscordRestApiUrl } from './discord-urls.js'
import { markDiscordGatewayReady, stopHranaServer } from './hrana-server.js'
import { notifyError } from './sentry.js'
import { flushDebouncedProcessCallbacks } from './debounced-process-flush.js'
import { startRuntimeIdleSweeper } from './runtime-idle-sweeper.js'
import {
  getDefaultRoadieDirectory,
} from './channel-management.js'
import { store } from './store.js'
import { claimThreadMessage, runThreadBackfill } from './discord-thread-backfill.js'
import { backfillNote, isSnowflake } from './thread-backfill.js'
import { formatMessageEditNote, type MessageEditSnapshot } from './session-handler/message-edit-note.js'

export {
  initDatabase,
  closeDatabase,
  getChannelDirectory,
} from './database.js'
export {
  escapeBackticksInCodeBlocks,
  splitMarkdownForDiscord,
} from './discord-utils.js'
export { getSystemMessage } from './system-message.js'
export {
  ensureRoadieCategory,
  createProjectChannels,
  createDefaultRoadieChannel,
  getChannelsWithDescriptions,
} from './channel-management.js'
export type { ChannelWithTags } from './channel-management.js'

import {
  ChannelType,
  Client,
  DiscordAPIError,
  DiscordjsError,
  DiscordjsErrorCodes,
  Events,
  RESTEvents,
  RESTJSONErrorCodes,
  GatewayIntentBits,
  Partials,
  ThreadAutoArchiveDuration,
  type GuildMember,
  type Message,
  type TextChannel,
  type User,
  type ThreadChannel,
} from 'discord.js'
import fs from 'node:fs'
import path from 'node:path'

import dedent from 'string-dedent'
import { createLogger, formatErrorWithStack, LogPrefix } from './logger.js'
import { writeHeapSnapshot, startHeapMonitor } from './heap-monitor.js'
import {
  flushCpuProfiling,
  startStdinCpuProfListener,
  stopStdinCpuProfListener,
} from './cpu-profiler.js'
import { startTaskRunner, stopSharedTaskRunner } from './task-runner.js'
import { installVoiceBridge } from './voice-handler.js'
import { getCachedPerson, IDENTITY_LOOKUP_FAILED_MESSAGE, isIdentityConfigured, personHas, resolvePerson } from './identity.js'
import { offerDiscordLinkPrompt } from './commands/link.js'
import { welcomeDiscordUser } from './commands/start.js'
import {
  registerDiscordDmChannel,
  channelAllowsCapability,
  channelAllowsSpeaker,
  channelStartsThreads,
  channelUsesChannelConversation,
  decideRespond,
  resolveChannelPolicy,
  responseForPolicy,
  setChannelParentResolver,
  validateSandboxCwd,
  applicationDirectory,
} from './channel-policy.js'
import { createDiscordRuntimeResolver, createDiscordChatThread, createDiscordChatChannel, discordReceivedMessage } from './chat-platform/discord.js'
import { emitMessageDeleted, emitMessageEdited, emitThreadCreated, emitThreadRenamed } from './conversation-actions.js'
import { discordMessageDirection, discordUserNames, recordDiscordParticipant } from './discord-mentions.js'
import { logDirectedElsewhere } from './message-direction.js'
import { claimParkedForward, isBareForward, parkForward } from './forward-pairing.js'
import { postForwardedSnapshot } from './forward-thread-snapshot.js'
import { readConversationAdmission, resetConversationAdmission, resolveConversationIntake, recordConversationAdmission, withProvidedResponse, type IntakeDecision } from './conversation-intake.js'
import { policyProviderCommand, requestPolicy } from './policy-provider.js'
import { appendEarlierReplies, discordTurnOrder, isDiscordTurnMarker, readDiscordTurns, waitForEarlierTurns } from './discord-turn-order.js'
// Increase connection pool to prevent deadlock when multiple sessions have open SSE streams.
// Each session's event.subscribe() holds a connection; without enough connections,
// regular HTTP requests (question.reply, session.prompt) get blocked → deadlock.
// undici is a transitive dep from discord.js — not listed in our package.json.
// Types are declared in src/undici.d.ts.


const discordLogger = createLogger(LogPrefix.DISCORD)
const voiceLogger = createLogger(LogPrefix.VOICE)

const MISSING_MESSAGE_CONTENT_REPLY = dedent`
  I can see you sent a message, but Discord did not include its text.
  Mention me and send it again, like \`@Roadie fix the failing test\`, so I can read it.
  To avoid this reminder, start Roadie with \`--mention-mode\` so it only reacts to mentioned messages.
`

// Well-known WebSocket and Discord Gateway close codes for diagnostic logging.
// Gateway proxy redeploys cause an abrupt TCP drop (code 1006) because the proxy
// doesn't send a close frame to clients before shutting down. discord.js then
// enters reconnection mode. The ShardReconnecting event intentionally strips the
// close code for recoverable disconnects, so we track it ourselves from the
// lower-level ShardDisconnect and ShardError events and correlate by shard ID.
function describeCloseCode(code: number): string {
  const codes: Record<number, string> = {
    1000: 'normal closure',
    1001: 'going away',
    1006: 'abnormal closure (no close frame received)',
    1011: 'unexpected server error',
    1012: 'service restart',
    4000: 'unknown error',
    4001: 'unknown opcode',
    4002: 'decode error',
    4003: 'not authenticated',
    4004: 'authentication failed',
    4005: 'already authenticated',
    4007: 'invalid seq',
    4008: 'rate limited',
    4009: 'session timed out',
    4010: 'invalid shard',
    4011: 'sharding required',
    4012: 'invalid API version',
    4013: 'invalid intents',
    4014: 'disallowed intents',
  }
  return codes[code] || 'unknown'
}

// Per-shard state for tracking reconnection context.
// When discord.js fires ShardReconnecting it only provides the shard ID.
// We stash the last error / close code from preceding events so the
// reconnecting log line can include the actual cause.
interface ShardReconnectInfo {
  lastError?: Error
  lastDisconnectCode?: number
  attempts: number
}
const shardReconnectState = new Map<number, ShardReconnectInfo>()

function getOrCreateShardState(shardId: number): ShardReconnectInfo {
  let state = shardReconnectState.get(shardId)
  if (!state) {
    state = { attempts: 0 }
    shardReconnectState.set(shardId, state)
  }
  return state
}

function parseEmbedFooterMarker<T extends Record<string, unknown>>({
  footer,
}: {
  footer: string | undefined
}): T | undefined {
  if (!footer) {
    return undefined
  }
  try {
    const parsed = YAML.parse(footer)
    if (!parsed || typeof parsed !== 'object') {
      return undefined
    }
    return parsed as T
  } catch {
    return undefined
  }
}

function parseSessionStartSourceFromMarker(
  marker: ThreadStartMarker | undefined,
): SessionStartSourceContext | undefined {
  if (!marker?.scheduledKind) {
    return undefined
  }
  if (marker.scheduledKind !== 'at' && marker.scheduledKind !== 'cron') {
    return undefined
  }
  if (
    typeof marker.scheduledTaskId !== 'number' ||
    !Number.isInteger(marker.scheduledTaskId) ||
    marker.scheduledTaskId < 1
  ) {
    return {
      scheduleKind: marker.scheduledKind,
      scheduledTaskRunId: marker.scheduledTaskRunId,
    }
  }
  return {
    scheduleKind: marker.scheduledKind,
    scheduledTaskId: marker.scheduledTaskId,
    scheduledTaskRunId: marker.scheduledTaskRunId,
  }
}

type StartOptions = {
  token: string
  appId?: string
}

export async function createDiscordClient() {
  // Read REST API URL lazily so tests can point store.discordBaseUrl at a
  // mock Discord after module import but before client creation.
  const restApiUrl = getDiscordRestApiUrl()
  const { allowedMentions } = store.getState()
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildVoiceStates,
    ],
    partials: [
      Partials.Channel,
      Partials.Message,
      Partials.User,
      Partials.ThreadMember,
    ],
    rest: { api: restApiUrl },
    allowedMentions: { parse: allowedMentions },
  })
}

/**
 * Gate raw shell execution (`!cmd`). CLI-injected prompts from this bot keep
 * working as before; human authors need the shell capability. Replies and
 * returns false when denied.
 */
async function allowShellCommand({
  message,
  isCliInjectedPrompt,
}: {
  message: Message
  isCliInjectedPrompt: boolean
}): Promise<boolean> {
  if (isCliInjectedPrompt) return true
  if (!message.guild) {
    const person = getCachedPerson({ platform: 'discord', id: message.author.id })
    return channelAllowsCapability(message.channelId, 'shell') &&
      (!isIdentityConfigured() || Boolean(person && personHas(person, 'shell')))
  }
  const member = await resolveGuildMessageMember(message)
  if (
    channelAllowsCapability(message.channelId, 'shell') &&
    hasRoadieShellPermission(member, message.guild)
  ) {
    return true
  }
  await message.reply({
    content: "You don't have permission to run shell commands.",
    flags: SILENT_MESSAGE_FLAGS,
  })
  return false
}

export async function startDiscordBot({
  token,
  appId,
  discordClient,
  sharedTaskRunner = false,
  sessionRecovery,
}: StartOptions & { discordClient?: Client; sharedTaskRunner?: boolean; sessionRecovery?: Promise<void> }) {
  if (!discordClient) {
    discordClient = await createDiscordClient()
  }

  activeDiscordClient = discordClient
  registerBotLifecycleHandlers()

  let currentAppId: string | undefined = appId
  let backfillReady = false

  const cleanupDeletedDiscordThread = async (threadId: string) => {
    const abortActiveRun = await isCurrentThreadSessionBinding(threadId)
    disposeRuntime(threadId, { abortActiveRun })
    await cleanupDeletedThread(threadId)
  }

  const cleanupDeletedDiscordChannel = async (channelId: string) => {
    const mapping = await getChannelDirectory(channelId)
    const preserveMapping = mapping?.directory === getDefaultRoadieDirectory()
    const threadIds = getRuntimeThreadIdsForChannel(channelId)
    await Promise.all(threadIds.map(cleanupDeletedDiscordThread))
    await clearGuildCategoryByChannelId(channelId)
    const deleted = await deleteChannelDirectoryById(channelId, {
      preserveMapping,
    })
    if (preserveMapping) {
      discordLogger.log(
        `Preserved deleted default channel ${channelId} as a tombstone`,
      )
      return
    }
    if (deleted) {
      discordLogger.log(`Cleaned up deleted channel ${channelId}`)
    }
  }

  const reconcileDeletedDiscordChannels = async (c: Client<true>) => {
    const mappings = await findChannelsByDirectory({})
    for (const mapping of mappings) {
      if (!isSnowflake(mapping.channel_id)) continue
      const channel = await c.channels
        .fetch(mapping.channel_id, { force: true })
        .catch((error) => {
          const code = error instanceof Error ? Reflect.get(error, 'code') : undefined
          const status = error instanceof Error ? Reflect.get(error, 'status') : undefined
          if (code === 10003 || status === 404) return null
          discordLogger.warn(
            `Could not verify channel ${mapping.channel_id}; preserving its SQLite mapping: ${formatErrorWithStack(error)}`,
          )
          return undefined
        })
      if (channel !== null) continue
      await cleanupDeletedDiscordChannel(mapping.channel_id)
    }
  }

  const setupHandlers = async (c: Client<true>) => {
    discordLogger.log(`Discord bot logged in as ${c.user.tag}`)
    discordLogger.log(`Connected to ${c.guilds.cache.size} guild(s)`)
    discordLogger.log(`Bot user ID: ${c.user.id}`)

    if (!currentAppId) {
      await c.application?.fetch()
      currentAppId = c.application?.id

      if (!currentAppId) {
        discordLogger.error('Could not get application ID')
        throw new Error('Failed to get bot application ID')
      }
      discordLogger.log(`Bot Application ID (fetched): ${currentAppId}`)
    } else {
      discordLogger.log(`Bot Application ID (provided): ${currentAppId}`)
    }

    voiceLogger.log('[READY] Bot is ready')
    markDiscordGatewayReady()

    setChannelParentResolver(
      (channelId) => {
        const cached = c.channels.cache.get(channelId)
        return cached && 'parentId' in cached ? cached.parentId : undefined
      },
      { key: 'discord' },
    )
    registerInteractionHandler({ discordClient: c, appId: currentAppId })
    subscribeToOperatorRequests(c)
    await reportInterruptedOperatorRequests(c).catch((error) => {
      discordLogger.warn(
        `Failed to report interrupted operator requests: ${error instanceof Error ? error.stack : String(error)}`,
      )
    })
    await reconcileDeletedDiscordChannels(c)
    const afterRecovery = () => {
      if (global.shuttingDown || !c.isReady()) return
      void doAction('ready', {})
      backfillReady = true
      // Messages posted while Roadie was down never reach MessageCreate.
      void runThreadBackfill({ client: c, intake: backfillIntake })
    }
    if (sessionRecovery) {
      void sessionRecovery.then(afterRecovery)
    } else {
      const options = { standalone: { platformId: 'discord', resolveRuntime: createDiscordRuntimeResolver(c, currentAppId) } }
      await resumeInterruptedSessions(options).catch((error) => {
        discordLogger.warn('Failed to resume interrupted sessions:', error)
      })
      await restorePersistedLocalQueues(options).catch((error) => {
        discordLogger.warn('Failed to restore persisted local queues:', error)
      })
      afterRecovery()
    }

    // Channel logging is informational only; do it in background so startup stays responsive.
    void (async () => {
      for (const guild of c.guilds.cache.values()) {
        discordLogger.log(`${guild.name} (${guild.id})`)

        const channels = await getChannelsWithDescriptions(guild)
        const roadieChannels = channels.filter((ch) => ch.roadieDirectory)

        if (roadieChannels.length > 0) {
          discordLogger.log(
            `  Found ${roadieChannels.length} channel(s) for this bot`,
          )
          continue
        }

        discordLogger.log('  No channels for this bot')
      }
    })().catch((error) => {
      discordLogger.warn(
        `Background guild channel scan failed: ${error instanceof Error ? error.stack : String(error)}`,
      )
    })
  }

  // Keep startup ordered so stale targets are removed before queues and
  // scheduled tasks can deliver work to them.
  const setupPromise = discordClient.isReady()
    ? setupHandlers(discordClient)
    : new Promise<void>((resolve, reject) => {
        discordClient.once(Events.ClientReady, (readyClient) => {
          void setupHandlers(readyClient).then(resolve, reject)
        })
      })

  discordClient.on(Events.Error, (error) => {
    discordLogger.error('[GATEWAY] Client error:', formatErrorWithStack(error))
  })

  // discord.js silently waits out 429s, so log them to explain slow REST calls.
  discordClient.rest.on(RESTEvents.RateLimited, (info) => {
    discordLogger.warn(
      `[REST] Rate limited ${info.method} ${info.route} retryAfter=${info.retryAfter}ms scope=${info.scope} global=${info.global} sublimitTimeout=${info.sublimitTimeout}ms`,
    )
  })

  discordClient.on(Events.ShardError, (error, shardId) => {
    const state = getOrCreateShardState(shardId)
    state.lastError = error
    discordLogger.error(
      `[GATEWAY] Shard ${shardId} error: ${formatErrorWithStack(error)}`,
    )
  })

  discordClient.on(Events.ShardDisconnect, (event, shardId) => {
    // ShardDisconnect fires for unrecoverable close codes (4004, 4010-4014).
    // For recoverable codes discord.js fires ShardReconnecting instead.
    const state = getOrCreateShardState(shardId)
    state.lastDisconnectCode = event.code
    discordLogger.warn(
      `[GATEWAY] Shard ${shardId} disconnected: code=${event.code} (${describeCloseCode(event.code)})`,
    )
  })

  // discord.js retries gateway reconnection indefinitely. If the gateway is
  // unreachable for an extended period (network outage, proxy down, etc.) the
  // bot becomes a zombie — alive but unable to receive events. After this many
  // consecutive failed attempts we self-restart (cleanup + spawn fresh process).
  // Normal transient disconnects recover within a handful of attempts; 50 means
  // several minutes of sustained failure (discord.js uses exponential backoff).
  const MAX_RECONNECT_ATTEMPTS = 50

  discordClient.on(Events.ShardReconnecting, (shardId) => {
    // discord.js strips the close code before emitting this event.
    // We log whatever context we captured from preceding ShardError events.
    const state = getOrCreateShardState(shardId)
    state.attempts++

    const parts: string[] = [`attempt #${state.attempts}`]
    if (state.lastDisconnectCode !== undefined) {
      parts.push(`close code=${state.lastDisconnectCode} (${describeCloseCode(state.lastDisconnectCode)})`)
    }
    if (state.lastError) {
      parts.push(`last error: ${state.lastError.message}`)
    }
    discordLogger.warn(
      `[GATEWAY] Shard ${shardId} reconnecting: ${parts.join(', ')}`,
    )

    if (state.attempts >= MAX_RECONNECT_ATTEMPTS) {
      discordLogger.error(
        `[GATEWAY] Shard ${shardId} exceeded ${MAX_RECONNECT_ATTEMPTS} reconnect attempts, self-restarting`,
      )
      // Self-restart: cleanup, then SIGKILL so the bin.ts wrapper
      // restarts us. Without the wrapper this dies after logging a warning.
      void selfRestart('gateway-reconnect-limit')
    }
  })

  discordClient.on(Events.ShardResume, (shardId, replayedEvents) => {
    const state = shardReconnectState.get(shardId)
    if (state?.attempts) {
      discordLogger.log(
        `[GATEWAY] Shard ${shardId} resumed after ${state.attempts} reconnect attempt(s), ${replayedEvents} replayed events`,
      )
    } else {
      discordLogger.log(
        `[GATEWAY] Shard ${shardId} resumed, ${replayedEvents} replayed events`,
      )
    }
    shardReconnectState.delete(shardId)
  })

  // ShardReady fires when a shard completes a fresh IDENTIFY (not RESUME).
  // After a gateway proxy redeploy, sessions are lost (in-memory), so RESUME
  // fails with INVALID_SESSION and discord.js falls back to fresh IDENTIFY.
  discordClient.on(Events.ShardReady, (shardId) => {
    const state = shardReconnectState.get(shardId)
    if (state?.attempts) {
      discordLogger.log(
        `[GATEWAY] Shard ${shardId} ready after ${state.attempts} reconnect attempt(s)`,
      )
    }
    shardReconnectState.delete(shardId)
    // A fresh IDENTIFY replays nothing: backfill what the gap missed.
    if (backfillReady && discordClient.isReady()) {
      void runThreadBackfill({ client: discordClient, intake: backfillIntake })
    }
  })

  discordClient.on(Events.Invalidated, () => {
    discordLogger.error('[GATEWAY] Session invalidated by Discord')
  })

  // The one intake entry point: typed messages and spoken voice messages both
  // arrive here as (channel, speaker, text), so identity, channel policy,
  // queueing and attribution are identical. `source` is the Discord message
  // that carries the words (for voice, the posted transcript).
  const handleDiscordIntake = async (incoming: DiscordIntake) => {
    if (sessionRecovery && !backfillReady) await sessionRecovery
    if (global.shuttingDown) return
    const { source: message, author, member: speakerMember, text, spoken = false, backfill } = incoming
    // Dedupe by message ID: a live event racing the startup backfill (or the
    // reverse) must not deliver the same message twice. Spoken intake reuses
    // the transcript Roadie just posted, which MessageCreate already claimed.
    if (!spoken && message.channel.isThread() && !claimThreadMessage(message.channel.id, message.id)) return
    const threadIngressSlot =
      message.channel.isThread() || message.channel.type === ChannelType.GuildText || message.channel.type === ChannelType.DM
        ? reserveThreadIngress(message.channel.id)
        : undefined
    await runInThreadIngressSlot(threadIngressSlot, async () => {
    try {
      const isSelfBotMessage = Boolean(
        discordClient.user && author?.id === discordClient.user.id,
      )
      const promptCard = isSelfBotMessage && !spoken ? await readInjectedPromptCard(message) : undefined
      const content = promptCard?.prompt ?? text
      const promptMarker = promptCard?.marker ?? parseEmbedFooterMarker<ThreadStartMarker>({
        footer: message.embeds[0]?.footer?.text,
      })
      const isCliInjectedPrompt = Boolean(
        isSelfBotMessage && isInjectedPromptMarker({ marker: promptMarker }),
      )
      const sessionStartSource = isCliInjectedPrompt
        ? parseSessionStartSourceFromMarker(promptMarker)
        : undefined
      const cliInjectedPersonId = isCliInjectedPrompt
        ? await resolveAgentSendPerson(promptMarker?.agentSendNonce)
        : undefined
      const cliInjectedUsername = isCliInjectedPrompt
        ? promptMarker?.username || 'roadie-cli'
        : undefined
      const cliInjectedUserId = isCliInjectedPrompt
        ? promptMarker?.userId
        : undefined
      const cliInjectedAgent = isCliInjectedPrompt
        ? promptMarker?.agent
        : undefined
      const cliInjectedModel = isCliInjectedPrompt
        ? promptMarker?.model
        : undefined
      const cliInjectedPermissions = isCliInjectedPrompt
        ? promptMarker?.permissions
        : undefined
      const cliInjectedInjectionGuardPatterns = isCliInjectedPrompt
        ? promptMarker?.injectionGuardPatterns
        : undefined
      const cliInjectedParentSessionId = isCliInjectedPrompt
        ? promptMarker?.parentSessionId
        : undefined

      // System events (thread renames, pins, joins) are not speech: Discord
      // authors them as the acting user, with the event payload as content.
      if (message.system || isDiscordTurnMarker(message)) {
        return
      }

      // Always ignore our own messages (unless CLI-injected prompt above).
      // Without this, assigning the access role to the bot itself would loop.
      if (isSelfBotMessage && !isCliInjectedPrompt) {
        return
      }

      // Remember who speaks here so agent replies can turn a plain @name into
      // a real <@id> ping without a network lookup on the send path.
      if (!isSelfBotMessage && author) {
        recordDiscordParticipant(message.channel.id, {
          id: author.id,
          names: [...discordUserNames(author), speakerMember?.nickname, speakerMember?.displayName],
        })
      } else if (cliInjectedUserId && promptMarker?.username) {
        recordDiscordParticipant(message.channel.id, { id: cliInjectedUserId, names: [promptMarker.username] })
      }

      const isPeerBot = author.bot && !isSelfBotMessage

      if (message.partial) {
        discordLogger.log(`Fetching partial message ${message.id}`)
        const fetched = await message.fetch()
          .catch((e) => new DiscordOperationError({ operation: 'fetchMessage', cause: e }))
        if (fetched instanceof Error) {
          discordLogger.log(
            `Failed to fetch partial message ${message.id}:`,
            fetched.message,
          )
          return
        }
      }

      // Forward + comment arrive as two messages: the bare forward waits for
      // its comment, which then carries it into a single conversation turn.
      const pairsForwards =
        !isCliInjectedPrompt && !author.bot &&
        (message.channel.type === ChannelType.GuildText || message.channel.type === ChannelType.DM)
      if (pairsForwards && isBareForward(message) && (await parkForward(message))) {
        return
      }
      const forwarded = pairsForwards ? claimParkedForward(message) : undefined

      // Check mention mode BEFORE permission check for text channels.
      // When mention mode is enabled, users without access can message
      // without getting a permission error - we just silently ignore.
      const channel = incoming.channel
      const isDm = channel.type === ChannelType.DM
      if (isDm) {
        registerDiscordDmChannel(channel.id)
        const policy = resolveChannelPolicy(channel.id)
        // An explicit audience is required: an omitted who must not open a
        // private host runtime to every Discord user. No guild roles in DMs.
        if (!policy?.who || author.bot) return
        const person = await resolvePerson({
          actor: { platform: 'discord', id: author.id, name: author.displayName },
          context: { channelId: channel.id },
        })
        if (person?.lookupFailed || (isIdentityConfigured() && (!person || !personHas(person, 'sessions')))) return
        if (!channelAllowsSpeaker(channel.id, {
          userId: author.id, personId: person?.personId,
          isGuildOwner: false, roleNames: [], roleIds: [],
        })) return
      }
      if (isDm && ['/new', '/abort'].includes(content.trim())) {
        if (decideRespond(channel.id) === 'ignore') return
        const runtime = getRuntime(channel.id)
        await runtime?.abortActiveRunAndWait({ reason: 'DM conversation command' })
        if (content.trim() === '/new') {
          disposeRuntime(channel.id)
          await setThreadSession(channel.id, '')
          await resetConversationAdmission({ platform: 'discord', spaceId: channel.id, threadId: channel.id })
          await message.reply('Started a fresh conversation.')
        } else {
          await message.reply('Request aborted.')
        }
        return
      }
      const botId = discordClient.user?.id
      if (!botId) return
      const { explicitlyMentionsBot, directionReason, ...direction } = spoken || isCliInjectedPrompt
        ? { mentionsBot: Boolean(spoken), explicitlyMentionsBot: false, repliesToBot: false, directedElsewhere: false, directionReason: undefined }
        : await discordMessageDirection(message, botId)
      if (isPeerBot && !message.guild) return
      const parentId = channel.isThread() ? channel.parentId ?? channel.id : channel.id
      const logDirection = (outcome: 'ignore' | 'context') => logDirectedElsewhere(discordLogger, directionReason, outcome, {
        channelId: parentId, messageId: message.id, threadId: channel.isThread() ? channel.id : undefined,
      })
      // A peer's reply reference alone is only context, even in always mode.
      const peerWithoutMention = isPeerBot && !explicitlyMentionsBot
      if (peerWithoutMention && !channel.isThread() && !channelUsesChannelConversation(channel.id)) {
        logDirection('ignore')
        return
      }
      const { directedElsewhere, mentionsBot: botMentioned } = direction
      const localPolicy = resolveChannelPolicy(channel.id)
      const provided = !isCliInjectedPrompt && localPolicy !== null && policyProviderCommand()
        ? await requestPolicy({
          platform: 'discord', guild_id: message.guildId, channel_id: parentId,
          thread_id: channel.isThread() ? channel.id : null, message_id: message.id, bot_user_id: botId,
          agent: localPolicy?.agent ?? (await getChannelAgent(parentId)) ?? null,
        }) : undefined
      const policy = withProvidedResponse(localPolicy, provided?.policy)
      const explicitIntake = Boolean(policy?.intake)
      // Inline conversations with explicit intake can still record traffic aimed elsewhere.
      if (!peerWithoutMention && channel.type === ChannelType.GuildText && directedElsewhere &&
        (!explicitIntake || policy?.threads !== 'none')) {
        logDirection('ignore')
        return
      }

      const order = discordTurnOrder(localPolicy, provided, botId)
      const position = order.indexOf(botId)
      const sharedTurn = order.length > 1 && position >= 0 && !isCliInjectedPrompt && !spoken && !backfill &&
        (policy?.respond === undefined || policy.respond === 'always') && provided?.policy !== 'judge' &&
        !content.startsWith('!')
      const earlierReplies = async (lookup: () => Promise<Parameters<typeof readDiscordTurns>[0]>) => {
        if (!sharedTurn || position === 0) return []
        let earlier = order.slice(0, position)
        if (botMentioned) {
          const targeted = await Promise.all(earlier.map(async (id) => (await discordMessageDirection(message, id)).mentionsBot))
          earlier = earlier.filter((_, index) => targeted[index])
        }
        return waitForEarlierTurns({
          earlier, triggerId: message.id, timeoutMs: localPolicy?.turnTimeoutMs,
          observe: async () => readDiscordTurns(await lookup(), message.id),
        })
      }

      // Channel policy (if configured) decides whether this channel is
      // answered at all and whether a mention is required. Without a policy
      // file the built-in per-channel mention mode applies.
      if (!isCliInjectedPrompt) {
        const respond = responseForPolicy(policy)
        if (respond === 'ignore') {
          return
        }
        const mentionRequired =
          respond === 'needs-mention' ||
          (respond === 'builtin' && channel.type === ChannelType.GuildText &&
            store.getState().defaultMentionMode)
        // Mentions only gate new conversations in channels; threads continue.
        if (!peerWithoutMention && !explicitIntake && mentionRequired && (channel.type === ChannelType.GuildText || isDm)) {
          const isShellCommand = content?.startsWith('!')
          if (!botMentioned && !isShellCommand) {
            if (directedElsewhere) logDirection('ignore')
            else voiceLogger.log(`[IGNORED] Mention required in this channel, bot not mentioned`)
            return
          }
        }
      }

      // Multi-machine routing: check channel ownership before permission
      // checks so we don't send permission-denial replies in channels owned
      // by another machine. Resolve the "owning" channel: for threads, check
      // the parent channel; for text channels, check the channel itself.
      if (!isCliInjectedPrompt && message.guild) {
        const channel = incoming.channel
        let owningChannelId: string | undefined
        if (
          [
            ChannelType.PublicThread,
            ChannelType.PrivateThread,
            ChannelType.AnnouncementThread,
          ].includes(channel.type)
        ) {
          const thread = channel as ThreadChannel
          owningChannelId = thread.parent?.id || thread.parentId || undefined
        } else {
          owningChannelId = channel.id
        }
        if (owningChannelId) {
          const channelConfig = await getChannelDirectory(owningChannelId)
          if (!channelConfig) {
            voiceLogger.log(
              `[IGNORED] Channel ${owningChannelId} has no project directory configured`,
            )
            return
          }
        }
      }

      if (!isCliInjectedPrompt && message.guild) {
        const member = speakerMember ?? (await resolveGuildMessageMember(message))
        if (!member) {
          if (isPeerBot) voiceLogger.log(`[IGNORED] Peer bot ${author.id}: guild membership could not be resolved`)
          return
        }

        // Person filter (if configured): resolve the person before the
        // synchronous permission checks below, which read the cached result.
        const person = await resolvePerson({
          actor: {
            platform: 'discord',
            id: author.id,
            name: member.displayName || author.displayName,
          },
          context: { guildId: message.guild.id, channelId: message.channelId },
        })

        // Channel policy audience. Speakers outside it are ignored silently so
        // ordinary conversation in shared channels gets no denial replies.
        const speakerAllowed = channelAllowsSpeaker(message.channelId, {
          userId: author.id,
          isGuildOwner: message.guild.ownerId === author.id,
          roleNames: member.roles.cache.map((role) => role.name),
          roleIds: [...member.roles.cache.keys()],
          personId: getCachedPerson({ platform: 'discord', id: author.id })?.personId,
        })
        if (!speakerAllowed) {
          voiceLogger.log(`[IGNORED] ${author.id} is outside this channel's audience`)
          return
        }

        if (hasNoRoadieRole(member)) {
          if (isPeerBot) {
            voiceLogger.log(`[IGNORED] Peer bot ${author.id}: blocked by a Discord role`)
            return
          }
          if (explicitIntake) return
          await message.reply({
            content: 'You have a role that blocks access to this bot. Ask a server admin to remove the blocking role.',
            flags: SILENT_MESSAGE_FLAGS,
          })
          return
        }

        if (!hasRoadieBotPermission(member, message.guild)) {
          if (isPeerBot) {
            const reason = person?.lookupFailed ? 'identity lookup failed' : 'not linked or not authorized for sessions'
            voiceLogger.log(`[IGNORED] Peer bot ${author.id}: ${reason}`)
            return
          }
          if (explicitIntake) return
          // Self-serve identity linking (#292): a denied human (not a lookup
          // failure) gets a private Link prompt when the host offers a
          // provider, at most once per actor per interval.
          const offered = await offerDiscordLinkPrompt({
            user: author,
            displayName: member.displayName || author.displayName,
            person,
            context: { guildId: message.guild.id, channelId: message.channelId },
            replyInChannel: async ({ content, components }) =>
              await message.reply({ content, components, flags: SILENT_MESSAGE_FLAGS }),
          })
          if (offered) return
          await message.reply({
            content: person?.lookupFailed
              ? IDENTITY_LOOKUP_FAILED_MESSAGE
              : isIdentityConfigured()
              ? `You don't have permission to start sessions.\nAsk an admin to link and authorize your account.`
              : `You don't have permission to start sessions.\nTo use this bot, ask a server admin to give you the **${store.getState().accessRole}** role.`,
            flags: SILENT_MESSAGE_FLAGS,
          })
          return
        }
      }

      // First contact with an admitted person: one private welcome (DM).
      if (!author.bot && !isCliInjectedPrompt && message.guild) {
        void welcomeDiscordUser({
          user: author,
          displayName: speakerMember?.displayName || author.displayName,
          person: getCachedPerson({ platform: 'discord', id: author.id }),
          channelId: message.channelId,
        })
      }

      const isThread = [
        ChannelType.PublicThread,
        ChannelType.PrivateThread,
        ChannelType.AnnouncementThread,
      ].includes(channel.type)

      if (isThread) {
        const thread = channel as ThreadChannel
        discordLogger.log(`Message in thread ${thread.name} (${thread.id})`)

        // Only respond in threads roadie knows about (has a session row in DB),
        // where the bot is explicitly @mentioned, or where the bot created the
        // thread itself (e.g. /fork, roadie send). This prevents
        // the bot from hijacking user-created threads in project channels while
        // still responding to bot-created threads that may not yet have a session
        // row with a non-empty session_id (createPendingWorkspace sets ''). (GitHub #84)
        const hasExistingSession = await getThreadSession(thread.id)
        const scope = { platform: 'discord', spaceId: thread.guildId, threadId: thread.id }
        const admission = await readConversationAdmission(scope)
        const botCreatedThread =
          discordClient.user && thread.ownerId === discordClient.user.id
        if (
          !hasExistingSession &&
          !botMentioned &&
          !isCliInjectedPrompt &&
          !botCreatedThread
        ) {
          if (directedElsewhere) logDirection('ignore')
          else discordLogger.log(`Ignoring thread ${thread.id}: no existing session and bot not mentioned`)
          return
        }

        const intake: IntakeDecision = isCliInjectedPrompt ? { outcome: 'respond', admit: false } : await resolveConversationIntake({
          actor: { platform: 'discord', id: author.id }, spaceId: thread.guildId,
          personId: getCachedPerson({ platform: 'discord', id: author.id })?.personId, messageId: message.id, text: content,
          channelId: thread.parentId ?? thread.id, threadId: thread.id, eligible: true,
          isNewConversation: !hasExistingSession && !admission, createsThread: false,
          hasSession: Boolean(hasExistingSession), ...direction, peerWithoutMention,
          isCommand: content.trimStart().startsWith('/'),
          isBot: author.bot,
          isShellCommand: !spoken && content.startsWith('!'),
          legacyOutcome: 'respond',
        }, policy)
        if (intake.outcome === 'ignore') {
          logDirection('ignore')
          return
        }

        const parent = thread.parent as TextChannel | null
        let projectDirectory: string | undefined
        if (parent) {
          projectDirectory = (await getRoadieMetadata(parent, { inboundResponseOverride: Boolean(provided?.policy) })).projectDirectory
        }

        // A thread bound to its own working directory still runs its agent
        // server in the project root; the working directory is passed per call.
        const threadDir = applicationDirectory() ? undefined : await getThreadWorkingDirectory(thread.id)
        if (threadDir) {
          projectDirectory = threadDir.projectDirectory
          discordLogger.log(
            `Using project directory: ${projectDirectory} (thread working directory: ${threadDir.workingDirectory})`,
          )
        }

        if (projectDirectory && !fs.existsSync(projectDirectory)) {
          discordLogger.error(`Directory does not exist: ${projectDirectory}`)
          if (peerWithoutMention) return
          await message.reply({
            content: `✗ Directory does not exist: ${JSON.stringify(projectDirectory).slice(0, 1900)}`,
            flags: NOTIFY_MESSAGE_FLAGS,
          })
          return
        }

        // ! prefix runs a shell command in the thread's working directory
        // instead of starting/continuing a session.
        if (!spoken && intake.outcome === 'respond' && content?.startsWith('!') && projectDirectory) {
          if (backfill) {
            discordLogger.log(`[BACKFILL] Not running stale shell command from message ${message.id}`)
            return
          }
          const shellCmd = content.slice(1).trim()
          if (shellCmd) {
            threadIngressSlot?.release()
            if (!(await allowShellCommand({ message, isCliInjectedPrompt }))) {
              return
            }
            const refusal = rawShellRefusal(thread.id, thread.parentId)
            if (refusal) {
              await message.reply({ content: refusal })
              return
            }
            const shellDir = threadDir?.workingDirectory ?? projectDirectory
            const loadingReply = await message.reply({
              content: `Running \`${shellCmd.slice(0, 1900)}\`...`,
            })
            const result = await runShellCommand({
              command: shellCmd,
              directory: shellDir,
            })
            await loadingReply.edit({ content: result })
            return
          }
        }

        if (!projectDirectory) {
          discordLogger.log(
            `Cannot process message: no project directory for thread ${thread.id}`,
          )
          return
        }

        if (!promptCard && isMissingReadableMessageContent(message)) {
          if (peerWithoutMention) return
          await message.reply({
            content: MISSING_MESSAGE_CONTENT_REPLY,
            flags: SILENT_MESSAGE_FLAGS,
          })
          return
        }

        const resolvedProjectDir = projectDirectory

        // A thread Roadie had not held before (a user thread it was mentioned
        // in, or one it created itself) is adopted now.
        if (!hasExistingSession && !admission) {
          emitThreadCreated({
            platform: 'discord',
            channelId: thread.parentId ?? thread.id,
            channelName: parent?.name,
            channelKind: 'channel',
            server: { id: thread.guild.id, name: thread.guild.name },
            threadId: thread.id,
            title: thread.name,
            ...(thread.ownerId && { createdBy: { id: thread.ownerId } }),
            createdAt: thread.createdTimestamp,
          })
        }

        const sdkDir = threadDir?.workingDirectory ?? resolvedProjectDir
        const runtime = getOrCreateRuntime({
          threadId: thread.id,
          chat: createDiscordChatThread(thread),
          projectDirectory: resolvedProjectDir,
          sdkDirectory: sdkDir,
          channelId: parent?.id || undefined,
          appId: currentAppId,
        })
        await recordConversationAdmission({ scope, actor: { platform: 'discord', id: author.id }, starter: !hasExistingSession && !admission, decision: intake, actorVia: isCliInjectedPrompt ? 'cli' : 'chat', humanMessage: !author.bot })

        // Cancel interactive UI when a real user sends a message.
        // Context-only messages (user-to-user replies) should not interrupt
        // the active run or dismiss pending UI.
        const dismissSourceUi = async () => {
          if (author.bot || isCliInjectedPrompt || intake.judge || intake.outcome === 'context') return
          cancelHtmlActionsForThread(thread.id)
          const dismissedPermission = await cancelPendingPermission(thread.id)
          if (dismissedPermission) {
            await runtime.abortActiveRunAndWait({
              reason: 'user sent a new message while permission was pending',
            })
          }
          const dismissedQuestion = hasPendingQuestionForThread(thread.id)
          if (dismissedQuestion) {
            await cancelPendingQuestion(thread.id)
            await runtime.abortActiveRunAndWait({
              reason: 'user sent a new message while question was pending',
            })
          }
          void cancelPendingFileUpload(thread.id)
        }
        await dismissSourceUi()

        // A sleep wake only becomes a turn if it can still claim its own row.
        // The claim fails when the user cancelled the sleep while the wake was
        // being posted, so the superseded wake is dropped instead of starting a
        // turn the user already replaced. Cancellation for every other kind of
        // message happens inside runtime.enqueueIncoming().
        const isSleepWake = isCliInjectedPrompt && Boolean(promptMarker?.sleepWake)
        if (isSleepWake) {
          const claimedWake = promptMarker?.sleepId
            ? await consumeSessionSleepWake({ deliveryId: promptMarker.sleepId })
            : false
          if (!claimedWake) {
            discordLogger.log(
              `[SLEEP] ignoring superseded wake in thread ${thread.id}`,
            )
            return
          }
        }

        // Expensive pre-processing (voice transcription, context fetch,
        // attachment download) runs inside the runtime's serialized
        // preprocess chain, preserving Discord arrival order without
        // blocking SSE event handling in dispatchAction.
        const coordinate = sharedTurn && intake.outcome === 'respond'
        const replies = coordinate ? await earlierReplies(async () => thread) : []
        await runtime.enqueueIncoming({
          sharedTurn: coordinate,
          peerBot: isPeerBot,
          received: discordReceivedMessage({ message, text: content, displayName: speakerMember?.displayName }),
          prompt: '',
          personId: cliInjectedPersonId,
          userId: cliInjectedUserId || author.id,
          actorVia: cliInjectedPersonId || cliInjectedUserId ? 'cli' : 'chat',
          username:
            cliInjectedUsername ||
            speakerMember?.displayName ||
            author.displayName,
          sourceMessageId: message.id,
          sourceMessageTimestamp: message.createdAt.toISOString(),
          sourceThreadId: thread.id,
          sourceChannelId: message.channelId,
          appId: currentAppId,
          agent: cliInjectedAgent,
          model: cliInjectedModel,
          permissions: cliInjectedPermissions,
          injectionGuardPatterns: cliInjectedInjectionGuardPatterns,
          parentSessionId: cliInjectedParentSessionId,
          isSleepWake: isSleepWake || undefined,
          noReply: intake.outcome === 'context' || undefined,
          contextOnly: intake.outcome === 'context' || undefined,
          judgeResponse: intake.judge,
          sessionStartSource: sessionStartSource
            ? {
                scheduleKind: sessionStartSource.scheduleKind,
                scheduledTaskId: sessionStartSource.scheduledTaskId,
                scheduledTaskRunId: sessionStartSource.scheduledTaskRunId,
              }
            : undefined,
          preprocess: () => preprocessWithInboundCache({
            message, scope: { threadId: thread.id, sessionId: runtime.state?.sessionId || hasExistingSession },
            preprocess: async () => {
              if (spoken) return { prompt: content, mode: 'direct' }
              if (promptCard) return resolveMessagePrompt({
                message, thread, text: content, includeExtras: false,
                excludeTextAttachment: promptCard.displayAttachmentName,
              })
              const resolved = await preprocessExistingThreadMessage({
                message,
                thread,
                isCliInjected: isCliInjectedPrompt,
              })
              if (!backfill || resolved.skip) return { ...resolved, prompt: appendEarlierReplies(resolved.prompt, replies) }
              const note = backfillNote({ timestamp: message.createdAt.toISOString(), overflow: backfill.overflow })
              return { ...resolved, prompt: `${note}\n${resolved.prompt}` }
            },
          }),
        })
        if (intake.outcome === 'context') logDirection('context')
      }

      if (channel.type === ChannelType.GuildText || channel.type === ChannelType.DM) {
        // `roadie send` posts a starter message with a `start` embed marker,
        // then creates the thread via REST. The ThreadCreate handler picks up
        // that thread and starts the session. If we don't skip here, this
        // handler races the CLI to call startThread() on the same message,
        // causing DiscordAPIError[160004] "A thread has already been created
        // for this message".
        if (promptMarker?.start) {
          return
        }

        voiceLogger.log(
          `[CHANNEL] Message in channel ${channel.id}`,
        )

        const projectDirectory = channel.type === ChannelType.DM
          ? resolveChannelPolicy(channel.id)?.directory
          : (await getRoadieMetadata(channel, { inboundResponseOverride: Boolean(provided?.policy) })).projectDirectory

        if (!projectDirectory) {
          if (botMentioned) {
            // TODO: Consider creating/using a session for any text channel when Roadie is
            // explicitly @mentioned, so the bot can answer quick questions even before
            // the channel is linked to a project.
            await message.reply({
              content:
                'This channel is not connected to a project.\nSend your message in a project channel, or ask the host to bind this channel to a directory in the channels config (ROADIE_CHANNELS_CONFIG).',
              flags: SILENT_MESSAGE_FLAGS,
            })
            return
          }
          voiceLogger.log(
            `[IGNORED] Channel ${channel.id} has no project directory configured`,
          )
          return
        }

        // Note: Mention mode is checked early in the handler (before permission check)
        // to avoid sending permission errors to users who just didn't @mention the bot.

        discordLogger.log(`DIRECTORY: Found roadie.directory: ${projectDirectory}`)

        if (!fs.existsSync(projectDirectory)) {
          discordLogger.error(`Directory does not exist: ${projectDirectory}`)
          if (peerWithoutMention) return
          await message.reply({
            content: `✗ Directory does not exist: ${JSON.stringify(projectDirectory).slice(0, 1900)}`,
            flags: NOTIFY_MESSAGE_FLAGS,
          })
          return
        }

        if (isMissingReadableMessageContent(message)) {
          if (peerWithoutMention) return
          await message.reply({
            content: MISSING_MESSAGE_CONTENT_REPLY,
            flags: SILENT_MESSAGE_FLAGS,
          })
          return
        }

        // ! prefix runs a shell command instead of starting a session
        if (!peerWithoutMention && !spoken && !directedElsewhere && (provided?.policy !== 'mentioned' || botMentioned) && content?.startsWith('!')) {
          const shellCmd = content.slice(1).trim()
          if (shellCmd) {
            threadIngressSlot?.release()
            if (!(await allowShellCommand({ message, isCliInjectedPrompt }))) {
              return
            }
            const refusal = rawShellRefusal(channel.id)
            if (refusal) {
              await message.reply({ content: refusal })
              return
            }
            const loadingReply = await message.reply({
              content: `Running \`${shellCmd.slice(0, 1900)}\`...`,
            })
            const result = await runShellCommand({
              command: shellCmd,
              directory: projectDirectory,
            })
            await loadingReply.edit({ content: result })
            return
          }
        }

        // Channel policy `threads: none`: the channel itself is the
        // conversation. One long-running session keyed by the channel id;
        // replies stay inline, anchored to the message that started a turn.
        if (channelUsesChannelConversation(channel.id)) {
          const spaceId = channel.type === ChannelType.DM ? channel.id : channel.guildId
          const scope = { platform: 'discord', spaceId, threadId: channel.id }
          const hasExistingSession = await getThreadSession(channel.id)
          const admission = await readConversationAdmission(scope)
          const isNewConversation = !hasExistingSession && !admission
          const intake: IntakeDecision = isCliInjectedPrompt ? { outcome: 'respond', admit: false } : await resolveConversationIntake({
            actor: { platform: 'discord', id: author.id }, spaceId,
            personId: getCachedPerson({ platform: 'discord', id: author.id })?.personId, messageId: message.id, text: content,
            channelId: channel.id, threadId: channel.id, eligible: true,
            isNewConversation, createsThread: false,
            hasSession: Boolean(hasExistingSession), ...direction, peerWithoutMention,
            isCommand: content.trimStart().startsWith('/'),
            isBot: author.bot,
            legacyOutcome: 'respond',
          }, policy)
          if (intake.outcome === 'ignore') {
            logDirection('ignore')
            return
          }

          if (isNewConversation) {
            emitThreadCreated({
              platform: 'discord',
              channelId: channel.id,
              threadId: channel.id,
              ...(channel.type === ChannelType.DM
                ? { channelKind: 'direct' }
                : { channelKind: 'channel', channelName: channel.name, server: { id: channel.guild.id, name: channel.guild.name } }),
              title: channel.type === ChannelType.DM ? 'DM' : channel.name,
              createdBy: { id: author.id, displayName: speakerMember?.displayName || author.displayName },
              createdAt: message.createdAt,
            })
          }

          const runtime = getOrCreateRuntime({
            threadId: channel.id,
            chat: createDiscordChatChannel(channel),
            projectDirectory,
            sdkDirectory: projectDirectory,
            channelId: channel.id,
            appId: currentAppId,
          })
          await recordConversationAdmission({ scope, actor: { platform: 'discord', id: author.id }, starter: isNewConversation, decision: intake, actorVia: isCliInjectedPrompt ? 'cli' : 'chat', humanMessage: !author.bot })

          if (!author.bot && !isCliInjectedPrompt && !intake.judge && intake.outcome !== 'context') {
            cancelHtmlActionsForThread(channel.id)
            if (await cancelPendingPermission(channel.id)) {
              await runtime.abortActiveRunAndWait({ reason: 'user sent a new message while permission was pending' })
            }
            if (hasPendingQuestionForThread(channel.id)) {
              await cancelPendingQuestion(channel.id)
              await runtime.abortActiveRunAndWait({ reason: 'user sent a new message while question was pending' })
            }
            void cancelPendingFileUpload(channel.id)
          }

          const coordinate = sharedTurn && intake.outcome === 'respond'
          const replies = coordinate ? await earlierReplies(async () => channel) : []
          await runtime.enqueueIncoming({
            sharedTurn: coordinate,
            peerBot: isPeerBot,
            received: discordReceivedMessage({ message, text: content, displayName: speakerMember?.displayName }),
            prompt: '',
            personId: cliInjectedPersonId,
            userId: cliInjectedUserId || author.id,
            actorVia: cliInjectedPersonId || cliInjectedUserId ? 'cli' : 'chat',
            username: cliInjectedUsername || speakerMember?.displayName || author.displayName,
            sourceMessageId: message.id,
            sourceThreadId: channel.id,
            sourceChannelId: message.channelId,
            appId: currentAppId,
            agent: cliInjectedAgent,
            model: cliInjectedModel,
            permissions: cliInjectedPermissions,
            injectionGuardPatterns: cliInjectedInjectionGuardPatterns,
            parentSessionId: cliInjectedParentSessionId,
            noReply: intake.outcome === 'context' || undefined,
            contextOnly: intake.outcome === 'context' || undefined,
            judgeResponse: intake.judge,
            preprocess: () => preprocessWithInboundCache({
              message, scope: { threadId: channel.id, sessionId: runtime.state?.sessionId || hasExistingSession },
              preprocess: async () => {
                const result = await preprocessChannelMessage({ message, isCliInjected: isCliInjectedPrompt, forwarded })
                return { ...result, prompt: appendEarlierReplies(result.prompt, replies) }
              },
            }),
          })
          if (intake.outcome === 'context') logDirection('context')
          return
        }

        if (channel.type === ChannelType.DM) return

        // Channel policy `threads: existing-only`: channel messages never start
        // a new session thread; existing threads keep working.
        if (!isCliInjectedPrompt && !channelStartsThreads(channel.id)) {
          voiceLogger.log(`[IGNORED] Channel ${channel.id} does not start new threads`)
          return
        }
        const intake = isCliInjectedPrompt ? { outcome: 'respond' as const, admit: false } : await resolveConversationIntake({
          actor: { platform: 'discord', id: author.id }, spaceId: channel.guildId, channelId: channel.id,
          personId: getCachedPerson({ platform: 'discord', id: author.id })?.personId, messageId: message.id, text: content,
          eligible: true, isNewConversation: true, createsThread: true, hasSession: false,
          ...direction,
          isCommand: content.trimStart().startsWith('/'), legacyOutcome: 'respond',
        }, policy)
        if (intake.outcome !== 'respond') {
          logDirection('ignore')
          return
        }

        const threadName =
          stripMentions(await getStarterMessageText(message))
            .replace(/\s+/g, ' ')
            .trim() || 'roadie thread'

        // Public threads started from a message share its ID. Later bots reuse
        // that thread instead of racing to create a second one.
        const findThread = async () => (await channel.threads.fetch(message.id).catch(() => null)) ?? undefined
        const replies = await earlierReplies(findThread)
        let reusedThread = await findThread()
        const thread = reusedThread ?? await message.startThread({
          name: threadName.slice(0, 80),
          autoArchiveDuration: ThreadAutoArchiveDuration.OneDay,
          reason: 'Start Claude session',
        }).catch(async (error: unknown) => {
          const alreadyExists =
            (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.ThreadAlreadyCreatedForMessage) ||
            (error instanceof DiscordjsError && error.code === DiscordjsErrorCodes.MessageExistingThread)
          if (!alreadyExists) throw error
          const raced = await findThread()
          if (!raced) throw error
          reusedThread = raced
          return raced
        })

        if (reusedThread) {
          await thread.join()
          discordLogger.log(`Joined thread "${thread.name}" (${thread.id})`)
        } else {
          // Make the paired forward visible before model output, and add the
          // author to the thread so it appears in their sidebar.
          if (forwarded) await postForwardedSnapshot(thread, forwarded)
          await thread.members.add(author.id)
          discordLogger.log(`Created thread "${thread.name}" (${thread.id})`)
          emitThreadCreated({
            platform: 'discord',
            channelId: channel.id,
            channelName: channel.name,
            channelKind: 'channel',
            server: { id: channel.guild.id, name: channel.guild.name },
            threadId: thread.id,
            title: thread.name,
            createdBy: { id: author.id, displayName: speakerMember?.displayName || author.displayName },
            createdAt: thread.createdTimestamp,
          })
        }

        // Create runtime immediately so follow-up messages queue naturally
        // via the preprocess chain instead of being rejected with "please wait".
        const sessionDirectory = projectDirectory

        const channelRuntime = getOrCreateRuntime({
          threadId: thread.id,
          chat: createDiscordChatThread(thread),
          projectDirectory,
          sdkDirectory: sessionDirectory,
          channelId: channel.id,
          appId: currentAppId,
        })
        await recordConversationAdmission({ scope: { platform: 'discord', spaceId: channel.guildId, threadId: thread.id }, actor: { platform: 'discord', id: author.id }, starter: true, decision: intake, actorVia: isCliInjectedPrompt ? 'cli' : 'chat', humanMessage: !author.bot })
        await channelRuntime.enqueueIncoming({
          sharedTurn,
          received: discordReceivedMessage({ message, text: content, displayName: speakerMember?.displayName, channelId: channel.id }),
          prompt: '',
          userId: author.id,
          username:
            speakerMember?.displayName || author.displayName,
          sourceMessageId: message.id,
          sourceThreadId: thread.id,
          sourceChannelId: message.channelId,
          appId: currentAppId,
          preprocess: () => preprocessWithInboundCache({
            message, scope: { threadId: thread.id },
            preprocess: async () => {
              const result = await preprocessNewThreadMessage({ message, thread, forwarded })
              return { ...result, prompt: appendEarlierReplies(result.prompt, replies) }
            },
          }),
        })
      } else {
        // discordLogger.log(`Channel type ${channel.type} is not supported`)
      }
    } catch (error) {
      voiceLogger.error('Discord handler error:', error)
      void notifyError(error, 'MessageCreate handler error')
      try {
        const errMsg = (
          error instanceof Error ? error.message : String(error)
        ).slice(0, 1900)
        await message.reply({
          content: `Error: ${errMsg}`,
          flags: NOTIFY_MESSAGE_FLAGS,
        })
      } catch (sendError) {
        voiceLogger.error(
          'Discord handler error (fallback):',
          sendError instanceof Error ? sendError.message : String(sendError),
        )
      }
    }
    })
  }
  const handleNativeMessage = (message: Message) =>
    handleDiscordIntake({
      channel: message.channel,
      author: message.author,
      member: message.member,
      text: message.content,
      source: message,
    })
  const backfillIntake = (message: Message, backfill: { overflow: number }) =>
    handleDiscordIntake({
      channel: message.channel,
      author: message.author,
      member: message.member,
      text: message.content,
      source: message,
      backfill,
    })
  activeDiscordIntake = handleDiscordIntake
  discordClient.on(Events.MessageCreate, handleNativeMessage)
  discordClient.on(Events.MessageUpdate, async (previous, updated) => {
    const thread = updated.channel
    if (!thread.isThread() || updated.author?.bot || decideRespond(thread.id) === 'ignore') return

    const snapshot = (message: Message): MessageEditSnapshot => ({
      content: message.content,
      attachments: [...message.attachments.values()].map(({ id, name, url }) => ({ id, filename: name, url })),
    })
    const before = previous.partial ? undefined : snapshot(previous)
    // An old partial cannot be fetched retroactively. Capture the event's
    // edit timestamp before fetching, since REST only knows the latest state.
    const editedTimestamp = updated.editedTimestamp
    const slot = reserveThreadIngress(thread.id)
    await runInThreadIngressSlot(slot, async () => {
      try {
        const current = updated.partial ? await updated.fetch() : updated
        if (current.author.bot || current.system || (!before && !editedTimestamp)) return
        const author = { id: current.author.id, name: current.member?.displayName || current.author.displayName }
        const prompt = formatMessageEditNote({ messageId: current.id, author, before, after: snapshot(current) })
        if (!prompt) return
        await slot.wait
        const sessionId = await getThreadSession(thread.id)
        if (!sessionId || isRetiredSession(sessionId) || !await isCurrentThreadSessionBinding(thread.id)) return
        if (!await admitsDiscordContextAuthor(current)) return
        let runtime = getRuntime(thread.id)
        if (!runtime || !runtime.state?.sessionId) {
          const resolved = await resolveWorkingDirectory({ channel: thread })
          if (!resolved) return
          runtime = getOrCreateRuntime({
            threadId: thread.id, chat: createDiscordChatThread(thread), sessionId, appId: currentAppId,
            projectDirectory: resolved.projectDirectory, sdkDirectory: resolved.workingDirectory,
            channelId: thread.parentId ?? undefined,
          })
        }
        await runtime.enqueueIncoming({ prompt, userId: author.id, username: author.name, contextOnly: true, expectedSessionId: sessionId })
      } catch (error) {
        discordLogger.warn(`[INGRESS] Could not record Discord message edit ${updated.id}:`, error)
      }
    })
  })
  stopVoiceBridge?.()
  stopVoiceBridge = installVoiceBridge(discordClient, handleDiscordIntake)

  // Handle bot-initiated threads created by `roadie send` (without --notify-only)
  // Uses a YAML embed marker to pass options (start, cwd, agent, model)
  discordClient.on(Events.ThreadCreate, async (thread, newlyCreated) => {
    try {
      if (!newlyCreated) {
        return
      }

      // Only handle threads in text channels
      const parent = thread.parent as TextChannel | null
      if (!parent || parent.type !== ChannelType.GuildText) {
        return
      }

      // Get the starter message to check for auto-start marker
      const starterMessage = await thread
        .fetchStarterMessage()
        .catch((error) => {
          discordLogger.warn(
            `[THREAD_CREATE] Failed to fetch starter message for thread ${thread.id}:`,
            error instanceof Error ? error.stack : String(error),
          )
          return null
        })
      if (!starterMessage) {
        discordLogger.log(
          `[THREAD_CREATE] Could not fetch starter message for thread ${thread.id}`,
        )
        return
      }

      // Parse JSON marker from embed footer
      const embedFooter = starterMessage.embeds[0]?.footer?.text
      if (!embedFooter) {
        return
      }

      // Only process markers from our own bot messages to prevent crafted embeds
      if (starterMessage.author?.id !== discordClient.user?.id) {
        return
      }

      const marker = parseEmbedFooterMarker<ThreadStartMarker>({
        footer: embedFooter,
      })
      if (!marker) {
        return
      }

      if (!marker.start) {
        return // Not an auto-start thread
      }

      discordLogger.log(
        `[BOT_SESSION] Detected bot-initiated thread: ${thread.name}`,
      )

      const resolvedPrompt = await resolveMessagePrompt({
        message: starterMessage,
        text: resolveContentMentions(starterMessage).trim(),
      })
      const { prompt } = resolvedPrompt
      if (!prompt) {
        discordLogger.log(`[BOT_SESSION] No prompt found in starter message`)
        return
      }

      const projectDirectory = (await getRoadieMetadata(parent)).projectDirectory

      if (!projectDirectory) {
        discordLogger.log(
          `[BOT_SESSION] No project directory configured for parent channel`,
        )
        return
      }

      if (!fs.existsSync(projectDirectory)) {
        discordLogger.error(
          `[BOT_SESSION] Directory does not exist: ${projectDirectory}`,
        )
        await thread.send({
          content: `✗ Directory does not exist: ${JSON.stringify(projectDirectory).slice(0, 1900)}`,
          flags: NOTIFY_MESSAGE_FLAGS,
        })
        return
      }

      // --cwd binds the thread to an existing project subfolder or worktree.
      // Revalidated here because the path could have gone stale since send
      // time. The binding is stored so restarts and forks keep it; the
      // project root itself is the default and needs no binding.
      let cwdDirectory: string | undefined
      if (marker.cwd) {
        const sandboxError = validateSandboxCwd([thread.id, thread.parentId], marker.cwd)
        const cwdResult = sandboxError ?? await resolveSessionWorkingDirectory({
          projectDirectory,
          candidatePath: marker.cwd,
        })
        if (cwdResult instanceof Error) {
          discordLogger.error(`[BOT_SESSION] --cwd validation failed: ${cwdResult.message}`)
          await thread.send({
            content: `✗ --cwd validation failed: ${cwdResult.message.slice(0, 1900)}`,
            flags: NOTIFY_MESSAGE_FLAGS,
          })
          return
        }

        if (path.resolve(cwdResult.directory) !== path.resolve(projectDirectory)) {
          cwdDirectory = cwdResult.directory
        }

        if (cwdDirectory) {
          const isWorktree = cwdResult.kind === 'worktree'
          // Label a worktree with its checked-out branch, anything else with its folder name.
          const branchResult = isWorktree ? await git(cwdDirectory, 'symbolic-ref --short HEAD') : undefined
          await setThreadWorkingDirectory({
            threadId: thread.id,
            projectDirectory,
            workingDirectory: cwdDirectory,
            label: typeof branchResult === 'string' ? branchResult : path.basename(cwdDirectory),
            kind: isWorktree ? 'git-worktree' : 'directory',
          })
          if (isWorktree) {
            await reactToThread({
              rest: discordClient.rest,
              threadId: thread.id,
              channelId: parent.id,
              emoji: '🌳',
            })
          }
        }
      }

      discordLogger.log(
        `[BOT_SESSION] Starting session for thread ${thread.id} with prompt: "${prompt.slice(0, 50)}..."`,
      )

      const botThreadStartSource = parseSessionStartSourceFromMarker(marker)

      const sessionDirectory = cwdDirectory ?? projectDirectory

      emitThreadCreated({
        platform: 'discord',
        channelId: parent.id,
        channelName: parent.name,
        channelKind: 'channel',
        server: { id: thread.guild.id, name: thread.guild.name },
        threadId: thread.id,
        title: thread.name,
        createdBy: marker.userId
          ? { id: marker.userId, ...(marker.username && { displayName: marker.username }) }
          : { id: starterMessage.author.id, displayName: starterMessage.author.username },
        createdAt: thread.createdTimestamp,
      })
      const runtime = getOrCreateRuntime({
        threadId: thread.id,
        chat: createDiscordChatThread(thread),
        projectDirectory,
        sdkDirectory: sessionDirectory,
        channelId: parent.id,
        appId: currentAppId,
      })
      await runtime.enqueueIncoming({
        received: discordReceivedMessage({ message: starterMessage, text: prompt, channelId: parent.id }),
        prompt: '',
        userId: marker.userId || '',
        actorVia: 'cli',
        username: marker.username || 'bot',
        appId: currentAppId,
        agent: marker.agent,
        model: marker.model,
        permissions: marker.permissions,
        injectionGuardPatterns: marker.injectionGuardPatterns,
        parentSessionId: marker.parentSessionId,
        mode: resolvedPrompt.mode,
        sessionStartSource: botThreadStartSource
          ? {
              scheduleKind: botThreadStartSource.scheduleKind,
              scheduledTaskId: botThreadStartSource.scheduledTaskId,
              scheduledTaskRunId: botThreadStartSource.scheduledTaskRunId,
            }
          : undefined,
        preprocess: async () => {
          return resolvedPrompt
        },
      })
    } catch (error) {
      voiceLogger.error(
        '[BOT_SESSION] Error handling bot-initiated thread:',
        error,
      )
      void notifyError(error, 'ThreadCreate handler error')
      try {
        const errMsg = (
          error instanceof Error ? error.message : String(error)
        ).slice(0, 1900)
        await thread.send({
          content: `Error: ${errMsg}`,
          flags: NOTIFY_MESSAGE_FLAGS,
        })
      } catch (sendError) {
        voiceLogger.error(
          '[BOT_SESSION] Failed to send error message:',
          sendError instanceof Error ? sendError.message : String(sendError),
        )
      }
    }
  })

  // Edits and deletions of people's messages in threads Roadie holds, for
  // conversation records. Roadie's own edits are reported where it makes them.
  const heldThread = async (channel: Message['channel']) => {
    if (!channel.isThread() || !(await getThreadSession(channel.id))) return undefined
    return { platform: 'discord', channelId: channel.parentId ?? channel.id, threadId: channel.id }
  }
  discordClient.on(Events.MessageUpdate, async (before, after) => {
    try {
      if (after.author?.id === discordClient.user?.id || after.system) return
      if (!before.partial && before.content === after.content) return
      const target = await heldThread(after.channel)
      if (!target) return
      const updated = after.partial ? await after.fetch().catch(() => undefined) : after
      if (!updated || updated.author.id === discordClient.user?.id) return
      emitMessageEdited(target, { messageId: updated.id, text: updated.content, editedAt: updated.editedAt })
    } catch (error) {
      discordLogger.warn('Could not report a message edit:', error)
    }
  })
  discordClient.on(Events.MessageDelete, async (message) => {
    try {
      const target = await heldThread(message.channel)
      if (target) emitMessageDeleted(target, { messageId: message.id })
    } catch (error) {
      discordLogger.warn('Could not report a message deletion:', error)
    }
  })

  discordClient.on(Events.ThreadUpdate, async (before, after) => {
    try {
      if (before.name === after.name) return
      const target = await heldThread(after)
      if (target) emitThreadRenamed(target, { title: after.name })
    } catch (error) {
      discordLogger.warn('Could not report a thread rename:', error)
    }
  })

  // Dispose runtime when a thread is deleted so memory is freed immediately
  // instead of waiting for the idle sweeper (1 hour default).
  discordClient.on(Events.ThreadDelete, (thread) => {
    void cleanupDeletedDiscordThread(thread.id).catch((error) => {
      notifyError(
        error instanceof Error ? error : new Error(String(error)),
        `Failed to clean up deleted thread ${thread.id}`,
      )
    })
  })

  // Clean up SQLite and active child runtimes without relying on Discord to
  // send separate ThreadDelete events for every child.
  discordClient.on(Events.ChannelDelete, async (channel) => {
    try {
      await cleanupDeletedDiscordChannel(channel.id)
    } catch (error) {
      notifyError(
        error instanceof Error ? error : new Error(String(error)),
        `Failed to clean up channel_directories for deleted channel ${channel.id}`,
      )
    }
  })

  // Skip login if the caller already connected the client (e.g. cli.ts logs in
  // before calling startDiscordBot). Calling login() again destroys the existing
  // WebSocket (close code 1000) and triggers a spurious ShardReconnecting event.
  if (!discordClient.isReady()) {
    await discordClient.login(token)
  }
  await setupPromise
  // A stop signal during setup: do not start workers against closing resources.
  if (global.shuttingDown) {
    return
  }

  startHeapMonitor()
  startStdinCpuProfListener()
  const stopTaskRunner = sharedTaskRunner ? undefined : startTaskRunner({ token })
  const stopRuntimeIdleSweeper = startRuntimeIdleSweeper()
  stopBackgroundWorkers = async () => {
    await stopRuntimeIdleSweeper()
    await stopTaskRunner?.()
  }

  // Prevent discord.js from permanently killing the REST token on 401.
  // @discordjs/rest calls setToken(null) whenever it receives a 401 response.
  // The gateway proxy now returns 503 for stale-DB rejections (not 401), but
  // this guard stays as defense-in-depth for any other transient 401 source.
  // Allows null through when Client.destroy() is running (it sets client.token
  // = null before calling rest.setToken(null)).
  const originalSetToken = discordClient.rest.setToken.bind(discordClient.rest)
  discordClient.rest.setToken = (newToken) => {
    if (!newToken && discordClient.token !== null) {
      discordLogger.warn('[REST] Blocked token nullification from 401 response')
      return discordClient.rest
    }
    return originalSetToken(newToken)
  }

  process.on('uncaughtException', (error) => {
    // During self-restart or shutdown, discord.js can still fire errors from
    // pending async operations (DNS lookups, WebSocket frames) after the client
    // is destroyed. These are expected and must not interfere with the restart
    // flow — let the existing selfRestart/handleShutdown finish cleanly.
    if (selfRestarting || global.shuttingDown) {
      discordLogger.log(
        'Ignoring uncaught exception during shutdown:',
        error?.message || String(error),
      )
      return
    }
    // A gateway socket abandoned mid-handshake by @discordjs/ws reports its timeout
    // with no listener; the shard has already reconnected on a fresh socket.
    if (isOrphanedGatewayHandshakeError(error)) {
      discordLogger.warn('Ignoring orphaned gateway handshake timeout:', formatErrorWithStack(error))
      return
    }
    discordLogger.error('Uncaught exception:', formatErrorWithStack(error))
    notifyError(error, 'Uncaught exception in bot process')
    void shutdownBot('uncaughtException', { skipExit: true })
    setTimeout(() => {
      process.exit(1)
    }, 250).unref()
  })

  process.on('unhandledRejection', (reason, promise) => {
    if (global.shuttingDown) {
      discordLogger.log('Ignoring unhandled rejection during shutdown:', reason)
      return
    }
    discordLogger.error(
      'Unhandled rejection:',
      formatErrorWithStack(reason),
      'at promise:',
      promise,
    )
    const error =
      reason instanceof Error
        ? reason
        : new Error(formatErrorWithStack(reason))
    void notifyError(error, 'Unhandled rejection in bot process')
  })
}

// ── Process lifecycle ────────────────────────────────────────────────
// cli-runner installs these handlers right after binding the hrana lock port,
// long before Discord is ready. Startup signals must release the lock port
// even before the bot is fully initialized, or the next start gets EADDRINUSE.
// Every cleanup step below must therefore be safe at any startup phase.

// Child groups and the hard shutdown deadline are owned by one coordinator.
let activeDiscordClient: Client | null = null

/** A message entering Roadie: where, who and what was said. */
export type DiscordIntake = {
  channel: Message['channel']
  author: User
  member: GuildMember | null
  text: string
  /** The Discord message carrying the words; replies and attachments use it. */
  source: Message
  /** Spoken through the voice bridge: addressed to Roadie, never a shell command. */
  spoken?: boolean
  /** Replayed by the startup/reconnect backfill (roadie#505), not a live event. */
  backfill?: { overflow: number }
}

let stopVoiceBridge: (() => void) | undefined
let activeDiscordIntake: ((incoming: DiscordIntake) => Promise<void>) | null = null

/** The connected bot's message intake, shared by typed and spoken messages. */
export function getActiveDiscordIntake() {
  return activeDiscordIntake
}

/** The connected bot client; scoped in-process operations must not log in again. */
export function getActiveDiscordClient(): Client | null {
  return activeDiscordClient
}
let stopBackgroundWorkers: (() => Promise<void>) | null = null
let selfRestarting = false
let lifecycleHandlersRegistered = false

const finishShutdown = createShutdown({ cleanup: cleanupBot })

async function shutdownBot(reason: string, { skipExit = false } = {}) {
  discordLogger.log(`Received ${reason}, cleaning up...`)

  if (global.shuttingDown) {
    discordLogger.log('Already shutting down, ignoring duplicate signal')
    return
  }
  global.shuttingDown = true

  await finishShutdown({ skipExit })
}

async function cleanupBot() {
  try {
    stopStdinCpuProfListener()
    const flushed = await flushCpuProfiling()
    if (flushed instanceof Error) {
      discordLogger.warn(
        'Failed to flush CPU profile on shutdown:',
        flushed.message,
      )
    }
    await stopSharedTaskRunner()
    await stopBackgroundWorkers?.()

    // Other chat platforms sharing this process (#297) stop before the
    // shared services they depend on are torn down.
    await stopActiveChatPlatforms().catch((error) => {
      discordLogger.warn(
        'Failed to stop chat platforms:',
        error instanceof Error ? error.message : String(error),
      )
    })

    // Finish the current event (including its chat send and acknowledgement),
    // then checkpoint the runtime before closing its database.
    await disconnectAgentBackend()
    await flushDebouncedProcessCallbacks().catch((error) => {
      discordLogger.warn(
        'Failed to flush debounced process callbacks:',
        error instanceof Error ? error.stack : String(error),
      )
    })

    // Cancel pending IPC requests so plugin tools don't hang
    await cancelAllPendingIpcRequests().catch((e) => {
      discordLogger.warn(
        'Failed to cancel pending IPC requests:',
        (e as Error).message,
      )
    })

    // Keep the fallback for operator requests and service managers that kill
    // the agent worker along with this bot.
    try {
      recordInterruptedSessions(mergeInterruptedSessions(snapshotBusyRuntimes(), operatorRequestContinuations()))
    } catch (error) {
      discordLogger.warn(
        'Failed to record interrupted sessions:',
        error instanceof Error ? error.message : String(error),
      )
    }

    stopVoiceBridge?.()
    stopVoiceBridge = undefined
    activeDiscordIntake = null
    discordLogger.log('Closing database...')
    await closeDatabase()

    discordLogger.log('Stopping hrana server...')
    await stopHranaServer()

    if (activeDiscordClient) {
      discordLogger.log('Destroying Discord client...')
      // Remove all listeners before destroy to prevent late-arriving shard
      // errors (from pending DNS lookups, WebSocket frames) from becoming
      // uncaught exceptions after the client's internal handlers are torn down.
      activeDiscordClient.removeAllListeners()
      void activeDiscordClient.destroy()
    }

    discordLogger.log('Cleanup complete.')
  } catch (error) {
    voiceLogger.error('[SHUTDOWN] Error during cleanup:', error)
    throw error
  }
}

// Self-restart: die so the bin.ts wrapper restarts us with exponential
// backoff and crash-loop detection. process.exit() can hang joining native
// worker threads after Discord gateway failures, so SIGKILL instead.
// When running without the wrapper (e.g. `tsx src/cli.ts`), the process
// just dies — use `tsx src/bin.ts` for auto-restart support.
async function selfRestart(reason: string) {
  if (selfRestarting) {
    discordLogger.log(`Self-restart already in progress, ignoring duplicate reason: ${reason}`)
    return
  }
  selfRestarting = true
  discordLogger.log(`Self-restarting (reason: ${reason})...`)
  await shutdownBot(reason, { skipExit: true })

  if (!process.env.__ROADIE_CHILD) {
    discordLogger.warn(
      'No restart wrapper detected. Run via `tsx src/bin.ts` (dev) or `roadie` (npm) for auto-restart on crash.',
    )
  }
  process.kill(process.pid, 'SIGKILL')
}

/** Idempotent. Call as soon as the process owns the lock port. */
export function registerBotLifecycleHandlers() {
  if (lifecycleHandlersRegistered) {
    return
  }
  lifecycleHandlersRegistered = true

  // SIGHUP: closing the terminal must stop the bot, not leave it orphaned.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      void shutdownBot(signal)
    })
  }

  process.on('SIGUSR1', () => {
    discordLogger.log('Received SIGUSR1, writing heap snapshot...')
    writeHeapSnapshot().catch((e) => {
      discordLogger.error(
        'Failed to write heap snapshot:',
        e instanceof Error ? e.message : String(e),
      )
    })
  })

  process.on('SIGUSR2', () => {
    discordLogger.log('Received SIGUSR2, restarting after cleanup...')
    void selfRestart('SIGUSR2')
  })

  // bin.ts spawns us with an IPC channel. The OS closes it when the wrapper
  // dies for any reason (including SIGKILL), so an orphaned child exits instead
  // of holding the lock port. Guarded by __ROADIE_CHILD so vitest workers,
  // which also have an IPC channel, are not affected.
  if (!process.env.__ROADIE_CHILD) {
    return
  }
  // The wrapper can die before we get here (e.g. during the eviction wait);
  // 'disconnect' is not replayed for late listeners.
  if (!process.connected) {
    void shutdownBot('wrapper-disconnect')
    return
  }
  process.on('disconnect', () => {
    void shutdownBot('wrapper-disconnect')
  })
  process.channel?.unref()
}
