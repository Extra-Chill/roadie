<div align='center' class='hidden'>
    <br/>
    <br/>
    <h3>roadie</h3>
    <p>Run coding agents from your team chat</p>
    <br/>
    <br/>
</div>

Roadie is a **chat-to-agent bridge**. It connects a team chat (**Discord** or **Slack**) to a coding agent ([Pi](https://github.com/badlogic/pi-mono)) running on your machine or server. Each **channel is a project**, each **thread is a session**: send a message and an agent works in that project, streaming its progress back into the thread.

Roadie is built to be run by a host. Everything a deployment needs to decide (who may talk to the bot, which channels map to which directories, what context and permissions each session gets, how the install is upgraded) is configurable through files, environment variables and plugins, without patching Roadie.

Roadie is a fork of [Kimaki](https://github.com/remorses/kimaki).

## How it works

```diagram
                            ┌──────────────────────────────────────────────────┐
   Discord or Slack         │  Your machine                                    │
  ┌──────────────────┐      │                                                  │
  │ #web-app ────────┼──────┼──▶ /code/web-app   ──▶ agent session (thread)    │
  │ #api ────────────┼──────┼──▶ /code/api       ──▶ agent session (thread)    │
  │ #docs ───────────┼──────┼──▶ /code/docs      ──▶ agent session (thread)    │
  └──────────────────┘      │        ▲                                         │
        │ thread = session  │        │  reads, edits, runs commands            │
        ▼                   │        ▼  in the project directory               │
     agent replies  ◀───────┼──── coding agent (any model, your subscriptions) │
  └──────────────────┘      └──────────────────────────────────────────────────┘
```

- **Channels are projects.** A channel is bound to a project directory. Several channels can share one project and still keep their own audience, response rules and sessions.
- **Threads are sessions.** A message in a project channel starts a thread and an agent session; replies continue it. Search, resume and fork any session later.
- **Two seams keep it generic.** The session runtime talks to an *agent backend* (Pi) and a *chat platform* (Discord, Slack) through interfaces, so neither is hard-wired into the core. See [Agent backend](docs/agent-backend.md).

## Quick start

Install the latest release (Node 22+). Replace `<version>` with the version on the [latest release](https://github.com/Extra-Chill/roadie/releases/latest):

```bash
npm i -g https://github.com/Extra-Chill/roadie/releases/latest/download/extrachill-roadie-<version>.tgz
```

The release bundles JavaScript dependencies so npm has far fewer packages to look up and install. Only the native database driver (`libsql`) and optional native image and voice support (`sharp` and `@snazzah/davey`) are installed separately. Pi is still installed and updated independently.

**Discord:** create a bot at [discord.com/developers](https://discord.com/developers/applications), then run `roadie`. The CLI walks you through connecting the bot; bind channels to project directories with a [channel configuration file](#channels-and-projects). Roadie runs sessions on [Pi](#agent-backend), so install the `pi` binary first. Keep it running; it is the bridge between Discord and your machine.

**Slack:** run `roadie --platform slack` with a Slack app's credentials. See [Native Slack](docs/native-slack.md) for the app setup, scopes and receiver.

For a long-running install, see [Running as a service](#running-as-a-service).

## Features

- **All your models, including subscriptions.** Run `/credentials add` to add an API key or an existing Claude Pro/Max or ChatGPT/Codex subscription to a credential pool. Add several accounts and Roadie rotates between them on rate limits.
- **Credential pools.** Roadie's own rotation: ordered pools of API keys (any models.dev provider, or a custom endpoint) and Claude Pro/Max subscriptions exposed as `roadie/<rotation>` models, with per-person routing so each session bills to its owner's accounts. Manage everything from Discord with `/credentials`. See [Credential pools](docs/credential-pools.md) for modes, thread billing, the `person` filter's `credentialPool`, and the security limits.
- **Live streaming.** Assistant text, tool calls, context usage and a footer with the model and agent stream into the thread as the run happens.
- **Interactive turns.** Permission requests, questions, action buttons and file requests from the agent become native buttons, selects and dialogs. Action buttons are held until the turn ends, so they follow the final explanation.
- **Conversation intake.** Configure mention/command starts, natural participant follow-ups, and context-only messages with the same [intake policy](docs/conversation-intake.md) on Discord and Slack.
- **Fork.** `/fork` branches the session into a new thread while the original keeps working. Host-provided [fork workspaces](docs/fork-workspaces.md) isolate the fork when available; allocation or validation failures still copy the conversation in the source directory and post a visible notice explaining why. Add `prompt:` to start the fork on something, `from:` to branch from an earlier message, or `channel:` to continue in another Roadie-bound channel's project with its defaults and system prompt. The title agent generates each fork's title from only its new task prompt (or its first message when created without a prompt). Naming runs in the background and never delays task startup. Title requests exclude parent history, tools and coding instructions, bound input to 2,048 characters and output to 96 tokens, and time out after 15 seconds. It runs on the same model routing as any other agent: its own `agent.title.model` when set, otherwise the default model rotation. The source link stays in the conversation; later messages preserve the fork's task title. The source session receives a context-only note linking to the copy, without starting another turn.
- **Subagents.** When a session delegates to a child session, Roadie tracks it and reports it to plugins (see [Subagents](#subagents)).
- **Scheduled tasks.** Run a prompt at a future time or on a cron schedule with `roadie send --send-at`; manage them with `/tasks` or `roadie task list`. Sessions can also sleep and wake themselves later.
- **Thread working directories.** `roadie send --cwd <path>` runs a session in a project subfolder or an existing git worktree, and the thread keeps that folder across restarts. Creating and merging checkouts is left to your own tooling.
- **Images and files** in both directions. Discord forwarded messages, including their attachments, are accepted too.
- **Reader-local times.** Agents are guided to use chat timestamps, rendered in each reader's own timezone.
- **Bounded compaction.** Pi compaction requests concise continuation summaries with a fixed output-token budget, rather than letting summaries grow unchecked.
- **Project commands, skills and MCP prompts** become slash commands (Pi's own `.pi/prompts`, `.pi/skills` and `.agents/skills`; see [Agent backend](docs/agent-backend.md)). Switch agents with `/<name>-agent`.
- **Shell commands.** Prefix a message with `!` to run it in the thread's working directory.

### How messages reach a busy session

A message sent during an active run **never interrupts it**. The agent picks it up at its **next step boundary**, as soon as the current tool call finishes, and carries on with it in context. A long build, rebase or deploy is never killed halfway because someone typed. While the message waits, it carries a ⏳ reaction. Compatible consecutive queued messages from the same author coalesce into one attributed prompt, preserving message IDs, send times and queue age; commands, images and explicit turn overrides stay separate.

To stop a run, use `/abort`. To have something done after the current task, say so in the message ("after you finish, run the tests").

### Messages sent while Roadie is down

Roadie records the newest message it has seen in each session thread. After a restart or a gateway reconnect, it fetches what each active (non-archived) session thread received since then and delivers those messages oldest first, through the same intake as live messages: the same author, audience and role checks, and the same attachment handling. Each replayed message is marked as delivered late. The replay is bounded: messages older than 24 hours are skipped, at most 20 messages per thread are replayed (the newest), and each message ID is delivered only once, even when a live event races the replay. Roadie's own posts and `!` shell commands are never replayed. A thread with no recorded position yet (for example, the first start after upgrading) uses Roadie's newest message in that thread as its starting point. If there is no such message, tracking starts from the thread's current message and nothing is replayed.

Agents can also recover a missed message themselves: `roadie thread messages [--limit N] [--before <id>] [--json] [--download-attachments]` reads the current thread, and `--download-attachments` saves its files under the session's attachments directory (`<data dir>/attachments/<session id>/`) and prints the local paths. In an agent shell the command always reads the agent's own thread. It defaults to that thread and rejects any other thread ID.

## Platforms

### Discord

Roadie registers its slash commands in each server it is invited to. Channels are linked to project directories only through a [channel configuration file](#channels-and-projects); Roadie does not create project channels. Long prompts can be sent as a file attachment ("Send message as file"); Roadie reads attachments as the message.

Without a channel configuration file, Discord access works like this. A user needs **one** of:

- **Server Owner**, **Manage Server** or **Administrator**
- **The bot's access role** (case-insensitive, defaults to `roadie`), the recommended way to grant team access

To give bots in the same server different access roles, start each with `--access-role <name>` or `ROADIE_ACCESS_ROLE`. For example, `roadie --access-role builders` uses `builders` instead of `roadie`. The `no-builders` role blocks access to that bot, while `no-roadie` blocks access to all Roadie bots. Both deny roles override server permissions (including server ownership) and `--allow-all-users` when using Discord role-based access. Other bots also need permission to interact with Roadie.

### Slack

The Slack path talks directly to Slack's Events API, Web API and Block Kit and shares the same runtime, queue, scheduler, permission policy and host hooks as Discord. Sessions are Slack threads; the `/roadie` slash command covers session commands (`new`, `abort`, `model`, `agent`, `session`, `fork`). Access is governed by the [channel configuration](#channels-and-projects) and the host's identity layer.

Some Discord features have no direct Slack equivalent yet (thread titles, a bot typing indicator, native login dialogs). [docs/native-slack.md](docs/native-slack.md) covers setup, the receiver endpoints, scopes and the remaining differences.

## Channels and projects

A deployment can describe its channels in one file, passed with `--channels-config` or `ROADIE_CHANNELS_CONFIG` (YAML or JSON). It works the same for Discord and Slack:

```yaml
projects:
  shared-site:
    directory: /srv/shared-site
    context: shared-site-agent   # opaque id handed to your context hook
    agent: build
channels:
  "123456789012345678":          # channel id, category id, or "*"
    project: shared-site
    who: [owner, "role:team", "person:<host id>"]   # or "everyone"
    respond: always              # always | mention | never
    threads: per-message         # per-message | existing-only | none
  "*":
    respond: never
```

Channels can also set `directory`, `agent`, `model`, `verbosity`, `capabilities` and `permissions` directly. Resolution walks thread → channel → category → `"*"`, the most specific value winning. With a config file, a channel that resolves to no policy is not answered, and an invalid file keeps the last valid one in effect (or answers nothing). The file is reloaded when it changes.

Discord DMs are ignored unless you opt in with a top-level `dm` policy (separate from `channels`). DMs never inherit channel/category policies or `"*"`. For example:

```yaml
dm:
  directory: /srv/private-project
  who: ["user:123456789012345678"] # or "person:<host person id>"
  respond: always
  capabilities: [sessions]
  permissions: ["bash:deny"]
channels:
  "*":
    respond: never
```

`dm` supports the same project, directory, agent, model, verbosity, capabilities, permissions and intake fields as a channel. An explicit `who` is required; guild `owner` and `role:` entries cannot authorize DM users. When host identity is configured, the person must also have session access; lookup failures deny access. Each DM channel has one rolling session, with replies, streaming and attachments inline. Send the literal message `/new` to reset it or `/abort` to stop a run (guild slash commands are not registered in DMs). DMs always use the channel conversation surface, regardless of `threads`. Slack does not yet support this DM policy.

`threads` decides where a conversation lives. `per-message` (the default) starts a thread for each new conversation. `existing-only` never starts one, so only existing threads are answered. `none` answers inline: the channel itself is the conversation, with one long-running session keyed by the channel, so context carries across messages the way it does in a thread. Each turn's first reply is anchored to the message that started it, the channel is never renamed from a session title, and `/abort` works in the channel. Pair it with `respond: mention` so only mentions start turns; other messages are ignored unless an explicit `intake` policy makes them context. For a mention-only channel that still absorbs the surrounding conversation, set `intake: { start: mention, continue: mention, other: context }`: the bot replies only to mentions and commands, while other eligible messages are stored as context in the existing session. `threads: none` is Discord-only for now; Slack channels keep per-message threads.

## Agent backend

Sessions run on **Pi**. Roadie needs the `pi` binary (1.x or newer) on `PATH` or in `ROADIE_PI_BIN`; if it is missing or too old, startup fails with an error. Pi-related variables: `ROADIE_PI_BIN` (executable, default `pi`), `ROADIE_PI_MODEL`, `ROADIE_PI_TITLE_MODEL`, `ROADIE_PI_SESSION_DIR`, `ROADIE_PI_MAX_PROCESSES` (cap on concurrent Roadie-spawned Pi processes, default 64; spawning past it fails with an error).

A thread bound to a session Pi does not own (for example one started on a retired backend) continues in a new Pi session on its next message, seeded with the thread's recent chat history. See [Agent backend](docs/agent-backend.md) for the details.

## Running as a service

### Configuration

Service installs configure Roadie through the environment; nothing needs to touch the data directory or Roadie's internal modules. Every secret also accepts a `_FILE` variant holding the value, so it can live in a file with restricted permissions instead of a unit file. An unreadable or empty `_FILE` is a startup error.

| Variable | Purpose |
|---|---|
| `ROADIE_PLATFORM` | Chat platform id(s): `discord` (default), `slack`, or a plugin-registered platform. Comma-separated ids run several platforms in one process. Same as `--platform`. See [docs/chat-platforms.md](docs/chat-platforms.md). |
| `ROADIE_BOT_TOKEN` | Discord bot token; the application ID is derived from it. The token stays in memory: the data directory records only the application ID, and a token saved there earlier for the same app is cleared. |
| `ROADIE_SLACK_BOT_TOKEN`, `ROADIE_SLACK_SIGNING_SECRET` | Slack app credentials (see [Native Slack](docs/native-slack.md) for the rest). |
| `ROADIE_CHANNELS_CONFIG` | The [channel and project file](#channels-and-projects). |
| `ROADIE_ACCESS_ROLE` | Discord role granting access to this bot (default: `roadie`). Override with `--access-role`. |
| `ROADIE_CONTEXT_PROVIDER` | Host command supplying context as JSON on stdin/stdout. Same as `--context-provider`. |
| `ROADIE_POLICY_PROVIDER` | Host command supplying [conversation policy](docs/policy-provider.md) as JSON on stdin/stdout. Same as `--policy-provider`. |
| `ROADIE_PROMPT_CONFIG` | YAML/JSON [system prompt overrides](docs/prompt-config.md). Same as `--prompt-config`. |
| `ROADIE_ISOLATE_SHELLS` | Unprivileged tool-shell user (Linux, opt-in). Same as `--isolate-shells`; see [Credential pools](docs/credential-pools.md#--isolate-shells-user-opt-in-os-isolation). |
| `ROADIE_CREDENTIALS` | Pool routing: `global` (default), `per-person`, or `per-person-fallback`. Same as `--credentials`. |
| `ROADIE_SERVICE_TOKEN` | Send token (any secret string). Lets other OS users send through the running bot. Unset, the send endpoint is off. |
| `ROADIE_DATA_DIR` | Data directory (default `~/.roadie`). Same as `--data-dir`. |
| `ROADIE_LOCK_PORT` | Port of the local endpoint (bound to `127.0.0.1`). |
| `ROADIE_SEND_LISTEN` | `<host>:<port>` (IPv6 as `[addr]:<port>`) for an extra send-only listener, e.g. a tailnet IP. Serves only `POST /roadie/send` and `GET /health` (see [Sending from other users and processes](#sending-from-other-users-and-processes)). Unset, no extra listener. |
| `ROADIE_MANAGED` | `1`: the host owns installation and upgrades. |
| `ROADIE_PLUGINS` | Plugins to load (comma-separated). Same as `--plugin`. |
| `ROADIE_TOOL_NOTICE_MINUTES` | Minutes one agent tool call may run before Roadie posts a status message in the thread ("Still running `bash: …` (10m). Use /abort to stop."), edited every 5 minutes until the call ends. Default `10`; `0` disables. |
| `ROADIE_TOOL_TIMEOUT_MINUTES` | Opt-in tool-call timeout in minutes. A call running past it aborts the whole run (no backend supports aborting a single tool call) and the thread is told which tool timed out. Default `0` (off). |
| `ROADIE_BUSY_HEARTBEAT_MINUTES` | Interval of the `[SESSION] [BUSY]` line in `roadie.log` while a session is busy (session, thread, current tool, elapsed time). Default `5`; `0` disables. |
| `ROADIE_SHELL_ENV` | Extra agent tool-shell variables as a JSON object of `NAME=template` pairs (see [Shell env](#shell-env)). Same as `--shell-env`. |

### Sending from other users and processes

A user that holds the send token but cannot open the data directory can still run `roadie send`. It posts the options to the running bot (`POST /roadie/send` on the local endpoint), which runs the send as the bot user and streams the output back; `--file` attachments are uploaded with the request. Grant access by sharing the token file, for example through a group with read permission.

The send token only sends. It cannot open the bot's database, so it cannot read stored credentials. A prompt still drives the agent and its tools, so share it as deliberately as shell access. `--pre-run`, which runs a shell command directly, is not available over the endpoint.

The local endpoint only listens on `127.0.0.1`. To accept sends from another machine (for example a CI or workflow runner on your tailnet), set `ROADIE_SEND_LISTEN=<host>:<port>`, such as `ROADIE_SEND_LISTEN=100.64.0.1:29989`. The bot then opens a second listener on that address that serves only `POST /roadie/send`, with the same send-token check, and `GET /health`; every other path, including the database proxy (`/v2`) and the agent endpoints (`/roadie/agent/*`), returns 404 there. The send endpoint stays off unless `ROADIE_SERVICE_TOKEN` is set. Remote callers post the same JSON body with `Authorization: Bearer <send token>`. An invalid value (not `<host>:<port>`, or a port outside 1-65535) stops startup with an error naming `ROADIE_SEND_LISTEN`. A valid address that cannot be bound yet, for example because Tailscale is not up at boot, does not stop the bot: it logs a warning naming `ROADIE_SEND_LISTEN`, the address and the error, then retries with backoff (up to every 30 seconds) until the bind succeeds. The listener and any pending retry stop when the bot stops. Traffic is plain HTTP, so bind it to a private network address, not a public interface.

### Service contract

| | |
|---|---|
| Single instance | The bot binds `127.0.0.1:<lock port>`. A second bot on the same data directory takes over from the first. |
| Health | `GET http://127.0.0.1:<lock port>/health` returns `{"status":"ok","pid":…,"chatPlatform":"discord","chatReady":true,…}`. No auth. `chatReady` is false until the chat connection is up. |
| Stop | `SIGTERM` (or `SIGINT`). Shutdown is bounded at 15 seconds. |
| Graceful restart | `SIGUSR2` restarts in place under the `roadie` wrapper; a supervisor restart (`systemctl restart`) works the same way. |
| Managed install | With `ROADIE_MANAGED=1`, Roadie never upgrades itself. If a plugin registers a `host_upgrade` handler, `roadie upgrade` and `/upgrade-and-restart` run the host's upgrade and report its result; otherwise `roadie upgrade` refuses and `/upgrade-and-restart` is not registered. |
| Logs | `roadie.log` in the data directory. |

Restart behavior is built in, so the unit needs no pre- or post-start scripts:

- **Child process cleanup.** Roadie owns process groups, not just their leaders. On shutdown it captures descendant groups before stopping Pi and terminates owned groups, including tools that outlive their parent. A shutdown watchdog force-kills owned groups if cleanup hangs.
- **Restart continuation.** On shutdown the bot records which threads had a run in progress. The next start posts a notice in each one and gives the session a continuation turn. Records older than 15 minutes only get the notice. Disable with `ROADIE_RESUME_INTERRUPTED=0`.

## Extending Roadie

### Plugins and hooks

Plugins add **filters** (change a value) and **actions** (react to an event). Load them with `--plugin <path-or-package>` (repeatable) or `ROADIE_PLUGINS`. Each plugin exports `register(roadie)`:

```js
export function register(roadie) {
  // Add host memory to every turn.
  roadie.addFilter('context_sections', async (sections, request) => [
    ...sections,
    { id: 'memory', content: await lookupMemory(request.sessionId) },
  ])
  roadie.addAction('session_idle', ({ sessionId }) => console.log('done', sessionId))
}
```

Lower `priority` runs first (default 10); equal priorities run in registration order. A callback that throws is logged and skipped, so a filter's value passes through unchanged. A plugin that fails to load stops startup instead of silently changing behavior.

| Filter | Value | Context |
|---|---|---|
| `agent_backend` | the agent backend provider (default: Pi) | — |
| `person` | the person behind a chat user, or `null` | `{ actor, context, sandbox? }`; `sandbox` is `{ user, writable, network }` in a [sandboxed channel](docs/channel-sandbox.md) |
| `channel_policy` | a channel's policy (`undefined` = built-in, `null` = don't answer) | `{ channelId }` |
| `conversation_intake` | response/admission decision for eligible actors: `{ outcome, admit }` | `{ request, admission, policy }`; see [Conversation intake](docs/conversation-intake.md) |
| `fork_workspace` | host workspace provider, `Error`, or `null` (ordinary conversation fork) | the [fork workspace request](docs/fork-workspaces.md) |
| `welcome_message` | text of the private welcome a newly admitted person gets once (a DM on Discord and Slack) and `/start` (`/roadie start` on Slack) re-shows; starts as Roadie's generic default, `null` or `''` disables it | `{ actor, person, personKey, channelId?, pendingMcpServers, trigger }` |
| `identity_link_provider` | async. Self-serve identity linking: `{ url, name?, credential? }` or `null` (default; linking not offered). `url` is an OAuth-protected resource, typically a person MCP server URL; Roadie discovers its authorization server like `/connect` does | `{ actor, context }` |
| `link_identity` | async. Starts as `null` (not linked). Verify the sign-in token and record the link; return `{ linked: true }` or `{ linked: false, reason }`. The token is a secret: never log or store it | `{ actor, context, token: { access, refresh?, expires?, tokenEndpoint?, clientId?, revocationEndpoint? } }` |
| `system_prompt_sections` | system prompt sections, in order | `{ sessionId }` |
| `context_sections` | host context sections for a session start or turn | the context request, with `sandbox` (`{ user, writable, network }`) in a [sandboxed channel](docs/channel-sandbox.md) |
| `agent_tools` | async. Tools the agent can call this turn, see [Agent tools](#agent-tools) (plugin API 2) | the turn: `{ sessionId, directory, threadId?, channelId?, spaceId?, projectId?, contextId?, actor?, personId? }` |
| `agent_providers` | providers and models offered to users (hide, rename, reorder) | `{ directory }` |
| `agent_definitions` | agents offered to users and validated against | `{ directory }` |
| `permission_rules` | a session's permission rules (`{ permission, pattern, action }`, last match wins) | `{ directory, phase }` |
| `host_upgrade` | managed installs only: `null`, or `async ({ trigger }) => ({ ok, message })` that upgrades the install (the host restarts Roadie itself) | `{}` |

| Action | Context |
|---|---|
| `ready` | — |
| `fork_workspace_abandoned` | `{ request, binding }` for a provisioned workspace whose setup failed; the host owns cleanup |
| `session_idle` | `{ sessionId, threadId, parentSessionId? }` |
| `session_aborted` | `{ sessionId, threadId, parentSessionId? }` |
| `session_error` | `{ sessionId, threadId, message, parentSessionId? }` |
| `child_session_started` | `{ parentSessionId, childSessionId, agent?, description?, status?, threadId }` |
| `child_session_finished` | `{ parentSessionId, childSessionId, agent?, description?, status?, threadId }` |
| `thread_created` | `{ platform, channelId, channelName?, channelKind?: 'channel' \| 'direct', server?: { id, name? }, threadId, parentThreadId?, title?, createdBy?: { id, displayName? }, createdAt }` |
| `thread_renamed` | `{ platform, channelId, threadId, title, renamedAt }` |
| `message_received` | `{ platform, channelId, threadId, messageId, author: { id, displayName?, isBot }, text, attachments, createdAt }` |
| `message_sent` | `{ platform, channelId, threadId, messageId, sessionId?, text, attachments, footer, createdAt }` |
| `message_edited` | `{ platform, channelId, threadId, messageId, text, editedAt }` |
| `message_deleted` | `{ platform, channelId, threadId, messageId, deletedAt }` |

Plugins can also register a whole chat platform with `roadie.registerChatPlatform({ id, start })` — the same registry Discord and Slack go through — and run it with `--platform <id>`, alone or alongside the built-in platforms. See [docs/chat-platforms.md](docs/chat-platforms.md).

Hosts that prefer external commands to code can use the flags `--channels-config`, `--prompt-config`, `--context-provider`, and [`--policy-provider`](docs/policy-provider.md). They supply the starting value that filters then refine. A channel in `--channels-config` can run the agent's shell isolated from the host: see [Channel sandbox](docs/channel-sandbox.md).

#### Agent tools

The `agent_tools` filter gives the agent tools that run in the bot process, so they also work for an agent without a host shell. It needs plugin API version 2 (`roadie.apiVersion >= 2`); older versions ignore the filter.

```js
roadie.addFilter('agent_tools', async (tools, request) => [...tools, {
  name: 'remember',
  description: 'Save a note to your long-term memory.',
  inputSchema: {                       // JSON Schema of the arguments
    type: 'object',
    properties: { note: { type: 'string' } },
    required: ['note'],
  },
  sandboxSafe: true,                   // default false
  async execute(args, context) {
    await memory.append(context.contextId, args.note)
    return 'Saved.'                    // text shown to the agent
  },
}])
```

- **Trusted context.** `request` and the `context` passed to `execute` have the same fields as the `context_sections` request, without `event`. In a thread, `channelId` is the parent channel. They come from the bot's state for the turn, never from the model's arguments. Without an authenticated chat speaker (a scheduled task, a CLI prompt, a host notice) there is no `actor` or `personId`.
- **Per turn.** The filter runs for every prompt, so the list can depend on who is speaking. A message steered into a running turn keeps that turn's tools and context. Subagents get the tools for the parent turn's speaker, with their own `sessionId`. If the filters take longer than 15 seconds, the turn runs without plugin tools.
- **Names** match `^[a-z][a-z0-9_]{0,39}$` and must not be the name of a built-in tool, start with `roadie_` or `mcp__`, or repeat another plugin tool's name (the first one wins). A bad definition is logged and skipped.
- **Errors.** Arguments are validated against `inputSchema` first (JSON Schema 2020-12, or draft-07 when `$schema` says so; `format` is not checked). A thrown error reaches the agent as a tool error with its message but no stack trace, so keep secrets out of error messages. A call fails after 60 seconds, but Roadie cannot stop the work `execute` started.
- **Permissions.** Normal rules apply under the tool's own name, for example `remember:allow` in a channel that denies everything else. As with other tools, an argument named `path` or `file_path` that points outside the session directory also needs `external_directory`.
- **`sandboxSafe`** says that a sandboxed session may call the tool. The tool runs in the bot process, outside the sandbox, so set it to `true` only if it cannot be used to get around the sandbox. Without it, a [sandboxed channel](docs/channel-sandbox.md) denies the tool whatever its permission rules say.

#### Discord channel topics

For per-channel context, set a Discord text, forum or announcement channel topic. Roadie injects its trimmed text into new sessions' system prompts as `<channel-topic>`. The system prompt is pinned per session, so topic changes apply only to new sessions. Discord text and announcement topics are limited to 1,024 characters; forum topics can be longer. Disable or replace this section with the `channel-topic` section id in prompt config.

#### Identity

The `person` filter is Roadie's only identity input. It starts as `null` and returns the person behind a chat actor, or `null` to deny (nobody vouches for them). With no `person` filter registered, Roadie keeps its built-in Discord role checks.

```js
roadie.addFilter('person', async (person, { actor, context, sandbox }) => {
  // actor: { platform, id, name? }   context: { guildId?, channelId? }
  // sandbox: { user, writable, network } in a sandboxed channel, else undefined
  const account = await lookupAccount(actor)
  if (!account) return { allowed: false, capabilities: new Set(), permissions: [] }
  return {
    allowed: true,
    personId: account.id,                         // optional opaque host id
    capabilities: new Set(['sessions', 'shell']), // sessions, shell, admin
    permissions: ['bash:deny'],                   // per-person session rules
    ttlSeconds: 300,                              // optional cache lifetime
  }
})
```

Optional fields: `agent` and `model` (per-person defaults), `credentialPool` (see [Credential pools](docs/credential-pools.md)) and `mcpServers` (see below). An invalid `credentialPool` or `mcpServers` entry is ignored, not the whole person.

A filter that throws (or returns `{ lookupFailed: true }`) is a lookup failure: the actor is denied with a "couldn't verify your account" reply, not a permission denial, and the lookup is retried after 10 seconds.

The resolved person is cached for the result's `ttlSeconds` (default 300, max 3600). When that expires, a person last resolved as allowed is answered from that lookup (up to an hour old) while one background lookup refreshes it, so a slow host lookup never delays a message. A revocation therefore takes effect at most `ttlSeconds` plus one interaction later; return `ttlSeconds: 0` for immediate revocation (every interaction waits for the lookup). Denied and newly linked people always wait for a fresh lookup, so a new grant applies at once.

Every turn's tool shells also receive `ROADIE_ACTOR_*`, `ROADIE_THREAD_ID`, `ROADIE_CHANNEL_ID` and `ROADIE_PERSON_ID`, so scripts the agent runs know who they are acting for.

### Per-person MCP servers

The `person` filter can name MCP servers for a person (`mcpServers: [{ name, url, credential? }]`). Their tools are available only in that person's turns, authenticated with that person's own token. People connect their own account from chat with `/connect` on Discord or `/roadie connect` on Slack (or the Connect button in their welcome): Roadie discovers the authorization server from the MCP endpoint (RFC 9728 `WWW-Authenticate`/well-known metadata, RFC 8414), registers itself as a public client (RFC 7591, cached per server and grant in `<data dir>/mcp-clients/`), and runs the OAuth device grant (RFC 8628), showing the sign-in link only to that person. When the server has no device grant, `/connect` falls back to authorization code + S256 PKCE (RFC 6749/7636): Roadie registers a separate loopback-redirect client, listens on `127.0.0.1` for the redirect for about ten minutes (single use, `state`-checked), and on Discord also offers a **Paste redirect URL** button that takes the redirected address when the person's browser cannot reach the Roadie host. Only the person who started the connect can paste, and the stored token refreshes like a device-grant token. Servers with neither a connectable grant nor client registration are reported as not connectable from chat; operators can still store a token with `roadie credentials mcp set`. Disconnecting removes the token and revokes it when the server has a revocation endpoint.

Newly admitted people (`person` filter `allowed: true`) get a one-time private welcome (a DM on Discord and Slack) with Connect buttons for any servers they have not connected yet. Override or disable the text with the `welcome_message` filter.

### Self-serve identity linking

People the identity layer denies can link their chat account themselves instead of sending an admin their ID. When the `identity_link_provider` filter returns a provider, a denied, platform-authenticated human (not a lookup failure, a CLI-asserted actor or a bot) who messages Roadie gets a private **Link your account** prompt: a DM on Discord, or, if their DMs are closed, a channel reply whose button only they can use. The prompt is shown at most once per person every 10 minutes; `/connect` starts the same flow on demand. Clicking runs the OAuth device grant against the provider's authorization server (the sign-in link is shown only to the clicker), then hands the token to `link_identity`.

On `{ linked: true }` Roadie drops the person's cached identity and asks the identity layer again. If they are now allowed and one of their `mcpServers` has the provider's `url` (the provider's `credential` picks between several), the token is stored as that MCP credential, so one sign-in covers linking and `/connect`; then they get the first-contact welcome. When started with `/connect`, the private reply then shows their tool-account list with Connect/Disconnect buttons. If they are still denied they're told "Linked. You don't have access yet; ask an admin." On `{ linked: false, reason }` the reason is shown. A token Roadie does not store is revoked (best effort, when the server has a revocation endpoint) and never written to disk. The person is always whoever clicks or runs `/connect`. Discord only for now; Slack does not offer linking yet.

### Shell env

Hosts can export extra environment variables into every agent tool shell, with `--shell-env <NAME=template>` (repeatable) or `ROADIE_SHELL_ENV` as a JSON object. A template can mix literal text with `{field}` placeholders:

```bash
roadie --shell-env 'ROADIE_DEPLOY_HOOK=https://ops.example/hook/{session_id}' \
       --shell-env 'ROADIE_SESSION_LABEL={platform}:{thread_id}'
```

```bash
ROADIE_SHELL_ENV='{"ROADIE_DEPLOY_HOOK": "https://ops.example/hook/{session_id}"}' roadie
```

Names come only from your configuration; Roadie never adds variables on its own behalf and does not know who reads them. Templates are built from the session fields Roadie already knows when it builds the shell environment:

| Field | Value |
|---|---|
| `{session_id}` | The agent session id (unset only in a shell outside any session) |
| `{thread_id}` | The chat thread bound to the session |
| `{channel_id}` | The parent channel of that thread |
| `{platform}` | Chat platform of the current turn's speaker |
| `{actor_id}` | Platform user id of the current turn's speaker |
| `{actor_name}` | Display name of the current turn's speaker, for display only (not an identity) |
| `{person_id}` | Host person id from the `person` filter, recorded with the actor |

There is no `{thread_url}`: building one needs platform-specific context (a Discord guild id, a Slack workspace) that Roadie does not track per turn. An invalid variable name or an unknown field stops startup with an error rather than exporting a wrong value, and a field with no value for a turn (no channel yet, a turn without a human speaker) leaves that variable unset.

### Conversation actions

The `thread_created` and `message_*` actions describe each conversation the same way on Discord, Slack and plugin chat platforms, so a host can keep its own record without platform code. `attachments` is `[{ url, name?, contentType? }]`, times are ISO 8601, and `messageId` is the platform's stable id (a Discord snowflake, a Slack `ts`).

- `thread_created` fires once for each thread Roadie starts or adopts, including threads started by `roadie send`. A fork carries `parentThreadId`, the thread it was forked from. A conversation held in a channel or DM uses the channel id as its `threadId`. When known, `channelName` is the display name of the channel holding the thread (not the thread title), `channelKind` is `channel` or `direct` (including group DMs), and `server` identifies the Discord guild or Slack workspace. Direct conversations have no `server`.
- `thread_renamed` fires when a thread Roadie holds gets a new non-empty name: Roadie's renames that follow the session title, and renames people make. Discord threads only; Slack threads have no name.
- `message_received` fires only after intake admits a message (channel policy, mention rules and identity all passed). Chatter Roadie ignores is never reported.
- `message_sent` fires once for each message Roadie posts: assistant text, and permission and question prompts. Tool-call internals are not reported. Footers and status lines carry `footer: true`. A long reply split across several platform messages is reported once per message.
- `message_edited` and `message_deleted` report edits and deletions in threads Roadie holds: Roadie's own edits (such as final text it unquotes in place) and people's edits and deletions where the platform delivers them.

Listeners run fire-and-forget. A listener that throws is logged and never delays or blocks delivery, and payloads are frozen, so one listener can't change what the next one sees.

### Subagents

A session can delegate to a child session (the task tool). The agent backend reports this as `child_session_started` / `child_session_finished` (`status` is `completed` or `error`). `parentSessionId` on `session_idle`, `session_aborted`, and `session_error` is the session that spawned this one: the main session for a delegated child, or the session passed to `roadie send --parent-session` for a thread started that way. Together these let an orchestrator plugin track delegated work without knowing which backend runs it.

## Commands

The most common Discord slash commands (Slack exposes the session commands through `/roadie <command>`):

| Command | Description |
|---|---|
| `/abort` | Stop the current run |
| `/off`, `/on` | Pause or resume replies in this conversation; paused messages remain context |
| `/channel bind\|behavior\|unbind` | Enable a channel, change its response behavior, or stop responses while keeping history; see [Application bindings](docs/application-bindings.md) |
| `/tasks [all]` | List scheduled tasks; optionally include completed, cancelled and failed tasks |
| `/verbosity` | Show the output verbosity in effect and where it comes from; set it for this channel or as the global default: `tools_and_text`, `collapsed` (default; one expandable activity card per run of tools), `text_and_essential_tools` or `text_only`. See [Essential tool filtering](docs/essential-tools-filtering.md) |
| `/session-id` | Show the current session ID |
| `/remove-project` | Remove Discord channels for a project |
| `/fork [prompt] [from] [channel]` | Branch the session into a new thread; the original keeps running |
| `/model` | Choose a model for the session, channel, or global default; use **Change thinking level** or **Clear override** buttons for the current model. Goes straight to models when only one provider has pickable models |
| `/agent` | Change the agent for this channel or session |
| `/credentials list\|usage\|add\|remove\|reorder` | Manage model accounts in your credential pool and see plan usage, cooldowns and resets; `add` opens the subscription/API-key provider picker. Registered only while credential pools are on (the default); with `--no-credential-pools`, Pi's own agent-dir `auth.json` applies and is managed with `pi` on the host |
| `/new-session`, `/last-sessions` | Start a session in this project; list recent ones |
| `/compact`, `/context-usage` | Compact the context; show how much is in use |
| `/run-shell-command` | Run a shell command in the thread's working directory |
| `/mcp` | List and manage MCP servers for this project |
| `/connect` | Link your chat identity first if needed, then list your tool accounts with Connect/Disconnect buttons (OAuth sign-in: device grant, or browser PKCE when the server has none) |
| `/start` | Show the welcome and how to use Roadie, privately |

The CLI covers the same ground for scripts and other agents: `roadie send` (start or continue sessions, schedule tasks, attach files), `roadie session` (`list`, `read`, `search`, `wait`, `archive`, `fork`). In an agent shell, `roadie session fork [--session <id>] [--channel <id>] [--prompt <text>] [--from <message id>] [--json]` branches your session just like `/fork`, optionally into another Roadie-bound project channel. Other CLI commands include `roadie project`, `roadie task`, `roadie channel` (`list`, `read`, `webhooks`), `roadie thread` (`list`, `messages`) and `roadie upload-to-chat`. `roadie channel list [--guild <id>] [--json]` returns each channel's ID, name, type and parent category across the bot's guilds, so agents can find a channel ID by name without the bot token; `roadie send --channel '#name'` resolves a unique name the same way and fails on ambiguous names. Run `roadie --help` or `roadie <command> --help` for the details.

## Documentation

- [Hands-free voice orchestrator](docs/voice.md)
- [Application channel and runtime bindings](docs/application-bindings.md)
- [Host prompt configuration](docs/prompt-config.md)
- [Discord voice message transcription](docs/voice-messages.md)
- [Debugging and profiling](docs/debugging-roadie.md)
- [Headless session host](docs/session-host.md) (`roadie sessions serve`)

## Troubleshooting

If sessions stop responding or the bot misbehaves (crashes, messages not picked up, threads not created), restart it: `/upgrade-and-restart` on a self-managed install, or the service manager on a managed one. Check `roadie.log` in the data directory for the cause.
