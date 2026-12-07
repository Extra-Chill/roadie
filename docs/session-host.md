# Headless session host

`roadie sessions serve` runs many Pi sessions in one Node process through Pi's
SDK, one session per conversation, and serves a small turn API on a Unix
socket. It starts no chat platform and opens no bot database. It is meant for
runtimes without a chat bridge, such as a sandboxed site agent whose turn hook
would otherwise start a fresh `pi -p --mode json` every turn.

Compared with a `pi` process per turn or per session:

- A warm turn pays no Pi startup. The first event arrives within milliseconds.
- An extra idle session costs about 1 MB, against about 60 MB for a
  `pi --mode rpc` child.
- A conversation's first turn costs one session creation (tens of
  milliseconds).

The trade-off is that one crash or leak affects every session in the process,
and upgrading Pi means restarting the host.

Roadie's bot doesn't use the host yet. It keeps its own `pi --mode rpc`
children (see [Agent backend](agent-backend.md)).

## Command

```bash
roadie sessions serve --socket <path> --session-dir <dir> --cwd <dir> \
  [--model <provider/id>] [--idle-timeout <s>] [--approve | --no-approve]
```

| Option | Meaning |
| --- | --- |
| `--socket` | The Unix socket to listen on, created with mode `0600`. A stale socket file is replaced. If another process still answers on it, the host refuses to start. |
| `--session-dir` | Where the conversations' Pi session files go. |
| `--cwd` | The working directory of every session: tool paths, context files (`AGENTS.md`), project skills, prompt templates and extensions. |
| `--model` | The default model, as `provider/id` from Pi's model registry. Without it, Pi picks its own default (settings, then the first available model). |
| `--idle-timeout` | The number of seconds after which an idle session is disposed (default 600). Its next turn reopens it from its file. |
| `--approve` | Trust the project's local files in every session the host opens, whatever Pi's trust store says. Same meaning as Pi's `--approve`. |
| `--no-approve` | Ignore the project's trust-gated local files in every session. Same meaning as Pi's `--no-approve`. Pass at most one of the two flags. |

The host loads no Roadie plugins (`ROADIE_PLUGINS` is ignored) and no bot
config: it resolves no agent backend, opens no bot database and reads nothing
from the Roadie data directory. `roadie sessions serve` boots straight into the
host, without the rest of the CLI's setup.

The socket is created under `umask 177`, so it is `0600` from the moment it
exists. A socket directory the host creates is `0700`. SIGTERM or SIGINT aborts
running turns, disposes every session, removes the socket and exits 0.

**Which Pi.** The host loads Pi from the installed `pi`, not from Roadie's own
dependency. It resolves the `pi` on `PATH` (or `ROADIE_PI_BIN`) to its real
file. Package-manager shim scripts are followed. It then finds the
`@earendil-works/pi-coding-agent` package that file belongs to, and imports
that package's `dist/bundle/index.js`, so the host runs whatever Pi version the
install pins. Node's compile cache is turned on first
(`module.enableCompileCache()`), as Pi's CLI does.

