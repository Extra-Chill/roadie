import fs from 'node:fs/promises'
import { ChannelType, RESTJSONErrorCodes } from 'discord.js'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { processImage } from './image-utils.js'
import { cacheInboundAttachments } from './inbound-attachments.js'
import { roadieToolSchemas, runRoadieTool } from './roadie-tools.js'
import { threadAttachmentDirectory } from './thread-messages.js'

const { getThreadIdBySessionId, get } = vi.hoisted(() => ({ getThreadIdBySessionId: vi.fn(), get: vi.fn() }))
vi.mock('./database.js', () => ({ getThreadIdBySessionId, getBotToken: async () => ({ token: 'test-token' }) }))
vi.mock('./discord-urls.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./discord-urls.js')>(),
  createDiscordRest: () => ({ get }),
}))
vi.mock('./image-utils.js', () => ({ processImage: vi.fn() }))

const scope = { sessionId: 'thread-attachment-test', threadId: '987654321' }
const threadScope = { threadId: scope.threadId }
const context = { sessionId: scope.sessionId, directory: '.' }
const messageId = '1234'
const file = { id: '5678', filename: 'photo.png', url: 'https://cdn.example/photo.png', size: 4 }
const fetchImpl = vi.fn<typeof fetch>()
const call = (args: Record<string, unknown> = { attachmentId: file.id }) => runRoadieTool({ name: 'roadie_thread_attachment', args: { messageId, ...args }, context })
const channel = { type: ChannelType.PrivateThread }
const message = (...attachments: unknown[]) => get.mockResolvedValueOnce(channel).mockResolvedValueOnce({ id: messageId, attachments })
const deleted = () => get.mockResolvedValueOnce(channel).mockRejectedValueOnce(Object.assign(new Error('Unknown Message'), { code: RESTJSONErrorCodes.UnknownMessage }))

beforeEach(() => {
  get.mockReset()
  getThreadIdBySessionId.mockReset().mockResolvedValue(scope.threadId)
  fetchImpl.mockReset()
  vi.mocked(processImage).mockReset().mockImplementation(async (buffer, mime) => ({ buffer, mime }))
  vi.stubGlobal('fetch', fetchImpl)
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all([scope, threadScope].map((candidate) => fs.rm(threadAttachmentDirectory(candidate), { recursive: true, force: true })))
})

