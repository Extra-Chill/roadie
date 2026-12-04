// Long-tool-call watchdog for one thread runtime (#506).
// Observes the backend-normalized tool lifecycle (running -> completed/error)
// so it works for every agent backend. It owns three timers, all cleared on
// idle, abort, error and dispose:
//   - notice: one status message in the thread once a single tool call has run
//     longer than the threshold, edited in place as time passes;
//   - timeout (opt-in): asks the runtime to abort when one call exceeds it;
//   - heartbeat: a `[BUSY]` log line every few minutes while the session is busy.

export const DEFAULT_TOOL_NOTICE_AFTER_MS = 10 * 60_000
export const DEFAULT_TOOL_NOTICE_EDIT_EVERY_MS = 5 * 60_000
export const DEFAULT_BUSY_HEARTBEAT_MS = 5 * 60_000
const SUMMARY_MAX_LENGTH = 80

export type ToolCallWatchdogConfig = {
  /** Post the status message after one call runs this long. 0 disables. */
  noticeAfterMs: number
  /** How often the status message is edited after it is posted. */
  noticeEditEveryMs: number
  /** Abort when one call runs this long. 0 (default) disables. */
  timeoutMs: number
  /** Busy heartbeat log interval. 0 disables. */
  heartbeatMs: number
}

export type RunningToolCall = {
  id: string
  tool: string
  summary: string
  startedAt: number
}

export type ToolCallWatchdogOptions = {
  getConfig: () => ToolCallWatchdogConfig
  sendNotice: (content: string) => Promise<Error | { id: string }>
  editNotice: (messageId: string, content: string) => Promise<Error | void>
  /** Called once per call that exceeds `timeoutMs`; the runtime aborts. */
  onToolTimeout: (call: RunningToolCall & { elapsedMs: number }) => void | Promise<void>
  log: (line: string) => void
  getSessionId: () => string | undefined
  threadId: string
  now?: () => number
}

type Notice = {
  callId: string
  call: RunningToolCall
  /** Resolves to the message id once the initial send lands. */
  messageId: Promise<string | undefined>
  lastEditAt: number
}

/** `5m`, `1h 12m`; sub-minute durations as seconds. */
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.floor(totalSeconds / 60)
  if (totalMinutes < 60) return `${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
}

const SUMMARY_INPUT_KEYS = ['command', 'cmd', 'path', 'file_path', 'filePath', 'pattern', 'query', 'url', 'description', 'prompt']

/** One-line description of a tool call, e.g. `bash: git grep foo` (truncated). */
export function summarizeToolCall(tool: string, input: Record<string, unknown> | undefined): string {
  const detail = (() => {
    if (!input) return ''
    for (const key of SUMMARY_INPUT_KEYS) {
      const value = input[key]
      if (typeof value === 'string' && value.trim()) return value
    }
    if (Object.keys(input).length === 0) return ''
    try {
      return JSON.stringify(input)
    } catch {
      return ''
    }
  })()
  const oneLine = (detail ? `${tool}: ${detail}` : tool).replace(/\s+/g, ' ').replace(/`/g, "'").trim()
  return oneLine.length > SUMMARY_MAX_LENGTH ? `${oneLine.slice(0, SUMMARY_MAX_LENGTH - 1).trimEnd()}…` : oneLine
}

export class ToolCallWatchdog {
  private readonly opts: ToolCallWatchdogOptions
  private readonly now: () => number
  private readonly running = new Map<string, RunningToolCall>()
  private readonly timedOutCallIds = new Set<string>()
  private notice: Notice | undefined
  private checkTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private busySince: number | undefined
  private disposed = false

  constructor(opts: ToolCallWatchdogOptions) {
    this.opts = opts
    this.now = opts.now ?? Date.now
  }

  /** The session is busy: start the heartbeat if it is not running. */
  markBusy(): void {
    if (this.disposed) return
    if (this.busySince === undefined) this.busySince = this.now()
    if (this.heartbeatTimer) return
    const { heartbeatMs } = this.opts.getConfig()
    if (heartbeatMs <= 0) return
    this.heartbeatTimer = setInterval(() => this.logHeartbeat(), heartbeatMs)
    this.heartbeatTimer.unref?.()
  }

