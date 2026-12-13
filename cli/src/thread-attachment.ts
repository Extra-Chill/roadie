import fs from 'node:fs/promises'
import path from 'node:path'
import type { DiscordReadAttachment } from './discord-channel-reads.js'
import { cacheInboundAttachments, findDeletedInboundAttachment, findInboundAttachment, type AttachmentScope } from './inbound-attachments.js'
import type { RoadieToolResult } from './roadie-tools.js'

const IMAGE_MAX_BYTES = 5 * 1024 * 1024
const TEXT_MAX_BYTES = 100 * 1024
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const EXTENSION_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.txt': 'text/plain', '.json': 'application/json', '.csv': 'text/csv', '.md': 'text/markdown',
  '.markdown': 'text/markdown', '.xml': 'application/xml', '.yaml': 'application/yaml', '.yml': 'application/yaml',
}

function isTextType(mimeType: string): boolean {
  return mimeType.startsWith('text/') || /[/+](?:json|xml|yaml|x-yaml)$/.test(mimeType)
}

/** Bound reads independently of Discord's size metadata and the ingress cache cap. */
async function readPrefix(file: Awaited<ReturnType<typeof fs.open>>, limit: number): Promise<Buffer> {
  const buffer = Buffer.alloc(limit)
  let offset = 0
  while (offset < limit) {
    const { bytesRead } = await file.read(buffer, offset, limit - offset, offset)
    if (bytesRead === 0) break
    offset += bytesRead
  }
  return buffer.subarray(0, offset)
}

async function renderAttachment(metadata: { filename: string; contentType: string | null; size: number | null }, getPath: () => Promise<string | undefined>): Promise<RoadieToolResult> {
  const { filename, size } = metadata
  const extensionType = EXTENSION_TYPES[path.extname(filename).toLowerCase()] ?? ''
  const declaredType = metadata.contentType?.split(';', 1)[0]?.trim().toLowerCase()
  const contentType = declaredType && declaredType !== 'application/octet-stream'
    ? declaredType : extensionType || 'application/octet-stream'
  const header = (bytes: number | null) => JSON.stringify({ filename, contentType, size: bytes })
  const isImage = IMAGE_TYPES.has(contentType)
  const isText = isTextType(contentType) || isTextType(extensionType)
  const tooLarge = (bytes: number) => `${header(bytes)}\nImage is too large to open (5 MiB limit).`
  if (isImage && size !== null && size > IMAGE_MAX_BYTES) return tooLarge(size)
  if (!isImage && !isText) return header(size)

  try {
    const cached = await getPath()
    if (!cached) return `${header(size)}\nAttachment bytes are unavailable.`
    const file = await fs.open(cached, 'r')
    try {
      const stat = await file.stat()
      const output = header(stat.size)
      if (isImage && stat.size > IMAGE_MAX_BYTES) return tooLarge(stat.size)
      const bytes = await readPrefix(file, Math.min(stat.size, (isImage ? IMAGE_MAX_BYTES : TEXT_MAX_BYTES) + 1))
      if (isImage) {
        return { title: 'Discord attachment', output, images: [{ data: bytes.toString('base64'), mimeType: contentType }] }
      }
      const truncated = bytes.length > TEXT_MAX_BYTES
      const text = new TextDecoder().decode(bytes.subarray(0, TEXT_MAX_BYTES), { stream: truncated })
      return `${output}\n\n${text}${truncated ? '\n[Truncated at 100 KiB.]' : ''}`
    } finally {
      await file.close()
    }
  } catch {
    return `${header(size)}\nAttachment bytes are unavailable.`
  }
}

export async function openThreadAttachment(scope: AttachmentScope, messageId: string, file: DiscordReadAttachment): Promise<RoadieToolResult> {
  return renderAttachment(file, async () => {
    const existing = await findInboundAttachment(scope, messageId, file)
    if (existing) return existing
    const cache = cacheInboundAttachments({ scope, messageId, files: [file] })
    await cache.done
    return file.id ? cache.paths.get(file.id) : undefined
  })
}

export async function openDeletedThreadAttachment(scope: AttachmentScope, messageId: string, attachmentId: string): Promise<RoadieToolResult> {
  const cached = await findDeletedInboundAttachment(scope, messageId, attachmentId)
  if (!cached) return 'Message is unavailable and no cached attachment matches those IDs in this thread.'
  const size = (await fs.stat(cached.path).catch(() => undefined))?.size ?? null
  return renderAttachment({ filename: cached.filename, contentType: cached.contentType, size }, async () => cached.path)
}
