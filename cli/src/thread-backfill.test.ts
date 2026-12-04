// Startup/reconnect backfill selection (roadie#505): watermark, age and count
// bounds, author filtering and dedupe against live intake; plus the persisted
// watermark and the thread-messages attachment download.
// Auto-isolated via VITEST guards in config.ts (temp data dir) and db.ts.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { closeDb } from './db.js'
import {
  advanceThreadIngestWatermark,
  cleanupDeletedThread,
  getLatestThreadPartMessageId,
  getThreadIngestWatermark,
  listThreadIdsWithSessions,
  setPartMessage,
  setThreadSession,
} from './database.js'
import {
  BACKFILL_MAX_AGE_MS,
  IngestedMessageLedger,
  backfillNote,
  backfillStartAfter,
  compareSnowflakes,
  selectBackfillMessages,
  snowflakeFromTimestamp,
  snowflakeTimestamp,
} from './thread-backfill.js'
import { parseChannelMessages } from './discord-channel-reads.js'
import { attachmentLocalName, downloadMessageAttachments } from './thread-messages.js'

const NOW = Date.parse('2026-12-04T16:50:12Z')
const BOT = '900000000000000001'
const HUMAN = '800000000000000001'
const OTHER_BOT = '800000000000000002'

/** A snowflake created `minutesAgo` before NOW, with a small sequence tiebreak. */
function idAt(minutesAgo: number, sequence = 0): string {
  return String(BigInt(snowflakeFromTimestamp(NOW - minutesAgo * 60_000)) + BigInt(sequence))
}

function msg(id: string, authorId: string | null = HUMAN, system = false) {
  return { id, authorId, system }
}

afterAll(async () => {
  await closeDb()
})

describe('snowflakes', () => {
  test('compare numerically, not lexically', () => {
    expect(compareSnowflakes('9', '10')).toBeLessThan(0)
    expect(compareSnowflakes('1578449927972065290', '1578249696168648746')).toBeGreaterThan(0)
    expect(compareSnowflakes('5', '5')).toBe(0)
  })

  test('round-trip timestamps', () => {
    const id = snowflakeFromTimestamp(NOW)
    expect(snowflakeTimestamp(id)).toBe(NOW)
  })
})

describe('backfillStartAfter', () => {
  test('starts after the watermark, clamped to the max age', () => {
    const recent = idAt(30)
    expect(backfillStartAfter({ watermark: recent, now: NOW })).toBe(recent)
    const ancient = idAt(48 * 60)
    expect(backfillStartAfter({ watermark: ancient, now: NOW })).toBe(snowflakeFromTimestamp(NOW - BACKFILL_MAX_AGE_MS))
  })

  test('no watermark means no anchor', () => {
    expect(backfillStartAfter({ watermark: undefined, now: NOW })).toBeUndefined()
  })
})

describe('selectBackfillMessages', () => {
  test('delivers only messages after the watermark, oldest first', () => {
    const watermark = idAt(60)
    const before = msg(idAt(90))
    const atWatermark = msg(watermark)
    const first = msg(idAt(14))
    const second = msg(idAt(10))
    const selection = selectBackfillMessages({
      messages: [second, atWatermark, first, before],
      watermark,
      now: NOW,
      botUserId: BOT,
    })
    expect(selection.deliver.map((m) => m.id)).toEqual([first.id, second.id])
    expect(selection.overflow).toBe(0)
    expect(selection.newestSeen).toBe(second.id)
  })

  test('drops messages older than the max age even after the watermark', () => {
    const watermark = idAt(48 * 60)
    const stale = msg(idAt(25 * 60))
    const fresh = msg(idAt(60))
    const selection = selectBackfillMessages({ messages: [stale, fresh], watermark, now: NOW, botUserId: BOT })
    expect(selection.deliver.map((m) => m.id)).toEqual([fresh.id])
  })

  test('bounds the count per thread, keeping the newest and reporting the overflow', () => {
    const watermark = idAt(120)
    const messages = Array.from({ length: 7 }, (_, index) => msg(idAt(60 - index)))
    const selection = selectBackfillMessages({ messages, watermark, now: NOW, botUserId: BOT, maxCount: 3 })
    expect(selection.deliver.map((m) => m.id)).toEqual(messages.slice(4).map((m) => m.id))
    expect(selection.overflow).toBe(4)
    expect(selection.newestSeen).toBe(messages[6]!.id)
  })

  test("skips system messages and Roadie's own posts but leaves other authors to live intake", () => {
    const watermark = idAt(60)
    const human = msg(idAt(5))
    const own = msg(idAt(4), BOT)
    const system = msg(idAt(3), HUMAN, true)
    const otherBot = msg(idAt(2), OTHER_BOT)
    const selection = selectBackfillMessages({
      messages: [human, own, system, otherBot],
      watermark,
      now: NOW,
      botUserId: BOT,
    })
    expect(selection.deliver.map((m) => m.id)).toEqual([human.id, otherBot.id])
    // Own posts still advance the watermark.
    expect(selection.newestSeen).toBe(otherBot.id)
  })

  test('applies an audience predicate when given', () => {
    const watermark = idAt(60)
    const allowed = msg(idAt(5))
    const outsider = msg(idAt(4), '700000000000000009')
    const selection = selectBackfillMessages({
      messages: [allowed, outsider],
      watermark,
      now: NOW,
      botUserId: BOT,
      allowAuthor: (message) => message.authorId === HUMAN,
    })
    expect(selection.deliver.map((m) => m.id)).toEqual([allowed.id])
  })

  test('dedupes repeated IDs and IDs live intake already claimed', () => {
    const watermark = idAt(60)
    const live = msg(idAt(5))
    const missed = msg(idAt(4))
    const ledger = new IngestedMessageLedger()
    expect(ledger.claim(live.id)).toBe(true)
    const selection = selectBackfillMessages({
      messages: [missed, live, missed],
      watermark,
      now: NOW,
      botUserId: BOT,
      isIngested: (id) => ledger.has(id),
    })
    expect(selection.deliver.map((m) => m.id)).toEqual([missed.id])
  })

  test('without a watermark nothing is delivered but the newest ID is reported', () => {
    const newest = idAt(1)
    const selection = selectBackfillMessages({ messages: [msg(idAt(2)), msg(newest)], watermark: undefined, now: NOW, botUserId: BOT })
    expect(selection.deliver).toEqual([])
    expect(selection.newestSeen).toBe(newest)
  })
})

