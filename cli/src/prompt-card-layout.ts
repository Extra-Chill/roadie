import { ComponentType, MessageFlags, type Message } from 'discord.js'

export const PROMPT_CARD_BUTTON_PREFIX = 'prompt_card:'

export function parsePromptCardButton(customId: string) {
  const match = /^prompt_card:(expand|collapse):([0-9a-f-]{36})$/.exec(customId)
  return match ? { expanded: match[1] === 'expand', id: match[2]! } : undefined
}

/** Read only the summary, even when the card is expanded. Accepts raw API components. */
export function readPromptCardLayout(flags: unknown, components: unknown) {
  if (typeof flags !== 'number' || !(flags & MessageFlags.IsComponentsV2) || !Array.isArray(components)) return
  const container = components[0]
  const section = container?.components?.[0]
  const text = section?.components?.[0]
  const button = section?.accessory
  if (container?.type !== ComponentType.Container || section?.type !== ComponentType.Section ||
      text?.type !== ComponentType.TextDisplay || typeof text.content !== 'string' ||
      button?.type !== ComponentType.Button || typeof button.custom_id !== 'string') return
  const card = parsePromptCardButton(button.custom_id)
  if (card) return { id: card.id, summary: text.content }
}

export function promptCardLayout(message: Message) {
  if (!message.flags.has(MessageFlags.IsComponentsV2)) return
  return readPromptCardLayout(message.flags.bitfield, message.components.map((component) => component.toJSON()))
}
