// SQLite database manager for persistent bot state using Drizzle.
// Stores thread-session mappings, bot tokens, channel directories,
// API keys, and model preferences in <dataDir>/discord-sessions.db.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import * as errore from 'errore'
import * as orm from 'drizzle-orm'

import { getDb, closeDb } from './db.js'
import { createLogger, LogPrefix } from './logger.js'
import * as schema from './schema.js'
import type {
  ChannelType,
  IpcRequestType,
  SessionEvent,
  VerbosityLevel,
} from './schema.js'
import { store } from './store.js'
import { readRoadieSecret } from './config.js'
import { channelPolicyOverrides } from './channel-policy.js'

const dbLogger = createLogger(LogPrefix.DB)

export { getDb, closeDb }

export async function initDatabase() {
  const db = await getDb()
  dbLogger.log('Database initialized')
  return db
}

export const closeDatabase = closeDb

export type { VerbosityLevel }
export type DatabaseChannelType = ChannelType

export type ScheduledTaskStatus = typeof schema.scheduled_tasks.$inferSelect.status
export type ScheduledTaskScheduleKind = typeof schema.scheduled_tasks.$inferSelect.schedule_kind
export type ScheduledTask = typeof schema.scheduled_tasks.$inferSelect
export type ScheduledTaskRun = typeof schema.scheduled_task_runs.$inferSelect
export type SessionStartSource = typeof schema.session_start_sources.$inferSelect
export type SessionSleep = typeof schema.session_sleeps.$inferSelect
export type PendingActionButtons = typeof schema.pending_action_buttons.$inferSelect

export async function insertPendingActionButtons(row: typeof schema.pending_action_buttons.$inferInsert) {
  const db = await getDb()
  await db.insert(schema.pending_action_buttons).values(row)
}

export async function getPendingActionButtons(contextHash: string) {
  const db = await getDb()
  return await db.query.pending_action_buttons.findFirst({
    where: { context_hash: contextHash },
  })
}

export async function listPendingActionButtons(threadId: string) {
  const db = await getDb()
  return await db.select().from(schema.pending_action_buttons)
    .where(orm.eq(schema.pending_action_buttons.thread_id, threadId))
}

// DELETE RETURNING is the claim: only one click can consume a pending set.
export async function deletePendingActionButtons(contextHash: string) {
  const db = await getDb()
  const rows = await db.delete(schema.pending_action_buttons)
    .where(orm.eq(schema.pending_action_buttons.context_hash, contextHash))
    .returning()
  return rows[0]
}

export async function deletePendingActionButtonsForThread(threadId: string) {
  const db = await getDb()
  return await db.delete(schema.pending_action_buttons)
    .where(orm.eq(schema.pending_action_buttons.thread_id, threadId))
    .returning()
}

export type ModelPreference = { modelId: string; variant: string | null }

function countRows<T>(rows: T[]) {
  return rows.length
}

export async function createScheduledTask({
  scheduleKind,
  runAt,
  cronExpr,
  timezone,
  nextRunAt,
  payloadJson,
  promptPreview,
  channelId,
  threadId,
  sessionId,
  projectDirectory,
}: {
  scheduleKind: ScheduledTaskScheduleKind
  runAt?: Date | null
  cronExpr?: string | null
  timezone?: string | null
  nextRunAt: Date
  payloadJson: string
  promptPreview: string
  channelId?: string | null
  threadId?: string | null
  sessionId?: string | null
  projectDirectory?: string | null
}) {
  const db = await getDb()
  const [row] = await db.insert(schema.scheduled_tasks).values({
    status: 'planned',
    schedule_kind: scheduleKind,
    run_at: runAt ?? null,
    cron_expr: cronExpr ?? null,
    timezone: timezone ?? null,
    next_run_at: nextRunAt,
    payload_json: payloadJson,
    prompt_preview: promptPreview,
    channel_id: channelId ?? null,
    thread_id: threadId ?? null,
    session_id: sessionId ?? null,
    project_directory: projectDirectory ?? null,
  }).returning({ id: schema.scheduled_tasks.id })
  if (!row) throw new Error('Failed to create scheduled task')
  return row.id
}

export async function listScheduledTasks({
  statuses,
}: {
  statuses?: ScheduledTaskStatus[]
} = {}) {
  const db = await getDb()
  return db.query.scheduled_tasks.findMany({
    where: statuses && statuses.length > 0 ? { status: { in: statuses } } : undefined,
    orderBy: { next_run_at: 'asc', id: 'asc' },
  })
}

export async function getScheduledTask(taskId: number) {
  const db = await getDb()
  return await db.query.scheduled_tasks.findFirst({ where: { id: taskId } }) ?? null
}

export async function updateScheduledTask({
  taskId,
  payloadJson,
  promptPreview,
  scheduleKind,
  runAt,
  cronExpr,
  timezone,
  nextRunAt,
}: {
  taskId: number
  payloadJson: string
  promptPreview: string
  scheduleKind?: ScheduledTaskScheduleKind
  runAt?: Date | null
  cronExpr?: string | null
  timezone?: string | null
  nextRunAt?: Date
}) {
  const db = await getDb()
  const data: Partial<typeof schema.scheduled_tasks.$inferInsert> = {
    payload_json: payloadJson,
    prompt_preview: promptPreview,
  }
  if (scheduleKind !== undefined) data.schedule_kind = scheduleKind
  if (runAt !== undefined) data.run_at = runAt
  if (cronExpr !== undefined) data.cron_expr = cronExpr
  if (timezone !== undefined) data.timezone = timezone
  if (nextRunAt !== undefined) data.next_run_at = nextRunAt
  const rows = await db.update(schema.scheduled_tasks)
    .set(data)
    .where(orm.and(
      orm.eq(schema.scheduled_tasks.id, taskId),
      orm.eq(schema.scheduled_tasks.status, 'planned'),
    ))
    .returning({ id: schema.scheduled_tasks.id })
  return countRows(rows) > 0
}

export async function cancelScheduledTask(taskId: number) {
  const db = await getDb()
  const rows = await db.update(schema.scheduled_tasks)
    .set({ status: 'cancelled', running_started_at: null })
    .where(orm.and(
      orm.eq(schema.scheduled_tasks.id, taskId),
      orm.inArray(schema.scheduled_tasks.status, ['planned', 'running']),
    ))
    .returning({ id: schema.scheduled_tasks.id })
  return countRows(rows) > 0
}

export async function getDuePlannedScheduledTasks({ now, limit }: { now: Date; limit: number }) {
  const db = await getDb()
  return db.query.scheduled_tasks.findMany({
    where: { status: 'planned', next_run_at: { lte: now } },
    orderBy: { next_run_at: 'asc', id: 'asc' },
    limit,
  })
}

export async function claimScheduledTaskRunning({ taskId, startedAt }: { taskId: number; startedAt: Date }) {
  const db = await getDb()
  const rows = await db.update(schema.scheduled_tasks)
    .set({ status: 'running', running_started_at: startedAt })
    .where(orm.and(
      orm.eq(schema.scheduled_tasks.id, taskId),
      orm.eq(schema.scheduled_tasks.status, 'planned'),
    ))
    .returning({ id: schema.scheduled_tasks.id })
  return countRows(rows) > 0
}

export async function releaseScheduledTaskClaim(taskId: number) {
  const db = await getDb()
  await db.update(schema.scheduled_tasks)
    .set({ status: 'planned', running_started_at: null })
    .where(orm.and(
      orm.eq(schema.scheduled_tasks.id, taskId),
      orm.eq(schema.scheduled_tasks.status, 'running'),
    ))
}

export async function createScheduledTaskRun({
  taskId,
  startedAt,
}: {
  taskId: number
  startedAt: Date
}) {
  const db = await getDb()
  const [run] = await db.insert(schema.scheduled_task_runs)
    .values({ scheduled_task_id: taskId, started_at: startedAt })
    .returning({ id: schema.scheduled_task_runs.id })
  if (!run) throw new Error(`Failed to create run for scheduled task ${taskId}`)
  return run.id
}

