# Pluggable chat platforms

Roadie's chat surfaces go through one registry (#297). Discord and Slack are
built-in registrations; a host can add its own platform from a plugin, and one
process can run several platforms at once against the same data dir.

## Selecting platforms

`--platform` / `ROADIE_PLATFORM` accepts one or more registered ids,
repeatable or comma-separated. No value means `discord`, as before.

```sh
roadie --platform slack                      # unchanged
roadie --platform discord --platform slack   # both in one process
ROADIE_PLATFORM=discord,host-chat roadie     # built-in + plugin platform
```

Unknown ids stop startup with the list of registered platforms. The running
set is exported back into `ROADIE_PLATFORM` for tool shells and `roadie send`,
and reported by the lock-port `/health` endpoint (`chatPlatforms`).

## What is shared, what is per-platform

Shared services start once per process: the in-process Hrana server (which is
also the single-instance lock port), the SQLite database, the agent backend,
sessions and their queue, the scheduler, credential pools, identity and
`roadie send`.

Each platform owns its ingress, its `ChatThread` implementation, and any
transport it supplies for wakes and sends:

- how a new message, interaction answer or abort arrives,
- how text parts, notices, files and interactive elements are rendered,
- optionally, `activityCards` for `collapsed` verbosity (one rich, expandable
  card per run of tool lines). Without it the runtime posts one plain summary
  notice per run; see [Essential tool filtering](essential-tools-filtering.md),
- optionally, `updateTurnStep(step)` to receive tool and reasoning steps as
  data instead of activity cards or tool lines. Upsert by step `id` within
  its session. Tool updates carry the tool, label, input, result when available,
  and state. Roadie sends them regardless of channel verbosity, so each reader
  can choose what to see. Sleep arguments omit private `notes`,
- its thread id namespace. Platforms that coexist with others must namespace
  thread ids (Slack uses `slack:<workspace>:<channel>:<ts>`) so shared tables
  never collide; plain Discord snowflakes stay valid.

Identity is platform-tagged, not platform-specific: the `person` filter and
turn attribution see `actor.platform` set to the platform's registered id.

The CI import guard keeps new `discord.js` imports in the Discord adapter.
`src/chat-platform/discord-import-exceptions.txt` records older imports that
have not moved yet. Remove entries as those imports go away; do not add new ones.

## Registering a platform from a plugin

A plugin registers a platform in `register(roadie)` — the same path Discord
and Slack use internally:

```js
export function register(roadie) {
  roadie.registerChatPlatform({
    // Lowercase letters, digits, dashes. Used for --platform,
    // actor.platform, thread id namespacing and /health.
    id: 'host-chat',
    // Shared services (lock port, database, agent backend, hooks) are
    // already up when start() runs. Return an Error if this platform
    // cannot start, or a handle whose stop() disconnects the ingress.
    async start(context) {
      const server = await connectHostIngress(context.options)
      return {
        stop: () => server.close(),
        delivery: {
          wake: ({ sleep, threadId }) => server.enqueueWake({ sleep, threadId }),
          execute: (input) => server.deliverPrompt(input),
        },
      }
    },
  })
}
```

Duplicate or invalid ids fail plugin load, so a plugin can never silently
shadow a built-in platform.

Inside `start()`, a platform wires its ingress to the shared runtime:

1. resolve policy and admission with `resolveConversationIntake` /
   `recordConversationAdmission` (`src/conversation-intake.ts`),
2. wrap the native conversation in a `ChatThread` (`src/chat-platform/types.ts`)
   before calling `getOrCreateRuntime({ threadId, chat, projectDirectory, sdkDirectory })`.
   The runtime requires `chat`; it never accepts a native thread. Feed it with
   `runtime.enqueueIncoming(...)`; pass the admitted platform message as
   `received` so the runtime reports it as `message_received`,
3. register a parent resolver (`setChannelParentResolver(resolver, { key: id })`)
   so channel policy can walk its thread ids back to channel ids,
4. call `markChatPlatformReady(id, true)` once ingress is live.

