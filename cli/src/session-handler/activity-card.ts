// Activity cards for `collapsed` verbosity (#488).
//
// A run shorter than ACTIVITY_CARD_MIN_STEPS shows as its plain `┣` lines; at
// that many steps the same message becomes a one-line card with an Expand
// button.
//
// Each run of consecutive non-text parts (tools, thinking, subtask and status
// lines) between two text replies becomes one card instead of one message per
// part. `ActivityCardController` owns the open card of a thread: the first
// entry posts the card, later entries edit it (throttled for Discord rate
// limits), and `settle()` marks it finished when the next text reply, the run
// footer or the end of the run arrives. The next entry after that opens a new
// card.
//
// Platforms render the snapshot through `ChatThread.activityCards`. A platform
// without that capability gets one plain summary line when the card settles.

import prettyMilliseconds from 'pretty-ms'
import type { ChatThread } from '../chat-platform/types.js'
import { asSubtext } from '../message-formatting.js'
import type { AgentPart } from '../agent-backend/events.js'
import { createLogger, LogPrefix } from '../logger.js'

const logger = createLogger(LogPrefix.DISCORD)

/** One line of a card's log, as `tools_and_text` would have posted it. */
export type ActivityEntry = {
  /** Rendered `formatPart` line(s), already in subtext form. */
  line: string
  /** Kind bucket for the finished summary: tool name, `thinking`, `task`, `status`. */
  kind: string
  /** Short argument for the working status line (`latest: bash echo hi`). */
  detail?: string
  /** Status notices are logged but are not agent steps. */
  step: boolean
  /** The tool call ended in an error. */
  failed?: boolean
}

/** Everything needed to render a card, persisted so Expand works after the run. */
export type ActivitySnapshot = {
  agentName: string
  startedAt: number
  /** Set once the card settles. */
  finishedAt?: number
  entries: ActivityEntry[]
}

export const ACTIVITY_WORKING_ACCENT = 0x5865f2
export const ACTIVITY_FINISHED_ACCENT = 0x3ba55c