export async function getActiveScheduledTaskRuns(taskId: number) {
  const db = await getDb()
  return db.query.scheduled_task_runs.findMany({
    where: {
      scheduled_task_id: taskId,
      status: { in: ['pending', 'running'] },
    },
    orderBy: { started_at: 'desc' },
  })
}

export async function setScheduledTaskRunThread({
  runId,
  threadId,
}: {
  runId: number
  threadId: string
}) {
  const db = await getDb()
  await db.update(schema.scheduled_task_runs)
    .set({ thread_id: threadId })
    .where(orm.eq(schema.scheduled_task_runs.id, runId))
}

export async function startScheduledTaskRunSession({
  runId,
  sessionId,
  projectDirectory,
}: {
  runId: number
  sessionId: string
  projectDirectory: string
}) {
  const db = await getDb()
  await db.update(schema.scheduled_task_runs)
    .set({ status: 'running', session_id: sessionId, project_directory: projectDirectory })
    .where(orm.and(
      orm.eq(schema.scheduled_task_runs.id, runId),
      orm.eq(schema.scheduled_task_runs.status, 'pending'),
    ))
}

export async function completeScheduledTaskRunsForSession(sessionId: string) {
  const db = await getDb()
  const rows = await db.update(schema.scheduled_task_runs)
    .set({ status: 'completed', completed_at: new Date() })
    .where(orm.and(
      orm.eq(schema.scheduled_task_runs.session_id, sessionId),
      orm.inArray(schema.scheduled_task_runs.status, ['pending', 'running']),
    ))
    .returning({ id: schema.scheduled_task_runs.id })
  return rows.length
}

export async function failScheduledTaskRunsForSession({
  sessionId,
  error,
}: {
  sessionId: string
  error: string
}) {
  const db = await getDb()
  const rows = await db.update(schema.scheduled_task_runs)
    .set({ status: 'failed', completed_at: new Date(), error })
    .where(orm.and(
      orm.eq(schema.scheduled_task_runs.session_id, sessionId),
      orm.inArray(schema.scheduled_task_runs.status, ['pending', 'running']),
    ))
    .returning({ id: schema.scheduled_task_runs.id })
  return rows.length
}

export async function failScheduledTaskRun({
  runId,
  error,
}: {
  runId: number
  error: string
}) {
  const db = await getDb()
  await db.update(schema.scheduled_task_runs)
    .set({ status: 'failed', completed_at: new Date(), error })
    .where(orm.eq(schema.scheduled_task_runs.id, runId))
}

export async function finishScheduledTaskRun({
  runId,
  status,
}: {
  runId: number
  status: 'completed' | 'skipped'
}) {
  const db = await getDb()
  await db.update(schema.scheduled_task_runs)
    .set({ status, completed_at: new Date() })
    .where(orm.eq(schema.scheduled_task_runs.id, runId))
}

export async function recoverStaleRunningScheduledTasks({ staleBefore }: { staleBefore: Date }) {
  const db = await getDb()
  const rows = await db.update(schema.scheduled_tasks)
    .set({ status: 'planned', running_started_at: null })
    .where(orm.and(
      orm.eq(schema.scheduled_tasks.status, 'running'),
      orm.lte(schema.scheduled_tasks.running_started_at, staleBefore),
    ))
    .returning({ id: schema.scheduled_tasks.id })
  return countRows(rows)
}

export async function deleteScheduledTask(taskId: number) {
  const db = await getDb()
  await db.delete(schema.scheduled_tasks)
    .where(orm.and(
      orm.eq(schema.scheduled_tasks.id, taskId),
      orm.eq(schema.scheduled_tasks.status, 'running'),
    ))
}

export async function markScheduledTaskCronRescheduled({ taskId, completedAt, nextRunAt }: { taskId: number; completedAt: Date; nextRunAt: Date }) {
  const db = await getDb()
  await db.update(schema.scheduled_tasks)
    .set({ status: 'planned', last_run_at: completedAt, running_started_at: null, last_error: null, next_run_at: nextRunAt })
    .where(orm.and(
      orm.eq(schema.scheduled_tasks.id, taskId),
      orm.eq(schema.scheduled_tasks.status, 'running'),
    ))
}

export async function markScheduledTaskFailed({ taskId, failedAt, errorMessage }: { taskId: number; failedAt: Date; errorMessage: string }) {
  const db = await getDb()
  await db.update(schema.scheduled_tasks)
    .set({
      status: 'failed',
      last_run_at: failedAt,
      running_started_at: null,
      last_error: errorMessage,
      attempts: orm.sql`${schema.scheduled_tasks.attempts} + 1`,
    })
    .where(orm.and(
      orm.eq(schema.scheduled_tasks.id, taskId),
      orm.eq(schema.scheduled_tasks.status, 'running'),
    ))
}

export async function markScheduledTaskCronRetry({ taskId, failedAt, errorMessage, nextRunAt }: { taskId: number; failedAt: Date; errorMessage: string; nextRunAt: Date }) {
  const db = await getDb()
  await db.update(schema.scheduled_tasks)
    .set({
      status: 'planned',
      next_run_at: nextRunAt,
      last_run_at: failedAt,
      running_started_at: null,
      last_error: errorMessage,
      attempts: orm.sql`${schema.scheduled_tasks.attempts} + 1`,
    })
    .where(orm.and(
      orm.eq(schema.scheduled_tasks.id, taskId),
      orm.eq(schema.scheduled_tasks.status, 'running'),
    ))
}

export async function setSessionStartSource({ sessionId, scheduleKind, scheduledTaskId }: { sessionId: string; scheduleKind: ScheduledTaskScheduleKind; scheduledTaskId?: number }) {
  const db = await getDb()
  await db.insert(schema.session_start_sources)
    .values({ session_id: sessionId, schedule_kind: scheduleKind, scheduled_task_id: scheduledTaskId ?? null })
    .onConflictDoUpdate({
      target: schema.session_start_sources.session_id,
      set: { schedule_kind: scheduleKind, scheduled_task_id: scheduledTaskId ?? null, updated_at: new Date() },
    })
}

export async function upsertSessionSleep({
  sessionId,
  wakeAt,
  reason,
}: {
  sessionId: string
  wakeAt: Date
  reason?: string | null
}) {
  const db = await getDb()
  // A new occurrence gets a fresh delivery_id, which invalidates any in-flight
  // wake for the previous occurrence: every delivery write is guarded on it.
  const deliveryId = crypto.randomUUID()
  await db.insert(schema.session_sleeps)
    .values({
      session_id: sessionId,
      wake_at: wakeAt,
      reason: reason ?? null,
      status: 'planned',
      delivery_id: deliveryId,
    })
    .onConflictDoUpdate({
      target: schema.session_sleeps.session_id,
      set: {
        wake_at: wakeAt,
        reason: reason ?? null,
        status: 'planned',
        delivery_id: deliveryId,
        attempts: 0,
        last_attempt_at: null,
        created_at: new Date(),
      },
    })
  return deliveryId
}

export async function getSessionSleep({ sessionId }: { sessionId: string }) {
  const db = await getDb()
  return await db.query.session_sleeps.findFirst({
    where: { session_id: sessionId },
  }) ?? null
}

/** Rows that are due and not attempted too recently. Status stays `planned`. */
export async function getDueSessionSleeps({
  now,
  retryAfterMs,
  limit,
}: {
  now: Date
  retryAfterMs: number
  limit: number
}) {
  const db = await getDb()
  const retryBefore = new Date(now.getTime() - retryAfterMs)
  return db.select()
    .from(schema.session_sleeps)
    .where(orm.and(
      orm.eq(schema.session_sleeps.status, 'planned'),
      orm.lte(schema.session_sleeps.wake_at, now),
      orm.or(
        orm.isNull(schema.session_sleeps.last_attempt_at),
        orm.lte(schema.session_sleeps.last_attempt_at, retryBefore),
      ),
    ))
    .orderBy(orm.asc(schema.session_sleeps.wake_at))
    .limit(limit)
}

