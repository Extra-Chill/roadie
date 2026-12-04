import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  ToolCallWatchdog,
  formatElapsed,
  readToolCallWatchdogConfig,
  summarizeToolCall,
  type ToolCallWatchdogConfig,
} from './tool-call-watchdog.js'

const MIN = 60_000

function setup(overrides: Partial<ToolCallWatchdogConfig> = {}) {
  const config: ToolCallWatchdogConfig = {
    noticeAfterMs: 10 * MIN,
    noticeEditEveryMs: 5 * MIN,
    timeoutMs: 0,
    heartbeatMs: 5 * MIN,
    ...overrides,
  }
  const sent: string[] = []
  const edits: Array<{ id: string; content: string }> = []
  const logs: string[] = []
  const timeouts: Array<{ tool: string; elapsedMs: number }> = []
  const watchdog = new ToolCallWatchdog({
    threadId: 'thread-1',
    getConfig: () => config,
    getSessionId: () => 'ses-1',
    sendNotice: async (content) => {
      sent.push(content)
      return { id: `msg-${sent.length}` }
    },
    editNotice: async (id, content) => {
      edits.push({ id, content })
    },
    log: (line) => logs.push(line),
    onToolTimeout: (call) => {
      timeouts.push({ tool: call.tool, elapsedMs: call.elapsedMs })
    },
  })
  return { watchdog, sent, edits, logs, timeouts }
}

const bash = (command: string) => ({ id: 'part-1', tool: 'bash', input: { command } })

describe('ToolCallWatchdog', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-04T12:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  test('posts nothing for a tool call that ends under the threshold', async () => {
    const { watchdog, sent, edits } = setup()
    watchdog.toolStarted(bash('git status'))
    await vi.advanceTimersByTimeAsync(9 * MIN)
    watchdog.toolEnded('part-1')
    await vi.advanceTimersByTimeAsync(30 * MIN)
    expect(sent).toEqual([])
    expect(edits).toEqual([])
  })

  test('posts one notice at the threshold, then edits it in place', async () => {
    const { watchdog, sent, edits } = setup()
    watchdog.toolStarted(bash('git grep foo'))
    await vi.advanceTimersByTimeAsync(10 * MIN - 1)
    expect(sent).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(sent).toEqual(['Still running `bash: git grep foo` (10m). Use /abort to stop.'])

    await vi.advanceTimersByTimeAsync(5 * MIN)
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(sent).toHaveLength(1)
    expect(edits).toEqual([
      { id: 'msg-1', content: 'Still running `bash: git grep foo` (15m). Use /abort to stop.' },
      { id: 'msg-1', content: 'Still running `bash: git grep foo` (20m). Use /abort to stop.' },
    ])

    await vi.advanceTimersByTimeAsync(2 * MIN)
    watchdog.toolEnded('part-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(edits.at(-1)).toEqual({ id: 'msg-1', content: 'Finished `bash: git grep foo` after 22m.' })
    expect(watchdog.hasActiveTimers()).toBe(true) // heartbeat still runs until idle
    watchdog.stop('idle')
    expect(watchdog.hasActiveTimers()).toBe(false)
    await vi.advanceTimersByTimeAsync(60 * MIN)
    expect(sent).toHaveLength(1)
    expect(edits).toHaveLength(3)
  })

  test('abort finalizes the notice and clears every timer', async () => {
    const { watchdog, edits, logs } = setup()
    watchdog.toolStarted(bash('sleep 99999'))
    await vi.advanceTimersByTimeAsync(11 * MIN)
    watchdog.stop('aborted')
    await vi.advanceTimersByTimeAsync(0)
    expect(edits.at(-1)?.content).toBe('Stopped `bash: sleep 99999` after 11m.')
    expect(watchdog.hasActiveTimers()).toBe(false)
    const logCount = logs.length
    await vi.advanceTimersByTimeAsync(60 * MIN)
    expect(logs).toHaveLength(logCount)
    expect(edits).toHaveLength(1)
  })

  test('dispose clears timers without touching the thread', async () => {
    const { watchdog, sent, edits } = setup()
    watchdog.toolStarted(bash('sleep 99999'))
    await vi.advanceTimersByTimeAsync(10 * MIN)
    watchdog.dispose()
    expect(watchdog.hasActiveTimers()).toBe(false)
    await vi.advanceTimersByTimeAsync(60 * MIN)
    expect(sent).toHaveLength(1)
    expect(edits).toEqual([])
  })

  test('threshold 0 disables the notice', async () => {
    const { watchdog, sent } = setup({ noticeAfterMs: 0 })
    watchdog.toolStarted(bash('sleep 99999'))
    await vi.advanceTimersByTimeAsync(120 * MIN)
    expect(sent).toEqual([])
  })

  test('timeout fires once, after the configured time', async () => {
    const { watchdog, timeouts } = setup({ timeoutMs: 30 * MIN })
    watchdog.toolStarted(bash('sleep 99999'))
    await vi.advanceTimersByTimeAsync(30 * MIN - 1)
    expect(timeouts).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(timeouts).toEqual([{ tool: 'bash', elapsedMs: 30 * MIN }])
    await vi.advanceTimersByTimeAsync(60 * MIN)
    expect(timeouts).toHaveLength(1)
  })

  test('timeout is off by default', async () => {
    const { watchdog, timeouts } = setup()
    watchdog.toolStarted(bash('sleep 99999'))
    await vi.advanceTimersByTimeAsync(10 * 60 * MIN)
    expect(timeouts).toEqual([])
  })

  test('logs a busy heartbeat with the current tool while busy', async () => {
    const { watchdog, logs } = setup()
    watchdog.markBusy()
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(logs).toEqual(['[BUSY] sessionId=ses-1 threadId=thread-1 busyFor=5m tool=none runningTools=0'])
    watchdog.toolStarted(bash('git grep foo'))
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(logs.at(-1)).toBe(
      '[BUSY] sessionId=ses-1 threadId=thread-1 busyFor=10m tool=bash toolElapsed=5m toolInput="bash: git grep foo" runningTools=1',
    )
    watchdog.stop('idle')
    await vi.advanceTimersByTimeAsync(30 * MIN)
    expect(logs).toHaveLength(2)
  })

  test('a repeated running update does not restart the clock', async () => {
    const { watchdog, sent } = setup()
    watchdog.toolStarted(bash('git grep foo'))
    await vi.advanceTimersByTimeAsync(8 * MIN)
    watchdog.toolStarted(bash('git grep foo'))
    await vi.advanceTimersByTimeAsync(2 * MIN)
    expect(sent).toHaveLength(1)
  })
})

