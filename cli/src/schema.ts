// Drizzle schema for Roadie's local SQLite database.
// Defines the tables created by src/schema.sql during local database startup.

import { defineRelations } from 'drizzle-orm'
import * as orm from 'drizzle-orm'
import * as sqliteCore from 'drizzle-orm/sqlite-core'
import crypto from 'node:crypto'
import type { ThreadStartMarker } from './system-message.js'

const datetime = sqliteCore.customType<{
  data: Date
  driverData: string
}>({
  dataType() {
    return 'datetime'
  },
  toDriver(value) {
    return value.toISOString()
  },
  fromDriver(value) {
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)) {
      return new Date(`${value.replace(' ', 'T')}Z`)
    }
    return new Date(value)
  },
})

export const thread_sessions = sqliteCore.sqliteTable('thread_sessions', {
  thread_id: sqliteCore.text('thread_id').primaryKey().notNull(),
  session_id: sqliteCore.text('session_id').notNull(),
  last_synced_name: sqliteCore.text('last_synced_name'),
  // Parent agent session that spawned this thread via roadie send --parent-session.
  // Survives bot restarts so child multi-turn system prompts keep the parent ID.
  parent_session_id: sqliteCore.text('parent_session_id'),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
  // Bumped on every (re)binding of a session to this thread. /resume can map one
  // session to several threads, so session_id -> thread_id needs a tiebreaker.
  // Without it the reverse lookup is arbitrary and tools can target a dead thread.
  updated_at: datetime('updated_at').default(orm.sql`CURRENT_TIMESTAMP`).$onUpdate(() => new Date()),
})

// Newest Discord message ID Roadie's intake saw in each session thread.
// Startup/reconnect backfill fetches history after it so messages posted while
// Roadie was down are delivered instead of lost (roadie#505). Kept out of
// thread_sessions so rebinding a session never resets it.
export const thread_ingest_watermarks = sqliteCore.sqliteTable('thread_ingest_watermarks', {
  thread_id: sqliteCore.text('thread_id').primaryKey().notNull(),
  last_message_id: sqliteCore.text('last_message_id').notNull(),
  updated_at: datetime('updated_at').default(orm.sql`CURRENT_TIMESTAMP`).$onUpdate(() => new Date()),
})

// Only newly created forks awaiting their first task prompt. Separate from
// session history; this marker survives runtime reconstruction and restart.
export const pending_session_titles = sqliteCore.sqliteTable('pending_session_titles', {
  session_id: sqliteCore.text('session_id').primaryKey().notNull(),
  inherited_title: sqliteCore.text('inherited_title').notNull(),
  // Claimed by the first actual task; retries keep this input across restarts.
  task_prompt: sqliteCore.text('task_prompt'),
})

// Where a forked session came from. The fork's system prompt may be the
// source's pinned prompt, so this is the only durable record of the origin.
export const session_fork_origins = sqliteCore.sqliteTable('session_fork_origins', {
  session_id: sqliteCore.text('session_id').primaryKey().notNull(),
  source_session_id: sqliteCore.text('source_session_id').notNull(),
  source_thread_id: sqliteCore.text('source_thread_id').notNull(),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
})

// Chat admission is conversation attribution, never an execution principal or
// permission grant. Platform + space scope prevents cross-workspace reuse.
export const conversation_admissions = sqliteCore.sqliteTable('conversation_admissions', {
  platform: sqliteCore.text('platform').notNull(),
  space_id: sqliteCore.text('space_id').notNull(),
  thread_id: sqliteCore.text('thread_id').notNull().references(() => thread_sessions.thread_id, { onDelete: 'cascade' }),
  starter_actor_id: sqliteCore.text('starter_actor_id'),
  paused_at: datetime('paused_at'),
}, (table) => [sqliteCore.primaryKey({ columns: [table.platform, table.space_id, table.thread_id] })])

