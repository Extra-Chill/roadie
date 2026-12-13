import { describe, expect, test } from 'vitest'
import { formatMessageEditNote } from './message-edit-note.js'

const first = { id: '1', filename: 'same.png', url: 'https://cdn.example/1' }
const second = { id: '2', filename: 'same.png', url: 'https://cdn.example/2' }
const message = { messageId: '123', author: { id: '50', name: 'Gardner' } }

describe('formatMessageEditNote', () => {
  test('reports edited text, current files and removals by attachment ID', () => {
    expect(formatMessageEditNote({
      ...message,
      before: { content: 'Batch 2', attachments: [first, second] },
      after: { content: 'Keep this\none', attachments: [second] },
    })).toBe([
      '[Discord system note: message 123 edited by "Gardner" (50)]',
      'Current text: "Keep this\\none"',
      'Current attachments: [{"filename":"same.png","url":"https://cdn.example/2"}]',
      'Removed attachments: ["same.png"]',
    ].join('\n'))
  })

  test('reports attachment-only edits, including an empty current list', () => {
    expect(formatMessageEditNote({
      ...message,
      before: { content: '', attachments: [first] },
      after: { content: '', attachments: [] },
    })).toContain('Current attachments: []\nRemoved attachments: ["same.png"]')
  })

  test('ignores embed and pin changes, refreshed URLs and reordering', () => {
    const before = { content: 'unchanged', attachments: [first, second], embeds: [], pinned: false }
    const after = { ...before, attachments: [second, { ...first, url: `${first.url}?hm=new` }], embeds: ['unfurl'], pinned: true }
    expect(formatMessageEditNote({ ...message, before, after })).toBeUndefined()
  })

  test('does not claim removals for an uncached edit', () => {
    expect(formatMessageEditNote({ ...message, after: { content: 'new', attachments: [] } }))
      .toContain('Removed attachments: unknown (previous state unavailable)')
  })
})
