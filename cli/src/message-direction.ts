import type { IntakeOutcome } from './conversation-intake.js'

export type DirectionReason = 'opens with a mention of someone else' | 'mentions another bot' | 'replies to another bot'

export async function messageDirection({
  explicitlyMentionsBot, opensWithMention, repliesToBot, mentionsOtherBot, repliesToOtherBot, lookUpOtherBot,
}: {
  explicitlyMentionsBot: boolean
  opensWithMention: boolean
  repliesToBot: boolean
  mentionsOtherBot?: boolean
  repliesToOtherBot?: boolean
  /** Resolve ambiguous users only if the message has no known direction. */
  lookUpOtherBot?: () => Promise<DirectionReason | undefined>
}) {
  const directionReason = explicitlyMentionsBot ? undefined
    : opensWithMention ? 'opens with a mention of someone else'
    : mentionsOtherBot ? 'mentions another bot'
    : repliesToOtherBot ? 'replies to another bot'
    : await lookUpOtherBot?.()
  return {
    explicitlyMentionsBot,
    repliesToBot,
    mentionsBot: explicitlyMentionsBot || (repliesToBot && !directionReason),
    directedElsewhere: Boolean(directionReason),
    directionReason,
  }
}

export function logDirectedElsewhere(
  logger: { log: (line: string) => void },
  reason: DirectionReason | undefined,
  outcome: IntakeOutcome,
  ids: { channelId: string; messageId: string; threadId?: string },
) {
  if (!reason || outcome === 'respond') return
  const thread = ids.threadId ? ` thread=${ids.threadId}` : ''
  const context = outcome === 'context' ? ' (saved as context)' : ''
  logger.log(`[IGNORED] channel=${ids.channelId}${thread} message=${ids.messageId}: ${reason}${context}`)
}
