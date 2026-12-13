import fs from 'node:fs/promises'
import path from 'node:path'
import { afterAll, expect, test, vi } from 'vitest'
import type { Message } from 'discord.js'
import { cacheInboundAttachments, findInboundAttachment, INBOUND_ATTACHMENT_MAX_BYTES } from './inbound-attachments.js'
import { preprocessWithInboundCache } from './message-preprocessing.js'
import { threadAttachmentDirectory } from './thread-messages.js'

const scope = { sessionId: 'ingress-cache-test', threadId: '789' }
const directory = threadAttachmentDirectory(scope)
const file = { id: '10', filename: '../photo.png', url: 'https://cdn.example/file?hm=signature', size: 5 }
afterAll(() => fs.rm(directory, { recursive: true, force: true }))

test('writes original bytes under the session directory and reuses them without a live URL', async () => {
  const fetchImpl = vi.fn(async () => new Response('photo'))
  const cache = cacheInboundAttachments({ scope, messageId: '1', files: [file], fetchImpl })
  await cache.done
  const target = cache.paths.get(file.id)
  expect(target).toBe(path.join(directory, '10', '1-1-photo.png'))
  expect(await fs.readFile(target!, 'utf8')).toBe('photo')
  expect(await findInboundAttachment(scope, '1', { ...file, url: 'expired' })).toBe(target)
  await cacheInboundAttachments({ scope, messageId: '1', files: [file], fetchImpl }).done
  expect(fetchImpl).toHaveBeenCalledTimes(1)

  const message = {
    id: '1', author: { bot: false }, attachments: new Map([[file.id, { ...file, name: file.filename }]]),
  } as unknown as Message
  const preprocess = async () => ({ prompt: 'Review this', mode: 'direct' as const })
  // Ensure the completed file is visible even with no other preprocessing I/O.
  const prompt = await preprocessWithInboundCache({ scope, message, preprocess })
  expect(prompt.prompt).toContain(JSON.stringify({ filename: file.filename, localPath: target }))
})

test('streams within the cap and never publishes failed or incomplete files', async () => {
  const oversize = { ...file, id: '11', size: INBOUND_ATTACHMENT_MAX_BYTES + 1 }
  const streamed = { ...file, id: '12', size: 1 }
  const fetchImpl = vi.fn(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(INBOUND_ATTACHMENT_MAX_BYTES))
      controller.enqueue(new Uint8Array(1))
      controller.close()
    },
  })))
  const cache = cacheInboundAttachments({ scope, messageId: '2', files: [oversize, streamed], fetchImpl })
  await cache.done
  expect(fetchImpl).toHaveBeenCalledTimes(1)
  expect(cache.paths.size).toBe(0)
  expect(await fs.readdir(path.join(directory, streamed.id))).toEqual([])
})

test('ingress does not wait on or fail with a background download', async () => {
  let resolveFetch!: (response: Response) => void
  const pendingFetch = new Promise<Response>((resolve) => { resolveFetch = resolve })
  const fetchImpl = vi.fn(() => pendingFetch)
  vi.stubGlobal('fetch', fetchImpl)
  const message = {
    id: '3', author: { bot: false }, attachments: new Map([[file.id, { ...file, name: file.filename }]]),
  } as unknown as Message
  try {
    expect(await preprocessWithInboundCache({
      scope, message, preprocess: async () => ({ prompt: 'Continue', mode: 'direct' }),
    })).toEqual({ prompt: 'Continue', mode: 'direct' })
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled())
    expect(await findInboundAttachment(scope, '3', file)).toBeUndefined()
  } finally {
    resolveFetch(new Response(null, { status: 404 }))
    vi.unstubAllGlobals()
  }
})
