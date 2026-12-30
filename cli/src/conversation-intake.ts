// One response/admission decision for every native chat adapter. Eligibility
// is established by the platform/host first; intake can never grant authority.
import * as orm from 'drizzle-orm'
import { applyFiltersAsync } from './hooks.js'
import { resolveChannelPolicy, type ChannelPolicy } from './channel-policy.js'
import { getDb } from './database.js'
import * as schema from './schema.js'
import type { IdentityActor } from './identity.js'
import type { ProvidedPolicy } from './policy-provider.js'

export type IntakeOutcome = 'respond' | 'context' | 'ignore'
export type IntakeDecision = { outcome: IntakeOutcome; admit: boolean; judge?: boolean }
export type ConversationScope = { platform: string; spaceId: string; threadId: string }
export type ConversationAdmission = { starterActorId: string | null; participants: string[]; pausedAt?: string | null; humanSpeakers?: string[] }
export type ConversationIntakeRequest = {
  actor: IdentityActor
  personId?: string
  messageId?: string
  text: string
  spaceId: string
  channelId: string
  threadId?: string
  /** True only after platform/host capability and audience checks. */
  eligible: boolean
  isNewConversation: boolean
  createsThread: boolean
  hasSession: boolean
  mentionsBot: boolean
  isCommand: boolean
  repliesToBot?: boolean
  isShellCommand?: boolean
  isBot?: boolean
  /** Discord peer speech without an explicit mention of this bot. */
  peerWithoutMention?: boolean
  directedElsewhere?: boolean
  /** Existing adapter behavior when no explicit intake policy is selected. */
  legacyOutcome: IntakeOutcome
}

const ignored: IntakeDecision = Object.freeze({ outcome: 'ignore', admit: false })

/** Pure rules shared by adapters, with durable admission supplied as evidence. */
export function decideConversationIntake({
  policy,
  request,
  admission,
}: {
  policy: ChannelPolicy | null | undefined
  request: ConversationIntakeRequest
  admission: ConversationAdmission | null
}): IntakeDecision {
  if (!request.eligible || policy === null || policy?.respond === 'never') return ignored
  if (request.createsThread && policy?.threads === 'existing-only') return ignored
  if (request.peerWithoutMention) {
    return request.hasSession && (!policy?.intake || policy.intake.other === 'context')
      ? { outcome: 'context', admit: false } : ignored
  }
  if (admission?.pausedAt) return request.hasSession ? { outcome: 'context', admit: false } : ignored
  if (!policy?.intake) {
    const outcome = request.directedElsewhere && !request.mentionsBot && request.legacyOutcome === 'respond'
      ? (request.hasSession ? 'context' : 'ignore') : request.legacyOutcome
    return { outcome, admit: outcome === 'respond' }
  }

  const explicit = request.mentionsBot || request.isCommand
  const otherwise = (): IntakeDecision => ({
    outcome: request.hasSession && policy.intake?.other === 'context' ? 'context' : 'ignore',
    admit: false,
  })
  if (request.directedElsewhere && !request.mentionsBot) return otherwise()
  const continuation = policy.intake.continue ?? 'eligible'
  if (continuation === 'judge' && !request.isNewConversation && request.hasSession) {
    if (!request.isBot && !explicit && !request.isShellCommand && !request.repliesToBot &&
      admission?.humanSpeakers?.some((id) => id !== request.actor.id)) {
      return { outcome: 'respond', admit: true, judge: true }
    }
    if (request.repliesToBot) return { outcome: 'respond', admit: true }
  }
  if (request.isNewConversation) {
    const start = policy.intake.start ?? (policy.respond === 'mention' ? 'mention' : 'message')
    const answer =
      start === 'message' ||
      (start === 'mention' && explicit) ||
      (start === 'command' && request.isCommand)
    return answer ? { outcome: 'respond', admit: true } : ignored
  }
  const continues =
    continuation === 'eligible' || continuation === 'judge' ||
    (continuation === 'mention' && explicit) ||
    (continuation === 'starter' && admission?.starterActorId === request.actor.id) ||
    (continuation === 'participants' && Boolean(admission?.participants.includes(request.actor.id)))
  if (continues) return { outcome: 'respond', admit: true }
  const join = policy.intake.join ?? 'mention'
  if (join === 'message' || (join === 'mention' && explicit))
    return { outcome: 'respond', admit: true }
  return otherwise()
}

