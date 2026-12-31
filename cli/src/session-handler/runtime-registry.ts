// Registry of live ThreadSessionRuntime instances, plus the registry-wide
// operations: restart continuation, restored local queues and disposal.

import { getAgentBackendProvider } from '../agent-backend/registry.js'
import { resolveTurnAttribution } from '../turn-attribution-env.js'
import { sendStatusNotice } from '../conversation-actions.js'
import {
  consumeInterruptedSessions,
  isRestartContinuationEnabled,
  restartContinuationPrompt,
  type InterruptedSession,
} from '../service-lifecycle.js'
import { ChannelType, type Client, type ThreadChannel } from 'discord.js'
import type { ChatThread } from '../chat-platform/types.js'
import { createDiscordChatChannel } from '../chat-platform/discord.js'
import * as threadState from './thread-runtime-state.js'
import type { QueuedMessage } from './thread-runtime-state.js'
import { channelUsesChannelConversation } from '../channel-policy.js'
import { createLogger, LogPrefix } from '../logger.js'
import { resolveWorkingDirectory } from '../discord-utils.js'
import { getActiveChatPlatform, threadPlatformId } from '../chat-platform/registry.js'
import { isSnowflake } from '../thread-backfill.js'
import { asSubtext } from '../message-formatting.js'
import { getThreadSession, listAllThreadQueueItems } from '../database.js'
import { ThreadSessionRuntime } from './thread-session-runtime.js'
import { holdAgentEvents } from './global-event-listener.js'
import { clearThreadIngress } from './thread-ingress.js'
import { parseQueuedMessagePayload } from './runtime-helpers.js'

const logger = createLogger(LogPrefix.SESSION)

// ── Registry ─────────────────────────────────────────────────────
// Runtime instances are kept in a plain Map (not Zustand — the Map
// is not reactive state, just a lookup for resource handles).

const runtimes = new Map<string, ThreadSessionRuntime>()

export function getRuntime(
  threadId: string,
): ThreadSessionRuntime | undefined {
  return runtimes.get(threadId)
}

export type RuntimeOptions = {
  threadId: string
  projectDirectory: string
  sdkDirectory: string
  channelId?: string
  appId?: string
  sessionId?: string
} & ({ thread: ThreadChannel; chat?: never } | { chat: ChatThread; thread?: never })

export function getOrCreateRuntime(
  opts: RuntimeOptions,
): ThreadSessionRuntime {
  const existing = runtimes.get(opts.threadId)
  if (existing) {
    if (existing.sdkDirectory !== opts.sdkDirectory) {
      logger.warn(
        `[RUNTIME] Ignoring sdkDirectory change for existing thread ${opts.threadId}: ${existing.sdkDirectory} → ${opts.sdkDirectory}`,
      )
    }
    if (opts.sessionId && !existing.state?.sessionId) {
      threadState.setSessionId(opts.threadId, opts.sessionId)
    }
    return existing
  }
  threadState.ensureThread(opts.threadId) // add to global store
  if (opts.sessionId) {
    threadState.setSessionId(opts.threadId, opts.sessionId)
  }
  const runtime = new ThreadSessionRuntime(opts)
  runtimes.set(opts.threadId, runtime)
  return runtime
}

function groupQueueRowsByThread(
  rows: Array<{ thread_id: string; queue_id: string; payload_json: string }>,
): Map<string, QueuedMessage[]> {
  const byThread = new Map<string, QueuedMessage[]>()
  for (const row of rows) {
    const parsed = parseQueuedMessagePayload({
      queueId: row.queue_id,
      payloadJson: row.payload_json,
    })
    if (parsed instanceof Error) {
      logger.warn(
        `[QUEUE] Skipping invalid queue row ${row.queue_id} in thread ${row.thread_id}: ${parsed.message}`,
      )
      continue
    }
    const items = byThread.get(row.thread_id) ?? []
    items.push(parsed)
    byThread.set(row.thread_id, items)
  }
  return byThread
}

type RecoveryOptions = {
  discordClient?: Client
  resolveRuntime?: (threadId: string) => Promise<ThreadSessionRuntime | Error | undefined>
  appId?: string
}

