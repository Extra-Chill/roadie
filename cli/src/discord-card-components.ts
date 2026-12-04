import { ComponentType, type APIFileComponent } from 'discord.js'

/** All TextDisplays in a Components V2 message share this budget. */
export const CARD_TEXT_LIMIT = 4_000

export function cardFile(filename: string): APIFileComponent {
  return { type: ComponentType.File, file: { url: `attachment://${filename}` } }
}

/** Fit a prefix without cutting a surrogate pair in half. */
export function fitCardTextHead(text: string, budget: number): string {
  const head = text.slice(0, budget)
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head
}