export const conversation_participants = sqliteCore.sqliteTable('conversation_participants', {
  platform: sqliteCore.text('platform').notNull(),
  space_id: sqliteCore.text('space_id').notNull(),
  thread_id: sqliteCore.text('thread_id').notNull().references(() => thread_sessions.thread_id, { onDelete: 'cascade' }),
  actor_id: sqliteCore.text('actor_id').notNull(),
}, (table) => [sqliteCore.primaryKey({ columns: [table.platform, table.space_id, table.thread_id, table.actor_id] })])

// Human speech is separate from admission: context-only messages also count.
export const conversation_human_speakers = sqliteCore.sqliteTable('conversation_human_speakers', {
  platform: sqliteCore.text('platform').notNull(),
  space_id: sqliteCore.text('space_id').notNull(),
  thread_id: sqliteCore.text('thread_id').notNull().references(() => thread_sessions.thread_id, { onDelete: 'cascade' }),
  actor_id: sqliteCore.text('actor_id').notNull(),
}, (table) => [sqliteCore.primaryKey({ columns: [table.platform, table.space_id, table.thread_id, table.actor_id] })])

// Signed chat ingress is acknowledged only after it is durably inserted.
// Keep handled IDs to deduplicate platform and host redelivery across restarts.
export const chat_ingress_events = sqliteCore.sqliteTable('chat_ingress_events', {
  id: sqliteCore.integer('id').primaryKey({ autoIncrement: true }),
  event_id: sqliteCore.text('event_id').notNull().unique(),
  platform: sqliteCore.text('platform').notNull(),
  payload_json: sqliteCore.text('payload_json').notNull(),
  received_at: datetime('received_at').notNull().default(orm.sql`CURRENT_TIMESTAMP`),
  handled_at: datetime('handled_at'),
})

// Interaction payloads contain opaque IDs and choices, never bot credentials.
export const chat_interactions = sqliteCore.sqliteTable('chat_interactions', {
  id: sqliteCore.text('id').primaryKey(),
  thread_id: sqliteCore.text('thread_id').notNull(),
  kind: sqliteCore.text('kind').notNull(),
  payload_json: sqliteCore.text('payload_json').notNull(),
  message_id: sqliteCore.text('message_id').notNull(),
  created_at: datetime('created_at').notNull().default(orm.sql`CURRENT_TIMESTAMP`),
})

export const thread_queue_items = sqliteCore.sqliteTable('thread_queue_items', {
  id: sqliteCore.integer('id', { mode: 'number' }).primaryKey({ autoIncrement: true }).notNull(),
  queue_id: sqliteCore.text('queue_id').notNull().unique(),
  thread_id: sqliteCore.text('thread_id').notNull(),
  payload_json: sqliteCore.text('payload_json').notNull(),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
}, (table) => [
  sqliteCore.index('thread_queue_items_thread_id_id_idx').on(table.thread_id, table.id),
])

export const session_events = sqliteCore.sqliteTable('session_events', {
  id: sqliteCore.integer('id', { mode: 'number' }).primaryKey({ autoIncrement: true }).notNull(),
  session_id: sqliteCore.text('session_id').notNull(),
  thread_id: sqliteCore.text('thread_id').notNull().references(() => thread_sessions.thread_id, { onDelete: 'cascade', onUpdate: 'cascade' }),
  timestamp: sqliteCore.integer('timestamp', { mode: 'number' }).notNull(),
  event_index: sqliteCore.integer('event_index', { mode: 'number' }).notNull(),
  event_json: sqliteCore.text('event_json').notNull(),
}, (table) => [
  sqliteCore.index('session_events_session_id_timestamp_event_index_id_idx').on(table.session_id, table.timestamp, table.event_index, table.id),
  sqliteCore.index('session_events_thread_id_timestamp_event_index_id_idx').on(table.thread_id, table.timestamp, table.event_index, table.id),
])

export const part_messages = sqliteCore.sqliteTable('part_messages', {
  part_id: sqliteCore.text('part_id').primaryKey().notNull(),
  message_id: sqliteCore.text('message_id').notNull(),
  thread_id: sqliteCore.text('thread_id').notNull().references(() => thread_sessions.thread_id, { onDelete: 'cascade', onUpdate: 'cascade' }),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
})