describe('IngestedMessageLedger', () => {
  test('claims once: a live event racing the backfill loses', () => {
    const ledger = new IngestedMessageLedger()
    expect(ledger.claim('1')).toBe(true)
    expect(ledger.claim('1')).toBe(false)
  })

  test('forgets the oldest IDs past capacity', () => {
    const ledger = new IngestedMessageLedger(2)
    ledger.claim('1')
    ledger.claim('2')
    ledger.claim('3')
    expect(ledger.has('1')).toBe(false)
    expect(ledger.has('3')).toBe(true)
  })
})

test('backfill note says the message is late and points at recovery for skipped ones', () => {
  expect(backfillNote({ timestamp: '2026-12-04T16:36:29.000Z' })).toBe(
    '[Delivered late: posted at 2026-12-04T16:36:29.000Z while Roadie was offline.]',
  )
  expect(backfillNote({ timestamp: 't', overflow: 3 })).toContain('roadie thread messages')
})

describe('persisted watermark', () => {
  test('only moves forward, compared as numbers', async () => {
    const threadId = 'watermark-thread-1'
    expect(await getThreadIngestWatermark(threadId)).toBeUndefined()
    await advanceThreadIngestWatermark(threadId, '999')
    await advanceThreadIngestWatermark(threadId, '1000')
    await advanceThreadIngestWatermark(threadId, '998')
    await advanceThreadIngestWatermark(threadId, 'not-a-snowflake')
    expect(await getThreadIngestWatermark(threadId)).toBe('1000')
  })

  test('falls back to the newest part message and lists session threads', async () => {
    const threadId = 'watermark-thread-2'
    await setThreadSession(threadId, 'ses_watermark')
    await setThreadSession('watermark-thread-pending', '')
    await setPartMessage({ partId: 'part-a', messageId: '999', threadId })
    await setPartMessage({ partId: 'part-b', messageId: '1001', threadId })
    expect(await getLatestThreadPartMessageId(threadId)).toBe('1001')
    const threads = await listThreadIdsWithSessions()
    expect(threads).toContain(threadId)
    expect(threads).not.toContain('watermark-thread-pending')
  })

  test('is removed with a deleted thread', async () => {
    const threadId = 'watermark-thread-3'
    await setThreadSession(threadId, 'ses_watermark_3')
    await advanceThreadIngestWatermark(threadId, '42')
    await cleanupDeletedThread(threadId)
    expect(await getThreadIngestWatermark(threadId)).toBeUndefined()
  })
})

describe('thread messages attachment download', () => {
  test('saves every attachment under the directory with stable names', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-thread-messages-'))
    try {
      const messages = parseChannelMessages([
        {
          id: '1578449927972065290',
          timestamp: '2026-12-04T16:36:29Z',
          author: { id: HUMAN, username: 'qrisg' },
          content: 'pages',
          attachments: [
            { id: 'a1', filename: 'page.png', url: 'https://cdn.example/1', content_type: 'image/png', size: 3 },
            { id: 'a2', filename: '../page.png', url: 'https://cdn.example/2', content_type: 'image/png', size: 3 },
            { id: 'a3', filename: 'gone.png', url: 'https://cdn.example/404' },
          ],
        },
      ])
      const fetchImpl = (async (url: string) =>
        url.endsWith('404')
          ? new Response('missing', { status: 404 })
          : new Response(`bytes-${url.slice(-1)}`)) as unknown as typeof fetch
      const result = await downloadMessageAttachments({ messages, directory, fetchImpl })
      expect(result.downloaded.map((file) => path.basename(file.path))).toEqual([
        '1578449927972065290-1-page.png',
        '1578449927972065290-2-page.png',
      ])
      for (const file of result.downloaded) expect(path.dirname(file.path)).toBe(directory)
      expect(fs.readFileSync(result.downloaded[1]!.path, 'utf8')).toBe('bytes-2')
      expect(result.failed).toEqual([
        { messageId: '1578449927972065290', filename: 'gone.png', error: 'HTTP 404' },
      ])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  test('local names cannot escape the directory', () => {
    expect(attachmentLocalName({ messageId: '1', index: 0, filename: '../../etc/passwd' })).toBe('1-1-passwd')
    expect(attachmentLocalName({ messageId: '1', index: 0, filename: '..' })).toBe('1-1-_')
  })
})