export function activityStepCount(snapshot: ActivitySnapshot): number {
  return snapshot.entries.filter((entry) => entry.step).length
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

export function formatActivityDuration(ms: number): string {
  if (ms < 1000) return '<1s'
  return prettyMilliseconds(ms, { secondsDecimalDigits: 0 })
}

/**
 * A run with fewer steps than this shows its lines as they are; a card would
 * take more room than the lines it replaces.
 */
export const ACTIVITY_CARD_MIN_STEPS = 3

export function showsAsCard(snapshot: ActivitySnapshot): boolean {
  return activityStepCount(snapshot) >= ACTIVITY_CARD_MIN_STEPS
}

/**
 * The card's one line, without the subtext prefix.
 * Working: `⚙️ **Agent** is working · N steps · latest: <tool> <arg>`.
 * Finished: `✓ **Agent** worked · N steps · <counts by kind> · <duration>`.
 * Both add `· N failed` after the steps when tool calls failed.
 */
export function activitySummary(snapshot: ActivitySnapshot): string {
  const steps = snapshot.entries.filter((entry) => entry.step)
  const agent = `**${snapshot.agentName}**`
  const failed = steps.filter((entry) => entry.failed).length
  const total = plural(steps.length, 'step') + (failed ? ` · ${failed} failed` : '')
  if (snapshot.finishedAt === undefined) {
    const latest = steps.at(-1) ?? snapshot.entries.at(-1)
    const latestText = latest
      ? ` · latest: ${latest.kind}${latest.detail ? ` \`${latest.detail}\`` : ''}`
      : ''
    return `⚙️ ${agent} is working · ${total}${latestText}`
  }
  const counts = new Map<string, number>()
  for (const entry of steps) {
    counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + 1)
  }
  const kinds = [...counts.entries()].map(([kind, count]) => `${count} ${kind}`)
  const duration = formatActivityDuration(snapshot.finishedAt - snapshot.startedAt)
  return [`✓ ${agent} worked`, total, ...kinds, duration].join(' · ')
}

/**
 * The run log in order, one `-# ┣ …` line per entry line; the final line's
 * `┣` becomes `┗`.
 */
export function activityLogLines(snapshot: ActivitySnapshot): string[] {
  const lines = snapshot.entries.flatMap((entry) => {
    const entryLines = entry.line.split('\n').filter((line) => line.trim())
    if (entry.failed && entryLines.length > 0) entryLines[entryLines.length - 1] += ' · failed'
    return entryLines
  })
  const last = lines.at(-1)
  if (last !== undefined) {
    lines[lines.length - 1] = last.replace(/^(-# )?┣/, '$1┗')
  }
  return lines
}

/**
 * What a platform without cards posts when the run settles: the lines of a
 * short run, or the one-line summary of a longer one.
 */
export function activityPlainText(snapshot: ActivitySnapshot): string {
  if (!showsAsCard(snapshot)) return activityLogLines(snapshot).join('\n')
  return asSubtext(activitySummary(snapshot))
}

/** Full log as a markdown file body (attached when the card text overflows). */
export function activityLogMarkdown(snapshot: ActivitySnapshot): string {
  const lines = activityLogLines(snapshot).map((line) => line.replace(/^-# /, ''))
  return `# ${activitySummary(snapshot).replace(/\*\*/g, '')}\n\n${lines.map((line) => `- ${line}`).join('\n')}\n`
}

function shortArg(value: unknown, max = 40): string {
  if (typeof value !== 'string') return ''
  const firstLine = value.split('\n').find((line) => line.trim()) ?? ''
  const clean = firstLine.replace(/`/g, "'").replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function basename(value: unknown): string {
  if (typeof value !== 'string') return ''
  return shortArg(value.split('/').filter(Boolean).pop() ?? value)
}

/** Kind bucket, short argument and outcome of a part, for the card's status lines. */
export function describeActivityPart(part: AgentPart): Pick<ActivityEntry, 'kind' | 'detail' | 'failed'> {
  const described = describePart(part)
  return part.kind === 'tool' && part.status === 'error' ? { ...described, failed: true } : described
}

function describePart(part: AgentPart): Pick<ActivityEntry, 'kind' | 'detail'> {
  if (part.kind === 'reasoning') return { kind: 'thinking' }
  if (part.kind === 'file') return { kind: 'file', detail: shortArg(part.filename) }
  if (part.kind !== 'tool') return { kind: part.kind }
  const tool = part.tool.split(/[_:]/).filter(Boolean).pop() ?? part.tool
  if (part.subagent) {
    return { kind: 'task', detail: shortArg(part.subagent.description) }
  }
  const input = part.input ?? {}
  if (part.tool === 'bash') return { kind: 'bash', detail: shortArg(input.command) }
  if (typeof input.path === 'string' || typeof input.filePath === 'string') {
    return { kind: tool, detail: basename(input.path ?? input.filePath) }
  }
  const firstString = Object.values(input).find((value) => typeof value === 'string')
  return { kind: tool, detail: shortArg(firstString) }
}

// Discord allows about five message edits per five seconds per channel; one
// card edit per interval stays well under it alongside the text replies.
export const ACTIVITY_CARD_EDIT_INTERVAL_MS = 1_500

type OpenCard = {
  snapshot: ActivitySnapshot
  /** Key of each entry, parallel to `snapshot.entries`. */
  entryKeys: string[]
  messageId?: string
  sending?: Promise<string | undefined>
}

export class ActivityCardController {
  private readonly chat: ChatThread
  private readonly agentName: () => string
  private readonly editIntervalMs: number
  private card: OpenCard | undefined
  private keys = new Set<string>()
  private chain: Promise<void> = Promise.resolve()
  private timer: ReturnType<typeof setTimeout> | undefined
  private lastEditAt = 0
  private disposed = false

  constructor({
    chat,
    agentName,
    editIntervalMs = ACTIVITY_CARD_EDIT_INTERVAL_MS,
  }: {
    chat: ChatThread
    agentName: () => string
    editIntervalMs?: number
  }) {
    this.chat = chat
    this.agentName = agentName
    this.editIntervalMs = editIntervalMs
  }

  /** True when this key (usually a part id) is already in a card. */
  has(key: string): boolean {
    return this.keys.has(key)
  }

  get isOpen(): boolean {
    return this.card !== undefined
  }

  /**
   * Append an entry to the open card, opening a card when none is open.
   * Resolves with the card's message id once the card exists (undefined on
   * platforms without cards or when posting failed); the edit itself is
   * throttled.
   */
  async add(key: string, entry: ActivityEntry): Promise<string | undefined> {
    if (this.disposed || this.keys.has(key)) return this.card?.messageId
    this.keys.add(key)
    if (!this.card) {
      this.card = {
        snapshot: { agentName: this.agentName(), startedAt: Date.now(), entries: [] },
        entryKeys: [],
      }
    }
    const card = this.card
    card.snapshot.entries.push(entry)
    card.entryKeys.push(key)
    const cards = this.chat.activityCards
    if (!cards) return undefined
    if (!card.messageId && !card.sending) {
      card.sending = this.enqueue(async () => {
        const sent = await cards.send({ ...card.snapshot, entries: [...card.snapshot.entries] })
        if (sent instanceof Error) {
          logger.error('Failed to send activity card:', sent)
          return undefined
        }
        card.messageId = sent.id
        this.lastEditAt = Date.now()
        return sent.id
      })
      const id = await card.sending
      card.sending = undefined
      // Entries added while the card was being posted.
      if (id && card.snapshot.entries.length > 1) this.scheduleEdit(card)
      return id
    }
    if (card.sending) {
      const id = await card.sending
      this.scheduleEdit(card)
      return id
    }
    this.scheduleEdit(card)
    return card.messageId
  }

  /** Mark an entry of the open card as failed. Entries are added while the tool still runs. */
  fail(key: string): void {
    const card = this.card
    const index = card?.entryKeys.indexOf(key) ?? -1
    const entry = card?.snapshot.entries[index]
    if (!card || !entry || entry.failed) return
    card.snapshot.entries[index] = { ...entry, failed: true }
    if (card.messageId) this.scheduleEdit(card)
  }

  /** Drop an entry from the open card (a thinking line promoted to text). */
  remove(key: string): void {
    this.keys.delete(key)
    const card = this.card
    if (!card) return
    const index = card.entryKeys.indexOf(key)
    if (index === -1) return
    card.entryKeys.splice(index, 1)
    card.snapshot.entries.splice(index, 1)
    if (card.messageId) this.scheduleEdit(card)
  }

  /**
   * Finish the open card: the header settles to `worked · N steps`. Called
   * when the next text reply arrives and when the run ends.
   */
  async settle(): Promise<void> {
    const card = this.card
    if (!card) return
    this.card = undefined
    this.clearTimer()
    card.snapshot.finishedAt = Date.now()
    const cards = this.chat.activityCards
    if (!cards) {
      if (card.snapshot.entries.length > 0) {
        const sent = await this.chat.sendNotice(activityPlainText(card.snapshot))
        if (sent instanceof Error) logger.error('Failed to send activity summary:', sent)
      }
      return
    }
    if (card.sending) await card.sending
    await this.enqueue(async () => {
      await this.edit(card)
    })
  }

  dispose(): void {
    this.disposed = true
    this.clearTimer()
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  private scheduleEdit(card: OpenCard): void {
    if (this.timer || this.disposed) return
    const delay = Math.max(0, this.lastEditAt + this.editIntervalMs - Date.now())
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.disposed || this.card !== card) return
      void this.enqueue(() => this.edit(card))
    }, delay)
  }

  private async edit(card: OpenCard): Promise<void> {
    const cards = this.chat.activityCards
    if (!cards || !card.messageId) return
    this.lastEditAt = Date.now()
    const result = await cards.update(card.messageId, {
      ...card.snapshot,
      entries: [...card.snapshot.entries],
    })
    if (result instanceof Error) logger.error('Failed to update activity card:', result)
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task)
    this.chain = run.then(() => {}, () => {})
    return run
  }
}