// Activity cards (`collapsed` verbosity): one Components V2 message per run of
// tool/thinking parts. The snapshot outlives the run so Expand/Collapse can
// re-render the card later; keyed by the card's message id.
export const activity_cards = sqliteCore.sqliteTable('activity_cards', {
  message_id: sqliteCore.text('message_id').primaryKey().notNull(),
  thread_id: sqliteCore.text('thread_id').notNull(),
  snapshot_json: sqliteCore.text('snapshot_json').notNull(),
  expanded: sqliteCore.integer('expanded', { mode: 'boolean' }).notNull().default(false),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
  updated_at: datetime('updated_at').default(orm.sql`CURRENT_TIMESTAMP`).$onUpdate(() => new Date()),
}, (table) => [
  sqliteCore.index('activity_cards_created_at_idx').on(table.created_at),
])

// The gateway can see a prompt card before the Discord POST returns its message ID.
export const prompt_cards = sqliteCore.sqliteTable('prompt_cards', {
  id: sqliteCore.text('id').primaryKey().notNull(),
  thread_id: sqliteCore.text('thread_id').notNull(),
  message_id: sqliteCore.text('message_id'),
  marker: sqliteCore.text('marker', { mode: 'json' }).$type<ThreadStartMarker>().notNull(),
  prompt: sqliteCore.text('prompt').notNull(),
  summary: sqliteCore.text('summary').notNull(),
  expanded: sqliteCore.integer('expanded', { mode: 'boolean' }).notNull().default(false),
})

export const bot_tokens = sqliteCore.sqliteTable('bot_tokens', {
  app_id: sqliteCore.text('app_id').primaryKey().notNull(),
  token: sqliteCore.text('token').notNull(),
  client_id: sqliteCore.text('client_id'),
  client_secret: sqliteCore.text('client_secret'),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
  last_used_at: datetime('last_used_at'),
})

export const channel_directories = sqliteCore.sqliteTable('channel_directories', {
  channel_id: sqliteCore.text('channel_id').primaryKey().notNull(),
  directory: sqliteCore.text('directory').notNull(),
  channel_type: sqliteCore.text('channel_type', { enum: ['text', 'voice'] }).notNull(),
  // Guild that owns this channel. Used to scope the default-channel tombstone
  // check so multi-guild setups don't cross-block each other.
  guild_id: sqliteCore.text('guild_id'),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
})

// One Discord category pair per guild for this machine. Look up by snowflake
// id, never by name, so a rename still routes new channels here.
export const guild_categories = sqliteCore.sqliteTable('guild_categories', {
  guild_id: sqliteCore.text('guild_id').primaryKey().notNull(),
  category_id: sqliteCore.text('category_id'),
  audio_category_id: sqliteCore.text('audio_category_id'),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
})

export const bot_api_keys = sqliteCore.sqliteTable('bot_api_keys', {
  app_id: sqliteCore.text('app_id').primaryKey().notNull().references(() => bot_tokens.app_id, { onUpdate: 'cascade' }),
  gemini_api_key: sqliteCore.text('gemini_api_key'),
  openai_api_key: sqliteCore.text('openai_api_key'),
  xai_api_key: sqliteCore.text('xai_api_key'),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
})

export const thread_workspaces = sqliteCore.sqliteTable('thread_workspaces', {
  thread_id: sqliteCore.text('thread_id').primaryKey().notNull().references(() => thread_sessions.thread_id, { onUpdate: 'cascade' }),
  workspace_id: sqliteCore.text('workspace_id'),
  workspace_type: sqliteCore.text('workspace_type').notNull(),
  status: sqliteCore.text('status', { enum: ['pending', 'ready', 'error'] }).notNull().default('pending'),
  error_message: sqliteCore.text('error_message'),
  project_directory: sqliteCore.text('project_directory').notNull(),
  workspace_directory: sqliteCore.text('workspace_directory'),
  workspace_name: sqliteCore.text('workspace_name').notNull(),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
})