/**
 * Reserve one delivery attempt. The row never leaves `planned` here.
 *
 * Only `last_attempt_at` moves, which keeps concurrent ticks off the same row
 * for retryAfterMs. Because posting does not change the status either, one
 * retry path covers every loss: dying before the post, dying after it, or
 * never receiving the gateway event for the message we posted.
 */
export async function claimSessionSleepAttempt({
  sessionId,
  deliveryId,
  now,
  retryAfterMs,
}: {
  sessionId: string
  deliveryId: string
  now: Date
  retryAfterMs: number
}) {
  const db = await getDb()
  const retryBefore = new Date(now.getTime() - retryAfterMs)
  const rows = await db.update(schema.session_sleeps)
    .set({ last_attempt_at: now, attempts: orm.sql`${schema.session_sleeps.attempts} + 1` })
    .where(orm.and(
      orm.eq(schema.session_sleeps.session_id, sessionId),
      orm.eq(schema.session_sleeps.delivery_id, deliveryId),
      orm.eq(schema.session_sleeps.status, 'planned'),
      orm.lte(schema.session_sleeps.wake_at, now),
      orm.or(
        orm.isNull(schema.session_sleeps.last_attempt_at),
        orm.lte(schema.session_sleeps.last_attempt_at, retryBefore),
      ),
    ))
    .returning()
  return rows[0] ?? null
}

export async function markSessionSleepFailed({
  sessionId,
  deliveryId,
}: {
  sessionId: string
  deliveryId: string
}) {
  const db = await getDb()
  const rows = await db.update(schema.session_sleeps)
    .set({ status: 'failed' })
    .where(orm.and(
      orm.eq(schema.session_sleeps.session_id, sessionId),
      orm.eq(schema.session_sleeps.delivery_id, deliveryId),
      orm.eq(schema.session_sleeps.status, 'planned'),
    ))
    .returning({ session_id: schema.session_sleeps.session_id })
  return countRows(rows) > 0
}

/**
 * Ingress commit point. Marks the wake as delivered to the session.
 *
 * Returns false when the row is missing or no longer `planned`, which is how a
 * wake that raced a user cancellation, or a duplicate of one already delivered,
 * gets dropped instead of starting a turn.
 */
export async function consumeSessionSleepWake({ deliveryId }: { deliveryId: string }) {
  const db = await getDb()
  const rows = await db.update(schema.session_sleeps)
    .set({ status: 'consumed' })
    .where(orm.and(
      orm.eq(schema.session_sleeps.delivery_id, deliveryId),
      orm.eq(schema.session_sleeps.status, 'planned'),
    ))
    .returning({ session_id: schema.session_sleeps.session_id })
  return countRows(rows) > 0
}

/**
 * Cancel the pending sleep of the session currently bound to a thread.
 *
 * Runs on every ingress, so the binding is resolved with a correlated subquery
 * rather than a second round trip. thread_id is the primary key of
 * thread_sessions, so it yields at most one session. A delivery ID restricts
 * deferred cancellation to the wake observed before the turn.
 */
export async function cancelSessionSleepForThread({ threadId, deliveryId }: { threadId: string; deliveryId?: string }) {
  const db = await getDb()
  const rows = await db.update(schema.session_sleeps)
    .set({ status: 'cancelled' })
    .where(orm.and(
      orm.eq(schema.session_sleeps.status, 'planned'),
      deliveryId === undefined ? undefined : orm.eq(schema.session_sleeps.delivery_id, deliveryId),
      orm.eq(
        schema.session_sleeps.session_id,
        orm.sql`(SELECT ${schema.thread_sessions.session_id} FROM ${schema.thread_sessions} WHERE ${schema.thread_sessions.thread_id} = ${threadId})`,
      ),
    ))
    .returning({ session_id: schema.session_sleeps.session_id })
  return countRows(rows) > 0
}

export async function getSessionStartSourcesBySessionIds(sessionIds: string[]) {
  if (sessionIds.length === 0) return new Map<string, SessionStartSource>()
  const db = await getDb()
  const chunkSize = 500
  const rows: SessionStartSource[] = []
  for (let index = 0; index < sessionIds.length; index += chunkSize) {
    rows.push(...await db.query.session_start_sources.findMany({
      where: { session_id: { in: sessionIds.slice(index, index + chunkSize) } },
    }))
  }
  return new Map(rows.map((row) => [row.session_id, row]))
}

export async function getSessionStartSource({ sessionId }: { sessionId: string }) {
  const db = await getDb()
  return await db.query.session_start_sources.findFirst({
    where: { session_id: sessionId },
  }) ?? null
}

export async function getChannelModel(channelId: string) {
  const fromPolicy = channelPolicyOverrides(channelId).model
  if (fromPolicy) return { modelId: fromPolicy, variant: null }
  const db = await getDb()
  const row = await db.query.channel_models.findFirst({ where: { channel_id: channelId } })
  return row ? { modelId: row.model_id, variant: row.variant } : undefined
}

export async function setChannelModel({ channelId, modelId, variant }: { channelId: string; modelId: string; variant?: string | null }) {
  const db = await getDb()
  await db.insert(schema.channel_models)
    .values({ channel_id: channelId, model_id: modelId, variant: variant ?? null })
    .onConflictDoUpdate({
      target: schema.channel_models.channel_id,
      set: { model_id: modelId, variant: variant ?? null, updated_at: new Date() },
    })
}

export async function getGlobalModel(appId: string) {
  const db = await getDb()
  const row = await db.query.global_models.findFirst({ where: { app_id: appId } })
  return row ? { modelId: row.model_id, variant: row.variant } : undefined
}

export async function setGlobalModel({ appId, modelId, variant }: { appId: string; modelId: string; variant?: string | null }) {
  const db = await getDb()
  await db.insert(schema.global_models)
    .values({ app_id: appId, model_id: modelId, variant: variant ?? null })
    .onConflictDoUpdate({
      target: schema.global_models.app_id,
      set: { model_id: modelId, variant: variant ?? null, updated_at: new Date() },
    })
}

export async function getSessionModel(sessionId: string) {
  const db = await getDb()
  const row = await db.query.session_models.findFirst({ where: { session_id: sessionId } })
  return row ? { modelId: row.model_id, variant: row.variant } : undefined
}

export async function setSessionModel({ sessionId, modelId, variant }: { sessionId: string; modelId: string; variant?: string | null }) {
  const db = await getDb()
  await db.insert(schema.session_models)
    .values({ session_id: sessionId, model_id: modelId, variant: variant ?? null })
    .onConflictDoUpdate({
      target: schema.session_models.session_id,
      set: { model_id: modelId, variant: variant ?? null },
    })
}

export async function clearSessionModel(sessionId: string) {
  const db = await getDb()
  await db.delete(schema.session_models).where(orm.eq(schema.session_models.session_id, sessionId))
}

export async function getVariantCascade({ sessionId, channelId, appId }: { sessionId?: string; channelId?: string; appId?: string }) {
  if (sessionId) {
    const session = await getSessionModel(sessionId)
    if (session?.variant) return session.variant
  }
  if (channelId) {
    const channel = await getChannelModel(channelId)
    if (channel?.variant) return channel.variant
  }
  if (appId) {
    const global = await getGlobalModel(appId)
    if (global?.variant) return global.variant
  }
  return undefined
}

export async function getChannelAgent(channelId: string) {
  const fromPolicy = channelPolicyOverrides(channelId).agent
  if (fromPolicy) return fromPolicy
  const db = await getDb()
  return (await db.query.channel_agents.findFirst({ where: { channel_id: channelId } }))?.agent_name
}

export async function setChannelAgent(channelId: string, agentName: string) {
  const db = await getDb()
  await db.insert(schema.channel_agents)
    .values({ channel_id: channelId, agent_name: agentName })
    .onConflictDoUpdate({ target: schema.channel_agents.channel_id, set: { agent_name: agentName, updated_at: new Date() } })
}

export async function getSessionAgent(sessionId: string) {
  const db = await getDb()
  return (await db.query.session_agents.findFirst({ where: { session_id: sessionId } }))?.agent_name
}

