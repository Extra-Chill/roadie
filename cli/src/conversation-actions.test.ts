// Conversation actions (#547) through the real Discord intake and delivery
// paths: the Discord client talks to the digital twin (network boundary) and a
// real Pi answers from the scripted model server.

import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { findPi } from './agent-backend/pi/find-pi.js'
import { setupQueueAdvancedSuite, TEST_USER_ID } from './queue-advanced-e2e-setup.js'
import { addAction, type RoadieActions } from './hooks.js'
import { emitThreadCreated } from './conversation-actions.js'
import { store } from './store.js'
import { waitForFooterMessage } from './test-utils.js'

const CHANNEL_ID = '200000000000005470'
const NAMES = ['thread_created', 'thread_renamed', 'message_received', 'message_sent', 'message_edited', 'message_deleted'] as const
type Name = (typeof NAMES)[number]
type Recorded = { [N in Name]: { name: N; payload: RoadieActions[N] } }[Name]

async function waitUntil<T>(read: () => T | undefined, what: string, timeout = 5_000): Promise<T> {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

test.each([
  { label: 'present', fields: { channelName: 'general', channelKind: 'channel', server: { id: 'workspace', name: 'Workspace' } } },
  { label: 'absent', fields: {} },
] as const)('thread_created with channel and server fields $label', ({ label, fields }) => {
  const input = {
    platform: 'test-chat',
    channelId: 'channel',
    threadId: `thread-${label}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...fields,
  }
  const payloads: RoadieActions['thread_created'][] = []
  const remove = addAction('thread_created', (payload) => { payloads.push(payload) })
  try {
    emitThreadCreated(input)
    expect(payloads).toStrictEqual([input])
    expect(Object.isFrozen(payloads[0])).toBe(true)
    if (payloads[0]?.server) {
      expect(Object.isFrozen(payloads[0].server)).toBe(true)
      expect(payloads[0].server).not.toBe(input.server)
    }
  } finally {
    remove()
  }
})

describe.skipIf(!findPi())('conversation actions', () => {
  const ctx = setupQueueAdvancedSuite({
    channelId: CHANNEL_ID,
    channelName: 'conversation-actions',
    dirName: 'conversation-actions-e2e',
    username: 'actions-tester',
  })

  const events: Recorded[] = []
  let removers: Array<() => boolean> = []
  beforeEach(() => {
    events.length = 0
    removers = NAMES.map((name) =>
      addAction(name, (payload) => {
        events.push({ name, payload } as Recorded)
      }),
    )
  })
  afterEach(() => {
    for (const remove of removers) remove()
  })

  const of = <N extends Name>(name: N): RoadieActions[N][] =>
    events.filter((event) => event.name === name).map((event) => event.payload as RoadieActions[N])

  async function startThread(content: string) {
    const channel = ctx.discord.channel(CHANNEL_ID)
    const existing = new Set((await channel.getThreads()).map((thread) => thread.id))
    const message = await channel.user(TEST_USER_ID).sendMessage({ content })
    const thread = await channel.waitForThread({ timeout: 6_000, predicate: (t) => !existing.has(t.id) })
    await waitForFooterMessage({ discord: ctx.discord, threadId: thread.id, timeout: 10_000 })
    return { message, thread }
  }

  test('an admitted message emits message_received and its thread; ignored chatter emits nothing', async () => {
    store.setState({ defaultMentionMode: true })
    try {
      const channel = ctx.discord.channel(CHANNEL_ID)
      const ignored = await channel.user(TEST_USER_ID).sendMessage({ content: 'Reply with exactly: chatter among people' })
      const { message, thread } = await startThread(`<@${ctx.discord.botUserId}> Reply with exactly: admitted`)

      const received = await waitUntil(() => of('message_received').find((e) => e.messageId === message.id), 'message_received')
      expect(received).toMatchObject({
        platform: 'discord',
        channelId: CHANNEL_ID,
        threadId: thread.id,
        author: { id: TEST_USER_ID, isBot: false },
        attachments: [],
      })
      expect(received.text).toContain('Reply with exactly: admitted')
      expect(Number.isNaN(Date.parse(received.createdAt))).toBe(false)
      expect(of('thread_created')).toEqual([
        expect.objectContaining({
          platform: 'discord',
          channelId: CHANNEL_ID,
          channelName: 'conversation-actions',
          channelKind: 'channel',
          server: { id: ctx.discord.guildId, name: 'conversation-actions-e2e Guild' },
          threadId: thread.id,
          createdBy: expect.objectContaining({ id: TEST_USER_ID }),
        }),
      ])

      // The run finished after the ignored message was handled: nothing about it was reported.
      expect(JSON.stringify(events)).not.toContain(ignored.id)
      expect(of('message_received')).toHaveLength(1)
    } finally {
      store.setState({ defaultMentionMode: false })
    }
  }, 30_000)

  test('a reply emits message_sent with the posted message id; footer lines carry footer: true', async () => {
    const { thread } = await startThread('Reply with exactly: reply-ids')
    const botMessages = (await ctx.discord.thread(thread.id).getMessages()).filter((m) => m.author.id === ctx.discord.botUserId)
    const reply = botMessages.find((m) => m.content.trim() === 'ok')
    const footer = botMessages.at(-1)!
    expect(reply).toBeDefined()
    expect(footer.id).not.toBe(reply!.id)

    const sentReply = await waitUntil(() => of('message_sent').find((e) => e.messageId === reply!.id), 'reply message_sent')
    expect(sentReply).toMatchObject({ platform: 'discord', channelId: CHANNEL_ID, threadId: thread.id, footer: false, attachments: [] })
    // Final text is posted quoted, then unquoted in place: one message, one edit.
    expect(sentReply.text).toContain('ok')
    expect(sentReply.sessionId).toBeTruthy()
    const edited = await waitUntil(() => of('message_edited').find((e) => e.messageId === reply!.id), 'message_edited')
    expect(edited.text.trim()).toBe('ok')

    const sentFooter = await waitUntil(() => of('message_sent').find((e) => e.messageId === footer.id), 'footer message_sent')
    expect(sentFooter).toMatchObject({ threadId: thread.id, footer: true })

    // Every reported id is a real message in the thread, reported once.
    const ids = of('message_sent').filter((e) => e.threadId === thread.id).map((e) => e.messageId)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(botMessages.map((m) => m.id)).toContain(id)
    // Only the assistant text is a non-footer line in this run.
    expect(of('message_sent').filter((e) => e.threadId === thread.id && !e.footer).map((e) => e.messageId)).toEqual([reply!.id])
  }, 30_000)

  test('renaming a held thread emits thread_renamed once; an unchanged name emits nothing', async () => {
    const { thread } = await startThread('Reply with exactly: rename-me')
    const channel = await ctx.botClient.channels.fetch(thread.id)
    if (!channel?.isThread()) throw new Error('expected a thread')
    await channel.setName('Renamed by a person')
    // Roadie may also rename the thread to follow its session title; match the person's rename.
    const renamed = await waitUntil(() => of('thread_renamed').find((e) => e.threadId === thread.id && e.title === 'Renamed by a person'), 'thread_renamed')
    expect(renamed).toMatchObject({ platform: 'discord', channelId: CHANNEL_ID, threadId: thread.id, title: 'Renamed by a person' })
    expect(Number.isNaN(Date.parse(renamed.renamedAt))).toBe(false)
    await channel.setAutoArchiveDuration(10080)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(of('thread_renamed').filter((e) => e.threadId === thread.id && e.title === 'Renamed by a person')).toHaveLength(1)
  }, 30_000)

  test('a fork emits thread_created with parentThreadId', async () => {
    const { thread: source } = await startThread('Reply with exactly: fork-source')
    const channel = ctx.discord.channel(CHANNEL_ID)
    const existing = new Set((await channel.getThreads()).map((t) => t.id))
    const { id: interactionId } = await ctx.discord.thread(source.id).user(TEST_USER_ID).runSlashCommand({ name: 'fork', options: [] })
    await ctx.discord.thread(source.id).waitForInteractionAck({ interactionId, timeout: 4_000 })
    const fork = await channel.waitForThread({ timeout: 6_000, predicate: (t) => !existing.has(t.id) })

    const created = await waitUntil(() => of('thread_created').find((e) => e.threadId === fork.id), 'fork thread_created')
    expect(created).toMatchObject({
      platform: 'discord',
      channelId: CHANNEL_ID,
      threadId: fork.id,
      parentThreadId: source.id,
      createdBy: { id: TEST_USER_ID },
    })
    expect(created.title).toContain('Fork: ')
  }, 30_000)

  test('a throwing or mutating listener does not break delivery or change payloads', async () => {
    const throwing = NAMES.map((name) =>
      addAction(name, () => { throw new Error(`listener for ${name} failed`) }, { priority: 1 }),
    )
    const mutating = addAction('message_sent', (payload) => {
      ;(payload as { text: string }).text = 'tampered'
    }, { priority: 2 })
    const rejecting = addAction('message_received', async () => { throw new Error('async listener failed') }, { priority: 3 })
    try {
      const { message, thread } = await startThread('Reply with exactly: still-delivered')
      const botMessages = (await ctx.discord.thread(thread.id).getMessages()).filter((m) => m.author.id === ctx.discord.botUserId)
      const reply = botMessages.find((m) => m.content.trim() === 'ok')
      expect(reply).toBeDefined()
      await waitUntil(() => of('message_received').find((e) => e.messageId === message.id), 'message_received')
      const sent = await waitUntil(() => of('message_sent').find((e) => e.messageId === reply!.id), 'message_sent')
      expect(sent.text).toContain('ok')
      expect(of('message_sent').some((e) => e.text === 'tampered')).toBe(false)
    } finally {
      for (const remove of throwing) remove()
      mutating()
      rejecting()
    }
  }, 30_000)
})