Conversation actions (see the README's hook tables) are shared too. The
runtime reports `message_received` from `received` and `message_sent` for
whatever it posts through the `ChatThread`. Subscribe to `session_aborted`
for runs cancelled by Roadie or the backend. It fires at settlement before
`session_idle`, with the same `{ sessionId, threadId, parentSessionId? }`
lineage. Return the platform's message id
from `sendMessage`/`sendPart`, and `parts` when one call posts several
messages. Set `capabilities.footers: false` on transcript-backed threads to
suppress the model banner and completion footer without suppressing replies
or other notices. The default preserves both lines. If the platform distinguishes intermediate narration from answers,
provide `formatNarration(text)`. Return `undefined` when the text should stay
plain, for example if quoting would split it across messages. The runtime uses
the same formatter to recognize narration it can turn back into plain text.
`interactions.dispose()` cleans up native prompts when the runtime is disposed;
`interactions.retireForm`, if provided, retires a form whose answer has settled.
The platform calls `emitThreadCreated` (`src/conversation-actions.ts`)
when it starts or adopts a thread. Pass the channel's display name, kind
(`channel` or `direct`), and server/workspace (`{ id, name? }`) when known,
without fetching metadata just for the hook. Omit `server` for direct
conversations. Call `emitMessageEdited` / `emitMessageDeleted` for edits and
deletions the platform learns of.

`src/chat-platform/test-chat-platform.ts` is a complete in-memory reference
implementation; `src/chat-platform/platform-registry.e2e.test.ts` runs it
side by side with Discord in one process.

## Wakes, scheduled prompts and sends

Supply an optional `delivery` (`TaskDelivery` in `src/task-runner.ts`) on the
platform definition or its start handle. The handle takes precedence. The
shared task runner starts after the platforms and routes a thread by the id
before its first colon. Unprefixed ids still use Discord. An absent platform or
missing delivery is a permanent failure, not a fallback to Discord.

- A `ChatThread` with `setWait(wait)` gets a wake time, a short public reason
  and `wakeNow()` and `cancel()` callbacks. `setWait(null)` clears the display.
  Neither setting the wait nor waking posts a transcript message. Roadie
  delivers the continuation directly through the runtime; supply a
  `resolveRuntime` handler so it can do this after a restart. Render the
  callbacks as controls rather than invoking them inside `setWait`.
- Without `setWait`, `wake({ sleep, threadId })` delivers the wake via platform
  ingress. Use `formatSessionSleepWakePrompt` for the continuation and pass
  `isSleepWake` and `expectedSessionId: sleep.session_id` when enqueuing it.
  Claim the wake once using `takeSessionSleepWake({ deliveryId: sleep.delivery_id })`
  at ingress and skip if it returns no row. Pass the claimed `notes` as
  `sleepNotes` to ingress, never as part of a platform message. A successful
  `wake` return only acknowledges delivery; an unclaimed wake stays planned
  and is eligible for retry.
- `execute({ payload, prompt, task, runId, send })` handles both kinds of
  prompt. `payload` contains the target (`kind: 'thread'`, `threadId`) and
  session options. Use `prompt` as delivered text; it may include pre-run
  output. For schedules, `task` is the persisted row and `runId` tracks a cron
  run. Return the resulting thread id (or `{ threadId, sessionId?, text? }`),
  or `null` for a delivery that starts no turn. For immediate sends, `send`
  carries `filePaths`, `wait`, `notifyOnly`, and an optional authenticated
  `sourceSessionId`. A `notifyOnly` send posts without starting a turn.
  Adapters should reject options they cannot honor rather than dropping them.

`roadie_sleep` replaces the session's existing wait, if any. New messages do
not cancel it: the agent sees a pending-wake reminder and can call
`roadie_cancel_sleep`. Optional private `notes` are delivered as agent context
on the wake, not as part of the wait display or the wake notice.

The adapter owns native destination validation and any credentials or setup
required to write outside a user turn. Deliveries can return an `Error` or
throw; these follow the scheduler's existing failure handling (including cron
retries). The adapter also owns title updates through its `ChatThread`:
Roadie calls `rename(title, { automatic: true })` for threads with the rename
capability, or `syncTitle` if provided for a surface without that capability.
The adapter owns naming rules and rate limits. On an automatic rename, return
the actual name if it differs from the supplied title, `false` to skip it, or
nothing if the supplied title was used.

`roadie send --thread <platform>:…` and the same command with `--send-at`
use the running bot rather than loading plugins in the CLI process. For an
external caller, configure `ROADIE_SERVICE_TOKEN` (or its `_FILE` variant)
on both sides; agent shells use their scoped credentials. The running bot
persists scheduled sends and calls `execute` when they come due.

## Restart recovery

To recover a conversation after a bot restart, return an optional
`resolveRuntime(threadId)` on the platform's start handle. Roadie waits for
all requested platform starts to settle, then routes each thread by the prefix
before its first colon. Use `<platform-id>:…` for your thread IDs. Only the
owning running platform is asked. Discord resolves its unprefixed IDs through
the same handle; prefixed plugin IDs are never sent to Discord.

Before returning the handle, load any saved state needed to write to old
conversations or runs. The resolver should find the existing conversation and
return `getOrCreateRuntime({ threadId, chat, projectDirectory, sdkDirectory,
channelId, sessionId })` using its normal `ChatThread` and the current binding
from `getThreadSession(threadId)`. It should not create a new conversation or
start a turn. Return `undefined` if the conversation is gone, or return/throw
an `Error` on failure. Roadie logs the platform and thread and continues.
The same resolver is used for live reattachment, restart continuation, stale
notices and saved local queues. An adapter can supply `staleRestartNotice` on
its `ChatThread` to override the default stale-turn notice.

Optionally return `onRecoveryComplete({ reattached, resumed })` on the same
handle. After Roadie finishes those recovery passes, it calls this once at
startup, including when both arrays are empty. Each array contains only your
platform's thread IDs: `reattached` for surviving runs Roadie attached to,
`resumed` for threads Roadie continued. This is not a turn-completion event;
the runs may still be working or may already have replied. Use the union to
keep runs Roadie recovered and interrupt saved runs that still have no owner
(see [wp-coding-agents#1188](https://github.com/Extra-Chill/wp-coding-agents/issues/1188)).
Older Roadie versions do not support the callback. A recovery pass that fails
globally does not report an incomplete list as final.

`start()` must return before recovery can run. To hold normal ingress until
recovery is done, schedule it after `context.sessionRecovery` if present;
do not await that promise inside `start()`, the resolver, or the completion
callback.

## Startup and shutdown order

`runChatPlatforms` starts the Hrana server and database once, then each
requested platform in the order given. All ids are validated first. A failed
platform is reported in `/health` without stopping the others, unless it is
required or no platform starts. The scheduler stops before the platforms;
platforms stop newest-first before the shared database and server tear down.
