import fs from 'node:fs/promises'
import { ChannelType } from 'discord.js'
import { afterAll, describe, expect, test, vi } from 'vitest'
import { cacheInboundAttachments } from './inbound-attachments.js'
import { roadieToolSchemas, runRoadieTool } from './roadie-tools.js'
import { threadAttachmentDirectory } from './thread-messages.js'

const { getThreadIdBySessionId, get } = vi.hoisted(() => ({ getThreadIdBySessionId: vi.fn(), get: vi.fn() }))
vi.mock('./database.js', () => ({ getThreadIdBySessionId, getBotToken: async () => ({ token: 'test-token' }) }))
vi.mock('./discord-urls.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./discord-urls.js')>(),
  createDiscordRest: () => ({ get }),
}))

const scope = { sessionId: 'thread-messages-test', threadId: '123' }
const context = { sessionId: scope.sessionId, directory: '.' }
const call = (args: unknown) => runRoadieTool({ name: 'roadie_thread_messages', args, context })
const file = { id: '22', filename: 'image.png', url: 'https://cdn.example/image.png?expired', size: 4 }
const original = { ...file, id: '21' }
const timestamp = '2026-12-10T20:31:00.000Z'

afterAll(() => fs.rm(threadAttachmentDirectory({ threadId: scope.threadId }), { recursive: true, force: true }))

describe('roadie_thread_messages', () => {
  test('registers a read tool with optional limit and cursor and no thread selector', async () => {
    const schema = roadieToolSchemas().find(({ name }) => name === 'roadie_thread_messages')
    expect(Object.keys(schema?.parameters['properties'] ?? {})).toEqual(['limit', 'before'])
    expect(schema?.parameters['required']).toBeUndefined()
    getThreadIdBySessionId.mockResolvedValue(scope.threadId)
    get.mockReset().mockResolvedValueOnce({ type: ChannelType.PublicThread }).mockResolvedValueOnce([])
    expect(await call({ threadId: '999' })).toBe('[]')
    expect(getThreadIdBySessionId).toHaveBeenLastCalledWith(context.sessionId)
    expect(get.mock.calls).toEqual([
      ['/channels/123'],
      ['/channels/123/messages', { query: new URLSearchParams({ limit: '20' }) }],
    ])
  })

  test('does not read other platforms or non-thread channel history', async () => {
    get.mockReset()
    getThreadIdBySessionId.mockResolvedValueOnce(undefined).mockResolvedValueOnce('slack:T:C:1.2')
    expect(await call({})).toContain('only available in a Discord thread session')
    expect(await call({})).toContain('only available in a Discord thread session')
    expect(get).not.toHaveBeenCalled()
    getThreadIdBySessionId.mockResolvedValue(scope.threadId)
    get.mockResolvedValue({ type: ChannelType.GuildText })
    expect(await call({})).toContain('not in a Discord thread')
    expect(get.mock.calls).toEqual([['/channels/123']])
  })

  test('caps the page, passes the cursor and returns only current attachments with matching cached paths', async () => {
    // The original two files shared a name. Removing the first shifts the
    // other one's position but must not make it point at the removed file.
    const cache = cacheInboundAttachments({
      scope: { threadId: scope.threadId }, messageId: '345', files: [original, file],
      fetchImpl: async () => new Response('data'),
    })
    await cache.done
    expect(cache.paths.get(file.id)).toBeDefined()
    expect(cache.paths.get(file.id)).not.toBe(cache.paths.get(original.id))
    getThreadIdBySessionId.mockResolvedValue(scope.threadId)
    get.mockReset().mockResolvedValueOnce({ type: ChannelType.PrivateThread }).mockResolvedValueOnce([{
      id: '345', author: { id: '9', username: 'gardner' }, timestamp, content: 'edited',
      attachments: [{ ...file, content_type: 'image/png' }, { ...file, id: '23', filename: 'uncached.png' }],
    }])
    expect(JSON.parse(String(await call({ limit: 900, before: '456' })))).toEqual([{
      id: '345', author: 'gardner', timestamp, content: 'edited',
      attachments: [
        { ...file, contentType: 'image/png', localPath: cache.paths.get(file.id) },
        { ...file, id: '23', filename: 'uncached.png', contentType: null },
      ],
    }])
    expect(get).toHaveBeenLastCalledWith('/channels/123/messages', { query: new URLSearchParams({ limit: '50', before: '456' }) })
  })
})
