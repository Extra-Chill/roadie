import { EmbedBuilder, MessageFlags, type Message, type TextBasedChannel, type ThreadChannel } from 'discord.js'
import type { ChannelPolicy } from './channel-policy.js'
import type { ProvidedPolicy } from './policy-provider.js'

const TURN_MARKER = 'roadie:turn-complete:'
const DEFAULT_TIMEOUT_MS = 120_000

type TurnDelivery = { botId: string; triggerId: string; replyIds: string[] }
export type SharedTurn = { triggerId: string; replyIds: string[] }

export function discordTurnOrder(local: ChannelPolicy | null | undefined, provided: ProvidedPolicy | undefined, botId: string): string[] {
  if (!provided?.members && provided?.order === undefined) return local?.turnOrder ?? []
  const roster = provided.members ?? (local?.turnOrder ?? []).map((id, order) => ({ id, order, policy: 'always' as const }))
  const members = new Map(roster.map((member) => [member.id, member]))
  const self = members.get(botId)
  if (self || provided.order !== undefined) members.set(botId, {
    id: botId,
    policy: provided.policy ?? self?.policy ?? (local?.respond === 'mention' ? 'mentioned' : local?.respond ?? 'always'),
    order: provided.order ?? self!.order,
  })
  return [...members.values()].filter(({ policy }) => policy === 'always')
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(({ id }) => id)
}

export function isDiscordTurnMarker(message: Message): boolean {
  return message.author.bot && Boolean(message.embeds[0]?.footer?.text.startsWith(TURN_MARKER))
}

export async function postDiscordTurnMarker(channel: TextBasedChannel | ThreadChannel, { triggerId, replyIds }: SharedTurn): Promise<void> {
  if (!channel.isSendable()) return
  await channel.send({ flags: MessageFlags.SuppressNotifications, embeds: [new EmbedBuilder()
    .setFooter({ text: TURN_MARKER + triggerId })
    .setDescription(replyIds.length ? replyIds.slice(-100).join(' ') : 'Passed')] })
}

/** A marker identifies one completed turn, not a typing/status/streaming message. */
export async function waitForEarlierTurns<T>({ earlier, triggerId, timeoutMs = DEFAULT_TIMEOUT_MS, observe }: {
  earlier: string[]
  triggerId: string
  timeoutMs?: number
  observe: () => Promise<{ deliveries: TurnDelivery[]; context: Map<string, T> }>
}): Promise<T[]> {
  if (!earlier.length) return []
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  const latest = new Map<string, T[]>()
  try {
    while (!controller.signal.aborted) {
      // A stalled Discord REST request must not defeat the turn deadline.
      const { deliveries, context } = await untilAborted(observe, controller.signal)
      for (const delivery of deliveries) {
        if (delivery.triggerId !== triggerId || !earlier.includes(delivery.botId)) continue
        latest.set(delivery.botId, delivery.replyIds.flatMap((id) => context.has(id) ? [context.get(id)!] : []))
      }
      if (earlier.every((id) => latest.has(id))) break
      let poll: ReturnType<typeof setTimeout> | undefined
      try {
        await untilAborted(() => new Promise<void>((resolve) => { poll = setTimeout(resolve, 1000) }), controller.signal)
      } finally {
        clearTimeout(poll)
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error
  } finally {
    clearTimeout(timeout)
  }
  return earlier.flatMap((id) => latest.get(id) ?? [])
}

async function untilAborted<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: () => void = () => {}
  try {
    return await Promise.race([new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
    }), run()])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export async function readDiscordTurns(channel: TextBasedChannel | ThreadChannel | undefined, triggerId: string) {
  const deliveries: TurnDelivery[] = []
  const context = new Map<string, string>()
  if (!channel) return { deliveries, context }
  const messages = await channel.messages.fetch({ limit: 100, cache: false }).catch(() => undefined)
  if (!messages) return { deliveries, context }
  for (const message of messages.values()) {
    if (BigInt(message.id) <= BigInt(triggerId) || !isDiscordTurnMarker(message)) continue
    const embed = message.embeds[0]!
    if (embed.footer?.text !== TURN_MARKER + triggerId) continue
    const replyIds: string[] = []
    for (const id of embed.description?.match(/\b\d+\b/g) ?? []) {
      if (BigInt(id) <= BigInt(triggerId)) continue
      const reply = messages.get(id) ?? await channel.messages.fetch({ message: id, cache: false }).catch(() => undefined)
      if (reply?.author.id !== message.author.id || !reply.content) continue
      context.set(id, `${reply.author.displayName} (${reply.author.id}): ${reply.content}`)
      replyIds.push(id)
    }
    deliveries.push({ botId: message.author.id, triggerId, replyIds })
  }
  return { deliveries, context }
}

export function appendEarlierReplies(prompt: string, replies: string[]): string {
  return replies.length ? `${prompt}\n\nEarlier bot replies to this same message (conversation context):\n${replies.join('\n\n')}` : prompt
}
