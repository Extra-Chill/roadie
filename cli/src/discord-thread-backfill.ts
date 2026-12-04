// Discord side of the startup/reconnect backfill (roadie#505). Finds active
// session threads whose newest message is past the persisted ingest
// watermark, fetches the missed history and replays it, oldest first, through
// the bot's live intake. Selection and dedupe live in thread-backfill.ts.

import type { Client, Message, ThreadChannel } from 'discord.js'
import {
  advanceThreadIngestWatermark,
  getLatestThreadPartMessageId,
  getThreadIngestWatermark,
  listThreadIdsWithSessions,
} from './database.js'
import { createLogger, LogPrefix } from './logger.js'
import {
  BACKFILL_MAX_AGE_MS,
  BACKFILL_MAX_PAGES,
  IngestedMessageLedger,
  backfillStartAfter,
  compareSnowflakes,
  isSnowflake,
  selectBackfillMessages,
} from './thread-backfill.js'

const logger = createLogger(LogPrefix.DISCORD)

/** IDs claimed by live intake or backfill in this process. */
export const ingestedMessages = new IngestedMessageLedger()

/**
 * Called at the top of live intake for thread messages. Returns false when the
 * message was already taken (a live event racing the backfill, or the reverse).
 */
export function claimThreadMessage(threadId: string, messageId: string): boolean {
  if (!ingestedMessages.claim(messageId)) return false
  void advanceThreadIngestWatermark(threadId, messageId).catch((error) => {
    logger.warn(`[BACKFILL] Could not record watermark for thread ${threadId}: ${error instanceof Error ? error.message : String(error)}`)
  })
  return true
}

export type BackfillIntake = (message: Message, backfill: { overflow: number }) => Promise<void>

async function fetchHistoryAfter(thread: ThreadChannel, startAfter: string): Promise<Message[]> {
  // Page backwards from the newest message so a long outage keeps the most
  // recent messages; the count bound then trims the oldest.
  const collected: Message[] = []
  let before: string | undefined
  for (let page = 0; page < BACKFILL_MAX_PAGES; page++) {
    const batch = await thread.messages.fetch({ limit: 100, ...(before ? { before } : {}), cache: false })
    const messages = [...batch.values()]
    collected.push(...messages.filter((message) => compareSnowflakes(message.id, startAfter) > 0))
    const oldest = messages.reduce<string | undefined>(
      (min, message) => (!min || compareSnowflakes(message.id, min) < 0 ? message.id : min),
      undefined,
    )
    if (!oldest || messages.length < 100 || compareSnowflakes(oldest, startAfter) <= 0) break
    before = oldest
  }
  return collected
}

async function backfillThread({
  client,
  thread,
  intake,
  now,
}: {
  client: Client<true>
  thread: ThreadChannel
  intake: BackfillIntake
  now: number
}): Promise<number> {
  const stored = await getThreadIngestWatermark(thread.id)
  const watermark = stored ?? (await getLatestThreadPartMessageId(thread.id))
  const latest = thread.lastMessageId
  if (!watermark) {
    // Nothing to anchor on: start tracking from here rather than replay an
    // unbounded history that may already have been answered.
    if (isSnowflake(latest)) await advanceThreadIngestWatermark(thread.id, latest)
    return 0
  }
  if (!stored) await advanceThreadIngestWatermark(thread.id, watermark)
  const startAfter = backfillStartAfter({ watermark, now })
  if (!startAfter || !isSnowflake(latest) || compareSnowflakes(latest, startAfter) <= 0) return 0

  const history = await fetchHistoryAfter(thread, startAfter)
  const selection = selectBackfillMessages({
    messages: history.map((message) => ({ id: message.id, authorId: message.author?.id ?? null, system: message.system, message })),
    watermark: startAfter,
    now,
    botUserId: client.user.id,
    isIngested: (id) => ingestedMessages.has(id),
    maxAgeMs: BACKFILL_MAX_AGE_MS,
  })
  if (selection.deliver.length > 0) {
    logger.log(`[BACKFILL] Replaying ${selection.deliver.length} missed message(s) in thread ${thread.id}${selection.overflow ? ` (${selection.overflow} older skipped)` : ''}`)
  }
  let delivered = 0
  for (const [index, candidate] of selection.deliver.entries()) {
    // A live event may have claimed it while earlier messages were replaying.
    if (ingestedMessages.has(candidate.id)) continue
    await intake(candidate.message, { overflow: index === 0 ? selection.overflow : 0 })
    delivered++
  }
  if (selection.newestSeen) await advanceThreadIngestWatermark(thread.id, selection.newestSeen)
  return delivered
}

let running: Promise<void> | undefined
let rerun = false

/**
 * Backfill every active (non-archived) thread bound to a session. Runs one
 * pass at a time; a call during a pass schedules one more pass after it.
 */
export function runThreadBackfill({ client, intake }: { client: Client<true>; intake: BackfillIntake }): Promise<void> {
  if (running) {
    rerun = true
    return running
  }
  running = (async () => {
    do {
      rerun = false
      await backfillPass({ client, intake }).catch((error) => {
        logger.warn(`[BACKFILL] Pass failed: ${error instanceof Error ? error.stack : String(error)}`)
      })
    } while (rerun)
  })().finally(() => {
    running = undefined
  })
  return running
}

async function backfillPass({ client, intake }: { client: Client<true>; intake: BackfillIntake }) {
  const sessionThreads = new Set(await listThreadIdsWithSessions())
  if (sessionThreads.size === 0) return
  const now = Date.now()
  let total = 0
  for (const guild of client.guilds.cache.values()) {
    const active = await guild.channels.fetchActiveThreads().catch((error) => {
      logger.warn(`[BACKFILL] Could not list active threads in guild ${guild.id}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    })
    if (!active) continue
    for (const thread of active.threads.values()) {
      if (!sessionThreads.has(thread.id) || thread.archived) continue
      total += await backfillThread({ client, thread, intake, now }).catch((error) => {
        logger.warn(`[BACKFILL] Thread ${thread.id} failed: ${error instanceof Error ? error.message : String(error)}`)
        return 0
      })
    }
  }
  if (total > 0) logger.log(`[BACKFILL] Delivered ${total} missed message(s)`)
}