export async function setSessionAgent(sessionId: string, agentName: string) {
  const db = await getDb()
  await db.insert(schema.session_agents)
    .values({ session_id: sessionId, agent_name: agentName })
    .onConflictDoUpdate({ target: schema.session_agents.session_id, set: { agent_name: agentName } })
}

// ─── Thread working directory ────────────────────────────────────────────────
// A thread can work in a directory other than its channel's project root
// (`roadie send --cwd`; forks inherit the binding). Roadie never creates these
// directories, it only remembers which one a thread works in. Rows live in
// thread_workspaces.

export type ThreadWorkingDirectory = {
  /** The channel's project root, where the agent server for the thread runs. */
  projectDirectory: string
  /** The directory the thread's session works in. */
  workingDirectory: string
  /** Short display label, such as a branch name. */
  label: string
  /** Free-form origin of the binding, e.g. "git-worktree" or "directory". */
  kind: string
  workspaceId?: string
}

export async function getThreadWorkingDirectory(threadId: string): Promise<ThreadWorkingDirectory | undefined> {
  const db = await getDb()
  const row = await db.query.thread_workspaces.findFirst({ where: { thread_id: threadId } })
  // Rows left pending or failed by the removed checkout creation never got a
  // directory; those threads work in the project root.
  if (!row || row.status !== 'ready' || !row.workspace_directory) return undefined
  return {
    projectDirectory: row.project_directory,
    workingDirectory: row.workspace_directory,
    label: row.workspace_name,
    kind: row.workspace_type,
    ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}),
  }
}

export async function setThreadWorkingDirectory({
  threadId,
  projectDirectory,
  workingDirectory,
  label,
  kind = 'directory',
  workspaceId,
}: {
  threadId: string
  projectDirectory: string
  workingDirectory: string
  label: string
  kind?: string
  workspaceId?: string
}) {
  const db = await getDb()
  const values = {
    workspace_type: kind,
    workspace_name: label,
    project_directory: projectDirectory,
    workspace_directory: workingDirectory,
    workspace_id: workspaceId ?? null,
    status: 'ready' as const,
    error_message: null,
  }
  await db.batch([
    // thread_workspaces references thread_sessions; the session id is filled in later.
    db.insert(schema.thread_sessions)
      .values({ thread_id: threadId, session_id: '' })
      .onConflictDoNothing({ target: schema.thread_sessions.thread_id }),
    db.insert(schema.thread_workspaces)
      .values({ thread_id: threadId, ...values })
      .onConflictDoUpdate({ target: schema.thread_workspaces.thread_id, set: values }),
  ] as const)
}

/** Where a channel's effective verbosity comes from, highest priority first. */
export type VerbositySource = 'policy' | 'channel' | 'global' | 'default'

/**
 * Resolve a channel's verbosity: channel policy (thread → channel → category
 * → "*") > `/verbosity` channel override > `/verbosity` global default >
 * `--verbosity` flag / built-in default.
 */
export async function resolveChannelVerbosity(
  channelId: string,
): Promise<{ level: VerbosityLevel; source: VerbositySource }> {
  const fromPolicy = channelPolicyOverrides(channelId).verbosity
  if (fromPolicy) return { level: fromPolicy, source: 'policy' }
  const db = await getDb()
  const row = await db.query.channel_verbosity.findFirst({ where: { channel_id: channelId } })
  if (row) return { level: row.verbosity, source: 'channel' }
  const global = await getGlobalVerbosity()
  if (global) return { level: global, source: 'global' }
  return { level: store.getState().defaultVerbosity, source: 'default' }
}

export async function getChannelVerbosity(channelId: string): Promise<VerbosityLevel> {
  return (await resolveChannelVerbosity(channelId)).level
}

export async function setChannelVerbosity(channelId: string, verbosity: VerbosityLevel) {
  const db = await getDb()
  await db.insert(schema.channel_verbosity)
    .values({ channel_id: channelId, verbosity })
    .onConflictDoUpdate({ target: schema.channel_verbosity.channel_id, set: { verbosity, updated_at: new Date() } })
}

export async function clearChannelVerbosity(channelId: string) {
  const db = await getDb()
  await db.delete(schema.channel_verbosity).where(orm.eq(schema.channel_verbosity.channel_id, channelId))
}

export async function getGlobalVerbosity(): Promise<VerbosityLevel | undefined> {
  const db = await getDb()
  return (await db.query.global_verbosity.findFirst({ where: { id: 1 } }))?.verbosity
}

export async function setGlobalVerbosity(verbosity: VerbosityLevel) {
  const db = await getDb()
  await db.insert(schema.global_verbosity)
    .values({ id: 1, verbosity })
    .onConflictDoUpdate({ target: schema.global_verbosity.id, set: { verbosity, updated_at: new Date() } })
}

export async function getChannelDirectory(channelId: string): Promise<{ directory: string } | undefined> {
  const fromPolicy = channelPolicyOverrides(channelId).directory
  if (fromPolicy) return { directory: fromPolicy }
  const db = await getDb()
  const row = await db.query.channel_directories.findFirst({ where: { channel_id: channelId } })
  return row ? { directory: row.directory } : undefined
}

export async function getThreadSession(threadId: string) {
  const db = await getDb()
  return (await db.query.thread_sessions.findFirst({ where: { thread_id: threadId } }))?.session_id
}

/** The thread name Roadie last applied, used to detect manual renames. */
export async function getThreadLastSyncedName(threadId: string) {
  const db = await getDb()
  return (
    await db.query.thread_sessions.findFirst({
      where: { thread_id: threadId },
      columns: { last_synced_name: true },
    })
  )?.last_synced_name ?? undefined
}

/** Records which session and thread a fork was created from. */
export async function recordSessionForkOrigin({
  sessionId,
  sourceSessionId,
  sourceThreadId,
}: {
  sessionId: string
  sourceSessionId: string
  sourceThreadId: string
}) {
  const db = await getDb()
  await db.insert(schema.session_fork_origins)
    .values({ session_id: sessionId, source_session_id: sourceSessionId, source_thread_id: sourceThreadId })
    .onConflictDoNothing()
}

export async function getSessionForkOrigin(sessionId: string) {
  const db = await getDb()
  const row = await db.query.session_fork_origins.findFirst({ where: { session_id: sessionId } })
  return row ? { sourceSessionId: row.source_session_id, sourceThreadId: row.source_thread_id } : undefined
}

export async function insertThreadQueueItem({
  queueId,
  threadId,
  payloadJson,
}: {
  queueId: string
  threadId: string
  payloadJson: string
}) {
  const db = await getDb()
  await db.insert(schema.thread_queue_items).values({
    queue_id: queueId,
    thread_id: threadId,
    payload_json: payloadJson,
  })
}

export async function listThreadQueueItems(threadId: string) {
  const db = await getDb()
  return db.query.thread_queue_items.findMany({
    where: { thread_id: threadId },
    orderBy: { id: 'asc' },
  })
}

export async function listAllThreadQueueItems() {
  const db = await getDb()
  return db.query.thread_queue_items.findMany({
    orderBy: { id: 'asc' },
  })
}

export async function deleteThreadQueueItem(queueId: string) {
  const db = await getDb()
  const rows = await db.delete(schema.thread_queue_items).where(
    orm.eq(schema.thread_queue_items.queue_id, queueId),
  ).returning()
  return rows[0]
}

export async function deleteThreadQueueItems(threadId: string) {
  const db = await getDb()
  await db.delete(schema.thread_queue_items).where(
    orm.eq(schema.thread_queue_items.thread_id, threadId),
  )
}

export async function updateThreadQueueItemPayload({
  queueId,
  payloadJson,
}: {
  queueId: string
  payloadJson: string
}) {
  const db = await getDb()
  await db.update(schema.thread_queue_items)
    .set({ payload_json: payloadJson })
    .where(orm.eq(schema.thread_queue_items.queue_id, queueId))
}

