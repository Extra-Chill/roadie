// E2e test for `collapsed` verbosity activity cards (#488) on the Discord
// digital twin: a multi-tool run becomes one Components V2 card, the next text
// reply settles it, the following run opens a new card, and Expand/Collapse
// re-render the card's log in place.

import { describe, test, expect } from 'vitest'
import { ComponentType, MessageFlags, type APIMessage } from 'discord.js'
import { getMessageVisibleText } from 'discord-digital-twin/src'
import { findPi } from './agent-backend/pi/find-pi.js'
import { setupQueueAdvancedSuite, TEST_USER_ID } from './queue-advanced-e2e-setup.js'
import { waitForBotMessageContaining, waitForFooterMessage } from './test-utils.js'
import {
  ACTIVITY_CARD_COLLAPSE_ID,
  ACTIVITY_CARD_EXPAND_ID,
} from './activity-cards.js'
import { ACTIVITY_FINISHED_ACCENT } from './session-handler/activity-card.js'

const TEXT_CHANNEL_ID = '200000000000001091'
const MARKER = 'ACTIVITY_CARD_MARKER'
const FIRST_REPLY = 'activity-first-reply'
const FINAL_REPLY = 'activity-final-reply'

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 }

function isActivityCard(message: APIMessage): boolean {
  const [container] = message.components ?? []
  if (!container || container.type !== ComponentType.Container) return false
  return JSON.stringify(container).includes('activity_card:')
}

function cardButtonId(message: APIMessage): string | undefined {
  const match = /"custom_id":"(activity_card:[a-z]+)"/.exec(JSON.stringify(message.components ?? []))
  return match?.[1]
}

function accentColor(message: APIMessage): number | undefined {
  const [container] = message.components ?? []
  return container && container.type === ComponentType.Container ? container.accent_color ?? undefined : undefined
}

async function waitForCard({
  getMessage,
  predicate,
  timeout = 8_000,
}: {
  getMessage: () => Promise<APIMessage | undefined>
  predicate: (message: APIMessage) => boolean
  timeout?: number
}): Promise<APIMessage> {
  const start = Date.now()
  let last: APIMessage | undefined
  while (Date.now() - start < timeout) {
    last = await getMessage()
    if (last && predicate(last)) return last
    await new Promise((resolve) => { setTimeout(resolve, 100) })
  }
  throw new Error(`Timed out waiting for activity card state. Last: ${last ? getMessageVisibleText(last) : 'none'}`)
}

