import { MessageFlags, type APIMessage } from 'discord.js'
import { getMessageVisibleText, type DigitalDiscord } from 'discord-digital-twin/src'
import { expect, vi } from 'vitest'
import { readPromptCardLayout } from './prompt-card-layout.js'

export async function checkPromptCard({ discord, threadId, userId, summary, prompt, userFile }: {
  discord: DigitalDiscord
  threadId: string
  userId: string
  summary: string
  prompt: string
  userFile?: string
}) {
  const thread = discord.channel(threadId)
  const messages = await thread.getMessages()
  const card = messages.find((message) => readPromptCardLayout(message.flags, message.components)?.summary === summary)
  if (!card) throw new Error('Expected a prompt card')
  const layout = readPromptCardLayout(card.flags, card.components)!
  const buttons = (message: APIMessage) => JSON.stringify(message.components)
  const attachmentNames = (message: APIMessage) => message.attachments.map(({ filename }) => filename)
  const initialAttachments = userFile ? [userFile] : []
  expect(card.flags! & MessageFlags.IsComponentsV2).toBeTruthy()
  expect(card.content).toBe('')
  expect(card.embeds).toEqual([])
  expect(getMessageVisibleText(card)).toBe(summary)
  expect(attachmentNames(card)).toEqual(initialAttachments)
  if (userFile) expect(buttons(card)).toContain(`attachment://${userFile}`)

  const toggle = async (action: 'expand' | 'collapse') => {
    await thread.user(userId).clickButton({ messageId: card.id, customId: `prompt_card:${action}:${layout.id}` })
    const next = action === 'expand' ? 'collapse' : 'expand'
    return vi.waitFor(async () => {
      const updated = (await thread.getMessages()).find(({ id }) => id === card.id)
      expect(updated && buttons(updated)).toContain(`prompt_card:${next}:${layout.id}`)
      return updated!
    }, { timeout: 5_000, interval: 100 })
  }

  const expanded = await toggle('expand')
  if (prompt.length + summary.length > 4000) {
    expect(getMessageVisibleText(expanded)).toContain(prompt.slice(0, 500))
    expect(buttons(expanded)).toContain('attachment://prompt.md')
    const overflow = expanded.attachments.find(({ filename }) => filename === 'prompt.md')
    if (!overflow) throw new Error('Expected overflow attachment')
    expect(await (await fetch(overflow.url)).text()).toBe(prompt)
  } else {
    expect(getMessageVisibleText(expanded)).toContain(prompt)
  }
  const collapsed = await toggle('collapse')
  expect(getMessageVisibleText(collapsed)).toBe(summary)
  expect(collapsed.attachments.map(({ id }) => id)).toEqual(card.attachments.map(({ id }) => id))
}
