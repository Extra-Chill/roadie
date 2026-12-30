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
    const galleries = children.filter((part) => part.type === ComponentType.MediaGallery)
    expect(galleries).toEqual([{ type: ComponentType.MediaGallery, items: [{ media: { url: 'attachment://image.png' } }] }])
    expect(children.indexOf(galleries[0]!)).toBeLessThan(children.findIndex((part) => part.type === ComponentType.File && part.file.url === 'attachment://notes.txt'))
    expect(card.files.map((file) => [file.name, file.attachment.toString('utf8')])).toEqual([['prompt.md', longPrompt]])
  })
  test('collapsed card with attachments renders only a count line', () => {
    const attachments = [
      ...Array.from({ length: 10 }, (_, i) => ({ name: `s${i}.png`, contentType: 'image/png' })),
      { name: 'log.txt', contentType: 'text/plain' },
    ]
    const card = renderPromptCard({ id, summary, prompt, expanded: false, attachments })
    const children = card.components[0]!.components
    expect(children).toHaveLength(2)
    expect(children[0]?.type).toBe(ComponentType.Section)
    expect(children.some((part) => part.type === ComponentType.MediaGallery || part.type === ComponentType.File)).toBe(false)
    expect(children[1]).toEqual({ type: ComponentType.TextDisplay, content: '-# 10 images · 1 file · expand to view' })
    expect(readPromptCardLayout(MessageFlags.IsComponentsV2, card.components)).toEqual({ id, summary })
  })

  test('collapsed count line pluralizes correctly', () => {
    const line = (attachments: Array<{ name: string; contentType?: string }>) =>
      renderPromptCard({ id, summary, prompt, expanded: false, attachments }).components[0]!.components[1]
    expect(line([{ name: 'a.png', contentType: 'image/png' }, { name: 'b.txt' }, { name: 'c.txt' }]))
      .toEqual({ type: ComponentType.TextDisplay, content: '-# 1 image · 2 files · expand to view' })
    expect(line([{ name: 'b.txt' }])).toEqual({ type: ComponentType.TextDisplay, content: '-# 1 file · expand to view' })
  })

  test('collapsed card without attachments is only the section', () => {
    const card = renderPromptCard({ id, summary, prompt, expanded: false, attachments: [] })
    expect(card.components[0]!.components).toHaveLength(1)
    expect(card.components[0]!.components[0]?.type).toBe(ComponentType.Section)
  })

  test('expanded card puts all images in one gallery, in order, before files', () => {
    const attachments = [
      { name: 'a.png', contentType: 'image/png' },
      { name: 'notes.txt', contentType: 'text/plain' },
      { name: 'b.jpg', contentType: 'image/jpeg' },
      { name: 'c.webp', contentType: 'image/webp' },
    ]
    const card = renderPromptCard({ id, summary, prompt, expanded: true, attachments })
    const children = card.components[0]!.components
    const galleries = children.filter((part) => part.type === ComponentType.MediaGallery)
    expect(galleries).toEqual([{
      type: ComponentType.MediaGallery,
      items: ['a.png', 'b.jpg', 'c.webp'].map((name) => ({ media: { url: `attachment://${name}` } })),
    }])
    expect(children.at(-1)).toEqual({ type: ComponentType.File, file: { url: 'attachment://notes.txt' } })
    expect(readPromptCardLayout(MessageFlags.IsComponentsV2, card.components)).toEqual({ id, summary })
  })

  test('expanded card chunks galleries past 10 images', () => {
    const attachments = Array.from({ length: 12 }, (_, i) => ({ name: `s${i}.png`, contentType: 'image/png' }))
    const card = renderPromptCard({ id, summary, prompt, expanded: true, attachments })
    const galleries = card.components[0]!.components.filter((part) => part.type === ComponentType.MediaGallery)
    expect(galleries.map((gallery) => gallery.items.length)).toEqual([10, 2])
  })
})
