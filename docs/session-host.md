# Headless session host

`roadie sessions serve` runs many Pi sessions in one Node process through Pi's
SDK, one session per conversation, and serves wp-coding-agents' turn contract,
`wca-turn/1`, on a Unix socket. It starts no chat platform and opens no bot
database. It is meant for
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

Roadie's bot uses a separate [agent service](agent-backend.md) that keeps
`pi --mode rpc` children. It does not use this SDK host or its turn API.

## Command

```bash
roadie sessions serve --socket <path> --session-dir <dir> --cwd <dir> \
  [--model <provider/id>] [--idle-timeout <s>] [--approve | --no-approve] \
  [--session-restore-command <cmd>] [--session-save-command <cmd>] [--session-list-command <cmd>]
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
| `--session-restore-command` | The session store's restore command. See [Session store](#session-store). |
| `--session-save-command` | The session store's save command. |
| `--session-list-command` | The session store's list command, run once in the background at startup; a restore waits for it. It needs `--session-restore-command`. |

The host loads no Roadie plugins (`ROADIE_PLUGINS` is ignored) and no bot
config: it resolves no agent backend, opens no bot database and reads nothing
from the Roadie data directory. `roadie sessions serve` boots straight into the
host, without the rest of the CLI's setup.

The socket is created under `umask 177`, so it is `0600` from the moment it
exists. A socket directory the host creates is `0700`. SIGTERM or SIGINT aborts
running turns, finishes pending session saves, disposes every session, removes
the socket and exits 0.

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
and CI boots the built host on Node 22 and checks `/v1/status`.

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
  [--model <provider/id>] [--idle-timeout <s>] [--approve | --no-approve] \
  [--session-restore-command <cmd>] [--session-save-command <cmd>] [--session-list-command <cmd>]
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
CommonJS code, and Roadie's version built in for `/v1/status`) and writes
the `.mjs` and its `.sha256`, by default to
`cli/release/`. The release package script (`scripts/release-package.sh`)
runs it and uploads both files as release assets, next to the standalone
pool host bundle (`roadie-pool-host-<version>.mjs`, see
[credential pools](credential-pools.md#pool-host-bundle)). CI builds the bundle,
copies it alone into an empty directory, boots it on Node 22 with an
installed `pi`, gets `/v1/status` and runs one turn against the fake model
server (`cli/src/session-host/session-host-bundle.e2e.test.ts`). It then runs
the turn contract's conformance script against the bundle (see
[Conformance](#conformance)).

## API

The host implements wp-coding-agents' turn contract, `wca-turn/1`
([`docs/turn-contract.md`](https://github.com/Extra-Chill/wp-coding-agents/blob/trunk/docs/turn-contract.md)
in wp-coding-agents). The contract is the reference; this section covers what
the host does under it. Every route is under `/v1/`, over HTTP on the Unix
socket. Request bodies are JSON. Turn responses are NDJSON
(`application/x-ndjson`): one JSON object per line, flushed as it's produced.

```bash
curl --unix-socket /run/roadie/sessions.sock http://host/v1/status
curl -N --unix-socket /run/roadie/sessions.sock http://host/v1/turns \
  -d '{"conversation":"site-42","message":"Summarize the latest posts"}'