async function recoverThread(threadId: string, purpose: string, recover: () => Promise<void>): Promise<void> {
  try {
    await recover()
  } catch (error) {
    logger.warn(`[RUNTIME] ${threadPlatformId(threadId)} thread ${threadId}: failed ${purpose}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Existing runtime for a thread, or one rebuilt by its platform after a restart. */
async function ensureRuntimeForThread({
  discordClient,
  resolveRuntime,
  threadId,
  appId,
  purpose,
}: RecoveryOptions & { threadId: string; purpose: string }): Promise<ThreadSessionRuntime | undefined> {
  const existing = runtimes.get(threadId)
  if (existing) {
    return existing
  }
  const platformId = threadPlatformId(threadId)
  if (platformId !== 'discord') {
    const platform = getActiveChatPlatform(platformId)
    const runtime = platform?.resolveRuntime
      ? await platform.resolveRuntime(threadId)
      : platformId === 'slack' ? await resolveRuntime?.(threadId) : undefined
    if (runtime instanceof Error) throw runtime
    if (runtime?.threadId === threadId) return runtime
    throw new Error('No runtime resolved by platform')
  }
  if (!isSnowflake(threadId)) throw new Error('Not a Discord snowflake')
  if (!discordClient) return undefined
  const fetched = await discordClient.channels.fetch(threadId)
  // An inline channel conversation (`threads: none`) is keyed by its channel.
  if (fetched?.type === ChannelType.GuildText && channelUsesChannelConversation(fetched.id)) {
    const resolvedChannel = await resolveWorkingDirectory({ channel: fetched })
    if (!resolvedChannel) {
      logger.warn(`[RUNTIME] Skipping ${purpose} for channel ${threadId}: no project directory`)
      return undefined
    }
    return getOrCreateRuntime({
      threadId,
      chat: createDiscordChatChannel(fetched),
      projectDirectory: resolvedChannel.projectDirectory,
      sdkDirectory: resolvedChannel.workingDirectory,
      channelId: fetched.id,
      appId,
      sessionId: await getThreadSession(threadId),
    })
  }
  if (!fetched?.isThread()) {
    logger.warn(`[RUNTIME] Skipping ${purpose} for missing thread ${threadId}`)
    return undefined
  }
  const resolved = await resolveWorkingDirectory({ channel: fetched })
  if (!resolved) {
    logger.warn(`[RUNTIME] Skipping ${purpose} for thread ${threadId}: no project directory`)
    return undefined
  }
  const sessionId = await getThreadSession(threadId)
  return getOrCreateRuntime({
    threadId,
    thread: fetched,
    projectDirectory: resolved.projectDirectory,
    sdkDirectory: resolved.workingDirectory,
    channelId: fetched.parentId || fetched.id,
    appId,
    sessionId,
  })
}

/** Threads whose main session has a run in progress right now. */
export function snapshotBusyRuntimes(): InterruptedSession[] {
  const busy: InterruptedSession[] = []
  for (const [threadId, runtime] of runtimes) {
    const sessionId = runtime.state?.sessionId
    if (!sessionId || !runtime.isBusy()) {
      continue
    }
    busy.push({
      threadId,
      sessionId,
      userId: runtime.state?.sessionUserId,
      username: runtime.state?.sessionUsername,
    })
  }
  return busy
}

/**
 * Resume runs interrupted by the previous process's shutdown. Fresh records
 * get a continuation turn; stale ones only get a notice in their thread.
 */
export async function resumeInterruptedSessions({
  discordClient,
  resolveRuntime,
  appId,
  consume = consumeInterruptedSessions,
}: RecoveryOptions & { consume?: typeof consumeInterruptedSessions }): Promise<{
  reattached: string[]; resumed: string[]; notified: string[]
}> {
  const { resume, stale } = consume()
  const release = holdAgentEvents()
  const reattached = new Set<string>()
  let surviving = new Set<string>()
  try {
    const recovery = await getAgentBackendProvider().recover?.()
    surviving = recovery?.surviving ?? surviving
    for (const entry of [...resume, ...stale]) {
      if (recovery?.resident.has(entry.sessionId) && !recovery.interrupted.has(entry.sessionId)) surviving.add(entry.sessionId)
    }
    for (const sessionId of new Set([...surviving, ...(recovery?.interrupted ?? [])])) {
      const attribution = await resolveTurnAttribution(sessionId).catch((error) => {
        logger.warn(`[RUNTIME] Failed to resolve attribution for session ${sessionId}:`, error)
        return undefined
      })
      if (!attribution?.threadId) continue
      const { threadId, actor } = attribution
      if (surviving.has(sessionId)) {
        const purpose = 'live agent reattachment'
        await recoverThread(threadId, purpose, async () => {
          const runtime = await ensureRuntimeForThread({ discordClient, resolveRuntime, threadId, appId, purpose })
          if (!runtime) return
          if (runtime.state?.sessionId !== sessionId) throw new Error(`Thread is not bound to surviving session ${sessionId}`)
          await runtime.restoreRunningTurn(sessionId, recovery?.owners.get(sessionId))
          if (actor?.id) threadState.setSessionUserId(threadId, actor.id)
          if (actor?.name) threadState.setSessionUsername(threadId, actor.name)
          reattached.add(threadId)
        })
      } else if (isRestartContinuationEnabled() && !resume.some(entry => entry.sessionId === sessionId) && !stale.some(entry => entry.sessionId === sessionId)) {
        resume.push({ threadId, sessionId, userId: actor?.id, username: actor?.name })
      }
    }
  } finally { release() }
  const resumed: string[] = []
  const notified: string[] = []
  for (const entry of stale) {
    if (surviving.has(entry.sessionId) && !entry.note) continue
    const { threadId } = entry
    const purpose = 'stale restart notice'
    await recoverThread(threadId, purpose, async () => {
      const runtime = await ensureRuntimeForThread({ discordClient, resolveRuntime, threadId, appId, purpose })
      if (!runtime) return
      const content = threadPlatformId(threadId) === 'discord'
        ? asSubtext('Roadie restarted while this session was running. It was too long ago to resume automatically; send a message to continue.')
        : 'Roadie restarted while this session was running. Send a message to continue.'
      const sent = await sendStatusNotice(runtime.chat, content)
      if (sent instanceof Error) throw sent
      notified.push(threadId)
    })
  }
  for (const entry of resume) {
    if (surviving.has(entry.sessionId) && !entry.note) continue
    const { threadId, sessionId } = entry
    const purpose = 'restart continuation'
    await recoverThread(threadId, purpose, async () => {
      const runtime = await ensureRuntimeForThread({ discordClient, resolveRuntime, threadId, appId, purpose })
      if (!runtime) return
      // A thread rebound since the snapshot does not own the old run.
      if (runtime.state?.sessionId !== sessionId) {
        logger.log(`[RUNTIME] Thread ${threadId} moved to another session since the restart; not resuming`)
        return
      }
      await recoverThread(threadId, 'restart continuation notice', async () => {
        const sent = await sendStatusNotice(runtime.chat, asSubtext('Roadie restarted while this session was running. Resuming.'))
        if (sent instanceof Error) throw sent
      })
      await runtime.resumeAfterRestart({
        prompt: restartContinuationPrompt(entry),
        userId: entry.userId || runtime.chat.botUserId || '',
        username: entry.username || 'Roadie',
        appId: runtime.appId,
        expectedSessionId: sessionId,
      })
      resumed.push(threadId)
    })
  }
  if (resumed.length || notified.length) {
    logger.log(`[RUNTIME] Restart continuation: resumed ${resumed.length}, notified ${notified.length}`)
  }
  return { reattached: [...reattached], resumed, notified }
}

export async function restorePersistedLocalQueues({
  discordClient,
  resolveRuntime,
  appId,
}: RecoveryOptions): Promise<void> {
  const rows = await listAllThreadQueueItems()
  if (rows.length === 0) {
    return
  }

  const byThread = groupQueueRowsByThread(rows)
  for (const [threadId, items] of byThread) {
    if (items.length === 0) {
      continue
    }
    const purpose = 'restored queue'
    await recoverThread(threadId, purpose, async () => {
      const runtime = await ensureRuntimeForThread({ discordClient, resolveRuntime, threadId, appId, purpose })
      if (runtime) await runtime.dispatchAction(() => runtime.mergeRestoredQueueAndDrain(items))
    })
  }
}

export function disposeRuntime(
  threadId: string,
  { abortActiveRun = false }: { abortActiveRun?: boolean } = {},
): void {
  const runtime = runtimes.get(threadId)
  if (!runtime) {
    return
  }
  if (abortActiveRun) {
    runtime.abortDeletedDiscordResource()
  }
  runtime.dispose()
  runtimes.delete(threadId)
  threadState.removeThread(threadId) // remove from global store
  clearThreadIngress(threadId)
}

export function disposeRuntimesForDirectory({
  directory,
  channelId,
}: {
  directory: string
  channelId?: string
}): number {
  let count = 0
  for (const [threadId, runtime] of runtimes) {
    if (runtime.projectDirectory !== directory) {
      continue
    }
    if (channelId && runtime.channelId !== channelId) {
      continue
    }
    runtime.dispose()
    runtimes.delete(threadId)
    threadState.removeThread(threadId)
    clearThreadIngress(threadId)
    count++
  }
  return count
}

export function getRuntimeThreadIdsForChannel(channelId: string): string[] {
  return Array.from(runtimes.entries())
    .filter(([, runtime]) => runtime.channelId === channelId)
    .map(([threadId]) => threadId)
}

/** Returns number of active runtimes (useful for diagnostics). */
export function getRuntimeCount(): number {
  return runtimes.size
}

export function disposeInactiveRuntimes({
  idleMs,
  nowMs = Date.now(),
}: {
  idleMs: number
  nowMs?: number
}): {
  disposedThreadIds: string[]
  disposedDirectories: string[]
} {
  const candidates = [...runtimes.entries()].filter(([, runtime]) => {
    return runtime.isIdleForInactivityTimeout({ idleMs, nowMs })
  })
  const disposedDirectories = new Set<string>()
  const disposedThreadIds: string[] = []

  for (const [threadId, runtime] of candidates) {
    runtime.dispose()
    runtimes.delete(threadId)
    threadState.removeThread(threadId)
    clearThreadIngress(threadId)
    disposedThreadIds.push(threadId)
    disposedDirectories.add(runtime.projectDirectory)
  }

  return {
    disposedThreadIds,
    disposedDirectories: [...disposedDirectories],
  }
}
