// Discord rendering for activity cards (`collapsed` verbosity, #488).
//
// A card is one Components V2 message. While the run has fewer than
// ACTIVITY_CARD_MIN_STEPS steps it is just the `-# ┣ …` lines; from then on it
// is a Container with an accent color holding one summary line with an
// Expand/Collapse button beside it. Expanded, it also shows the run log. The snapshot lives in `activity_cards`
// keyed by the card's message id, so the button works after the run ends; an
// unknown or expired card answers the clicker privately.

import {
  ButtonStyle,
  ComponentType,
  MessageFlags,
  SeparatorSpacingSize,
  type APIComponentInContainer,
  type APIMessageTopLevelComponent,
  type ButtonInteraction,
  type DMChannel,
  type PartialDMChannel,
  type TextChannel,
  type ThreadChannel,
} from 'discord.js'
import type { ChatActivityCards } from './chat-platform/types.js'
import { getActivityCard, insertActivityCard, updateActivityCard } from './database.js'
import { DiscordOperationError } from './errors.js'
import { SILENT_MESSAGE_FLAGS } from './discord-utils.js'
import { SUBTEXT_PREFIX } from './message-formatting.js'
import {
  ACTIVITY_FINISHED_ACCENT,
  ACTIVITY_WORKING_ACCENT,
  activityLogLines,
  activityLogMarkdown,
  activitySummary,
  showsAsCard,
  type ActivitySnapshot,
} from './session-handler/activity-card.js'
import { createLogger, LogPrefix } from './logger.js'

const logger = createLogger(LogPrefix.DISCORD)

export const ACTIVITY_CARD_BUTTON_PREFIX = 'activity_card:'
export const ACTIVITY_CARD_EXPAND_ID = `${ACTIVITY_CARD_BUTTON_PREFIX}expand`
export const ACTIVITY_CARD_COLLAPSE_ID = `${ACTIVITY_CARD_BUTTON_PREFIX}collapse`
export const ACTIVITY_UNAVAILABLE_MESSAGE = 'This activity is no longer available.'
export const ACTIVITY_LOG_FILENAME = 'activity-log.md'

// Components V2 caps the text of all TextDisplays in a message at 4000
// characters; the summary and truncation note share what the log leaves.
export const ACTIVITY_LOG_CHAR_BUDGET = 3_400
const ACTIVITY_TEXT_LIMIT = 4_000

export type RenderedActivityCard = {
  components: APIMessageTopLevelComponent[]
  files: Array<{ attachment: Buffer; name: string }>
}

/** Latest log lines that fit the budget, and whether any were dropped. */
export function fitActivityLog(lines: string[], budget = ACTIVITY_LOG_CHAR_BUDGET): { lines: string[]; truncated: boolean } {
  const kept: string[] = []
  let size = 0
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!
    const cost = line.length + 1
    if (size + cost > budget) break
    kept.unshift(line)
    size += cost
  }
  return { lines: kept, truncated: kept.length < lines.length }
}

export function renderActivityCard(snapshot: ActivitySnapshot, { expanded }: { expanded: boolean }): RenderedActivityCard {
  // A short run shows its lines as they are, with no frame or button.
  if (!showsAsCard(snapshot)) {
    const { lines } = fitActivityLog(activityLogLines(snapshot), ACTIVITY_TEXT_LIMIT)
    return {
      components: [{ type: ComponentType.TextDisplay, content: lines.join('\n') || `${SUBTEXT_PREFIX}…` }],
      files: [],
    }
  }
  const finished = snapshot.finishedAt !== undefined
  const children: APIComponentInContainer[] = [
    {
      type: ComponentType.Section,
      components: [{ type: ComponentType.TextDisplay, content: `${SUBTEXT_PREFIX}${activitySummary(snapshot)}` }],
      accessory: {
        type: ComponentType.Button,
        style: ButtonStyle.Secondary,
        custom_id: expanded ? ACTIVITY_CARD_COLLAPSE_ID : ACTIVITY_CARD_EXPAND_ID,
        label: expanded ? 'Collapse' : 'Expand',
      },
    },
  ]
  const files: RenderedActivityCard['files'] = []
  if (expanded) {
    const all = activityLogLines(snapshot)
    const fitted = fitActivityLog(all)
    children.push({ type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small })
    if (fitted.lines.length > 0) {
      children.push({ type: ComponentType.TextDisplay, content: fitted.lines.join('\n') })
    }
    if (fitted.truncated) {
      children.push({
        type: ComponentType.TextDisplay,
        content: `-# Showing the last ${fitted.lines.length} of ${all.length} lines · full log attached`,
      })
      children.push({ type: ComponentType.File, file: { url: `attachment://${ACTIVITY_LOG_FILENAME}` } })
      files.push({ attachment: Buffer.from(activityLogMarkdown(snapshot), 'utf8'), name: ACTIVITY_LOG_FILENAME })
    }
  }
  return {
    components: [
      {
        type: ComponentType.Container,
        accent_color: finished ? ACTIVITY_FINISHED_ACCENT : ACTIVITY_WORKING_ACCENT,
        components: children,
      },
    ],
    files,
  }
}

