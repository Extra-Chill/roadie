// E2e coverage for the durable roadie_sleep tool.
// Verifies the tool persists a wake row, the thread shows the sleep line,
// the task runner wake resumes the same session, and a user message cancels
// a planned sleep so the wake never fires.

import { describe, test, expect, vi } from 'vitest'
import { Events, Routes } from 'discord.js'
import { findPi } from './agent-backend/pi/find-pi.js'
import type { FakeMatcher } from './agent-backend/pi/fake-model-server.js'
import { setupQueueAdvancedSuite, TEST_USER_ID } from './queue-advanced-e2e-setup.js'
import { getMessageVisibleText, waitForBotMessageContaining, waitForFooterMessage } from './test-utils.js'
import { getPromptCard, getSessionSleep, getThreadSession, upsertSessionSleep } from './database.js'
import { wakeDueSessionSleeps } from './task-runner.js'
import { sendPromptCard } from './prompt-cards.js'
import { checkPromptCard } from './prompt-card-e2e-checks.js'
import { readPromptCardLayout } from './prompt-card-layout.js'
import { formatSessionSleepWakePrompt } from './task-schedule.js'

const TEXT_CHANNEL_ID = '200000000000001073'

// Fixed wake instant so the wake message stays snapshot-stable across runs.
const SLEEP_UNTIL = '2030-01-01T09:00:00Z'
const AFTER_SLEEP_UNTIL = new Date('2030-01-01T09:00:01Z')
const SLEEP_NOTICE = '-# 💤 Sleeping until <t:1893488400:f> · waiting for the deploy'
const oversizedReasons = [
  { name: 'header-boundary', reason: 'boundary '.repeat(215) + 'END_BOUNDARY', gist: `${'boundary '.repeat(13)}bo…` },
  {
    name: 'unicode-large',
    reason: 'café 漢字 👩‍💻 full continuation\n'.repeat(2500) + 'END_UNICODE',
    gist: 'café 漢字 👩‍💻 full continuation',
  },
]