  toolStarted(call: { id: string; tool: string; input?: Record<string, unknown>; startedAt?: number }): void {
    if (this.disposed) return
    this.markBusy()
    if (this.running.has(call.id)) return
    this.running.set(call.id, {
      id: call.id,
      tool: call.tool,
      summary: summarizeToolCall(call.tool, call.input),
      startedAt: call.startedAt ?? this.now(),
    })
    this.schedule()
  }

  toolEnded(callId: string): void {
    if (!this.running.delete(callId)) return
    this.timedOutCallIds.delete(callId)
    if (this.notice?.callId === callId) this.finalizeNotice('finished')
    this.schedule()
  }

  /** Session went idle, errored or was aborted: clear every timer and notice. */
  stop(reason: 'idle' | 'aborted' | 'error'): void {
    this.running.clear()
    this.timedOutCallIds.clear()
    this.busySince = undefined
    this.clearCheckTimer()
    this.clearHeartbeat()
    if (this.notice) this.finalizeNotice(reason === 'idle' ? 'finished' : reason)
  }

  dispose(): void {
    this.disposed = true
    this.running.clear()
    this.timedOutCallIds.clear()
    this.busySince = undefined
    this.notice = undefined
    this.clearCheckTimer()
    this.clearHeartbeat()
  }

  /** Test/diagnostic view of the call the watchdog is watching. */
  currentCall(): RunningToolCall | undefined {
    return this.oldestCall()
  }

  hasActiveTimers(): boolean {
    return this.checkTimer !== null || this.heartbeatTimer !== null
  }

  private oldestCall(): RunningToolCall | undefined {
    let oldest: RunningToolCall | undefined
    for (const call of this.running.values()) {
      if (!oldest || call.startedAt < oldest.startedAt) oldest = call
    }
    return oldest
  }

  private logHeartbeat(): void {
    const now = this.now()
    const call = this.oldestCall()
    const busyFor = this.busySince === undefined ? 'unknown' : formatElapsed(now - this.busySince)
    const toolPart = call
      ? `tool=${call.tool} toolElapsed=${formatElapsed(now - call.startedAt)} toolInput=${JSON.stringify(call.summary)}`
      : 'tool=none'
    this.opts.log(
      `[BUSY] sessionId=${this.opts.getSessionId() || 'none'} threadId=${this.opts.threadId} busyFor=${busyFor} ${toolPart} runningTools=${this.running.size}`,
    )
  }

  private clearCheckTimer(): void {
    if (!this.checkTimer) return
    clearTimeout(this.checkTimer)
    this.checkTimer = null
  }

  private clearHeartbeat(): void {
    if (!this.heartbeatTimer) return
    clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
  }

  /** Arm one timer for the next due moment (notice, edit or timeout) of the oldest call. */
  private schedule(): void {
    this.clearCheckTimer()
    if (this.disposed) return
    const call = this.oldestCall()
    if (!call) return
    const { noticeAfterMs, noticeEditEveryMs, timeoutMs } = this.opts.getConfig()
    const candidates: number[] = []
    if (noticeAfterMs > 0) {
      if (this.notice?.callId === call.id) {
        if (noticeEditEveryMs > 0) candidates.push(this.notice.lastEditAt + noticeEditEveryMs)
      } else {
        candidates.push(call.startedAt + noticeAfterMs)
      }
    }
    if (timeoutMs > 0 && !this.timedOutCallIds.has(call.id)) {
      candidates.push(call.startedAt + timeoutMs)
    }
    if (candidates.length === 0) return
    const delay = Math.max(0, Math.min(...candidates) - this.now())
    this.checkTimer = setTimeout(() => {
      this.checkTimer = null
      this.check()
    }, delay)
    this.checkTimer.unref?.()
  }