export const channel_models = sqliteCore.sqliteTable('channel_models', {
  channel_id: sqliteCore.text('channel_id').primaryKey().notNull().references(() => channel_directories.channel_id, { onUpdate: 'cascade' }),
  model_id: sqliteCore.text('model_id').notNull(),
  variant: sqliteCore.text('variant'),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
  updated_at: datetime('updated_at').default(orm.sql`CURRENT_TIMESTAMP`).$onUpdate(() => new Date()),
})

export const session_models = sqliteCore.sqliteTable('session_models', {
  session_id: sqliteCore.text('session_id').primaryKey().notNull(),
  model_id: sqliteCore.text('model_id').notNull(),
  variant: sqliteCore.text('variant'),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
})

// Current-turn actor per agent session. Written by the bot before every
// prompt/command dispatch and read by the Pi backend's shell environment builder so
// tool processes see who is speaking right now. One row per session, replaced
// each turn; a turn without a human speaker clears the actor columns so a
// previous speaker is never reported as stale. Attribution only, not authority.
export const session_actors = sqliteCore.sqliteTable('session_actors', {
  session_id: sqliteCore.text('session_id').primaryKey().notNull(),
  thread_id: sqliteCore.text('thread_id'),
  channel_id: sqliteCore.text('channel_id'),
  actor_platform: sqliteCore.text('actor_platform'),
  actor_id: sqliteCore.text('actor_id'),
  actor_name: sqliteCore.text('actor_name'),
  // How the actor was established: 'chat' = the platform authenticated the
  // message author; 'cli' = asserted by a local `roadie send --user` caller.
  actor_via: sqliteCore.text('actor_via', { enum: ['chat', 'cli'] }),
  // Opaque host person id from the person filter, when one is configured.
  person_id: sqliteCore.text('person_id'),
  // Credential pool the current speaker bills to (credential pools phase 2a).
  // Recorded only when credential pools are enabled; without the flag the
  // column stays null and routing is unchanged.
  credential_pool: sqliteCore.text('credential_pool'),
  updated_at: datetime('updated_at').default(orm.sql`CURRENT_TIMESTAMP`).$onUpdate(() => new Date()),
})

// Session credential ownership (credential pools phase 2a): the first human
// speaker of a session owns it. Written insert-or-ignore at turn attribution,
// so later speakers, forks and rebinding never move an existing owner; a
// session with no row (scheduled tasks, `roadie send` without --user) bills
// to the shared pool.
export const credential_owners = sqliteCore.sqliteTable('credential_owners', {
  session_id: sqliteCore.text('session_id').primaryKey().notNull(),
  pool_id: sqliteCore.text('pool_id').notNull(),
  // Person key that resolved to the pool: person filter personId, else
  // `<platform>:<actorId>`. Null only for a shared default row.
  person_key: sqliteCore.text('person_key'),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
})

// One-time speaker-billing payer-change notice (credential pools phase 2c).
// In `speaker` billing a thread's payer can change between turns, and the new
// payer's provider then receives the whole earlier conversation. When the
// payer first changes, the thread gets exactly one notice saying so. The row
// is written insert-or-ignore when the notice posts, so it posts once per
// session — across restarts too.
// People who have been sent the first-contact welcome (issue #272), keyed by
// person key (identity person_id, else <platform>:<actorId>). One row each, so
// the welcome is sent once per person across restarts.
export const person_welcomes = sqliteCore.sqliteTable('person_welcomes', {
  person_key: sqliteCore.text('person_key').primaryKey().notNull(),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
})

export const credential_payer_notices = sqliteCore.sqliteTable('credential_payer_notices', {
  session_id: sqliteCore.text('session_id').primaryKey().notNull(),
  // Pool billed before the change.
  previous_pool_id: sqliteCore.text('previous_pool_id'),
  // Pool billed after the change (the new payer).
  pool_id: sqliteCore.text('pool_id').notNull(),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
})