describe('summarizeToolCall', () => {
  test('uses the bash command and truncates to one short line', () => {
    expect(summarizeToolCall('bash', { command: 'git grep\n  foo' })).toBe('bash: git grep foo')
    const long = summarizeToolCall('bash', { command: 'x'.repeat(200) })
    expect(long.length).toBe(80)
    expect(long.endsWith('…')).toBe(true)
  })

  test('falls back to the tool name or JSON input', () => {
    expect(summarizeToolCall('todo', {})).toBe('todo')
    expect(summarizeToolCall('read', { path: 'a.ts' })).toBe('read: a.ts')
    expect(summarizeToolCall('x', { n: 1 })).toBe('x: {"n":1}')
    expect(summarizeToolCall('bash', { command: 'echo `id`' })).toBe("bash: echo 'id'")
  })
})

describe('formatElapsed', () => {
  test('formats seconds, minutes and hours', () => {
    expect(formatElapsed(42_000)).toBe('42s')
    expect(formatElapsed(10 * MIN)).toBe('10m')
    expect(formatElapsed(136 * MIN)).toBe('2h 16m')
    expect(formatElapsed(120 * MIN)).toBe('2h')
  })
})

describe('readToolCallWatchdogConfig', () => {
  const keys = ['ROADIE_TOOL_NOTICE_MINUTES', 'ROADIE_TOOL_TIMEOUT_MINUTES', 'ROADIE_BUSY_HEARTBEAT_MINUTES'] as const
  afterEach(() => {
    for (const key of keys) delete process.env[key]
  })

  test('defaults: notice 10m, timeout off, heartbeat 5m', () => {
    for (const key of keys) delete process.env[key]
    expect(readToolCallWatchdogConfig()).toEqual({
      noticeAfterMs: 10 * MIN,
      noticeEditEveryMs: 5 * MIN,
      timeoutMs: 0,
      heartbeatMs: 5 * MIN,
    })
  })

  test('reads minutes from the environment; 0 disables, junk falls back', () => {
    process.env.ROADIE_TOOL_NOTICE_MINUTES = '0'
    process.env.ROADIE_TOOL_TIMEOUT_MINUTES = '45'
    process.env.ROADIE_BUSY_HEARTBEAT_MINUTES = 'soon'
    expect(readToolCallWatchdogConfig()).toMatchObject({
      noticeAfterMs: 0,
      timeoutMs: 45 * MIN,
      heartbeatMs: 5 * MIN,
    })
  })
})