export async function readConversationAdmission(
  scope: ConversationScope,
): Promise<ConversationAdmission | null> {
  const db = await getDb()
  const where = { platform: scope.platform, space_id: scope.spaceId, thread_id: scope.threadId }
  const conversation = await db.query.conversation_admissions.findFirst({ where })
  if (!conversation) return null
  const participants = await db.query.conversation_participants.findMany({ where })
  return {
    starterActorId: conversation.starter_actor_id,
    participants: participants.map((row) => row.actor_id),
    pausedAt: conversation.paused_at?.toISOString() ?? null,
  }
}

/** Pause or resume replies in a conversation Roadie already holds. */
export async function setConversationPaused(scope: ConversationScope, paused: boolean): Promise<void> {
  const db = await getDb()
  const paused_at = paused ? new Date() : null
  await db.insert(schema.conversation_admissions)
    .values({ platform: scope.platform, space_id: scope.spaceId, thread_id: scope.threadId, paused_at })
    .onConflictDoUpdate({
      target: [schema.conversation_admissions.platform, schema.conversation_admissions.space_id, schema.conversation_admissions.thread_id],
      set: { paused_at },
    })
}

/** Forget admission when an inline conversation explicitly starts afresh. */
export async function resetConversationAdmission(scope: ConversationScope): Promise<void> {
  const db = await getDb()
  await db.batch([
    db.delete(schema.conversation_human_speakers).where(orm.and(
      orm.eq(schema.conversation_human_speakers.platform, scope.platform),
      orm.eq(schema.conversation_human_speakers.space_id, scope.spaceId),
      orm.eq(schema.conversation_human_speakers.thread_id, scope.threadId),
    )),
    db.delete(schema.conversation_participants).where(orm.and(
      orm.eq(schema.conversation_participants.platform, scope.platform),
      orm.eq(schema.conversation_participants.space_id, scope.spaceId),
      orm.eq(schema.conversation_participants.thread_id, scope.threadId),
    )),
    db.delete(schema.conversation_admissions).where(orm.and(
      orm.eq(schema.conversation_admissions.platform, scope.platform),
      orm.eq(schema.conversation_admissions.space_id, scope.spaceId),
      orm.eq(schema.conversation_admissions.thread_id, scope.threadId),
    )),
  ])
}

/** A provider controls response mode, not channel binding, audience or capabilities. */
export function withProvidedResponse(
  local: ChannelPolicy | null | undefined,
  mode: ProvidedPolicy['policy'],
): ChannelPolicy | null | undefined {
  if (local === null || !mode) return local
  const other = local?.intake?.other
  if (mode === 'never') return { ...local, respond: 'never' }
  if (mode === 'mentioned') return { ...local, respond: 'mention', intake: { start: 'mention', continue: 'mention', join: 'mention', other } }
  return { ...local, respond: 'always', intake: { start: 'message', continue: mode === 'judge' ? 'judge' : 'eligible', other } }
}