function createSleepMatchers(): FakeMatcher[] {
  const sleepCallMatcher: FakeMatcher = {
    id: 'sleep-tool-call',
    priority: 130,
    when: {
      lastMessageRole: 'user',
      latestUserTextIncludes: 'SLEEP_TOOL_MARKER',
    },
    then: {
      parts: [
        { type: 'stream-start', warnings: [] },
        {
          type: 'tool-call',
          toolCallId: 'sleep-call-1',
          toolName: 'roadie_sleep',
          input: JSON.stringify({
            until: SLEEP_UNTIL,
            reason: 'waiting for the deploy',
          }),
        },
        {
          type: 'finish',
          finishReason: 'tool-calls',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ],
    },
  }

  const sleepStopMatcher: FakeMatcher = {
    id: 'sleep-tool-stop-without-text',
    priority: 138,
    when: {
      lastMessageRole: 'tool',
      rawPromptIncludes: 'Sleeping until',
      promptTextIncludes: 'End the turn immediately.',
    },
    then: {
      parts: [
        { type: 'stream-start', warnings: [] },
        {
          type: 'finish',
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ],
    },
  }

  const sleepWakeMatcher: FakeMatcher = {
    id: 'sleep-tool-wake',
    priority: 131,
    when: {
      latestUserTextIncludes: 'Woke after sleeping until',
    },
    then: {
      parts: [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 'sleep-wake-text' },
        { type: 'text-delta', id: 'sleep-wake-text', delta: 'sleep-wake-done' },
        { type: 'text-end', id: 'sleep-wake-text' },
        {
          type: 'finish',
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ],
    },
  }

  const sleepCancelCallMatcher: FakeMatcher = {
    id: 'sleep-cancel-call',
    priority: 132,
    when: {
      lastMessageRole: 'user',
      latestUserTextIncludes: 'SLEEP_CANCEL_MARKER',
    },
    then: {
      parts: [
        { type: 'stream-start', warnings: [] },
        {
          type: 'tool-call',
          toolCallId: 'sleep-cancel-call-1',
          toolName: 'roadie_sleep',
          input: JSON.stringify({ duration: '2h', reason: 'cancel me' }),
        },
        {
          type: 'finish',
          finishReason: 'tool-calls',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ],
    },
  }

  const sleepQueueCallMatcher: FakeMatcher = {
    id: 'sleep-queue-call',
    priority: 135,
    when: {
      lastMessageRole: 'user',
      latestUserTextIncludes: 'SLEEP_QUEUE_MARKER',
    },
    then: {
      parts: [
        { type: 'stream-start', warnings: [] },
        {
          type: 'tool-call',
          toolCallId: 'sleep-queue-call-1',
          toolName: 'roadie_sleep',
          input: JSON.stringify({ duration: '2h', reason: 'queue supersedes' }),
        },
        {
          type: 'finish',
          finishReason: 'tool-calls',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ],
    },
  }

  const sleepQueuedMessageMatcher: FakeMatcher = {
    id: 'sleep-queued-message',
    priority: 137,
    when: {
      lastMessageRole: 'user',
      latestUserTextIncludes: 'SLEEP_QUEUE_FOLLOWUP',
    },
    then: {
      parts: [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 'sleep-queued-text' },
        {
          type: 'text-delta',
          id: 'sleep-queued-text',
          delta: 'queue-followup-done',
        },
        { type: 'text-end', id: 'sleep-queued-text' },
        {
          type: 'finish',
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ],
    },
  }

  const sleepCancelFollowupMatcher: FakeMatcher = {
    id: 'sleep-cancel-followup',
    priority: 134,
    when: {
      lastMessageRole: 'user',
      latestUserTextIncludes: 'SLEEP_CANCEL_FOLLOWUP',
    },
    then: {
      parts: [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 'sleep-cancel-followup-text' },
        {
          type: 'text-delta',
          id: 'sleep-cancel-followup-text',
          delta: 'cancel-followup-done',
        },
        { type: 'text-end', id: 'sleep-cancel-followup-text' },
        {
          type: 'finish',
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ],
    },
  }

  return [
    ...oversizedReasons.map(
      ({ name, reason }): FakeMatcher => ({
        ...sleepWakeMatcher,
        id: `sleep-full-${name}`,
        priority: 150,
        when: {
          lastMessageRole: 'user',
          latestUserTextEquals: formatSessionSleepWakePrompt({ wakeAt: new Date(SLEEP_UNTIL), reason }),
        },
        then: {
          parts: [
            { type: 'text-delta', id: 'sleep-full-wake-text', delta: `full-wake-${name}` },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ],
        },
      }),
    ),
    sleepCallMatcher,
    sleepStopMatcher,
    sleepWakeMatcher,
    sleepCancelCallMatcher,
    sleepCancelFollowupMatcher,
    sleepQueueCallMatcher,
    sleepQueuedMessageMatcher,
  ]
}

describe.skipIf(!findPi())('roadie_sleep', () => {
  const ctx = setupQueueAdvancedSuite({
    channelId: TEXT_CHANNEL_ID,
    channelName: 'sleep-e2e',
    dirName: 'sleep-e2e',
    username: 'sleep-tester',
    extraMatchers: createSleepMatchers(),
  })

  test('arms and re-arms quietly, then the runner wakes the same session', async () => {
    await ctx.discord.channel(TEXT_CHANNEL_ID).user(TEST_USER_ID).sendMessage({
      content: 'SLEEP_TOOL_MARKER wait for the deploy',
    })

    const thread = await ctx.discord.channel(TEXT_CHANNEL_ID).waitForThread({
      timeout: 4_000,
      predicate: (t) => {
        return t.name === 'SLEEP_TOOL_MARKER wait for the deploy'
      },
    })

    const th = ctx.discord.thread(thread.id)

    // Pi must emit a footer even when the sleep tool is the turn's only output.
    await waitForFooterMessage({
      discord: ctx.discord,
      threadId: thread.id,
      timeout: 4_000,
      afterMessageIncludes: SLEEP_NOTICE,
      afterAuthorId: ctx.discord.botUserId,
    })

    const sessionId = await getThreadSession(thread.id)
    if (!sessionId) {
      throw new Error('Expected a thread session after the sleep tool ran')
    }

    const plannedSleep = await getSessionSleep({ sessionId })
    expect(plannedSleep?.status).toBe('planned')
    expect(plannedSleep?.reason).toBe('waiting for the deploy')

    await th.user(TEST_USER_ID).sendMessage({ content: 'SLEEP_TOOL_MARKER keep the original wake time' })
    await waitForFooterMessage({
      discord: ctx.discord,
      threadId: thread.id,
      timeout: 4_000,
      afterMessageIncludes: 'SLEEP_TOOL_MARKER keep the original wake time',
      afterAuthorId: TEST_USER_ID,
    })
    const rearmedSleep = await getSessionSleep({ sessionId })
    expect(rearmedSleep?.status).toBe('planned')
    expect(rearmedSleep?.wake_at).toEqual(plannedSleep?.wake_at)

    // The row is years out, so pass a future `now` instead of waiting on the tick.
    await wakeDueSessionSleeps({
      rest: ctx.botClient.rest,
      now: AFTER_SLEEP_UNTIL,
    })

    await waitForBotMessageContaining({
      discord: ctx.discord,
      threadId: thread.id,
      text: 'sleep-wake-done',
      timeout: 4_000,
    })

    await waitForFooterMessage({
      discord: ctx.discord,
      threadId: thread.id,
      timeout: 4_000,
      afterMessageIncludes: 'sleep-wake-done',
      afterAuthorId: ctx.discord.botUserId,
    })

    expect(await th.text()).toMatchInlineSnapshot(`
        "--- from: user (sleep-tester)
        SLEEP_TOOL_MARKER wait for the deploy
        --- from: assistant (TestBot)
        -# *using fake/fake-1*
        -# 💤 Sleeping until <t:1893488400:f> · waiting for the deploy
        -# *project ⋅ main ⋅ Ns ⋅ N% ⋅ fake-1*
        --- from: user (sleep-tester)
        SLEEP_TOOL_MARKER keep the original wake time
        --- from: assistant (TestBot)
        -# 💤 Sleeping until <t:1893488400:f> · waiting for the deploy
        -# *project ⋅ main ⋅ Ns ⋅ N% ⋅ fake-1*
        -# ⏰ Woke after sleeping until <t:1893488400:f> · waiting for the deploy
        sleep-wake-done
        -# *project ⋅ main ⋅ Ns ⋅ N% ⋅ fake-1*"
      `)

    // The wake must continue the SAME agent session, not start a new one:
    // that is the whole point of sleeping instead of scheduling a new prompt.
    expect(await getThreadSession(thread.id)).toBe(sessionId)

    // `consumed` proves ingress actually turned the wake into a turn. The row
    // only reaches this state through the ingress commit point.
    const wokenSleep = await getSessionSleep({ sessionId })
    expect(wokenSleep?.status).toBe('consumed')

    // Replaying the tick must not produce a second wake turn.
    const messagesBeforeReplay = (await th.getMessages()).length
    await wakeDueSessionSleeps({
      rest: ctx.botClient.rest,
      now: AFTER_SLEEP_UNTIL,
    })
    for (let attempt = 0; attempt < 10; attempt++) {
      expect((await th.getMessages()).length).toBe(messagesBeforeReplay)
      await new Promise((resolve) => {
        setTimeout(resolve, 20)
      })
    }
  }, 20_000)

  test('a user message cancels a planned sleep so no wake fires', async () => {
    await ctx.discord.channel(TEXT_CHANNEL_ID).user(TEST_USER_ID).sendMessage({
      content: 'SLEEP_CANCEL_MARKER wait for something',
    })

    const thread = await ctx.discord.channel(TEXT_CHANNEL_ID).waitForThread({
      timeout: 4_000,
      predicate: (t) => {
        return t.name === 'SLEEP_CANCEL_MARKER wait for something'
      },
    })

    const th = ctx.discord.thread(thread.id)

    await waitForFooterMessage({
      discord: ctx.discord,
      threadId: thread.id,
      timeout: 4_000,
      afterMessageIncludes: '💤 Sleeping until',
      afterAuthorId: ctx.discord.botUserId,
    })

    const sessionId = await getThreadSession(thread.id)
    if (!sessionId) {
      throw new Error('Expected a thread session after the sleep tool ran')
    }
    expect((await getSessionSleep({ sessionId }))?.status).toBe('planned')

    await th.user(TEST_USER_ID).sendMessage({
      content: 'SLEEP_CANCEL_FOLLOWUP never mind, keep going',
    })

    await waitForBotMessageContaining({
      discord: ctx.discord,
      threadId: thread.id,
      text: 'cancel-followup-done',
      timeout: 4_000,
    })

    await waitForFooterMessage({
      discord: ctx.discord,
      threadId: thread.id,
      timeout: 4_000,
      afterMessageIncludes: 'cancel-followup-done',
      afterAuthorId: ctx.discord.botUserId,
    })

    // Cancellation happens inside runtime.enqueueIncoming, so it covers
    // slash commands and CLI-injected prompts, not just chat messages.
    expect((await getSessionSleep({ sessionId }))?.status).toBe('cancelled')

    await wakeDueSessionSleeps({
      rest: ctx.botClient.rest,
      now: AFTER_SLEEP_UNTIL,
    })

    // Everything is deterministic, so a short poll proves the wake never posts.
    for (let attempt = 0; attempt < 10; attempt++) {
      const messages = await th.getMessages()
      const woke = messages.some((message) => {
        return getMessageVisibleText(message).includes('Woke after sleeping until')
      })
      expect(woke).toBe(false)
      await new Promise((resolve) => {
        setTimeout(resolve, 20)
      })
    }

    expect((await th.text()).replace(/(💤 Sleeping until <t:)\d+/g, '$1WAKE')).toMatchInlineSnapshot(`
        "--- from: user (sleep-tester)
        SLEEP_CANCEL_MARKER wait for something
        --- from: assistant (TestBot)
        -# *using fake/fake-1*
        -# 💤 Sleeping until <t:WAKE:f> · cancel me
        -# *project ⋅ main ⋅ Ns ⋅ N% ⋅ fake-1*
        --- from: user (sleep-tester)
        SLEEP_CANCEL_FOLLOWUP never mind, keep going
        --- from: assistant (TestBot)
        cancel-followup-done
        -# *project ⋅ main ⋅ Ns ⋅ N% ⋅ fake-1*"
      `)
  }, 20_000)

  async function armSleep(name: string, reason: string | null) {
    const title = `SLEEP_TOOL_MARKER ${name}`
    await ctx.discord.channel(TEXT_CHANNEL_ID).user(TEST_USER_ID).sendMessage({ content: title })
    const thread = await ctx.discord.channel(TEXT_CHANNEL_ID).waitForThread({
      timeout: 4_000,
      predicate: (candidate) => candidate.name === title,
    })
    await waitForFooterMessage({
      discord: ctx.discord,
      threadId: thread.id,
      timeout: 4_000,
      afterMessageIncludes: SLEEP_NOTICE,
      afterAuthorId: ctx.discord.botUserId,
    })
    const sessionId = await getThreadSession(thread.id)
    if (!sessionId) throw new Error('Expected existing sleep session')
    const wakeAt = new Date(SLEEP_UNTIL)
    const deliveryId = await upsertSessionSleep({ sessionId, wakeAt, reason })
    return { threadId: thread.id, sessionId, wakeAt, deliveryId }
  }

  test.each(oversizedReasons)(
    'delivers $name losslessly and deduplicates a repeated post',
    async ({ name, reason, gist }) => {
      const { threadId, sessionId, wakeAt, deliveryId } = await armSleep(name, reason)
      await wakeDueSessionSleeps({ rest: ctx.botClient.rest, now: AFTER_SLEEP_UNTIL })
      await waitForBotMessageContaining({
        discord: ctx.discord,
        threadId,
        text: `full-wake-${name}`,
        timeout: 8_000,
      })
      await waitForFooterMessage({
        discord: ctx.discord,
        threadId,
        timeout: 4_000,
        afterMessageIncludes: `full-wake-${name}`,
        afterAuthorId: ctx.discord.botUserId,
      })
      const prompt = formatSessionSleepWakePrompt({ wakeAt, reason })
      const summary = `-# ⏰ Woke after sleeping until <t:1893488400:f> · ${gist}`
      await checkPromptCard({ discord: ctx.discord, threadId, userId: TEST_USER_ID, summary, prompt })
      const thread = ctx.discord.thread(threadId)
      const messages = await thread.getMessages()
      const wake = messages.find((message) => readPromptCardLayout(message.flags, message.components)?.id === deliveryId)
      if (!wake) throw new Error('Expected a card with the sleep delivery ID')
      const marker = { start: true, sleepWake: true, sleepId: deliveryId } as const
      expect(await getPromptCard(deliveryId)).toMatchObject({ message_id: wake.id, marker, prompt, summary })
      expect(wake.nonce).toBe(deliveryId.replaceAll('-', '').slice(0, 25))

      // Repost through the same path a retry uses, not just an already-consumed tick.
      await sendPromptCard({ rest: ctx.botClient.rest, threadId, marker, prompt, summary })
      expect(await getPromptCard(deliveryId)).toMatchObject({ message_id: wake.id })
      for (let attempt = 0; attempt < 10; attempt++) {
        expect(await thread.getMessages()).toHaveLength(messages.length)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(await getThreadSession(threadId)).toBe(sessionId)
      expect((await getSessionSleep({ sessionId }))?.status).toBe('consumed')
    },
    25_000,
  )

  test('consumes a new message on retry even when intake beats the REST response', async () => {
    const { threadId, sessionId, deliveryId } = await armSleep('missed wake', null)
    const client = ctx.botClient
    const emit = client.emit.bind(client)
    const missedWake = vi.spyOn(client, 'emit').mockImplementation((event, ...args) => {
      if (event === Events.MessageCreate) return false
      return emit(event, ...args)
    })
    try {
      await wakeDueSessionSleeps({ rest: client.rest, now: AFTER_SLEEP_UNTIL })
      await vi.waitFor(() => expect(missedWake).toHaveBeenCalledWith(
        Events.MessageCreate, expect.objectContaining({ channelId: threadId, content: '' }),
      ), { timeout: 4_000 })
    } finally {
      missedWake.mockRestore()
    }
    const first = await getPromptCard(deliveryId)
    if (!first?.message_id) throw new Error('Expected the missed wake to have a Discord message ID')
    expect((await getSessionSleep({ sessionId }))?.status).toBe('planned')

    // Simulate expiry of Discord's nonce window without waiting in real time.
    await ctx.discord.prisma.message.update({
      where: { id: first.message_id },
      data: { timestamp: new Date(Date.now() - 6 * 60_000) },
    })
    const post = client.rest.post.bind(client.rest)
    let retryMessageId: string | undefined
    const delayedResponse = vi.spyOn(client.rest, 'post').mockImplementation(async (route, options) => {
      const response = await post(route, options)
      if (route === Routes.channelMessages(threadId) && (options?.body as { enforce_nonce?: boolean })?.enforce_nonce) {
        retryMessageId = (response as { id: string }).id
        await vi.waitFor(async () => {
          expect((await getSessionSleep({ sessionId }))?.status).toBe('consumed')
        }, { timeout: 4_000 })
      }
      return response
    })
    try {
      await wakeDueSessionSleeps({ rest: client.rest, now: new Date(AFTER_SLEEP_UNTIL.getTime() + 31_000) })
    } finally {
      delayedResponse.mockRestore()
    }
    expect(retryMessageId).toBeDefined()
    expect(retryMessageId).not.toBe(first.message_id)
    expect(await getPromptCard(deliveryId)).toMatchObject({ message_id: retryMessageId })
    await waitForFooterMessage({
      discord: ctx.discord,
      threadId,
      timeout: 4_000,
      afterMessageIncludes: 'sleep-wake-done',
      afterAuthorId: ctx.discord.botUserId,
    })
    const retry = (await ctx.discord.thread(threadId).getMessages()).find(({ id }) => id === retryMessageId)
    if (!retry) throw new Error('Expected the retry card')
    expect(getMessageVisibleText(retry)).toBe('-# ⏰ Woke after sleeping until <t:1893488400:f>')
  }, 20_000)
})
