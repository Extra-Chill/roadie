// The ingress cache is independent of the model's existing attachment handling.
// It keeps the original bytes, not a resized image or a signed CDN URL.
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { attachmentLocalName, threadAttachmentDirectory } from './thread-messages.js'

export const INBOUND_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024

type Attachment = { id: string | null; filename: string; url: string; size: number | null; contentType?: string | null }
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
  for (const candidate of cacheScopes(scope)) {
    const target = cachePath(candidate, messageId, file)
    if (target && (await fs.stat(target).catch(() => undefined))?.isFile()) return target
  }
  return undefined
}

function cacheScopes(scope: AttachmentScope): AttachmentScope[] {
  return scope.sessionId ? [scope, { threadId: scope.threadId }] : [scope]
}

function metadataPath(target: string): string {
  return path.join(path.dirname(target), `.${path.basename(target)}.json`)
}

/** Recover a completed cache entry when Discord no longer supplies its metadata. */
export async function findDeletedInboundAttachment(scope: AttachmentScope, messageId: string, attachmentId: string): Promise<{ path: string; filename: string; contentType: string | null } | undefined> {
  if (!/^\d{1,20}$/.test(messageId) || !/^\d{1,20}$/.test(attachmentId)) return undefined
  const prefix = `${messageId}-1-`
  for (const candidate of cacheScopes(scope)) {
    const directory = path.join(threadAttachmentDirectory(candidate), attachmentId)
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => [])
    const entry = entries.find((entry) => entry.isFile() && entry.name.startsWith(prefix)
      && !/\.[a-f0-9-]{36}\.part$/.test(entry.name))
    if (!entry) continue
    const target = path.join(directory, entry.name)
    const metadata = await fs.readFile(metadataPath(target), 'utf8')
      .then((raw) => JSON.parse(raw) as { filename?: unknown; contentType?: unknown; threadId?: unknown })
      .catch(() => undefined)
    // /resume can bind one session ID to a different thread. A legacy
    // session-keyed entry without provenance is only safe after a live lookup.
    if (candidate.sessionId && metadata?.threadId !== scope.threadId) continue
    return {
      path: target,
      filename: typeof metadata?.filename === 'string' ? metadata.filename : entry.name.slice(prefix.length),
      contentType: typeof metadata?.contentType === 'string' ? metadata.contentType : null,
    }
  }
  return undefined
}

async function download(target: string, file: Attachment, threadId: string, fetchImpl: FetchAttachment): Promise<void> {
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
    await fs.writeFile(metadataPath(target), JSON.stringify({ filename: file.filename, contentType: file.contentType, threadId }), { mode: 0o600 })
      .catch(() => {})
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
      await download(target, file, scope.threadId, fetchImpl)
      if ((await fs.stat(target).catch(() => undefined))?.isFile()) paths.set(file.id, target)
    } catch {
      // Cache misses, expired URLs and disk failures must not affect ingress.
    }
  })).then(() => {})
  return { paths, done }
}
