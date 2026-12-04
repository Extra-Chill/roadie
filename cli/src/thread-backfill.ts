// Startup/reconnect backfill for session threads (roadie#505).
//
// Messages posted to a session thread while Roadie is down never reach the
// gateway listener. On ready/reconnect the bot fetches the history after each
// thread's persisted "last ingested message" watermark and replays it through
// the same intake as live messages. This module holds the pure parts —
// snowflake ordering, the watermark/age/count selection and the in-memory
// dedupe ledger — so they are unit-testable without Discord.

/** Messages older than this are never backfilled. */
export const BACKFILL_MAX_AGE_MS = 24 * 60 * 60 * 1000
/** At most this many messages are replayed per thread (the newest ones). */
export const BACKFILL_MAX_MESSAGES_PER_THREAD = 20
/** History pages (100 messages each) fetched per thread before giving up. */
export const BACKFILL_MAX_PAGES = 5

const DISCORD_EPOCH_MS = 1_420_070_400_000n
const SNOWFLAKE = /^\d{1,25}$/

export function isSnowflake(value: string | null | undefined): value is string {
  return typeof value === 'string' && SNOWFLAKE.test(value)
}

/** Numeric order of two Discord snowflakes (negative when a < b). */
export function compareSnowflakes(a: string, b: string): number {
  const left = BigInt(a)
  const right = BigInt(b)
  return left < right ? -1 : left > right ? 1 : 0
}

/** The larger of two snowflakes; undefined inputs are ignored. */
export function maxSnowflake(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b
  if (!b) return a
  return compareSnowflakes(a, b) >= 0 ? a : b
}

/** Creation time (ms since epoch) encoded in a snowflake. */
export function snowflakeTimestamp(id: string): number {
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS)
}

/** Smallest snowflake that could have been created at `timestampMs`. */
export function snowflakeFromTimestamp(timestampMs: number): string {
  const ms = BigInt(Math.max(0, Math.trunc(timestampMs))) - DISCORD_EPOCH_MS
  return ms <= 0n ? '0' : String(ms << 22n)
}

/**
 * Where a backfill fetch starts: after the watermark, but never further back
 * than the max age. Undefined means there is nothing to anchor on (no
 * watermark and no fallback), so the caller seeds the watermark instead of
 * replaying an unbounded history it cannot dedupe.
 */
export function backfillStartAfter({
  watermark,
  now,
  maxAgeMs = BACKFILL_MAX_AGE_MS,
}: {
  watermark: string | undefined
  now: number
  maxAgeMs?: number
}): string | undefined {
  if (!watermark) return undefined
  return maxSnowflake(watermark, snowflakeFromTimestamp(now - maxAgeMs))
}

export type BackfillCandidate = {
  id: string
  authorId: string | null
  /** Discord system message (rename, pin, join...): never speech. */
  system?: boolean
}

export type BackfillSelection<T extends BackfillCandidate> = {
  /** Messages to replay, oldest first. */
  deliver: T[]
  /** Eligible messages dropped by the per-thread count bound (the oldest ones). */
  overflow: number
  /** Newest message ID seen, eligible or not; the new watermark. */
  newestSeen: string | undefined
}

/**
 * Pick the messages a backfill should replay. Same author pre-filter as live
 * intake (system messages and Roadie's own posts are not speech); the
 * audience, role and session checks run again in the live intake path each
 * message is delivered through. Bounded by age and count, deduped against the
 * watermark and against IDs live intake already claimed.
 */
export function selectBackfillMessages<T extends BackfillCandidate>({
  messages,
  watermark,
  now,
  botUserId,
  isIngested = () => false,
  allowAuthor = () => true,
  maxAgeMs = BACKFILL_MAX_AGE_MS,
  maxCount = BACKFILL_MAX_MESSAGES_PER_THREAD,
}: {
  messages: T[]
  watermark: string | undefined
  now: number
  botUserId: string | undefined
  isIngested?: (id: string) => boolean
  allowAuthor?: (message: T) => boolean
  maxAgeMs?: number
  maxCount?: number
}): BackfillSelection<T> {
  const seen = new Set<string>()
  const ordered = messages
    .filter((message) => isSnowflake(message.id))
    .filter((message) => {
      if (seen.has(message.id)) return false
      seen.add(message.id)
      return true
    })
    .sort((a, b) => compareSnowflakes(a.id, b.id))
  const newestSeen = ordered.reduce<string | undefined>(
    (newest, message) => maxSnowflake(newest, message.id),
    undefined,
  )
  if (!watermark) return { deliver: [], overflow: 0, newestSeen }
  const oldestAllowed = now - maxAgeMs
  const eligible = ordered.filter((message) => {
    if (compareSnowflakes(message.id, watermark) <= 0) return false
    if (snowflakeTimestamp(message.id) < oldestAllowed) return false
    if (message.system) return false
    if (botUserId && message.authorId === botUserId) return false
    if (isIngested(message.id)) return false
    return allowAuthor(message)
  })
  const limit = Math.max(0, Math.trunc(maxCount))
  const overflow = Math.max(0, eligible.length - limit)
  return { deliver: eligible.slice(overflow), overflow, newestSeen }
}

/**
 * In-memory record of message IDs intake has taken. Live events and the
 * backfill both claim before delivering, so whichever arrives second for the
 * same message is dropped. Bounded: the oldest IDs are forgotten first, by
 * which point the persisted watermark already excludes them.
 */
export class IngestedMessageLedger {
  private readonly ids = new Set<string>()

  constructor(private readonly capacity = 10_000) {}

  has(id: string): boolean {
    return this.ids.has(id)
  }

  /** True the first time an ID is claimed, false for any repeat. */
  claim(id: string): boolean {
    if (this.ids.has(id)) return false
    this.ids.add(id)
    while (this.ids.size > this.capacity) {
      const oldest = this.ids.values().next().value
      if (oldest === undefined) break
      this.ids.delete(oldest)
    }
    return true
  }
}

/** Line prepended to a replayed message so the agent knows it is late. */
export function backfillNote({
  timestamp,
  overflow = 0,
}: {
  timestamp: string
  overflow?: number
}): string {
  const skipped = overflow > 0
    ? ` ${overflow} older message(s) from that outage were not replayed; run \`roadie thread messages\` to read them.`
    : ''
  return `[Delivered late: posted at ${timestamp} while Roadie was offline.${skipped}]`
}