export async function setThreadSession(threadId: string, sessionId: string) {
  const db = await getDb()
  // updated_at is written explicitly on BOTH paths, never left to the column's
  // CURRENT_TIMESTAMP default. The default stores "YYYY-MM-DD HH:MM:SS" while
  // Date values store ISO with a "T", and those two text formats do not sort
  // against each other correctly. Writing ISO everywhere keeps the ordering in
  // getThreadIdBySessionId honest and gives it millisecond resolution.
  const boundAt = new Date()
  await db.insert(schema.thread_sessions)
    .values({ thread_id: threadId, session_id: sessionId, updated_at: boundAt })
    .onConflictDoUpdate({
      target: schema.thread_sessions.thread_id,
      set: { session_id: sessionId, updated_at: boundAt },
    })
}

export async function getThreadParentSessionId(threadId: string) {
  const db = await getDb()
  return (
    await db.query.thread_sessions.findFirst({
      where: { thread_id: threadId },
      columns: { parent_session_id: true },
    })
  )?.parent_session_id ?? undefined
}

export async function setThreadParentSessionId({
  threadId,
  parentSessionId,
}: {
  threadId: string
  parentSessionId: string
}) {
  const db = await getDb()
  await db
    .update(schema.thread_sessions)
    .set({ parent_session_id: parentSessionId })
    .where(orm.eq(schema.thread_sessions.thread_id, threadId))
}

/**
 * Reverse lookup of the Discord thread that currently owns an agent session.
 *
 * `thread_sessions.session_id` is NOT unique: /resume binds an existing session
 * to a brand new thread without clearing the old row. An unordered findFirst
 * therefore returns an arbitrary (often dead) thread, which made plugin tools
 * post into the wrong conversation. Order by the most recent binding instead,
 * falling back to created_at for rows written before updated_at existed.
 */
export async function getThreadIdBySessionId(sessionId: string) {
  const db = await getDb()
  const rows = await db.select({ thread_id: schema.thread_sessions.thread_id })
    .from(schema.thread_sessions)
    .where(orm.eq(schema.thread_sessions.session_id, sessionId))
    .orderBy(
      orm.desc(orm.sql`COALESCE(${schema.thread_sessions.updated_at}, ${schema.thread_sessions.created_at})`),
    )
    .limit(1)
  return rows[0]?.thread_id
}

/** Newest Discord message ID intake recorded for a thread (roadie#505). */
export async function getThreadIngestWatermark(threadId: string): Promise<string | undefined> {
  const db = await getDb()
  return (
    await db.query.thread_ingest_watermarks.findFirst({
      where: { thread_id: threadId },
      columns: { last_message_id: true },
    })
  )?.last_message_id
}

/**
 * Advance a thread's ingest watermark. Never moves it backwards: snowflakes
 * compare numerically, which for digit strings is length first, then text.
 */
export async function advanceThreadIngestWatermark(threadId: string, messageId: string) {
  if (!/^\d{1,25}$/.test(messageId)) return
  const db = await getDb()
  const current = schema.thread_ingest_watermarks.last_message_id
  await db.insert(schema.thread_ingest_watermarks)
    .values({ thread_id: threadId, last_message_id: messageId, updated_at: new Date() })
    .onConflictDoUpdate({
      target: schema.thread_ingest_watermarks.thread_id,
      set: { last_message_id: messageId, updated_at: new Date() },
      setWhere: orm.sql`length(excluded.last_message_id) > length(${current}) OR (length(excluded.last_message_id) = length(${current}) AND excluded.last_message_id > ${current})`,
    })
}

/**
 * Fallback watermark for threads that predate thread_ingest_watermarks: the
 * newest message Roadie itself posted there. Anything a human wrote after it
 * was never answered.
 */
export async function getLatestThreadPartMessageId(threadId: string): Promise<string | undefined> {
  const db = await getDb()
  const rows = await db.select({ message_id: schema.part_messages.message_id })
    .from(schema.part_messages)
    .where(orm.eq(schema.part_messages.thread_id, threadId))
    .orderBy(
      orm.desc(orm.sql`length(${schema.part_messages.message_id})`),
      orm.desc(schema.part_messages.message_id),
    )
    .limit(1)
  return rows[0]?.message_id
}

/** Threads bound to a session (non-empty session_id). */
export async function listThreadIdsWithSessions(): Promise<string[]> {
  const db = await getDb()
  const rows = await db.select({ thread_id: schema.thread_sessions.thread_id })
    .from(schema.thread_sessions)
    .where(orm.ne(schema.thread_sessions.session_id, ''))
  return rows.map((row) => row.thread_id)
}

export type SessionActorVia = 'chat' | 'cli'

export type SessionActor = {
  platform: string
  id: string
  name?: string
  via: SessionActorVia
}

export type SessionTurnAttribution = {
  sessionId: string
  threadId?: string
  channelId?: string
  actor?: SessionActor
  personId?: string
  // Credential pool the speaker bills to (credential pools phase 2a). Only
  // recorded when credential pools are enabled; without the flag it is null.
  credentialPool?: string
}

/**
 * Record who is speaking in the current turn of a session. Called before every
 * prompt/command dispatch. Passing no actor clears the actor columns, so a
 * turn without a human speaker never inherits the previous turn's actor.
 */
export async function setSessionTurnAttribution({
  sessionId,
  threadId,
  channelId,
  actor,
  personId,
  credentialPool,
}: SessionTurnAttribution) {
  const db = await getDb()
  const values = {
    session_id: sessionId,
    thread_id: threadId ?? null,
    channel_id: channelId ?? null,
    actor_platform: actor?.platform ?? null,
    actor_id: actor?.id ?? null,
    actor_name: actor?.name ?? null,
    actor_via: actor?.via ?? null,
    person_id: actor ? (personId ?? null) : null,
    credential_pool: actor ? (credentialPool ?? null) : null,
    updated_at: new Date(),
  }
  await db.insert(schema.session_actors)
    .values(values)
    .onConflictDoUpdate({
      target: schema.session_actors.session_id,
      set: {
        thread_id: values.thread_id,
        channel_id: values.channel_id,
        actor_platform: values.actor_platform,
        actor_id: values.actor_id,
        actor_name: values.actor_name,
        actor_via: values.actor_via,
        person_id: values.person_id,
        credential_pool: values.credential_pool,
        updated_at: values.updated_at,
      },
    })
}

export async function getSessionTurnAttribution(
  sessionId: string,
): Promise<SessionTurnAttribution | undefined> {
  const db = await getDb()
  const [row] = await db.select()
    .from(schema.session_actors)
    .where(orm.eq(schema.session_actors.session_id, sessionId))
    .limit(1)
  if (!row) return undefined
  const actor = row.actor_platform && row.actor_id && row.actor_via
    ? {
        platform: row.actor_platform,
        id: row.actor_id,
        ...(row.actor_name ? { name: row.actor_name } : {}),
        via: row.actor_via,
      }
    : undefined
  return {
    sessionId: row.session_id,
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
    ...(row.channel_id ? { channelId: row.channel_id } : {}),
    ...(actor ? { actor } : {}),
    ...(actor && row.person_id ? { personId: row.person_id } : {}),
    ...(actor && row.credential_pool ? { credentialPool: row.credential_pool } : {}),
  }
}

/**
 * Claim session ownership for credential billing: the first human speaker of
 * a session owns it. Insert-or-ignore, so later speakers (or a rebinding of
 * the same person) never move an existing owner. Called at turn attribution
 * when credential pools are enabled.
 */
export async function recordCredentialOwner({
  sessionId,
  poolId,
  personKey,
}: {
  sessionId: string
  poolId: string
  personKey?: string
}) {
  const db = await getDb()
  await db.insert(schema.credential_owners)
    .values({
      session_id: sessionId,
      pool_id: poolId,
      ...(personKey ? { person_key: personKey } : {}),
    })
    .onConflictDoNothing({ target: schema.credential_owners.session_id })
}

/**
 * The session's credential owner, or undefined when no human speaker has been
 * recorded (scheduled tasks, `roadie send` without --user). Callers default
 * those sessions to the shared pool.
 */