describe('roadie_thread_attachment', () => {
  test('exposes only message and attachment selectors and uses the session thread for REST', async () => {
    const schema = roadieToolSchemas().find(({ name }) => name === 'roadie_thread_attachment')
    expect(Object.keys(schema?.parameters['properties'] ?? {})).toEqual(['messageId', 'attachmentId', 'filename'])
    message({ ...file, filename: 'archive.zip', content_type: 'application/zip' })
    expect(await call({ attachmentId: file.id, threadId: '9999' })).toBe(JSON.stringify({ filename: 'archive.zip', contentType: 'application/zip', size: 4 }))
    expect(getThreadIdBySessionId).toHaveBeenCalledWith(context.sessionId)
    expect(get.mock.calls).toEqual([
      [`/channels/${scope.threadId}`],
      [`/channels/${scope.threadId}/messages/${messageId}`],
    ])
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  test('rejects invalid IDs, missing selectors, non-Discord sessions and ordinary guild channels', async () => {
    expect(await call({ messageId: '../123', attachmentId: file.id })).toBeInstanceOf(Error)
    expect(await call({ attachmentId: '../123' })).toBeInstanceOf(Error)
    expect(await call({})).toContain('Pass either attachmentId or filename')
    getThreadIdBySessionId.mockResolvedValueOnce(undefined).mockResolvedValueOnce('slack:T:C:1.2')
    expect(await call()).toContain('only available in a Discord thread session')
    expect(await call()).toContain('only available in a Discord thread session')
    expect(get).not.toHaveBeenCalled()
    get.mockResolvedValueOnce({ type: ChannelType.GuildText })
    expect(await call()).toContain('not in a Discord thread')
    expect(get.mock.calls).toEqual([[`/channels/${scope.threadId}`]])
  })

  test('returns cached image bytes in-band, without touching the CDN', async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    await cacheInboundAttachments({ scope: threadScope, messageId, files: [file], fetchImpl: async () => new Response(bytes) }).done
    message({ ...file, content_type: 'image/png' })
    expect(await call()).toEqual({
      title: 'Discord attachment',
      output: JSON.stringify({ filename: 'photo.png', contentType: 'image/png', size: 4 }),
      images: [{ data: Buffer.from(bytes).toString('base64'), mimeType: 'image/png' }],
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  test('opens a text file by name, truncates it, and caches the CDN fallback', async () => {
    const text = 'a'.repeat(100 * 1024) + 'outside preview'
    const attachment = { ...file, filename: 'notes.md', size: text.length }
    fetchImpl.mockResolvedValueOnce(new Response(text))
    message(attachment)
    const result = await call({ filename: attachment.filename })
    expect(result).toBe(`${JSON.stringify({ filename: 'notes.md', contentType: 'text/markdown', size: text.length })}\n\n${'a'.repeat(100 * 1024)}\n[Truncated at 100 KiB.]`)
    expect(fetchImpl).toHaveBeenCalledWith(file.url, { signal: expect.any(AbortSignal) })
    message(attachment)
    expect(await call()).toBe(result)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  test('returns a short text file without a truncation marker', async () => {
    message({ ...file, filename: 'notes', content_type: 'text/plain; charset=utf-8', size: 5 })
    fetchImpl.mockResolvedValueOnce(new Response('hello'))
    expect(await call()).toBe('{"filename":"notes","contentType":"text/plain","size":5}\n\nhello')
  })

  test('processes a large source image before encoding and returns the processed MIME type', async () => {
    const size = 6 * 1024 * 1024
    const processed = Buffer.from('processed image')
    vi.mocked(processImage).mockResolvedValueOnce({ buffer: processed, mime: 'image/jpeg' })
    message({ ...file, size })
    fetchImpl.mockResolvedValueOnce(new Response(new Uint8Array(size)))
    expect(await call()).toEqual({
      title: 'Discord attachment',
      output: JSON.stringify({ filename: file.filename, contentType: 'image/png', size }),
      images: [{ data: processed.toString('base64'), mimeType: 'image/jpeg' }],
    })
    expect(processImage).toHaveBeenCalledWith(expect.objectContaining({ length: size }), 'image/png', { strict: true })
  })

  test('rejects an image whose processed bytes fit but whose base64 exceeds the encoded cap', async () => {
    vi.mocked(processImage).mockResolvedValueOnce({ buffer: Buffer.alloc(3_375_001), mime: 'image/jpeg' })
    message(file)
    fetchImpl.mockResolvedValueOnce(new Response('data'))
    expect(await call()).toBe('{"filename":"photo.png","contentType":"image/png","size":4}\nImage is too large to open (4.5 MB encoded limit).')
  })

  test.each([
    { filename: 'photo', contentType: 'image/heic', mime: 'image/heic' },
    { filename: 'photo', contentType: 'image/heif', mime: 'image/heif' },
    { filename: 'photo.HEIC', contentType: undefined, mime: 'image/heic' },
    { filename: 'photo.heif', contentType: 'application/octet-stream', mime: 'image/heif' },
  ])('processes $filename with type $contentType as $mime', async ({ filename, contentType, mime }) => {
    vi.mocked(processImage).mockResolvedValueOnce({ buffer: Buffer.from('converted'), mime: 'image/jpeg' })
    message({ ...file, filename, content_type: contentType })
    fetchImpl.mockResolvedValueOnce(new Response('data'))
    expect(await call()).toMatchObject({ images: [{ data: 'Y29udmVydGVk', mimeType: 'image/jpeg' }] })
    expect(processImage).toHaveBeenCalledWith(Buffer.from('data'), mime, { strict: true })
  })

  test('returns metadata instead of raw bytes when processing fails', async () => {
    const actual = await vi.importActual<typeof import('./image-utils.js')>('./image-utils.js')
    vi.mocked(processImage).mockImplementationOnce(actual.processImage)
    message(file)
    fetchImpl.mockResolvedValueOnce(new Response('data'))
    expect(await call()).toBe('{"filename":"photo.png","contentType":"image/png","size":4}\nImage could not be processed.')
  })

  test('enforces the source cap on both metadata and actual file size', async () => {
    const size = 20 * 1024 * 1024 + 1
    const tooLarge = `{"filename":"photo.png","contentType":"image/png","size":${size}}\nImage is too large to open (20 MiB source limit).`
    message({ ...file, size })
    expect(await call()).toBe(tooLarge)
    expect(fetchImpl).not.toHaveBeenCalled()
    fetchImpl.mockResolvedValueOnce(new Response(new Uint8Array(size)))
    message(file)
    expect(await call()).toBe(tooLarge)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(processImage).not.toHaveBeenCalled()
  })

  test('recovers legacy first-upload cache entries from the thread-keyed directory', async () => {
    const cache = cacheInboundAttachments({ scope: threadScope, messageId, files: [file], fetchImpl: async () => new Response('data') })
    await cache.done
    const directory = `${threadAttachmentDirectory(threadScope)}/${file.id}`
    await fs.rm(`${directory}/.${messageId}-1-${file.filename}.json`)
    await fs.writeFile(`${directory}/1239-1-photo.png.7ae1183c-ffa6-4af6-8993-d537fbdc3576.part`, 'partial bytes')
    deleted()
    expect(await call()).toMatchObject({ images: [{ data: 'ZGF0YQ==', mimeType: 'image/png' }] })
    deleted()
    expect(await call({ messageId: '1239', attachmentId: file.id })).toContain('no cached attachment matches')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  test('recovers a deleted cached attachment by both IDs, never a different thread or message', async () => {
    const attachment = { ...file, filename: 'a photo', contentType: 'image/png' }
    await cacheInboundAttachments({ scope, messageId, files: [attachment], fetchImpl: async () => new Response('data') }).done
    deleted()
    expect(await call()).toMatchObject({ output: expect.stringContaining('a photo'), images: [{ data: 'ZGF0YQ==', mimeType: 'image/png' }] })
    deleted()
    expect(await call({ messageId: '1235', attachmentId: file.id })).toContain('no cached attachment matches')
    deleted()
    expect(await call({ filename: attachment.filename })).toContain('Pass its attachmentId')
    getThreadIdBySessionId.mockResolvedValueOnce('99')
    deleted()
    expect(await call()).toContain('no cached attachment matches')
    get.mockResolvedValueOnce(channel).mockRejectedValueOnce(new Error('Missing Access'))
    expect(await call()).toBe('Thread read failed: Could not fetch message.')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