export const channel_agents = sqliteCore.sqliteTable('channel_agents', {
  channel_id: sqliteCore.text('channel_id').primaryKey().notNull().references(() => channel_directories.channel_id, { onUpdate: 'cascade' }),
  agent_name: sqliteCore.text('agent_name').notNull(),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
  updated_at: datetime('updated_at').default(orm.sql`CURRENT_TIMESTAMP`).$onUpdate(() => new Date()),
})

export const session_agents = sqliteCore.sqliteTable('session_agents', {
  session_id: sqliteCore.text('session_id').primaryKey().notNull(),
  agent_name: sqliteCore.text('agent_name').notNull(),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
})

/** Every channel verbosity level, in the order `/verbosity` and docs list them. */
export const VERBOSITY_LEVELS = ['tools_and_text', 'collapsed', 'text_and_essential_tools', 'text_only'] as const

export const channel_verbosity = sqliteCore.sqliteTable('channel_verbosity', {
  channel_id: sqliteCore.text('channel_id').primaryKey().notNull().references(() => channel_directories.channel_id, { onUpdate: 'cascade' }),
  verbosity: sqliteCore.text('verbosity', { enum: VERBOSITY_LEVELS }).notNull().default('tools_and_text'),
  updated_at: datetime('updated_at').default(orm.sql`CURRENT_TIMESTAMP`).$onUpdate(() => new Date()),
})

/** The install-wide default verbosity set with `/verbosity` (one row, id 1). */
export const global_verbosity = sqliteCore.sqliteTable('global_verbosity', {
  id: sqliteCore.integer('id', { mode: 'number' }).primaryKey().notNull(),
  verbosity: sqliteCore.text('verbosity', { enum: VERBOSITY_LEVELS }).notNull(),
  updated_at: datetime('updated_at').default(orm.sql`CURRENT_TIMESTAMP`).$onUpdate(() => new Date()),
})

export const global_models = sqliteCore.sqliteTable('global_models', {
  app_id: sqliteCore.text('app_id').primaryKey().notNull().references(() => bot_tokens.app_id, { onUpdate: 'cascade' }),
  model_id: sqliteCore.text('model_id').notNull(),
  variant: sqliteCore.text('variant'),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
  updated_at: datetime('updated_at').default(orm.sql`CURRENT_TIMESTAMP`).$onUpdate(() => new Date()),
})

export const scheduled_tasks = sqliteCore.sqliteTable('scheduled_tasks', {
  id: sqliteCore.integer('id', { mode: 'number' }).primaryKey({ autoIncrement: true }).notNull(),
  status: sqliteCore.text('status', { enum: ['planned', 'running', 'completed', 'cancelled', 'failed'] }).notNull().default('planned'),
  schedule_kind: sqliteCore.text('schedule_kind', { enum: ['at', 'cron'] }).notNull(),
  run_at: datetime('run_at'),
  cron_expr: sqliteCore.text('cron_expr'),
  timezone: sqliteCore.text('timezone'),
  next_run_at: datetime('next_run_at').notNull(),
  running_started_at: datetime('running_started_at'),
  last_run_at: datetime('last_run_at'),
  last_error: sqliteCore.text('last_error'),
  attempts: sqliteCore.integer('attempts', { mode: 'number' }).notNull().default(0),
  payload_json: sqliteCore.text('payload_json').notNull(),
  prompt_preview: sqliteCore.text('prompt_preview').notNull(),
  channel_id: sqliteCore.text('channel_id').references(() => channel_directories.channel_id, { onDelete: 'set null', onUpdate: 'cascade' }),
  thread_id: sqliteCore.text('thread_id').references(() => thread_sessions.thread_id, { onDelete: 'set null', onUpdate: 'cascade' }),
  session_id: sqliteCore.text('session_id'),
  project_directory: sqliteCore.text('project_directory'),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
  updated_at: datetime('updated_at').default(orm.sql`CURRENT_TIMESTAMP`).$onUpdate(() => new Date()),
}, (table) => [
  sqliteCore.index('scheduled_tasks_status_next_run_at_idx').on(table.status, table.next_run_at),
  sqliteCore.index('scheduled_tasks_channel_id_status_idx').on(table.channel_id, table.status),
  sqliteCore.index('scheduled_tasks_thread_id_status_idx').on(table.thread_id, table.status),
])

