// Discord presentation and durable delivery of thread prompt cards (#503).
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import mime from 'mime'
import {
  ButtonStyle,
  ComponentType,
  MessageFlags,
  Routes,
  type APIComponentInContainer,
  type ButtonInteraction,
  type Message,
  type RawFile,
  type REST,
} from 'discord.js'
import { getPromptCard, insertPromptCard, updatePromptCard, type PromptCardRow } from './database.js'
import { CARD_TEXT_LIMIT, cardFile, fitCardTextHead } from './discord-card-components.js'
import { DISCORD_DEFAULT_MAX_FILE_SIZE } from './discord-utils.js'
import { formatChatTime, QUEUE_PREFIX, sendPromptSender } from './message-formatting.js'
import { parsePromptCardButton, PROMPT_CARD_BUTTON_PREFIX, promptCardLayout } from './prompt-card-layout.js'
import type { ThreadStartMarker } from './system-message.js'

const PROMPT_FILENAME = 'prompt.md'
const GIST_LIMIT = 120
const OVERFLOW_NOTE = '-# Showing the beginning · full prompt attached'

function promptGist(prompt: string): string {
  const line = prompt.split(/\r?\n/).find((part) => part.trim())?.trim() ?? ''
  const plain = line.replace(/^(?:(?:[-*+>#]+|\d+\.)\s+)+/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/`+|\*([^*]+)\*|\b_([^_]+)_\b/g, '$1$2')
    .replace(/\s+/g, ' ').trim()
  return plain.length > GIST_LIMIT ? `${fitCardTextHead(plain, GIST_LIMIT - 1).trimEnd()}…` : plain
}

export function sleepWakeCardSummary(wakeAt: Date, reason: string | null): string {
  const gist = reason ? promptGist(reason) : ''
  return `-# ⏰ Woke after sleeping until ${formatChatTime(wakeAt)}${gist ? ` · ${gist}` : ''}`
}

export function promptCardSummary(prompt: string, { sourceThreadId, scheduled }: {
  sourceThreadId?: string
  scheduled?: boolean
} = {}): string {
  const gist = promptGist(prompt)
  const origin = sourceThreadId ? `From <#${sourceThreadId}>` : scheduled ? 'Scheduled reminder' : 'roadie send'
  return `-# ↪ ${origin} · ${gist || '(no preview)'}`
}

function promptNeedsFile(summary: string, prompt: string) {
  return summary.length + prompt.length > CARD_TEXT_LIMIT
}

type CardAttachment = { name: string; contentType?: string | null }

// Discord allows 1-10 items per MediaGallery.
const MEDIA_GALLERY_LIMIT = 10

function isImageAttachment(file: CardAttachment): boolean {
  return Boolean(file.contentType?.startsWith('image/'))
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

function attachmentCountLine(images: number, files: number): string | undefined {
  const parts = [images && plural(images, 'image'), files && plural(files, 'file')].filter(Boolean)
  return parts.length ? `-# ${parts.join(' · ')} · expand to view` : undefined
}

export function renderPromptCard({ id, summary, prompt, expanded, attachments = [] }: {
  id: string
  summary: string
  prompt: string
  expanded: boolean
  attachments?: CardAttachment[]
}) {
  const children: APIComponentInContainer[] = [{
    type: ComponentType.Section,
    components: [{ type: ComponentType.TextDisplay, content: summary }],
    accessory: {
      type: ComponentType.Button,
      style: ButtonStyle.Secondary,
      custom_id: `${PROMPT_CARD_BUTTON_PREFIX}${expanded ? 'collapse' : 'expand'}:${id}`,
      label: expanded ? 'Collapse' : 'Expand',
    },
  }]
  const files: Array<{ attachment: Buffer; name: string }> = []
  if (expanded) {
    const overflow = promptNeedsFile(summary, prompt)
    const head = overflow ? fitCardTextHead(prompt, CARD_TEXT_LIMIT - summary.length - OVERFLOW_NOTE.length) : prompt
    // Discord may reject whitespace-only TextDisplays (e.g. a very long leading blank).
    if (head.trim()) children.push({ type: ComponentType.TextDisplay, content: head })
    if (overflow) {
      children.push({ type: ComponentType.TextDisplay, content: OVERFLOW_NOTE }, cardFile(PROMPT_FILENAME))
      files.push({ attachment: Buffer.from(prompt, 'utf8'), name: PROMPT_FILENAME })
    }
  }
  // Discord doesn't animate component edits, so expand/collapse jumps by the full height
  // difference. Keeping the collapsed card small (a count line instead of every image) limits
  // that jump. Unreferenced attachments stay on the message under IS_COMPONENTS_V2 but aren't
  // displayed, so expanding can still show them.
  const images = attachments.filter(isImageAttachment)
  const others = attachments.filter((file) => !isImageAttachment(file))
  if (!expanded) {
    const count = attachmentCountLine(images.length, others.length)
    if (count) children.push({ type: ComponentType.TextDisplay, content: count })
  } else {
    for (let start = 0; start < images.length; start += MEDIA_GALLERY_LIMIT) {
      children.push({
        type: ComponentType.MediaGallery,
        items: images.slice(start, start + MEDIA_GALLERY_LIMIT).map((file) => ({ media: { url: `attachment://${file.name}` } })),
      })
    }
    for (const file of others) children.push(cardFile(file.name))
  }
  return { components: [{ type: ComponentType.Container as const, components: children }], files }
}

async function readCardUploads(paths: string[], reservePromptFile: boolean): Promise<RawFile[]> {
  const limit = reservePromptFile ? 9 : 10
  if (paths.length > limit) throw new Error(`Too many files for this prompt card (maximum ${limit})`)
  const names = new Set(reservePromptFile ? [PROMPT_FILENAME] : [])
  return Promise.all(paths.map(async (file) => {
    const original = path.basename(file)
    const ext = path.extname(original)
    let name = original
    for (let n = 2; names.has(name); n++) name = `${path.basename(original, ext)}-${n}${ext}`
    names.add(name)
    if ((await fs.stat(file)).size > DISCORD_DEFAULT_MAX_FILE_SIZE) {
      throw new Error(`File "${original}" exceeds Discord's upload limit`)
    }
    return { name, data: await fs.readFile(file), contentType: mime.getType(file) || 'application/octet-stream' }
  }))
}

export async function sendPromptCard({
  rest, threadId, marker, prompt, sourceThreadId, sourceSessionId, filePaths = [],
  summary = promptCardSummary(prompt, { sourceThreadId, scheduled: !!marker.scheduledKind }),
}: {
  rest: Pick<REST, 'post'>
  threadId: string
  marker: ThreadStartMarker
  prompt: string
  sourceThreadId?: string
  sourceSessionId?: string
  filePaths?: string[]
  summary?: string
}) {
  const deliveryId = marker.sleepWake ? marker.sleepId : undefined
  const id = deliveryId ?? randomUUID()
  const files = await readCardUploads(filePaths, promptNeedsFile(summary, prompt))
  const { components } = renderPromptCard({ id, summary, prompt, expanded: false, attachments: files })
  const storedPrompt = marker.sleepWake ? prompt : `${QUEUE_PREFIX}${sendPromptSender({ sourceThreadId, sourceSessionId })}\n${prompt}`
  // Commit the authoritative prompt before posting: MessageCreate can beat the REST response.
  await insertPromptCard({ id, thread_id: threadId, marker, prompt: storedPrompt, summary }, { retry: !!deliveryId })
  const posted = await rest.post(Routes.channelMessages(threadId), {
    body: {
      flags: MessageFlags.IsComponentsV2,
      components,
      allowed_mentions: { parse: [] },
      // Discord limits nonces to 25 characters. The full ID stays in the row and button.
      ...(deliveryId && { nonce: deliveryId.replaceAll('-', '').slice(0, 25), enforce_nonce: true }),
      ...(files.length && { attachments: files.map(({ name }, index) => ({ id: index, filename: name })) }),
    },
    ...(files.length && { files }),
  }) as { id: string }
  await updatePromptCard(id, { message_id: posted.id })
}

function rawPrompt({ marker, prompt }: Pick<PromptCardRow, 'marker' | 'prompt'>): string {
  return marker.sleepWake ? prompt : prompt.slice(prompt.indexOf('\n') + 1)
}

export async function readInjectedPromptCard(message: Message) {
  const layout = promptCardLayout(message)
  if (!layout) return
  const row = await getPromptCard(layout.id)
  if (!row || row.thread_id !== message.channelId || (row.message_id && row.message_id !== message.id)) return
  return {
    ...row,
    // An early click may have added this file before the gateway message was fetched.
    // A long card reserves the filename, so ignoring it doesn't drop a user file.
    displayAttachmentName: promptNeedsFile(row.summary, rawPrompt(row)) ? PROMPT_FILENAME : undefined,
  }
}

export async function handlePromptCardButton(interaction: ButtonInteraction): Promise<void> {
  const button = parsePromptCardButton(interaction.customId)
  const row = button && await getPromptCard(button.id)
  if (!row || !button || row.thread_id !== interaction.channelId || row.message_id !== interaction.message.id) {
    await interaction.followUp({ content: 'This prompt is no longer available.', flags: MessageFlags.Ephemeral })
    return
  }
  const prompt = rawPrompt(row)
  const overflow = promptNeedsFile(row.summary, prompt)
  const userFiles = interaction.message.attachments.filter((file) => !overflow || file.name !== PROMPT_FILENAME)
  const { components, files } = renderPromptCard({
    id: row.id, summary: row.summary, prompt, expanded: button.expanded,
    attachments: [...userFiles.values()],
  })
  await interaction.editReply({
    components,
    allowedMentions: { parse: [] },
    attachments: userFiles.map(({ id }) => ({ id })),
    ...(files.length && { files }),
  })
  await updatePromptCard(row.id, { expanded: button.expanded })
}