export function parseActivitySnapshot(json: string): ActivitySnapshot | undefined {
  const parsed: unknown = (() => {
    try {
      return JSON.parse(json)
    } catch {
      return undefined
    }
  })()
  if (!parsed || typeof parsed !== 'object') return undefined
  const snapshot = parsed as ActivitySnapshot
  if (typeof snapshot.agentName !== 'string' || !Array.isArray(snapshot.entries)) return undefined
  return snapshot
}

/** `ChatActivityCards` for a Discord thread or inline channel. */
export function createDiscordActivityCards(
  channel: ThreadChannel | TextChannel | DMChannel | PartialDMChannel,
): ChatActivityCards {
  return {
    async send(snapshot) {
      const rendered = renderActivityCard(snapshot, { expanded: false })
      const message = await channel.send({
        components: rendered.components,
        flags: MessageFlags.IsComponentsV2 | SILENT_MESSAGE_FLAGS,
      }).catch((e) => new DiscordOperationError({ operation: 'sendMessage', cause: e }))
      if (message instanceof Error) return message
      const stored = await insertActivityCard({
        messageId: message.id,
        threadId: channel.id,
        snapshotJson: JSON.stringify(snapshot),
      }).catch((e: unknown) => e)
      if (stored instanceof Error) logger.error('Failed to store activity card:', stored)
      return message
    },

    async update(messageId, snapshot) {
      const row = await updateActivityCard(messageId, { snapshotJson: JSON.stringify(snapshot) })
        .catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))))
      if (row instanceof Error) logger.error('Failed to store activity card:', row)
      const expanded = row instanceof Error ? false : row?.expanded ?? false
      const rendered = renderActivityCard(snapshot, { expanded })
      const result = await channel.messages.edit(messageId, {
        components: rendered.components,
        ...(rendered.files.length > 0 && { files: rendered.files, attachments: [] }),
      }).catch((e) => new DiscordOperationError({ operation: 'editMessage', cause: e }))
      return result instanceof Error ? result : undefined
    },
  }
}

/**
 * Expand / Collapse. Acknowledged with deferUpdate(), so the card is
 * rewritten in place for everyone in the thread.
 */
export async function handleActivityCardButton(interaction: ButtonInteraction): Promise<void> {
  const expanded = interaction.customId === ACTIVITY_CARD_EXPAND_ID
  const known = await getActivityCard(interaction.message.id).catch(() => undefined)
  const row = known
    ? await updateActivityCard(interaction.message.id, { expanded }).catch(() => undefined)
    : undefined
  const snapshot = row ? parseActivitySnapshot(row.snapshotJson) : undefined
  if (!snapshot) {
    await interaction.followUp({ content: ACTIVITY_UNAVAILABLE_MESSAGE, flags: MessageFlags.Ephemeral })
    return
  }
  const rendered = renderActivityCard(snapshot, { expanded })
  await interaction.editReply({
    components: rendered.components,
    // Collapsing drops the attached full log; expanding re-attaches it.
    attachments: [],
    ...(rendered.files.length > 0 && { files: rendered.files }),
  })
}