```

### `POST /v1/turns`

```json
{
  "conversation": "site-42",
  "message": "Summarize the latest posts",
  "images": ["/srv/site/uploads/screenshot.png"],
  "system_prompt_append": ["You are working on site 42."],
  "model": "anthropic/claude-sonnet-4-5",
  "deadline_ms": 120000,
  "env": { "WP_TOKEN": "..." },
  "persist": true
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `conversation` | yes | The conversation ID: 1–191 letters, digits, `.`, `_`, `:` or `-`. Each conversation has one session. |
| `message` | yes | The user message, non-empty. Pi expands prompt templates, skill commands and extension commands, as it does for a `pi -p` prompt. |
| `images` | no | Image attachments, as absolute file paths. The host reads each file and infers its MIME type from the extension: `.png`, `.jpg`/`.jpeg`, `.gif` or `.webp`. They reach the model as image content in the user message, as `@/path/file.png` does for `pi -p`. |
| `system_prompt_append` | no | Text appended to the system prompt, for this turn only. |
| `model` | no | `provider/id`. It switches the session's model for this turn and later ones. It isn't saved as Pi's global default. |
| `deadline_ms` | no | A positive integer. The turn is aborted after this many milliseconds and ends with `timeout`. |
| `env` | no | Extra environment for this turn's tool shells (string values). See [Per-turn environment](#per-turn-environment). |
| `persist` | no | Default `true`. `false` makes the conversation ephemeral: the turn runs on Pi's in-memory `SessionManager`, writes no session file, never restores or saves, and the conversation is forgotten when the turn ends. |
| `tools` | no | The only tools this turn may run, by name; `[]` allows none. The host refuses any other call, whatever the model or an extension does, and the message is sent as plain text: no prompt templates, skill commands or extension commands. Without it, the turn has all the session's tools. |

An unknown field, an invalid field or a body that isn't a JSON object gets
`400` with `{"error": "..."}`. So does a turn whose image file is missing,
unreadable or of an unsupported type: the host rejects it before the turn
starts. Otherwise the response is `200` with an NDJSON stream. Its last
record is always one `turn_result`; every record before it is a `say` or a
`step`. Pi's raw events aren't streamed.

| Record | Meaning |
| --- | --- |
| `{"type":"say","text":"…"}` | The text of an assistant message that calls tools: what the agent says it's about to do. |
| `{"type":"step","kind":"tool","tool":"bash","label":"…"}` | A tool call, when Pi starts running it. |
| `{"type":"step","kind":"thinking","label":"Thinking"}` | The model started thinking. |
| `{"type":"step","kind":"compaction","label":"Compacting the conversation"}` | Pi started compacting the conversation. |
| `{"type":"step","kind":"retry","label":"Retrying the model request"}` | Pi is retrying a failed model request. |
| `{"type":"turn_result","status":"…","reply":"…","error":"…"}` | How the turn ended. |

Tool step labels are the same lines the WordPress.com turn hook showed:

| Tool | Label |
| --- | --- |
| `bash` | `Running <first line of the command, at most 50 characters>` |
| `read`, `edit`, `write` | `Reading`, `Editing` or `Writing <file name>` |
| `ls` | `Listing <directory name>`, or `Listing files` without a path |
| `grep` | `Searching for <pattern>` |
| `find` | `Finding <pattern>` |
| any other | `Using <tool>` |

A step identical to the previous step isn't repeated.

| `status` | Meaning |
| --- | --- |
| `ok` | The agent ended its turn with a final message. `reply` is that message's text. |
| `error` | The turn couldn't run (unknown model, no credentials, a session that wouldn't open, a failed restore) or didn't end with a final message: the model request failed, the reply was cut off at the length limit, or it stopped for a tool call. `error` carries the message. |
| `aborted` | `POST /v1/conversations/<id>/abort` stopped the turn. |
| `timeout` | The turn passed `deadline_ms` and was aborted. |
| `steered` | See below. This record is the whole response. |

`reply` is non-empty only when `status` is `ok`.

**Mid-turn messages are steered.** If the conversation already has a turn
running, the new message is delivered into it with Pi's `steer()`. It enters
after the current assistant response and its tool calls, so the next model
request includes it. The response is a single
`{"type":"turn_result","status":"steered","reply":""}`. The running turn's
stream and result cover both messages. The steered request's `images` go with
the steered message. Its `env`, `model`, `deadline_ms`,
`system_prompt_append` and `persist` are ignored. If the running turn is
ending and can't take the message, or its `tools` differ from the request's,
the request waits for it and then runs as a turn of its own.

If the client disconnects, it stops receiving records, but the turn runs on.
Use the abort endpoint to stop it.

### `POST /v1/conversations/<id>/abort`

This aborts the conversation's running turn (`<id>` is URL-encoded) and waits
until Pi has stopped. The response is `{"aborted": true}`, or
`{"aborted": false}` when nothing was running. The turn's own stream ends with
`status: "aborted"`.

### `POST /v1/flush`

This waits until every pending session save has finished, retrying saves that
failed, and returns `{"flushed": true}`. When a save still fails, the response
is `500` with `{"flushed": false, "error": "..."}`. Run it before pausing,
snapshotting or replacing the machine.

### `GET /v1/status`