describe.skipIf(!findPi())('collapsed verbosity: activity cards', () => {
  const ctx = setupQueueAdvancedSuite({
    channelId: TEXT_CHANNEL_ID,
    channelName: 'activity-card-e2e',
    dirName: 'activity-card-e2e',
    username: 'activity-card-tester',
    verbosity: 'collapsed',
    extraMatchers: [
      {
        id: 'activity-card-first-run',
        priority: 130,
        when: { lastMessageRole: 'user', latestUserTextIncludes: MARKER },
        then: {
          parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'tool-call', toolCallId: 'activity-bash-1', toolName: 'bash', input: JSON.stringify({ command: 'echo activity-one' }) },
            { type: 'tool-call', toolCallId: 'activity-bash-2', toolName: 'bash', input: JSON.stringify({ command: 'echo activity-two' }) },
            { type: 'tool-call', toolCallId: 'activity-bash-3', toolName: 'bash', input: JSON.stringify({ command: 'echo activity-three' }) },
            { type: 'finish', finishReason: 'tool-calls', usage },
          ],
        },
      },
      {
        id: 'activity-card-second-run',
        priority: 129,
        when: { lastMessageRole: 'tool', latestUserTextIncludes: MARKER },
        then: {
          parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 'activity-first-reply' },
            { type: 'text-delta', id: 'activity-first-reply', delta: FIRST_REPLY },
            { type: 'text-end', id: 'activity-first-reply' },
            { type: 'tool-call', toolCallId: 'activity-bash-4', toolName: 'bash', input: JSON.stringify({ command: 'echo activity-four' }) },
            { type: 'finish', finishReason: 'tool-calls', usage },
          ],
        },
      },
      {
        id: 'activity-card-final-reply',
        priority: 131,
        when: { lastMessageRole: 'tool', latestUserTextIncludes: MARKER, rawPromptIncludes: 'activity-four' },
        then: {
          parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 'activity-final-reply' },
            { type: 'text-delta', id: 'activity-final-reply', delta: FINAL_REPLY },
            { type: 'text-end', id: 'activity-final-reply' },
            { type: 'finish', finishReason: 'stop', usage },
          ],
        },
      },
    ],
  })

  test('one card per tool run, settled by the next reply, with Expand/Collapse', async () => {
    await ctx.discord.channel(TEXT_CHANNEL_ID).user(TEST_USER_ID).sendMessage({ content: MARKER })
    const thread = await ctx.discord.channel(TEXT_CHANNEL_ID).waitForThread({ timeout: 4_000 })
    const th = ctx.discord.thread(thread.id)

    await waitForBotMessageContaining({ discord: ctx.discord, threadId: thread.id, text: FINAL_REPLY, timeout: 15_000 })
    await waitForFooterMessage({ discord: ctx.discord, threadId: thread.id, timeout: 8_000, afterMessageIncludes: FINAL_REPLY })

    const messages = await th.getMessages()
    const botMessages = messages.filter((message) => message.author.id === ctx.discord.botUserId)
    const cards = botMessages.filter(isActivityCard)

    // Three bash calls -> one card; the reply closes it; one more bash -> a new card.
    expect(cards).toHaveLength(2)
    const [firstCard, secondCard] = cards as [APIMessage, APIMessage]
    // No tool line was posted as its own message.
    expect(botMessages.filter((message) => !isActivityCard(message) && message.content.includes('┣'))).toEqual([])

    const order = (predicate: (message: APIMessage) => boolean) => botMessages.findIndex(predicate)
    const firstReplyIndex = order((message) => message.content.includes(FIRST_REPLY))
    const finalReplyIndex = order((message) => message.content.includes(FINAL_REPLY))
    expect(order((message) => message.id === firstCard.id)).toBeLessThan(firstReplyIndex)
    expect(firstReplyIndex).toBeLessThan(order((message) => message.id === secondCard.id))
    expect(order((message) => message.id === secondCard.id)).toBeLessThan(finalReplyIndex)

    for (const card of cards) {
      expect((card.flags ?? 0) & MessageFlags.IsComponentsV2).toBe(MessageFlags.IsComponentsV2)
      expect(accentColor(card)).toBe(ACTIVITY_FINISHED_ACCENT)
      expect(cardButtonId(card)).toBe(ACTIVITY_CARD_EXPAND_ID)
    }
    const firstText = getMessageVisibleText(firstCard)
    expect(firstText).toMatch(/^### ✓ .+ worked · 3 steps\n-# 3 bash · \S+$/)
    expect(firstText).not.toContain('┣')
    expect(getMessageVisibleText(secondCard)).toMatch(/^### ✓ .+ worked · 1 step\n-# 1 bash · \S+$/)

    const readCard = async () => (await th.getMessages()).find((message) => message.id === firstCard.id)

    // Expand: the run's log renders inside the card, for everyone.
    const expand = await th.user(TEST_USER_ID).clickButton({ messageId: firstCard.id, customId: ACTIVITY_CARD_EXPAND_ID })
    await th.waitForInteractionAck({ interactionId: expand.id, timeout: 4_000 })
    const expanded = await waitForCard({ getMessage: readCard, predicate: (message) => cardButtonId(message) === ACTIVITY_CARD_COLLAPSE_ID })
    const expandedLines = getMessageVisibleText(expanded).split('\n')
    expect(expandedLines.slice(0, 3)).toEqual([expect.stringMatching(/^### ✓ .+ worked · 3 steps$/), expect.stringMatching(/^-# 3 bash/), '---'])
    const logLines = expandedLines.slice(3)
    expect(logLines).toHaveLength(3)
    expect(logLines.slice(0, 2).every((line) => line.startsWith('-# ┣ bash'))).toBe(true)
    expect(logLines[2]).toMatch(/^-# ┗ bash/)
    expect(logLines.join('\n')).toContain('activity-one')
    expect(logLines.join('\n')).toContain('activity-three')

    // Collapse: back to the compact view.
    const collapse = await th.user(TEST_USER_ID).clickButton({ messageId: firstCard.id, customId: ACTIVITY_CARD_COLLAPSE_ID })
    await th.waitForInteractionAck({ interactionId: collapse.id, timeout: 4_000 })
    const collapsed = await waitForCard({ getMessage: readCard, predicate: (message) => cardButtonId(message) === ACTIVITY_CARD_EXPAND_ID })
    expect(getMessageVisibleText(collapsed)).toBe(firstText)
  }, 40_000)
})