export const scheduled_task_runs = sqliteCore.sqliteTable('scheduled_task_runs', {
  id: sqliteCore.integer('id', { mode: 'number' }).primaryKey({ autoIncrement: true }).notNull(),
  scheduled_task_id: sqliteCore.integer('scheduled_task_id', { mode: 'number' }).notNull().references(() => scheduled_tasks.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
  status: sqliteCore.text('status', { enum: ['pending', 'running', 'completed', 'skipped', 'failed'] }).notNull().default('pending'),
  thread_id: sqliteCore.text('thread_id'),
  session_id: sqliteCore.text('session_id'),
  project_directory: sqliteCore.text('project_directory'),
  started_at: datetime('started_at').notNull(),
  completed_at: datetime('completed_at'),
  error: sqliteCore.text('error'),
}, (table) => [
  sqliteCore.index('scheduled_task_runs_task_status_idx').on(table.scheduled_task_id, table.status),
  sqliteCore.index('scheduled_task_runs_session_status_idx').on(table.session_id, table.status),
])

export const session_start_sources = sqliteCore.sqliteTable('session_start_sources', {
  session_id: sqliteCore.text('session_id').primaryKey().notNull(),
  schedule_kind: sqliteCore.text('schedule_kind', { enum: ['at', 'cron'] }).notNull(),
  scheduled_task_id: sqliteCore.integer('scheduled_task_id', { mode: 'number' }).references(() => scheduled_tasks.id, { onDelete: 'set null', onUpdate: 'cascade' }),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
  updated_at: datetime('updated_at').default(orm.sql`CURRENT_TIMESTAMP`).$onUpdate(() => new Date()),
}, (table) => [
  sqliteCore.index('session_start_sources_scheduled_task_id_idx').on(table.scheduled_task_id),
])

// Unused since forum sync was removed. Kept so existing databases keep the
// same schema; nothing reads or writes it.
export const forum_sync_configs = sqliteCore.sqliteTable('forum_sync_configs', {
  id: sqliteCore.integer('id', { mode: 'number' }).primaryKey({ autoIncrement: true }).notNull(),
  app_id: sqliteCore.text('app_id').notNull().references(() => bot_tokens.app_id, { onDelete: 'cascade', onUpdate: 'cascade' }),
  forum_channel_id: sqliteCore.text('forum_channel_id').notNull(),
  output_dir: sqliteCore.text('output_dir').notNull(),
  direction: sqliteCore.text('direction').notNull().default('bidirectional'),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
  updated_at: datetime('updated_at').default(orm.sql`CURRENT_TIMESTAMP`).$onUpdate(() => new Date()),
}, (table) => [
  sqliteCore.uniqueIndex('forum_sync_configs_app_id_forum_channel_id_key').on(table.app_id, table.forum_channel_id),
])

// Durable "wake this session later" rows for the roadie_sleep tool.
//
// Delivery is at-least-once, and ingress makes it at-most-once-per-turn:
//
//   planned ──► consumed          cancelled / failed are terminal
//      ▲   │
//      └───┘ retried until ingress consumes it
//
// A row stays `planned` until ingress turns the wake into a turn, so ANY loss
// (crash before posting, crash after posting, missed gateway event) is covered
// by the same retry. `delivery_id` is the Discord message nonce, so a retry
// returns the existing message instead of waking the session twice.
//
// There is no thread_id: the owning thread is resolved from session_id at wake
// time, so a session rebound by /resume wakes in its current thread.
export const session_sleeps = sqliteCore.sqliteTable('session_sleeps', {
  session_id: sqliteCore.text('session_id').primaryKey().notNull(),
  wake_at: datetime('wake_at').notNull(),
  reason: sqliteCore.text('reason'),
  notes: sqliteCore.text('notes'),
  status: sqliteCore.text('status', { enum: ['planned', 'consumed', 'cancelled', 'failed'] }).notNull().default('planned'),
  // Regenerated per sleep occurrence. Doubles as the Discord nonce and as a
  // generation guard so a stale in-flight wake cannot mutate a newer sleep.
  delivery_id: sqliteCore.text('delivery_id').notNull().$defaultFn(() => crypto.randomUUID()),
  attempts: sqliteCore.integer('attempts', { mode: 'number' }).notNull().default(0),
  last_attempt_at: datetime('last_attempt_at'),
  created_at: datetime('created_at').default(orm.sql`CURRENT_TIMESTAMP`),
}, (table) => [
  sqliteCore.index('session_sleeps_status_wake_at_idx').on(table.status, table.wake_at),
])

export const pending_action_buttons = sqliteCore.sqliteTable('pending_action_buttons', {
  context_hash: sqliteCore.text('context_hash').primaryKey().notNull(),
  session_id: sqliteCore.text('session_id').notNull(),
  thread_id: sqliteCore.text('thread_id').notNull(),
  directory: sqliteCore.text('directory').notNull(),
  message_id: sqliteCore.text('message_id').notNull(),
  buttons: sqliteCore.text('buttons', { mode: 'json' }).$type<{
    label: string
    color?: 'white' | 'blue' | 'green' | 'red'
  }[]>().notNull(),
  expires_at: datetime('expires_at').notNull(),
  created_at: datetime('created_at').notNull().default(orm.sql`CURRENT_TIMESTAMP`),
}, (table) => [
  sqliteCore.index('pending_action_buttons_thread_id_idx').on(table.thread_id),
])

export const ipc_requests = sqliteCore.sqliteTable('ipc_requests', {
  id: sqliteCore.text('id').primaryKey().notNull().$defaultFn(() => crypto.randomUUID()),
  type: sqliteCore.text('type', { enum: ['file_upload', 'action_buttons'] }).notNull(),
  session_id: sqliteCore.text('session_id').notNull(),
  thread_id: sqliteCore.text('thread_id').notNull().references(() => thread_sessions.thread_id, { onUpdate: 'cascade' }),
  payload: sqliteCore.text('payload').notNull(),
  response: sqliteCore.text('response'),
  status: sqliteCore.text('status', { enum: ['pending', 'processing', 'completed', 'cancelled'] }).notNull().default('pending'),
  created_at: datetime('created_at').notNull().default(orm.sql`CURRENT_TIMESTAMP`),
  updated_at: datetime('updated_at').notNull().default(orm.sql`CURRENT_TIMESTAMP`).$onUpdate(() => new Date()),
}, (table) => [
  sqliteCore.index('ipc_requests_status_created_at_idx').on(table.status, table.created_at),
])

export const relations = defineRelations({
  person_welcomes,
  pending_session_titles,
  session_fork_origins,
  conversation_admissions,
  conversation_participants,
  conversation_human_speakers,
  chat_ingress_events,
  chat_interactions,
  thread_sessions,
  thread_queue_items,
  thread_ingest_watermarks,
  session_events,
  part_messages,
  activity_cards,
  prompt_cards,
  bot_tokens,
  bot_api_keys,
  thread_workspaces,
  channel_directories,
  guild_categories,
  channel_models,
  session_models,
  channel_agents,
  session_agents,
  channel_verbosity,
  global_verbosity,
  global_models,
  scheduled_tasks,
  scheduled_task_runs,
  session_start_sources,
  forum_sync_configs,
  session_sleeps,
  pending_action_buttons,
  ipc_requests,
  credential_owners,
  credential_payer_notices,
}, (r) => ({
  thread_sessions: {
    session_events: r.many.session_events(),
    part_messages: r.many.part_messages(),
    scheduled_tasks: r.many.scheduled_tasks(),
    thread_workspace: r.one.thread_workspaces({ from: r.thread_sessions.thread_id, to: r.thread_workspaces.thread_id }),
    ipc_requests: r.many.ipc_requests(),
  },
  thread_queue_items: {},
  session_events: {
    thread: r.one.thread_sessions({ from: r.session_events.thread_id, to: r.thread_sessions.thread_id }),
  },
  part_messages: {
    thread: r.one.thread_sessions({ from: r.part_messages.thread_id, to: r.thread_sessions.thread_id }),
  },
  bot_tokens: {
    api_keys: r.one.bot_api_keys({ from: r.bot_tokens.app_id, to: r.bot_api_keys.app_id }),
    forum_sync_configs: r.many.forum_sync_configs(),
    global_model: r.one.global_models({ from: r.bot_tokens.app_id, to: r.global_models.app_id }),
  },
  bot_api_keys: {
    bot: r.one.bot_tokens({ from: r.bot_api_keys.app_id, to: r.bot_tokens.app_id }),
  },
  thread_workspaces: {
    thread: r.one.thread_sessions({ from: r.thread_workspaces.thread_id, to: r.thread_sessions.thread_id }),
  },
  guild_categories: {},
  channel_directories: {
    channel_model: r.one.channel_models({ from: r.channel_directories.channel_id, to: r.channel_models.channel_id }),
    channel_agent: r.one.channel_agents({ from: r.channel_directories.channel_id, to: r.channel_agents.channel_id }),
    channel_verbosity: r.one.channel_verbosity({ from: r.channel_directories.channel_id, to: r.channel_verbosity.channel_id }),
    scheduled_tasks: r.many.scheduled_tasks(),
  },
  channel_models: {
    channel: r.one.channel_directories({ from: r.channel_models.channel_id, to: r.channel_directories.channel_id }),
  },
  session_models: {},
  channel_agents: {
    channel: r.one.channel_directories({ from: r.channel_agents.channel_id, to: r.channel_directories.channel_id }),
  },
  session_agents: {},
  channel_verbosity: {
    channel: r.one.channel_directories({ from: r.channel_verbosity.channel_id, to: r.channel_directories.channel_id }),
  },
  global_models: {
    bot: r.one.bot_tokens({ from: r.global_models.app_id, to: r.bot_tokens.app_id }),
  },
  scheduled_tasks: {
    channel: r.one.channel_directories({ from: r.scheduled_tasks.channel_id, to: r.channel_directories.channel_id }),
    thread: r.one.thread_sessions({ from: r.scheduled_tasks.thread_id, to: r.thread_sessions.thread_id }),
    runs: r.many.scheduled_task_runs(),
    session_start_sources: r.many.session_start_sources(),
  },
  scheduled_task_runs: {
    scheduled_task: r.one.scheduled_tasks({ from: r.scheduled_task_runs.scheduled_task_id, to: r.scheduled_tasks.id }),
  },
  session_start_sources: {
    scheduled_task: r.one.scheduled_tasks({ from: r.session_start_sources.scheduled_task_id, to: r.scheduled_tasks.id }),
  },
  forum_sync_configs: {
    bot: r.one.bot_tokens({ from: r.forum_sync_configs.app_id, to: r.bot_tokens.app_id }),
  },
  ipc_requests: {
    thread: r.one.thread_sessions({ from: r.ipc_requests.thread_id, to: r.thread_sessions.thread_id }),
  },
  credential_owners: {},
  credential_payer_notices: {},
}))

export type ChannelType = typeof channel_directories.$inferSelect.channel_type
export type IpcRequestType = typeof ipc_requests.$inferSelect.type
export type SessionSleepStatus = typeof session_sleeps.$inferSelect.status
export type SessionEvent = typeof session_events.$inferSelect
export type VerbosityLevel = typeof channel_verbosity.$inferSelect.verbosity
export type WorkspaceStatus = typeof thread_workspaces.$inferSelect.status
