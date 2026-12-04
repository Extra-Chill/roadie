import { ComponentType, MessageFlags } from 'discord.js'
import { describe, expect, test } from 'vitest'
import { promptCardSummary, renderPromptCard } from './prompt-cards.js'
import { readPromptCardLayout } from './prompt-card-layout.js'
import { parseChannelMessages } from './discord-channel-reads.js'

const id = '12345678-abcd-1234-abcd-123456789012'
const summary = '-# ↪ From <#123> · First line'
const prompt = '\n**First line**\nExact second line  \n'

describe('prompt cards', () => {
  test('makes a short plain gist from the first non-empty line', () => {
    expect(promptCardSummary('\n  \r\n> **First**\t [line](https://example.com)\nignored', { sourceThreadId: '123' })).toBe(summary)
    expect(promptCardSummary('x'.repeat(121))).toBe(`-# ↪ roadie send · ${'x'.repeat(119)}…`)
    expect(promptCardSummary('Review it', { scheduled: true })).toBe('-# ↪ Scheduled reminder · Review it')
  })

  test('collapsed shows only the summary; expanded preserves markdown and whitespace', () => {
    const collapsed = renderPromptCard({ id, summary, prompt, expanded: false })
    expect(collapsed.components[0]?.components).toEqual([expect.objectContaining({
      type: ComponentType.Section,
      components: [{ type: ComponentType.TextDisplay, content: summary }],
      accessory: expect.objectContaining({ label: 'Expand', custom_id: `prompt_card:expand:${id}` }),
    })])
    expect(collapsed.files).toEqual([])
    expect(readPromptCardLayout(0, collapsed.components)).toBeUndefined()
    const expanded = renderPromptCard({ id, summary, prompt, expanded: true })
    expect(expanded.components[0]?.components).toEqual([
      expect.objectContaining({ accessory: expect.objectContaining({ label: 'Collapse', custom_id: `prompt_card:collapse:${id}` }) }),
      { type: ComponentType.TextDisplay, content: prompt },
    ])
    expect(readPromptCardLayout(MessageFlags.IsComponentsV2, expanded.components)).toEqual({ id, summary })
    expect(parseChannelMessages([{ id: '42', flags: MessageFlags.IsComponentsV2, content: '', components: expanded.components }])[0]?.content).toBe(summary)
  })

  test('oversized text fits the shared budget and attaches the complete prompt', () => {
    const longPrompt = '🐱'.repeat(2200)
    const card = renderPromptCard({ id, summary, prompt: longPrompt, expanded: true, attachments: [{ name: 'notes.txt' }, { name: 'image.png', contentType: 'image/png' }] })
    const children = card.components[0]!.components
    const displays = children.filter((part) => part.type === ComponentType.TextDisplay)
    expect(summary.length + displays.reduce((sum, part) => sum + part.content.length, 0)).toBeLessThanOrEqual(4000)
    expect(displays[0]?.content).toMatch(/^(?:🐱)+$/u)
    expect(children).toContainEqual({ type: ComponentType.File, file: { url: 'attachment://prompt.md' } })
    expect(children).toContainEqual({ type: ComponentType.File, file: { url: 'attachment://notes.txt' } })
    expect(children).toContainEqual({ type: ComponentType.MediaGallery, items: [{ media: { url: 'attachment://image.png' } }] })
    expect(card.files.map((file) => [file.name, file.attachment.toString('utf8')])).toEqual([['prompt.md', longPrompt]])
  })
})