export async function getSessionCredentialOwner(
  sessionId: string,
): Promise<{ poolId: string; personKey?: string } | undefined> {
  const db = await getDb()
  const row = await db.query.credential_owners.findFirst({
    where: { session_id: sessionId },
  })
  if (!row) return undefined
  return {
    poolId: row.pool_id,
    ...(row.person_key ? { personKey: row.person_key } : {}),
  }
}

/**
 * Claim the one-time speaker-billing payer-change notice for a session
 * (credential pools phase 2c). Insert-or-ignore + returning: true when this
 * call inserted the row (the caller posts the notice), false when a notice
 * already exists — exactly-once across turns and restarts.
 */
export async function recordCredentialPayerNotice({
  sessionId,
  previousPoolId,
  poolId,
}: {
  sessionId: string
  previousPoolId?: string
  poolId: string
}): Promise<boolean> {
  const db = await getDb()
  const inserted = await db.insert(schema.credential_payer_notices)
    .values({
      session_id: sessionId,
      ...(previousPoolId ? { previous_pool_id: previousPoolId } : {}),
      pool_id: poolId,
    })
    .onConflictDoNothing({ target: schema.credential_payer_notices.session_id })
    .returning({ sessionId: schema.credential_payer_notices.session_id })
  return inserted.length > 0
}

/**
 * Claim the one-time welcome for a person key. True only for the first caller
 * ever (atomic across concurrent turns and restarts).
 */
export async function claimPersonWelcome(personKey: string): Promise<boolean> {
  const db = await getDb()
  const inserted = await db.insert(schema.person_welcomes)
    .values({ person_key: personKey })
    .onConflictDoNothing({ target: schema.person_welcomes.person_key })
    .returning({ personKey: schema.person_welcomes.person_key })
  return inserted.length > 0
}

/** Undo a claim (e.g. the welcome could not be built), so a later turn retries. */
export async function releasePersonWelcome(personKey: string): Promise<void> {
  const db = await getDb()
  await db.delete(schema.person_welcomes).where(orm.eq(schema.person_welcomes.person_key, personKey))
}

export async function appendSessionEventsSinceLastTimestamp({ sessionId, events }: { sessionId: string; events: Array<typeof schema.session_events.$inferInsert> }) {
  if (events.length === 0) return 0
  const db = await getDb()
  const sortedEvents = [...events].sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp
    return a.event_index - b.event_index
  })
  const latestPersisted = await db.query.session_events.findFirst({
    where: { session_id: sessionId },
    orderBy: { timestamp: 'desc', event_index: 'desc', id: 'desc' },
    columns: { timestamp: true, event_index: true },
  })
  const eventsToInsert = sortedEvents.filter((event) => {
    if (!latestPersisted) return true
    if (event.timestamp > latestPersisted.timestamp) return true
    if (event.timestamp < latestPersisted.timestamp) return false
    return event.event_index > latestPersisted.event_index
  })
  if (eventsToInsert.length === 0) return 0
  await db.insert(schema.session_events).values(eventsToInsert)
  const staleRows = await db.query.session_events.findMany({
    where: { session_id: sessionId },
    orderBy: { timestamp: 'desc', event_index: 'desc', id: 'desc' },
    limit: 1_000_000,
    offset: 1000,
    columns: { id: true },
  })
  if (staleRows.length > 0) {
    await db.delete(schema.session_events).where(orm.inArray(schema.session_events.id, staleRows.map((row) => row.id)))
  }
  return eventsToInsert.length
}

export async function getSessionEventSnapshot({ sessionId }: { sessionId: string }): Promise<SessionEvent[]> {
  const db = await getDb()
  return db.query.session_events.findMany({
    where: { session_id: sessionId },
    orderBy: { timestamp: 'asc', event_index: 'asc', id: 'asc' },
    limit: 1000,
  })
}

export async function getPartMessageIds(threadId: string) {
  const db = await getDb()
  const rows = await db.query.part_messages.findMany({ where: { thread_id: threadId }, columns: { part_id: true } })
  return rows.map((row) => row.part_id)
}

export async function setPartMessage({ partId, messageId, threadId }: { partId: string; messageId: string; threadId: string }) {
  const db = await getDb()
  await db.insert(schema.part_messages)
    .values({ part_id: partId, message_id: messageId, thread_id: threadId })
    .onConflictDoUpdate({ target: schema.part_messages.part_id, set: { message_id: messageId, thread_id: threadId } })
}

export type PromptCardRow = typeof schema.prompt_cards.$inferSelect

export async function insertPromptCard(card: typeof schema.prompt_cards.$inferInsert, { retry }: { retry: boolean }) {
  const db = await getDb()
  const insert = db.insert(schema.prompt_cards).values(card)
  if (!retry) {
    await insert
    return
  }
  // A sleep retry can post a new message (or target a rebound thread). Clear
  // the old binding before posting so gateway intake doesn't reject the new ID.
  await insert.onConflictDoUpdate({
    target: schema.prompt_cards.id,
    set: { thread_id: card.thread_id, message_id: null },
  })
}

export async function getPromptCard(id: string): Promise<PromptCardRow | undefined> {
  const db = await getDb()
  return db.query.prompt_cards.findFirst({ where: { id } })
}

export async function updatePromptCard(id: string, changes: { message_id?: string; expanded?: boolean }) {
  const db = await getDb()
  await db.update(schema.prompt_cards).set(changes).where(orm.eq(schema.prompt_cards.id, id))
}

// Activity cards older than this answer Expand with "no longer available".
const ACTIVITY_CARD_RETENTION_MS = 14 * 24 * 60 * 60 * 1000

export type ActivityCardRow = {
  messageId: string
  threadId: string
  snapshotJson: string
  expanded: boolean
}

/** Store a new activity card and prune cards past retention. */
export async function insertActivityCard({ messageId, threadId, snapshotJson }: { messageId: string; threadId: string; snapshotJson: string }) {
  const db = await getDb()
  await db.insert(schema.activity_cards)
    .values({ message_id: messageId, thread_id: threadId, snapshot_json: snapshotJson })
    .onConflictDoUpdate({ target: schema.activity_cards.message_id, set: { snapshot_json: snapshotJson } })
  await db.delete(schema.activity_cards)
    .where(orm.lt(schema.activity_cards.created_at, new Date(Date.now() - ACTIVITY_CARD_RETENTION_MS)))
}

export async function getActivityCard(messageId: string): Promise<ActivityCardRow | undefined> {
  const db = await getDb()
  const row = await db.query.activity_cards.findFirst({ where: { message_id: messageId } })
  if (!row) return undefined
  if (row.created_at && row.created_at.getTime() < Date.now() - ACTIVITY_CARD_RETENTION_MS) return undefined
  return { messageId: row.message_id, threadId: row.thread_id, snapshotJson: row.snapshot_json, expanded: row.expanded }
}

/** Update a card's snapshot and/or expanded flag; returns the stored row. */
export async function updateActivityCard(
  messageId: string,
  update: { snapshotJson?: string; expanded?: boolean },
): Promise<ActivityCardRow | undefined> {
  const db = await getDb()
  const set = {
    ...(update.snapshotJson !== undefined && { snapshot_json: update.snapshotJson }),
    ...(update.expanded !== undefined && { expanded: update.expanded }),
  }
  if (Object.keys(set).length > 0) {
    await db.update(schema.activity_cards).set(set).where(orm.eq(schema.activity_cards.message_id, messageId))
  }
  return getActivityCard(messageId)
}

export async function setPartMessagesBatch(partMappings: Array<{ partId: string; messageId: string; threadId: string }>) {
  if (partMappings.length === 0) return
  const db = await getDb()
  for (const { partId, messageId, threadId } of partMappings) {
    await db.insert(schema.part_messages)
      .values({ part_id: partId, message_id: messageId, thread_id: threadId })
      .onConflictDoUpdate({ target: schema.part_messages.part_id, set: { message_id: messageId, thread_id: threadId } })
  }
}

