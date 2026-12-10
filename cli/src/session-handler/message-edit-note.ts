type EditAttachment = { id: string; filename: string; url: string }

export type MessageEditSnapshot = {
  content: string
  attachments: EditAttachment[]
}

/** Compare the states, not embed/pin metadata or rotating CDN signatures. */
export function formatMessageEditNote({ messageId, author, before, after }: {
  messageId: string
  author: { id: string; name: string }
  /** An uncached edit has no old state; never invent removed filenames. */
  before?: MessageEditSnapshot
  after: MessageEditSnapshot
}): string | undefined {
  const currentIds = new Set(after.attachments.map(({ id }) => id))
  const oldIds = new Set(before?.attachments.map(({ id }) => id))
  if (before?.content === after.content && oldIds.size === currentIds.size && [...oldIds].every((id) => currentIds.has(id))) {
    return undefined
  }
  const removed = before?.attachments.filter(({ id }) => !currentIds.has(id)).map(({ filename }) => filename) ?? []
  return [
    `[Discord system note: message ${messageId} edited by ${JSON.stringify(author.name)} (${author.id})]`,
    `Current text: ${JSON.stringify(after.content)}`,
    `Current attachments: ${JSON.stringify(after.attachments.map(({ filename, url }) => ({ filename, url })))}`,
    `Removed attachments: ${before ? JSON.stringify(removed) : 'unknown (previous state unavailable)'}`,
  ].join('\n')
}
