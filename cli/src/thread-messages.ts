// `roadie thread messages --download-attachments` (roadie#505): save the
// attachments of recent thread messages under the session's attachments
// directory so an agent can recover a missed message without asking a human
// to re-send it. The signed CDN URLs come from discord-channel-reads.ts.

import fs from 'node:fs/promises'
import path from 'node:path'
import { getDataDir } from './config.js'
import type { DiscordReadMessage } from './discord-channel-reads.js'

/** Where downloads for one session (or a thread with no session) land. */
export function threadAttachmentDirectory({
  sessionId,
  threadId,
}: {
  sessionId?: string
  threadId: string
}): string {
  const key = sessionId ? safeSegment(sessionId) : `thread-${safeSegment(threadId)}`
  return path.join(getDataDir(), 'attachments', key)
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_') || '_'
}

/**
 * Deterministic local name: message ID and position keep two `image.png`
 * files apart, and re-running the command overwrites rather than duplicates.
 */
export function attachmentLocalName({
  messageId,
  index,
  filename,
}: {
  messageId: string
  index: number
  filename: string
}): string {
  const base = safeSegment(path.basename(filename)).slice(0, 120)
  return `${safeSegment(messageId)}-${index + 1}-${base}`
}

export type DownloadedAttachment = {
  messageId: string
  filename: string
  path: string
}

export type FailedAttachment = {
  messageId: string
  filename: string
  error: string
}

export async function downloadMessageAttachments({
  messages,
  directory,
  fetchImpl = fetch,
}: {
  messages: DiscordReadMessage[]
  directory: string
  fetchImpl?: typeof fetch
}): Promise<{ downloaded: DownloadedAttachment[]; failed: FailedAttachment[] }> {
  const downloaded: DownloadedAttachment[] = []
  const failed: FailedAttachment[] = []
  const pending = messages.flatMap((message) =>
    message.files.map((file, index) => ({ message, file, index })),
  )
  if (pending.length === 0) return { downloaded, failed }
  await fs.mkdir(directory, { recursive: true })
  for (const { message, file, index } of pending) {
    const target = path.join(directory, attachmentLocalName({ messageId: message.id, index, filename: file.filename }))
    try {
      const response = await fetchImpl(file.url)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      await fs.writeFile(target, Buffer.from(await response.arrayBuffer()))
      downloaded.push({ messageId: message.id, filename: file.filename, path: target })
    } catch (error) {
      failed.push({
        messageId: message.id,
        filename: file.filename,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return { downloaded, failed }
}