  private check(): void {
    if (this.disposed) return
    const call = this.oldestCall()
    if (!call) return
    const now = this.now()
    const elapsed = now - call.startedAt
    const { noticeAfterMs, noticeEditEveryMs, timeoutMs } = this.opts.getConfig()

    if (timeoutMs > 0 && elapsed >= timeoutMs && !this.timedOutCallIds.has(call.id)) {
      this.timedOutCallIds.add(call.id)
      this.opts.log(
        `[TOOL TIMEOUT] sessionId=${this.opts.getSessionId() || 'none'} threadId=${this.opts.threadId} tool=${call.tool} elapsed=${formatElapsed(elapsed)} toolInput=${JSON.stringify(call.summary)}`,
      )
      void Promise.resolve(this.opts.onToolTimeout({ ...call, elapsedMs: elapsed })).catch((e) => {
        this.opts.log(`[TOOL TIMEOUT] abort failed: ${e instanceof Error ? e.message : String(e)}`)
      })
    }

    if (noticeAfterMs > 0 && elapsed >= noticeAfterMs) {
      if (this.notice && this.notice.callId !== call.id) {
        // The noticed call ended without an event reaching us; retire it.
        this.finalizeNotice('finished')
      }
      if (!this.notice) {
        this.postNotice(call, now)
      } else if (noticeEditEveryMs > 0 && now - this.notice.lastEditAt >= noticeEditEveryMs) {
        this.notice.lastEditAt = now
        this.editNotice(this.notice, formatRunningNotice(call, elapsed))
      }
    }

    this.schedule()
  }

  private postNotice(call: RunningToolCall, now: number): void {
    const content = formatRunningNotice(call, now - call.startedAt)
    const messageId = this.opts.sendNotice(content).then(
      (result) => {
        if (result instanceof Error) {
          this.opts.log(`[TOOL WATCHDOG] failed to post notice: ${result.message}`)
          return undefined
        }
        return result.id
      },
      (e: unknown) => {
        this.opts.log(`[TOOL WATCHDOG] failed to post notice: ${e instanceof Error ? e.message : String(e)}`)
        return undefined
      },
    )
    this.notice = { callId: call.id, call, messageId, lastEditAt: now }
  }

  private editNotice(notice: Notice, content: string): void {
    void notice.messageId.then(async (id) => {
      if (!id) return
      const result = await this.opts.editNotice(id, content).catch((e: unknown) => {
        return e instanceof Error ? e : new Error(String(e))
      })
      if (result instanceof Error) {
        this.opts.log(`[TOOL WATCHDOG] failed to edit notice: ${result.message}`)
      }
    })
  }

  private finalizeNotice(outcome: 'finished' | 'aborted' | 'error'): void {
    const notice = this.notice
    if (!notice) return
    this.notice = undefined
    if (this.disposed) return
    const elapsed = formatElapsed(this.now() - notice.call.startedAt)
    const summary = `\`${notice.call.summary}\``
    const content = outcome === 'finished'
      ? `Finished ${summary} after ${elapsed}.`
      : outcome === 'aborted'
        ? `Stopped ${summary} after ${elapsed}.`
        : `${summary} ended with a session error after ${elapsed}.`
    this.editNotice(notice, content)
  }
}

export function formatRunningNotice(call: RunningToolCall, elapsedMs: number): string {
  return `Still running \`${call.summary}\` (${formatElapsed(elapsedMs)}). Use /abort to stop.`
}

function readMinutesEnv(name: string, fallbackMs: number): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallbackMs
  const minutes = Number(raw)
  if (!Number.isFinite(minutes) || minutes < 0) return fallbackMs
  return Math.round(minutes * 60_000)
}

/**
 * Watchdog settings from the environment:
 *   ROADIE_TOOL_NOTICE_MINUTES   status message threshold (default 10, 0 disables)
 *   ROADIE_TOOL_TIMEOUT_MINUTES  abort threshold (default 0 = off)
 *   ROADIE_BUSY_HEARTBEAT_MINUTES busy log interval (default 5, 0 disables)
 */
export function readToolCallWatchdogConfig(): ToolCallWatchdogConfig {
  return {
    noticeAfterMs: readMinutesEnv('ROADIE_TOOL_NOTICE_MINUTES', DEFAULT_TOOL_NOTICE_AFTER_MS),
    noticeEditEveryMs: DEFAULT_TOOL_NOTICE_EDIT_EVERY_MS,
    timeoutMs: readMinutesEnv('ROADIE_TOOL_TIMEOUT_MINUTES', 0),
    heartbeatMs: readMinutesEnv('ROADIE_BUSY_HEARTBEAT_MINUTES', DEFAULT_BUSY_HEARTBEAT_MS),
  }
}
