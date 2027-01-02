// Unit tests for activity cards (#488): the controller's card lifecycle and
// throttling, the Discord renderer's views, and the plain-summary fallback.

import { describe, test, expect, vi, afterEach } from 'vitest'
import { ComponentType } from 'discord.js'
import type { ChatActivityCards, ChatThread } from '../chat-platform/types.js'
import {
  ActivityCardController,
  activitySummary,
  type ActivityEntry,
  type ActivitySnapshot,
} from './activity-card.js'
import {
  ACTIVITY_CARD_COLLAPSE_ID,
  ACTIVITY_CARD_EXPAND_ID,
  ACTIVITY_LOG_FILENAME,
  renderActivityCard,
} from '../activity-cards.js'

function bash(command: string): ActivityEntry {
  return { line: `-# ┣ bash _${command}_`, kind: 'bash', detail: command, step: true }
}

function fakeChat(cards?: ChatActivityCards) {
  const notices: string[] = []
  const chat = {
    activityCards: cards,
    agentName: 'Franklin',
    sendNotice: async (content: string) => {
      notices.push(content)
      return { id: 'notice' }
    },
  } as unknown as ChatThread
  return { chat, notices }
}

function recordingCards() {
  const calls: Array<{ op: 'send' | 'update'; snapshot: ActivitySnapshot }> = []
  const cards: ChatActivityCards = {
    send: async (snapshot) => {
      calls.push({ op: 'send', snapshot })
      return { id: 'card-1' }
    },
    update: async (_id, snapshot) => {
      calls.push({ op: 'update', snapshot })
    },
  }
  return { cards, calls }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('ActivityCardController', () => {
  test('one card per run, working header first, finished on settle', async () => {
    const { cards, calls } = recordingCards()
    const controller = new ActivityCardController({ chat: fakeChat(cards).chat, agentName: () => 'Franklin', editIntervalMs: 10_000 })

    expect(await controller.add('a', bash('ls'))).toBe('card-1')
    expect(await controller.add('b', bash('pwd'))).toBe('card-1')
    expect(await controller.add('c', { line: '-# ┣ thinking', kind: 'thinking', step: true })).toBe('card-1')

    // Edits are throttled: only the initial send so far.
    expect(calls.map((call) => call.op)).toEqual(['send'])
    expect(activitySummary(calls[0]!.snapshot)).toBe('⚙️ **Franklin** is working · 1 step · latest: bash `ls`')

    await controller.settle()
    expect(calls.map((call) => call.op)).toEqual(['send', 'update'])
    const finished = calls[1]!.snapshot
    expect(activitySummary(finished)).toMatch(/^✓ \*\*Franklin\*\* worked · 3 steps · 2 bash · 1 thinking · (<1s|\d+ms)$/)

    // The next run opens a new card.
    await controller.add('d', bash('echo next'))
    expect(calls.map((call) => call.op)).toEqual(['send', 'update', 'send'])
    expect(calls[2]!.snapshot.entries).toHaveLength(1)
    controller.dispose()
  })

  test('counts failed steps in the summary and marks them in the log', async () => {
    const { cards, calls } = recordingCards()
    const controller = new ActivityCardController({ chat: fakeChat(cards).chat, agentName: () => 'Franklin', editIntervalMs: 10_000 })
    for (const key of ['a', 'b', 'c']) await controller.add(key, bash(key))
    controller.fail('b')
    controller.fail('b')
    controller.fail('unknown')
    await controller.settle()
    const finished = calls.at(-1)!.snapshot
    expect(activitySummary(finished)).toMatch(/worked · 3 steps · 1 failed · 3 bash · /)
    expect(JSON.stringify(renderActivityCard(finished, { expanded: true }).components))
      .toContain('-# ┣ bash _a_\\n-# ┣ bash _b_ · failed\\n-# ┗ bash _c_')
    controller.dispose()
  })

  test('throttles edits to one per interval', async () => {
    vi.useFakeTimers()
    const { cards, calls } = recordingCards()
    const controller = new ActivityCardController({ chat: fakeChat(cards).chat, agentName: () => 'Franklin', editIntervalMs: 1_000 })
    await controller.add('a', bash('one'))
    await controller.add('b', bash('two'))
    await controller.add('c', bash('three'))
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls.map((call) => call.op)).toEqual(['send', 'update'])
    expect(calls[1]!.snapshot.entries).toHaveLength(3)
    controller.dispose()
  })

  test('platforms without cards post a short run as lines, a longer one as a summary', async () => {
    const { chat, notices } = fakeChat(undefined)
    const controller = new ActivityCardController({ chat, agentName: () => 'Franklin' })
    expect(await controller.add('a', bash('ls'))).toBeUndefined()
    await controller.add('b', bash('pwd'))
    expect(notices).toEqual([])
    await controller.settle()
    expect(notices).toEqual(['-# ┣ bash _ls_\n-# ┗ bash _pwd_'])
    for (const key of ['c', 'd', 'e']) await controller.add(key, bash(key))
    await controller.settle()
    expect(notices[1]).toMatch(/^-# ✓ \*\*Franklin\*\* worked · 3 steps · 3 bash · /)
  })
})

describe('renderActivityCard', () => {
  const snapshot: ActivitySnapshot = {
    agentName: 'Franklin',
    startedAt: 0,
    finishedAt: 48_000,
    entries: [bash('ls'), bash('pwd'), bash('git status')],
  }

  test('a short run is its plain lines; from three steps it is a one-line card', () => {
    const short = renderActivityCard({ ...snapshot, entries: snapshot.entries.slice(0, 2) }, { expanded: false })
    expect(short.components).toEqual([{ type: ComponentType.TextDisplay, content: '-# ┣ bash _ls_\n-# ┗ bash _pwd_' }])

    const collapsed = renderActivityCard(snapshot, { expanded: false })
    expect(collapsed.components).toEqual([{
      type: ComponentType.Container,
      accent_color: 0x3ba55c,
      components: [{
        type: ComponentType.Section,
        components: [{ type: ComponentType.TextDisplay, content: '-# ✓ **Franklin** worked · 3 steps · 3 bash · 48s' }],
        accessory: expect.objectContaining({ custom_id: ACTIVITY_CARD_EXPAND_ID, label: 'Expand' }),
      }],
    }])
    expect(collapsed.files).toEqual([])

    const expanded = renderActivityCard(snapshot, { expanded: true })
    const expandedJson = JSON.stringify(expanded.components)
    expect(expandedJson).toContain('-# ┣ bash _ls_\\n-# ┣ bash _pwd_\\n-# ┗ bash _git status_')
    expect(expandedJson).toContain(ACTIVITY_CARD_COLLAPSE_ID)

    const working = renderActivityCard({ ...snapshot, finishedAt: undefined }, { expanded: false })
    expect(working.components[0]).toMatchObject({ accent_color: 0x5865f2 })
  })

  test('long logs show the latest lines and attach the full log', () => {
    const long: ActivitySnapshot = {
      ...snapshot,
      entries: Array.from({ length: 200 }, (_, index) => bash(`command number ${index} ${'x'.repeat(20)}`)),
    }
    const rendered = renderActivityCard(long, { expanded: true })
    const json = JSON.stringify(rendered.components)
    expect(json).toContain('command number 199')
    expect(json).not.toContain('command number 0 ')
    expect(json).toContain('full log attached')
    expect(json).toContain(`attachment://${ACTIVITY_LOG_FILENAME}`)
    expect(rendered.files).toHaveLength(1)
    const file = rendered.files[0]!.attachment.toString('utf8')
    expect(file).toContain('command number 0 ')
    expect(file).toContain('command number 199')
    // Components V2 text budget.
    const textLength = [...json.matchAll(/"content":("(?:[^"\\]|\\.)*")/g)]
      .reduce((size, match) => size + (JSON.parse(match[1]!) as string).length, 0)
    expect(textLength).toBeLessThanOrEqual(4_000)
  })
})