function splitServiceAuthToken({ token }: { token: string }): { clientId: string; clientSecret: string } | null {
  const separatorIndex = token.indexOf(':')
  if (separatorIndex <= 0 || separatorIndex >= token.length - 1) return null
  return { clientId: token.slice(0, separatorIndex), clientSecret: token.slice(separatorIndex + 1) }
}

function createServiceCredentials() {
  return { clientId: crypto.randomUUID(), clientSecret: crypto.randomBytes(32).toString('hex') }
}

// Derive the Discord Application ID from a bot token.
// Discord bot tokens have the format: base64(userId).timestamp.hmac
// The first segment is the bot's user ID (= Application ID) base64-encoded.
// Anything else returns undefined.
export function appIdFromToken(token: string): string | undefined {
  const segment = token.split('.')[0]
  if (!segment) {
    return undefined
  }
  try {
    const decoded = Buffer.from(segment, 'base64').toString('utf8')
    if (/^\d{17,20}$/.test(decoded)) {
      return decoded
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * The saved bot, with its token. An app registered from ROADIE_BOT_TOKEN has
 * no token on disk: its token comes from the environment, and without it the
 * bot is reported as not configured.
 */
export async function getBotToken(): Promise<{
  appId: string
  token: string
  gatewayToken: string
} | undefined> {
  const db = await getDb()
  const [row] = await db.query.bot_tokens.findMany({ orderBy: { last_used_at: 'desc', created_at: 'desc' }, limit: 1 })
  if (!row) return undefined
  const token = row.token || environmentBotToken(row.app_id)
  if (!token) return undefined
  const gatewayToken = await ensureServiceAuthToken({ appId: row.app_id })
  store.setState({ gatewayToken })
  return { appId: row.app_id, token, gatewayToken }
}

function environmentBotToken(appId: string): string | undefined {
  const token = readRoadieSecret('ROADIE_BOT_TOKEN')
  return token && appIdFromToken(token) === appId ? token : undefined
}

export async function ensureServiceAuthToken({ appId, preferredGatewayToken }: { appId: string; preferredGatewayToken?: string }) {
  const db = await getDb()
  const row = await db.query.bot_tokens.findFirst({ where: { app_id: appId } })
  if (!row) throw new Error(`Bot token row not found for app_id ${appId}`)
  const preferred = preferredGatewayToken ? splitServiceAuthToken({ token: preferredGatewayToken }) : null
  const existing = row.client_id && row.client_secret ? { clientId: row.client_id, clientSecret: row.client_secret } : null
  const fromStoredToken = row.token ? splitServiceAuthToken({ token: row.token }) : null
  const resolved = preferred || existing || fromStoredToken || createServiceCredentials()
  if (row.client_id !== resolved.clientId || row.client_secret !== resolved.clientSecret) {
    await db.update(schema.bot_tokens)
      .set({ client_id: resolved.clientId, client_secret: resolved.clientSecret })
      .where(orm.eq(schema.bot_tokens.app_id, appId))
  }
  return `${resolved.clientId}:${resolved.clientSecret}`
}

export async function setBotToken(appId: string, token: string) {
  const db = await getDb()
  const generated = createServiceCredentials()
  await db.insert(schema.bot_tokens)
    .values({ app_id: appId, token, client_id: generated.clientId, client_secret: generated.clientSecret })
    .onConflictDoUpdate({ target: schema.bot_tokens.app_id, set: { token } })
  await ensureServiceAuthToken({ appId })
}

/**
 * Register a bot whose token is supplied through ROADIE_BOT_TOKEN. The row
 * keeps the app's identity and service credentials; the token stays in memory
 * and any copy saved earlier for the app is cleared.
 */
export async function registerEnvironmentBot(appId: string) {
  const db = await getDb()
  const saved = await db.query.bot_tokens.findFirst({ where: { app_id: appId }, columns: { token: true } })
  await setBotToken(appId, '')
  if (saved?.token) {
    // The old page still holds the token in the WAL until a checkpoint.
    await db.run(orm.sql`PRAGMA wal_checkpoint(TRUNCATE)`).catch(() => undefined)
  }
}

export async function setChannelDirectory({ channelId, directory, channelType, guildId, skipIfExists = false }: { channelId: string; directory: string; channelType: DatabaseChannelType; guildId?: string; skipIfExists?: boolean }) {
  const db = await getDb()
  if (skipIfExists) {
    await db.insert(schema.channel_directories)
      .values({ channel_id: channelId, directory, channel_type: channelType, guild_id: guildId })
      .onConflictDoNothing({ target: schema.channel_directories.channel_id })
    return
  }
  await db.insert(schema.channel_directories)
    .values({ channel_id: channelId, directory, channel_type: channelType, guild_id: guildId })
    .onConflictDoUpdate({ target: schema.channel_directories.channel_id, set: { directory, channel_type: channelType, guild_id: guildId } })
}

export async function findChannelsByDirectory({ directory, channelType }: { directory?: string; channelType?: DatabaseChannelType }): Promise<Array<{ channel_id: string; directory: string; channel_type: string; guild_id: string | null }>> {
  const db = await getDb()
  const where = directory && channelType
    ? { directory, channel_type: channelType }
    : directory
      ? { directory }
      : channelType
        ? { channel_type: channelType }
        : undefined
  return db.query.channel_directories.findMany({ where, columns: { channel_id: true, directory: true, channel_type: true, guild_id: true } })
}

function canonicalizeDirectory(directory: string) {
  const resolved = path.resolve(directory)
  const real = errore.try(
    { try: () => fs.realpathSync(resolved), catch: (e) => new Error('realpath failed', { cause: e }) },
  )
  if (real instanceof Error) return resolved
  return real
}

export async function findRegisteredTextChannelForDirectory(directory: string) {
  const wanted = canonicalizeDirectory(directory)
  const channels = await findChannelsByDirectory({ channelType: 'text' })
  return channels.find((ch) => canonicalizeDirectory(ch.directory) === wanted) ?? null
}

export function formatProjectAlreadyRegisteredError({
  channelId,
  directory,
}: {
  channelId: string
  directory: string
}) {
  return [
    `Channel already exists for this directory: ${directory}`,
    `Channel ID: ${channelId}`,
    `Remove the mapping first: roadie project remove ${channelId}`,
  ].join('\n')
}

export async function getAllTextChannelDirectories() {
  const db = await getDb()
  const rows = await db.query.channel_directories.findMany({ where: { channel_type: 'text' }, columns: { directory: true } })
  return [...new Set(rows.map((row) => row.directory))]
}

export async function listTrackedTextChannels(): Promise<Array<{ channel_id: string; directory: string; created_at: Date | null }>> {
  const db = await getDb()
  return db.query.channel_directories.findMany({
    where: { channel_type: 'text' },
    orderBy: { created_at: 'asc', channel_id: 'asc' },
    columns: { channel_id: true, directory: true, created_at: true },
  })
}

export type GuildCategoryRow = {
  guild_id: string
  category_id: string | null
  audio_category_id: string | null
}

export async function getGuildCategories(guildId: string): Promise<GuildCategoryRow | null> {
  const db = await getDb()
  const row = await db.query.guild_categories.findFirst({ where: { guild_id: guildId } })
  if (!row) return null
  return {
    guild_id: row.guild_id,
    category_id: row.category_id,
    audio_category_id: row.audio_category_id,
  }
}

export async function listGuildCategoryIds(): Promise<string[]> {
  const db = await getDb()
  const rows = await db.query.guild_categories.findMany({
    columns: { category_id: true, audio_category_id: true },
  })
  const ids = new Set<string>()
  for (const row of rows) {
    if (row.category_id) ids.add(row.category_id)
    if (row.audio_category_id) ids.add(row.audio_category_id)
  }
  return [...ids]
}

export async function setGuildCategoryId({
  guildId,
  kind,
  categoryId,
}: {
  guildId: string
  kind: 'text' | 'audio'
  categoryId: string
}) {
  const db = await getDb()
  const values = kind === 'audio'
    ? { guild_id: guildId, audio_category_id: categoryId }
    : { guild_id: guildId, category_id: categoryId }
  const set = kind === 'audio'
    ? { audio_category_id: categoryId }
    : { category_id: categoryId }
  await db.insert(schema.guild_categories)
    .values(values)
    .onConflictDoUpdate({
      target: schema.guild_categories.guild_id,
      set,
    })
}

export async function deleteChannelDirectoriesByDirectory(directory: string) {
  const db = await getDb()
  await db.delete(schema.channel_directories).where(orm.eq(schema.channel_directories.directory, directory))
}

export async function deleteChannelDirectoryById(
  channelId: string,
  { preserveMapping = false }: { preserveMapping?: boolean } = {},
) {
  const db = await getDb()
  await db.batch([
    db.update(schema.scheduled_tasks)
      .set({
        status: 'cancelled',
        running_started_at: null,
        last_error: 'Discord channel was deleted',
      })
      .where(orm.and(
        orm.eq(schema.scheduled_tasks.channel_id, channelId),
        orm.inArray(schema.scheduled_tasks.status, ['planned', 'running']),
      )),
    db.delete(schema.channel_models).where(orm.eq(schema.channel_models.channel_id, channelId)),
    db.delete(schema.channel_agents).where(orm.eq(schema.channel_agents.channel_id, channelId)),
    db.delete(schema.channel_verbosity).where(orm.eq(schema.channel_verbosity.channel_id, channelId)),
  ] as const)
  if (preserveMapping) {
    return Boolean(await db.query.channel_directories.findFirst({
      where: { channel_id: channelId },
      columns: { channel_id: true },
    }))
  }
  const rows = await db.delete(schema.channel_directories)
    .where(orm.eq(schema.channel_directories.channel_id, channelId))
    .returning({ channel_id: schema.channel_directories.channel_id })
  return rows.length > 0
}

/** Removes the database rows a fork wrote for its thread before setup failed. */
export async function cleanupForkSessionState({ threadId, sessionId }: { threadId: string; sessionId?: string }) {
  const db = await getDb()
  await db.delete(schema.thread_workspaces).where(orm.eq(schema.thread_workspaces.thread_id, threadId))
  await db.delete(schema.thread_sessions).where(orm.eq(schema.thread_sessions.thread_id, threadId))
  if (sessionId) {
    await db.delete(schema.session_fork_origins).where(orm.eq(schema.session_fork_origins.session_id, sessionId))
  }
}

export async function cleanupDeletedThread(threadId: string) {
  const db = await getDb()
  const binding = await db.query.thread_sessions.findFirst({
    where: { thread_id: threadId },
    columns: { session_id: true },
  })
  const currentThreadId = binding
    ? await getThreadIdBySessionId(binding.session_id)
    : undefined
  const currentSessionId = currentThreadId === threadId
    ? binding?.session_id
    : undefined
  await db.batch([
    db.delete(schema.pending_action_buttons)
      .where(orm.eq(schema.pending_action_buttons.thread_id, threadId)),
    db.delete(schema.prompt_cards)
      .where(orm.eq(schema.prompt_cards.thread_id, threadId)),
    db.delete(schema.thread_queue_items)
      .where(orm.eq(schema.thread_queue_items.thread_id, threadId)),
    db.delete(schema.thread_ingest_watermarks)
      .where(orm.eq(schema.thread_ingest_watermarks.thread_id, threadId)),
    db.update(schema.session_sleeps)
      .set({ status: 'cancelled' })
      .where(orm.and(
        orm.eq(schema.session_sleeps.status, 'planned'),
        orm.eq(schema.session_sleeps.session_id, currentSessionId ?? ''),
      )),
    db.update(schema.scheduled_tasks)
      .set({
        status: 'cancelled',
        running_started_at: null,
        last_error: 'Discord thread was deleted',
      })
      .where(orm.and(
        orm.eq(schema.scheduled_tasks.thread_id, threadId),
        orm.inArray(schema.scheduled_tasks.status, ['planned', 'running']),
      )),
    db.update(schema.ipc_requests)
      .set({
        status: 'cancelled',
        response: JSON.stringify({ error: 'Discord thread was deleted' }),
      })
      .where(orm.and(
        orm.eq(schema.ipc_requests.thread_id, threadId),
        orm.inArray(schema.ipc_requests.status, ['pending', 'processing']),
      )),
  ] as const)
}

export async function isCurrentThreadSessionBinding(threadId: string) {
  const db = await getDb()
  const binding = await db.query.thread_sessions.findFirst({
    where: { thread_id: threadId },
    columns: { session_id: true },
  })
  if (!binding) return false
  return await getThreadIdBySessionId(binding.session_id) === threadId
}

export async function clearGuildCategoryByChannelId(channelId: string) {
  const db = await getDb()
  await db.batch([
    db.update(schema.guild_categories)
      .set({ category_id: null })
      .where(orm.eq(schema.guild_categories.category_id, channelId)),
    db.update(schema.guild_categories)
      .set({ audio_category_id: null })
      .where(orm.eq(schema.guild_categories.audio_category_id, channelId)),
  ] as const)
}

export async function getVoiceChannelDirectory(channelId: string) {
  const db = await getDb()
  return (await db.query.channel_directories.findFirst({ where: { channel_id: channelId, channel_type: 'voice' } }))?.directory
}

export async function findTextChannelByVoiceChannel(voiceChannelId: string) {
  const db = await getDb()
  const voiceChannel = await db.query.channel_directories.findFirst({ where: { channel_id: voiceChannelId, channel_type: 'voice' } })
  if (!voiceChannel) return undefined
  return (await db.query.channel_directories.findFirst({ where: { directory: voiceChannel.directory, channel_type: 'text' } }))?.channel_id
}

export async function createIpcRequest({ type, sessionId, threadId, payload }: { type: IpcRequestType; sessionId: string; threadId: string; payload: string }) {
  const db = await getDb()
  const [row] = await db.insert(schema.ipc_requests).values({ type, session_id: sessionId, thread_id: threadId, payload }).returning()
  if (!row) throw new Error('Failed to create IPC request')
  return row
}

export async function claimPendingIpcRequests() {
  const db = await getDb()
  const pending = await db.query.ipc_requests.findMany({ where: { status: 'pending' }, orderBy: { created_at: 'asc' } })
  const claimed: typeof pending = []
  for (const req of pending) {
    const rows = await db.update(schema.ipc_requests)
      .set({ status: 'processing' })
      .where(orm.and(orm.eq(schema.ipc_requests.id, req.id), orm.eq(schema.ipc_requests.status, 'pending')))
      .returning()
    if (rows.length > 0) claimed.push(req)
  }
  return claimed
}

export async function completeIpcRequest({ id, response }: { id: string; response: string }) {
  const db = await getDb()
  const [row] = await db.update(schema.ipc_requests)
    .set({ response, status: 'completed' })
    .where(orm.and(
      orm.eq(schema.ipc_requests.id, id),
      orm.inArray(schema.ipc_requests.status, ['pending', 'processing']),
    ))
    .returning()
  return row
}

export async function getIpcRequestById({ id }: { id: string }) {
  const db = await getDb()
  return await db.query.ipc_requests.findFirst({ where: { id } }) ?? null
}

export async function cancelStaleProcessingRequests({ ttlMs }: { ttlMs: number }) {
  const db = await getDb()
  const cutoff = new Date(Date.now() - ttlMs)
  const rows = await db.update(schema.ipc_requests)
    .set({ status: 'cancelled', response: JSON.stringify({ error: 'Request timed out' }) })
    .where(orm.and(orm.eq(schema.ipc_requests.status, 'processing'), orm.lt(schema.ipc_requests.updated_at, cutoff)))
    .returning({ id: schema.ipc_requests.id })
  return { count: rows.length }
}

export async function cancelAllPendingIpcRequests() {
  const db = await getDb()
  await db.update(schema.ipc_requests)
    .set({ status: 'cancelled', response: JSON.stringify({ error: 'Bot shutting down' }) })
    .where(orm.inArray(schema.ipc_requests.status, ['pending', 'processing']))
}