/** Hooks may refine response/admission for already eligible actors only. */
export async function resolveConversationIntake(
  request: ConversationIntakeRequest,
  policy = resolveChannelPolicy(request.threadId ?? request.channelId),
): Promise<IntakeDecision> {
  if (
    !request.eligible ||
    policy === null ||
    (policy?.capabilities && !policy.capabilities.includes('sessions')) ||
    policy?.respond === 'never' ||
    (request.createsThread && policy?.threads === 'existing-only')
  ) return ignored

  let admission = request.threadId
    ? await readConversationAdmission({
        platform: request.actor.platform,
        spaceId: request.spaceId,
        threadId: request.threadId,
      })
    : null
  const judge = policy?.intake?.continue === 'judge'
  if (judge && request.threadId && request.hasSession) {
    const speakers = await (await getDb()).query.conversation_human_speakers.findMany({
      where: { platform: request.actor.platform, space_id: request.spaceId, thread_id: request.threadId },
    })
    if (speakers.length > 0) {
      admission = {
        ...(admission ?? { starterActorId: null, participants: [] }),
        humanSpeakers: speakers.map((row) => row.actor_id),
      }
    }
  }
  const base = decideConversationIntake({ policy, request, admission })
  const result = await applyFiltersAsync('conversation_intake', base, {
    request,
    admission,
    policy,
  })
  if (
    !result ||
    !['respond', 'context', 'ignore'].includes(result.outcome) ||
    typeof result.admit !== 'boolean'
  )
    return ignored
  // Hooks may opt out of peer context, but cannot turn it into a prompt or
  // override an explicit ignore.
  if (request.peerWithoutMention) return result.outcome === 'ignore' ? ignored : base
  // Context-only messages neither establish a session nor admit a participant.
  if (result.outcome === 'context' && !request.hasSession) return ignored
  return {
    outcome: result.outcome,
    admit: result.outcome === 'respond' && result.admit,
    ...(result.outcome === 'respond' && base.judge && result.judge && { judge: true }),
  }
}

/** Record platform-authenticated admission. Local/CLI actor assertions never
 * establish the starter or participants. Reserve the session binding before
 * backend creation so rapid follow-ups observe the original starter. */
export async function recordConversationAdmission({
  scope,
  actor,
  starter,
  decision,
  actorVia = 'chat',
  humanMessage = false,
}: {
  scope: ConversationScope
  actor: IdentityActor
  starter: boolean
  decision: IntakeDecision
  actorVia?: 'chat' | 'cli'
  /** Authenticated human speech, not a bot, callback or slash interaction. */
  humanMessage?: boolean
}): Promise<void> {
  if (actorVia !== 'chat' || actor.platform !== scope.platform) return
  const admit = decision.admit && decision.outcome === 'respond'
  if (!admit && (!humanMessage || decision.outcome === 'ignore')) return
  const db = await getDb()
  if (!admit) {
    await db.insert(schema.conversation_human_speakers)
      .values({ platform: scope.platform, space_id: scope.spaceId, thread_id: scope.threadId, actor_id: actor.id })
      .onConflictDoNothing()
    return
  }
  await db.batch([
    db
      .insert(schema.thread_sessions)
      .values({ thread_id: scope.threadId, session_id: '' })
      .onConflictDoNothing(),
    db
      .insert(schema.conversation_admissions)
      .values({
        platform: scope.platform,
        space_id: scope.spaceId,
        thread_id: scope.threadId,
        starter_actor_id: starter ? actor.id : null,
      })
      .onConflictDoNothing(),
    db
      .insert(schema.conversation_participants)
      .values({
        platform: scope.platform,
        space_id: scope.spaceId,
        thread_id: scope.threadId,
        actor_id: actor.id,
      })
      .onConflictDoNothing(),
  ])
  if (humanMessage) {
    await db.insert(schema.conversation_human_speakers)
      .values({ platform: scope.platform, space_id: scope.spaceId, thread_id: scope.threadId, actor_id: actor.id })
      .onConflictDoNothing()
  }
  // An earlier explicit join to a user-created thread may have reserved an
  // unknown starter. Only a trusted start event can fill it, never a reply.
  if (starter)
    await db
      .update(schema.conversation_admissions)
      .set({ starter_actor_id: actor.id })
      .where(
        orm.and(
          orm.eq(schema.conversation_admissions.platform, scope.platform),
          orm.eq(schema.conversation_admissions.space_id, scope.spaceId),
          orm.eq(schema.conversation_admissions.thread_id, scope.threadId),
          orm.isNull(schema.conversation_admissions.starter_actor_id),
        ),
      )
}