**Pi configuration.** The host reads Pi's normal configuration: the agent
directory (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`) with its `auth.json`,
`models.json` and `settings.json`, plus the project's `.pi/` under `--cwd`.
Each session loads the same default resources the CLI loads: context files,
skills, prompt templates and extensions. It also loads the CLI's built-in
codemode, tool-search and MCP extensions, through `DefaultResourceLoader`
`extensionFactories`. Tools run with Pi's default allow, like `pi -p`.

**Project trust.** Some project resources need trust: `.pi/settings.json`,
`.pi/mcp.json`, `.pi/extensions`, `.pi/skills`, `.pi/prompts` and the other
files Pi's `docs/security.md` lists. `--approve` and `--no-approve` decide
trust for every session, like Pi's flags of the same name: `--approve` loads
those resources, `--no-approve` skips them. Without either flag, they load only
when the project has none, or when Pi's trust store (`trust.json` in the agent
directory) trusts `--cwd`. With nobody to prompt, the host never asks, so in a
fresh sandbox a project with trust-gated resources loads untrusted unless the
host runs with `--approve`.

**Node version.** The host runs on Node 22 or later. Everything
`roadie sessions serve` loads stays within Node 22 syntax (no `await using`),
and CI boots the built host on Node 22 and checks `/status`.

## Standalone bundle

A runtime that needs only the host doesn't have to install the whole
`@extrachill/roadie` package (about 220 packages: Discord, the database and
the rest, none of which the host loads). Each release also publishes a
single-file build of the host, next to the tarball:

- `roadie-session-host-<version>.mjs`: one ESM file for Node 22 or later
  (about 130 KB) with no runtime dependencies. Pi isn't in it: the bundle
  loads Pi from the installed `pi` (see **Which Pi** above), so the runtime
  needs `pi` on `PATH` or `ROADIE_PI_BIN`.
- `roadie-session-host-<version>.mjs.sha256`: its SHA-256, in `sha256sum`
  format.

The bundle takes the same flags as `roadie sessions serve`, without the
`sessions serve` prefix:

```bash
node roadie-session-host-<version>.mjs --socket <path> --session-dir <dir> --cwd <dir> \
  [--model <provider/id>] [--idle-timeout <s>] [--approve | --no-approve]
```

It runs from any directory, with no `node_modules` next to it.

**Pinning.** Pin the release version and the bundle's SHA-256, and check the
hash before installing:

```bash
ROADIE_VERSION=0.99.0
ROADIE_SESSION_HOST_SHA256=<sha256 from that release's .sha256 asset>
file=roadie-session-host-$ROADIE_VERSION.mjs
curl -fsSLO "https://github.com/Extra-Chill/roadie/releases/download/v$ROADIE_VERSION/$file"
echo "$ROADIE_SESSION_HOST_SHA256  $file" | sha256sum -c -
install -m 0644 "$file" /opt/roadie/session-host.mjs
```

Record the hash once, from the release's `.sha256` asset, and keep it in the
runtime's configuration next to the version. Don't fetch the `.sha256` at
install time: it then only proves the download wasn't truncated.

**Building it.** `pnpm --filter @extrachill/roadie run build:session-host
[--out <dir>]` (`cli/scripts/build-session-host.ts`) bundles
`cli/src/session-host/standalone.ts` with esbuild (`--platform=node
--format=esm --target=node22`, with a `createRequire` banner for bundled
CommonJS code) and writes the `.mjs` and its `.sha256`, by default to
`cli/release/`. The release package script (`scripts/release-package.sh`)
runs it and uploads both files as release assets. CI builds the bundle,
copies it alone into an empty directory, boots it on Node 22 with an
installed `pi`, gets `/status` and runs one turn against the fake model
server (`cli/src/session-host/session-host-bundle.e2e.test.ts`).

## API

The API is HTTP over the Unix socket. Request bodies are JSON. Turn responses
are NDJSON: one JSON object per line, split on `\n`.

```bash
curl --unix-socket /run/roadie/sessions.sock http://host/status
curl -N --unix-socket /run/roadie/sessions.sock http://host/turns \
  -d '{"conversation":"site-42","message":"Summarize the latest posts"}'
```

### `POST /turns`

```json
{
  "conversation": "site-42",
  "message": "Summarize the latest posts",
  "env": { "WP_TOKEN": "..." },
  "model": "anthropic/claude-sonnet-4-5",
  "deadline_ms": 120000,
  "append_system_prompt": ["You are working on site 42."],
  "images": ["/srv/site/uploads/screenshot.png"]
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `conversation` | yes | The conversation id (at most 512 characters). Each conversation has one session. |
| `message` | yes | The user message. Pi expands prompt templates, skill commands and extension commands, as it does for a `pi -p` prompt. |
| `env` | no | Extra environment for this turn's tool shells (string values). See [Per-turn environment](#per-turn-environment). |
| `model` | no | `provider/id`. It switches the session's model for this turn and later ones. It isn't saved as Pi's global default. |
| `deadline_ms` | no | Abort the turn after this many milliseconds. The turn then ends with `status: "timeout"`. |
| `append_system_prompt` | no | Text appended to the system prompt, for this turn only. |
| `images` | no | Image attachments, as absolute file paths. The host reads each file and infers its MIME type from the extension: `.png`, `.jpg`/`.jpeg`, `.gif` or `.webp`. They reach the model as image content in the user message, as `@/path/file.png` does for `pi -p`. |

A body that fails validation gets `400` with `{"error": "..."}`. So does a
turn whose image file is missing, unreadable or of an unsupported type: the
host rejects it before the turn starts. Otherwise the
response is `200` with `content-type: application/x-ndjson`, and the stream
contains:

1. **The session header,** as the first record, the same one `pi --mode json`
   prints first:
   `{"type":"session","version":3,"id":"<uuid>","timestamp":"...","cwd":"..."}`.
2. **Pi's session events,** in the same shapes `pi --mode json` prints, so an
   existing consumer parses them unchanged: `agent_start`, `turn_start`,
   `message_start`, `message_update`, `message_end`, `tool_execution_start`,
   `tool_execution_update`, `tool_execution_end`, `turn_end`, `agent_end`,
   `queue_update`, compaction and retry events, and finally `agent_settled`.
   As in JSON mode, `message_update` is delta-only: it carries `usage` and
   `assistantMessageEvent`, without the cumulative `message` or `partial`
   snapshots. Pi's
   [JSON event stream reference](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/json.md)
   describes every event.
3. **The turn result,** as the last record, once the session settles
   (`agent_settled`):

```json
{"type":"turn_result","status":"ok","reply":"Here is the summary..."}
```

| `status` | Meaning |
| --- | --- |
| `ok` | The run finished. `reply` is the final assistant text. |
| `error` | The model request failed, or the turn couldn't run (unknown model, no credentials, a session that wouldn't open). `error` carries the message. `reply` holds any text produced before the failure. |
| `aborted` | `POST /conversations/<id>/abort` stopped the turn. |
| `timeout` | The turn passed `deadline_ms` and was aborted. |
| `steered` | See below. This record is the whole response: `{"type":"turn_result","status":"steered"}`. |

**Mid-turn messages are steered.** If the conversation already has a turn
running, the new message is delivered into it with Pi's `steer()`. It enters
after the current assistant response and its tool calls, so the next model
request includes it. The response contains a single
`{"type":"turn_result","status":"steered"}`. The running turn's stream carries
the rest, including the steered message's `message_start`/`message_end` and the
final reply. The steered request's `images` go with the steered message. Its
`env`, `model`, `deadline_ms` and `append_system_prompt` are ignored.

If the client disconnects, it stops receiving events, but the turn runs on.
Use the abort endpoint to stop it.

### `POST /conversations/<id>/abort`

This aborts the conversation's running turn (`<id>` is URL-encoded) and waits
until Pi has stopped. The response is `{"aborted": true}`, or
`{"aborted": false}` when nothing was running. The turn's own stream ends with
`status: "aborted"`.

### `GET /status`

```json
{
  "pid": 4242,
  "pi_version": "1.4.0",
  "uptime_ms": 81234,
  "cwd": "/srv/site",
  "session_dir": "/srv/site/.sessions",
  "sessions": [
    { "conversation": "site-42", "session_id": "0199...", "session_file": "/srv/site/.sessions/site-42.jsonl", "busy": false, "idle_ms": 5120 }
  ]
}
```

`sessions` lists the live sessions only. A conversation whose session was
disposed after the idle timeout, or that has not had a turn since the host
started, isn't listed. Its file is still on disk.

## Session files

Each conversation persists to `<session-dir>/<conversation>.jsonl`. The file
name is the URL-encoded conversation id, or its SHA-256 when the encoded id is
longer than 200 characters. The files are Pi's normal session files (see Pi's
`docs/session-format.md`). They are the source of truth:

- **Restart:** a restarted host, or a session reopened after the idle timeout,
  continues the conversation from its file.
- **Replacement:** after each turn the host notes the file's inode, size and
  modification time. If the file differs before the conversation's next turn
  (for example, someone restored it from the site's conversation store), the
  host disposes the live session and reopens it from the file first.
- **New conversations:** Pi writes the file once the first reply exists.
- Pi appends to the file as it goes, so don't replace a file while its
  conversation has a turn running.

## Per-turn environment

The host's own process environment is the base for every tool shell. A turn's
`env` is layered over it for that conversation's shells. The host registers
Pi's bash tool (`createBashToolDefinition(cwd, { spawnHook })`) as `bash` in
the session's `customTools`, replacing the built-in tool, and the spawn hook
applies the conversation's current `env` before each command.

- `env` applies to the turn that carries it. A later turn without `env` runs
  with the host's environment alone.
- Another conversation never sees it: each session has its own hook and state.
- `env` doesn't change the host's process environment. Model credentials come
  from Pi's agent directory, not from `env`.