```json
{
  "contract": "wca-turn/1",
  "implementation": { "name": "roadie-session-host", "version": "0.100.0" },
  "harness": { "name": "pi", "version": "1.4.0" },
  "uptime_ms": 81234,
  "conversations": [
    { "conversation": "site-42", "busy": false, "saving": false, "idle_ms": 5120 }
  ]
}
```

`implementation.version` is Roadie's version and `harness.version` is the
installed Pi's. `conversations` lists every conversation with a live session,
a running turn or a save in progress. A conversation whose session was
disposed after the idle timeout, or that has not had a turn since the host
started, isn't listed. Its file is still on disk.

## Session files

Each conversation persists to `<session-dir>/<conversation>.jsonl`. The file
name is the URL-encoded conversation ID (a `:` becomes `%3A`), or its SHA-256
when the encoded ID is longer than 200 characters. The files are
Pi's normal session files (see Pi's `docs/session-format.md`). Locally they
are the source of truth:

- **Restart:** a restarted host, or a session reopened after the idle timeout,
  continues the conversation from its file.
- **Replacement:** after each turn the host notes the file's inode, size and
  modification time. If the file differs before the conversation's next turn,
  the host disposes the live session and reopens it from the file first.
- **New conversations:** Pi writes the file once the first reply exists.
- Pi appends to the file as it goes, so don't replace a file while its
  conversation has a turn running.

Ephemeral turns (`persist: false`) write no file. Their Pi session ID is the
conversation ID, so an extension can tell which conversation it runs in. An ID
with `:`, or with punctuation at either end, isn't a valid session ID, and Pi
makes one up instead.

## Session store

The caller's session store keeps a copy of each session file elsewhere, so a
conversation survives the machine being replaced. It's configured as three
shell commands; wp-coding-agents' store is
`wp coding-agents session pull|push|list`. Each command runs as
`/bin/sh -c '<command> "$1"' sh <conversation>`, so the conversation ID is
appended as its last argument; a command that uses `$1` itself isn't
appended to. list runs without it. Without
`--session-restore-command` and `--session-save-command`, the host keeps only
its local files.

| Command | Contract |
| --- | --- |
| `--session-restore-command` | Writes the stored session to stdout. Exit `3`: none stored, so the conversation is new. Any other non-zero exit: the store failed. |
| `--session-save-command` | Reads the session from stdin and stores it. |
| `--session-list-command` | Prints the ID of every stored conversation, one per line. |

- **Restore** runs before a conversation's turn when it has no live session
  and no local file. The host writes stdout to the session file atomically
  (a temporary file, then a rename). Exit `3`, or empty output, starts a new
  conversation. Any other failure ends the turn with `error` before anything
  is sent to the model.
- **List** runs once, in the background, at startup: the host answers
  before it finishes, and a restore waits for it. A conversation it didn't
  print skips restore. If list fails, the host logs it and restores every new
  conversation.
- **Save** runs after every turn that wrote to the session file, whatever its
  status. It runs in the background after the `turn_result` is written, so it
  never delays the reply. Saves of one conversation run one at a time, each
  reading the file as it is when it starts, so the latest state is saved last.
  The conversation shows `saving: true` in `/v1/status` until it finishes. A
  failed save is logged and retried at the next save or flush.
- **SIGTERM** (or SIGINT) finishes pending saves before the host exits.
- Ephemeral turns never restore or save.

## Conformance

wp-coding-agents' `tests/turn-contract/conformance.py` checks an
implementation against the contract. CI downloads it at a pinned commit and
runs it against the standalone bundle on Node 22, with the script's own fake
store as the session store commands
(`python3 conformance.py store <dir> restore|save|list`) and the fake model
server (`cli/src/session-host/session-host-conformance.e2e.test.ts`). The fake
model server holds its reply for 3 seconds when the latest user message
contains `[slow]`, and stops early when the client hangs up, so the script
can steer and abort a running turn. To run it locally:

```bash
curl -fsSLo /tmp/conformance.py \
  https://raw.githubusercontent.com/Extra-Chill/wp-coding-agents/53fdc0394ce87c9f464fd919581334e01edfdc48/tests/turn-contract/conformance.py
cd cli && ROADIE_TURN_CONFORMANCE_SCRIPT=/tmp/conformance.py NODE_ENV=test \
  pnpm exec vitest run src/session-host/session-host-conformance.e2e.test.ts
```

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
