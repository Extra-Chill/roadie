// The ingress cache is independent of the model's existing attachment handling.
// It keeps the original bytes, not a resized image or a signed CDN URL.
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { attachmentLocalName, threadAttachmentDirectory } from './thread-messages.js'

export const INBOUND_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024

type Attachment = { id: string | null; filename: string; url: string; size: number | null }
type FetchAttachment = (url: string, options: { signal: AbortSignal }) => Promise<Response>
export type AttachmentScope = { threadId: string; sessionId?: string }

function cachePath(scope: AttachmentScope, messageId: string, file: Attachment): string | undefined {
  if (!file.id || !/^\d+$/.test(file.id)) return undefined
  // Unlike the CLI download's position, the attachment ID survives removals
  // and reordering, even when multiple attachments have the same filename.
  return path.join(threadAttachmentDirectory(scope), file.id,
    attachmentLocalName({ messageId, index: 0, filename: file.filename }))
}

export async function findInboundAttachment(scope: AttachmentScope, messageId: string, file: Attachment): Promise<string | undefined> {
  const scopes = scope.sessionId ? [scope, { threadId: scope.threadId }] : [scope]
  for (const candidate of scopes) {
    const target = cachePath(candidate, messageId, file)
    if (target && (await fs.stat(target).catch(() => undefined))?.isFile()) return target
  }
  return undefined
}

async function download(target: string, file: Attachment, fetchImpl: FetchAttachment): Promise<void> {
  const temporary = `${target}.${randomUUID()}.part`
  const signal = AbortSignal.timeout(15_000)
  try {
    await fs.mkdir(path.dirname(target), { recursive: true })
    const response = await fetchImpl(file.url, { signal })
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > INBOUND_ATTACHMENT_MAX_BYTES) {
      await response.body?.cancel()
      return
    }
    let bytes = 0
    await pipeline(Readable.fromWeb(response.body), new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length
        if (bytes > INBOUND_ATTACHMENT_MAX_BYTES) callback(new Error('Attachment exceeded cache size cap'))
        else callback(null, chunk)
      },
    }), (await fs.open(temporary, 'wx', 0o600)).createWriteStream(), { signal })
    await fs.rename(temporary, target)
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {})
  }
}

/** Start caching immediately. Prompt preparation can inspect completed paths without awaiting the network. */
export function cacheInboundAttachments({ scope, messageId, files, fetchImpl = fetch }: {
  scope: AttachmentScope; messageId: string; files: Attachment[]; fetchImpl?: FetchAttachment
}): { paths: Map<string, string>; done: Promise<void> } {
  const paths = new Map<string, string>()
  const done = Promise.all(files.map(async (file) => {
    try {
      if (!file.id) return
      const existing = await findInboundAttachment(scope, messageId, file)
      if (existing) {
        paths.set(file.id, existing)
        return
      }
      const target = cachePath(scope, messageId, file)
      if (!target || (file.size ?? 0) > INBOUND_ATTACHMENT_MAX_BYTES) return
      await download(target, file, fetchImpl)
      if ((await fs.stat(target).catch(() => undefined))?.isFile()) paths.set(file.id, target)
    } catch {
      // Cache misses, expired URLs and disk failures must not affect ingress.
    }
  })).then(() => {})
  return { paths, done }
}
