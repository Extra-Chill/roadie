# Credential pools

Credential pools are Roadie's own account rotation: ordered pools of API keys
and provider subscriptions that LLM requests are billed through. One mechanism
covers a single shared subscription, a rotating shared pool, and per-person
subscriptions with per-person rotation. `roadie credentials import-subrouter`
moves existing subrouter accounts over.

Pools are **on by default**. `--no-credential-pools` (or
`ROADIE_CREDENTIAL_POOLS=0`) turns them off: Pi's own auth (its agent dir
`auth.json`, managed with `pi` on the host) applies, and `/credentials` is not registered.

## Configuring pools

```bash
roadie                                         # pools on, shared pool only
roadie --credentials per-person --thread-billing speaker
roadie --no-credential-pools                   # pools off
```

| setting | values | default |
| --- | --- | --- |
| `--no-credential-pools` / `ROADIE_CREDENTIAL_POOLS=0` | turn the pool store, the pool models and the Discord `/credentials` command off | on |
| `--credentials` / `ROADIE_CREDENTIALS` | `global`, `per-person`, `per-person-fallback` | `global` |
| `--thread-billing` / `ROADIE_THREAD_BILLING` | `owner`, `speaker` | `owner` |

A `--credentials per-person` or `per-person-fallback` value keeps pools on
even when `ROADIE_CREDENTIAL_POOLS=0`; only an explicit `--no-credential-pools`
wins over it.

## Modes

- **`global`** — every session bills to the `shared` pool. Single-operator
  servers: add your accounts to `shared` and stop reading.
- **`per-person`** — each session bills to its owner's pool. The owner is the
  first person to speak in a thread, recorded once. An owner with no accounts
  gets a clear error telling them to run `/credentials add`; nothing falls back silently.
- **`per-person-fallback`** — the owner's pool first, then `shared` as a
  fallback. Use it when some people have subscriptions and others draw from a
  team account.

A **person** is the `person` filter's `personId` when configured, otherwise
`<platform>:<actorId>` (e.g. `discord:532385681268408341`). Each person gets
their own pool directory under `<dataDir>/credentials/<poolId>/`, with its own
lock, so people never contend with each other and an OAuth refresh for one
person never races another's request.

## Thread billing

In per-person modes `--thread-billing` decides who pays a thread:

- **`owner`** (default) — the first speaker owns the session; everyone who
  talks in their thread bills to the owner's accounts. Right for pair work in
  one person's thread.
- **`speaker`** — each turn bills to whoever sent it. A thread can move
  between payers (and providers) as people take turns.

### What a speaker-billing hand-off costs

History is stored by the agent backend (Pi), not by the provider, so continuity holds: every
turn receives the full prior conversation, even across providers. The
tradeoffs:

- **Cache loss.** A switch of account or provider is a prompt-cache miss. The
  person taking over a long thread pays full input price for all of it; two
  people alternating providers never hit cache.
- **Reasoning does not cross providers.** Claude thinking blocks and OpenAI
  reasoning items cannot be replayed to the other provider; the next model
  sees answers and tool results, not the reasoning behind them.
- **Privacy.** Bob's turn sends the earlier conversation — including other
  people's messages — to bob's provider account. The thread says so once,
  with a notice when the payer first changes.
- **Turn granularity.** A turn never splits across accounts: tool follow-ups
  stay on the account that started the turn (see [Turn affinity](#turn-affinity)).

## The pool models

With pools on, Roadie writes one pool provider, `roadie`, into Pi's agent
directory (`<dataDir>/pi-agent` unless `ROADIE_PI_AGENT_DIR` is set), served
by a loopback proxy in the [agent service](agent-backend.md). Each agent
generation keeps its own proxy URL and Pi configuration while it drains.
Pi never sees a pool credential: each Pi process gets its own key, and the
proxy maps it to the session and swaps in the pool account's credentials.

Each named rotation is one model, `roadie/<rotation>`, selectable with
`/model`. A rotation is an ordered list of `provider/model` entries tried top
to bottom, and it may mix providers freely. Pi speaks Anthropic Messages to
the proxy; the proxy serves each entry in its own wire format:

- `anthropic/*`: forwarded as Anthropic Messages (OAuth shaping, betas).
- API-key providers (models.dev catalog providers like z.ai, or an account's
  `--base-url`): translated to OpenAI-compatible chat completions.
- `openai/*` on a ChatGPT subscription: translated to Codex Responses.

A candidate that fails before its answer starts (a 429, an auth or quota
failure, a 5xx, a network error) falls through to the next. A 429 also cools
the account down (honoring `retry-after`, else 60 seconds); when the last
`credentials usage` report shows the account's plan exhausted with a later
reset, the cooldown runs until that reset. When no candidate is left, the
error (`no usable account in pools <ids> for <rotation>`) is a 429 if some
account is only rate limited, else a 401. It lists each account the rotation
can use with its state, the soonest reset among the rate-limited ones (a plan
reset from the usage report, else the cooldown; accounts whose OAuth refresh
was rejected never reset on their own and show as `needs re-login`), and the
pool's other providers by state, e.g.
`(#4d05411c: needs re-login; chubes@extrachill.com: plan limit, resets
2026-12-11T03:00:00.000Z; next reset 2026-12-11T03:00:00.000Z; other providers:
openai-codex: 2 exhausted until 2026-12-10T07:27:00.000Z)`. Other errors, such
as a 400 for a malformed request, go back to the client. Set rotations with
`roadie credentials rotation set <name> <provider/model> ...`. For example,
`zai-coding-plan/glm-5.3-flash opencode-go/glm-5.3-flash openai/gpt-6-luna
anthropic/claude-sonnet-5-5` tries each in turn behind `roadie/<name>`. A key
is only ever sent to its own provider.

Translated thinking comes back unsigned, so Pi replays it to the next request
as plain text, the same way it treats another model's thinking.

A rotation owned by the pool can be flagged `hidden`
(`roadie credentials rotation set <name> ... --hidden`): it stays routable
(every mechanism below keeps working) but the pool leaves it out of the
`/model` menu, so plumbing rotations for Homeboy cooks don't clutter the
picker. See the CLI section for the full flag semantics.

## Managing accounts

### `/credentials` (Discord)

Registered only when pools are on. Everything replies ephemerally: nothing
about credentials is ever posted in a channel, and keys are only ever entered
in a modal.

- `/credentials list` — accounts and rotations in your pool (no secrets)
- `/credentials usage` — per-account plan usage (% used and reset per window),
  state and cooldown, the same report as `roadie credentials usage`
- `/credentials add` — open the provider picker, then add an API key (private
  modal, with an optional base URL override) or an Anthropic/ChatGPT subscription
  (OAuth authorize URL, then paste the code or redirect URL into a modal)
- `/credentials remove account:<id>` — remove an account
- `/credentials reorder account:<id> position:<n>` — move an account in the
  pool order (the router's tiebreaker within one provider)

In per-person modes the command manages **your own pool**. Writing to
`shared` requires admin capability (server administrator, or the identity
hook's `admin`).

### `/credentials add`

`/credentials add` is registered only while pools are on and never touches Pi's `auth.json`. The provider
picker lists the models.dev catalog; Anthropic and OpenAI offer both subscription
OAuth and API-key options. An admin can use `/credentials add pool:shared` to
carry the shared-pool target through every picker step. The writes go through the same handlers as
`/credentials`: in `global` mode accounts land in `shared` (admin only), in
per-person modes they land in the caller's pool. Every reply is ephemeral.

### CLI (operators)

`roadie credentials usage [--pool <poolId>] [--json]` probes subscription usage
without inference. It reports each account's windows, reset times and state;
unsupported providers and failed lookups are `unmeasured`, while rejected
credentials are `auth_failed`. OAuth tokens are refreshed under the pool lock.
Anthropic extra-usage enablement and spend-limit status are reported separately,
and an account the router has cooled after a 429 carries `cooling_until`.
Accounts show a stable non-secret name here and in `list`: the label, else the
stored login email, else a ChatGPT token's login email, else `#<id prefix>`. The
email is stored at Anthropic login (from the OAuth profile), by
`import-opencode`/`import-subrouter` from the entry's `email`, and by `usage`
when the profile returns one for an account that has none.

With a remote pool configured, usage calls the authenticated pool-admin
`GET usage?pool=<poolId>` route; tokens never leave the host. JSON is a capacity
object with `state`, `remaining`, `limit`, `unit`, `reset_at`, `scope` (the pool id)
and `accounts`. Remaining is percent headroom on the best measured account,
not a sum of unrelated plan quotas; an incompletely measured pool is not
classified as exhausted. Each report appends timestamped, secret-free account
windows to `credentials/<poolId>/usage.jsonl` on the pool host, rotating at 1 MiB
with one previous segment retained.

```bash
roadie credentials list --pool <poolId>
roadie credentials usage --pool <poolId> [--json]
echo <key> | roadie credentials add-key --provider <provider> [--pool <poolId>] [--base-url <url>]
echo '{"access":"...","expires":<ms>}' | roadie credentials add-access-token --provider <openai-codex|anthropic|xai> [--pool <poolId>] [--label <label>]
roadie credentials login <anthropic|openai-codex> --pool <poolId>
roadie credentials remove <id> --pool <poolId>
roadie credentials rotation set <name> <provider/model> ... --pool <poolId> [--description <text>] [--hidden|--shown]
roadie credentials import-subrouter
```

Rotations are stored in `rotation.json` as `name: { entries: [...], description?: text, hidden?: true }`.
Legacy arrays are read and migrated on the next write. `--description` explains
when to pick a tier; omitting it preserves the existing description and
`--description ''` clears it. Both CLI and `/credentials list` show it.
`--hidden` keeps the rotation fully routable (`roadie/<name>`, `ROADIE_PI_MODEL`,
Homeboy cooks, stored channel/session choices) but leaves it out of the Discord
`/model` picker; `--shown` undoes it, and passing neither preserves the current
value like `--description`. `/credentials list` marks hidden rotations. When
every rotation is hidden, the picker falls back to showing all of them rather
than an empty menu. Like the rotation list itself, the picker reads the flag
from the catalog loaded when the agent service starts. Restart the agent
service (or the client agent services of a remote pool) after changing it.

The local and remote pool catalogs carry the same entries and descriptions.
New sessions include a deterministic `model-rotations` system prompt section
with the fallback order, purpose and `--model roadie/<name>` selection hint.
Disable or replace `model-rotations` using the host prompt config. Pools disabled
or an empty catalog produce no section. Pi agent dirs put the purpose in each
model's display `name` (the model ID and proxy routing stay unchanged).
Pi's model picker displays that name. The currently installed Pi's
`--list-models` table prints only IDs, not display names or descriptions.

`list`, `add-key`, `login` and `remove` manage the pool host's accounts when
this Roadie uses a remote pool (see below).

### Person MCP credentials

Operators can manage the tokens used by the `person` filter's `mcpServers`
entries separately from model accounts:

```bash
roadie credentials mcp list --person <key>
roadie credentials mcp set --person <key> --credential <name> < token.json
roadie credentials mcp remove --person <key> --credential <name>
```

The person key is the host `personId` or `<platform>:<actorId>`. `set` reads
OAuth token JSON from stdin: `access_token` is required; `refresh_token`,
`expires_in` (seconds), `token_endpoint`, `client_id` and `client_secret` are
optional. The credential name matches the server entry's `credential` (or its
server name when omitted there). `list` prints names only, never tokens.

## Remote pool

One pool can serve many machines. A **pool host** runs the pool with no chat
platform and no agent backend:

```bash
roadie credentials client add mac-bot                # prints the client key once
roadie credentials client add mac-bot-admin --admin  # a key that may also manage accounts
roadie credentials serve --host 100.64.0.5 --port 47120
```

Accounts, OAuth refresh, rotation and 429 cooldowns live only on the host, so
each refresh token has exactly one holder. Every client is registered with
`roadie credentials client add <name> [--pools <id,id>]`; the host stores only
a hash of the key. `roadie credentials client list` lists registrations without
keys; `roadie credentials client remove <name>` revokes a key on the next request.

The local bot's pool proxy accepts `ROADIE_POOL_PROXY_HOST` (default loopback)
and `ROADIE_POOL_PROXY_PORT` (default an ephemeral port). Set a fixed port for
external clients. Headless `credentials serve` requires a fixed port, supplied
by `--port` or `ROADIE_POOL_PROXY_PORT`; `--host` overrides
`ROADIE_POOL_PROXY_HOST`. Expose it only on a trusted network or behind an
appropriately secured proxy.

### Standalone Pi clients

A standalone Pi process can bill to a registered client's pools without running
a Roadie chat bot. On the pool host, generate its model configuration:

```bash
roadie credentials client add workstation --pools shared
roadie credentials client pi-agent-dir ./workstation-agent --base-url http://100.64.0.5:47120 --pools shared
```

Copy the generated agent directory to the client. Run Pi there with
`PI_CODING_AGENT_DIR` pointing to it and `ROADIE_PI_KEY` holding the key printed
by `client add`. The generated `models.json` offers one `roadie/<rotation>`
model per rotation. Requests authenticate with `x-roadie-key` and bill to the
client's registered pools, not a chat session owner.

### OpenAI-compatible clients

Apps that only speak OpenAI Chat Completions, such as WordPress Studio's Local
LLM provider, can use the pool too. Register a client, then give the app the
pool host's address (`http://100.64.0.5:47120`, or with `/v1`) and the client
key as its API key:

- `GET /v1/models` lists the rotations shown in pickers, with their context
  window and whether they read images.
- `POST /v1/chat/completions` runs one, with the same routing, failover and
  billing as any other request. Prompt caching and adaptive thinking are set up
  for the client, and `reasoning_effort` picks the thinking level.
  Conversations are told apart by their system prompt and first message; a
  client that runs identical ones side by side can name each with
  `prompt_cache_key`.

Claude's signed thinking reaches the client as `reasoning_details`. A client
that sends those back unchanged, as Pi does, keeps Claude's reasoning across
tool calls; with any other client, Claude continues without it.

#### Pool host bundle

A sandbox or other runtime that only needs the pool host doesn't have to
install `@extrachill/roadie`. Each release publishes, next to the session host
bundle ([session host](session-host.md#standalone-bundle)):

- `roadie-pool-host-<version>.mjs`: one ESM file for Node 22 or later with no
  runtime dependencies (the pool proxy's model translation is built in; it
  needs no `node_modules` and no installed Pi). It loads no chat platform, bot
  database or agent backend.
- `roadie-pool-host-<version>.mjs.sha256`: its SHA-256, in `sha256sum` format.
  Pin the version and hash as for the session host bundle.

It serves the headless verbs only, with the same flags as `roadie
credentials ...` (the leading `credentials` may be left out). The data dir is
`ROADIE_DATA_DIR` (default `~/.roadie`):

```bash
export ROADIE_DATA_DIR=/var/lib/roadie-pool
node roadie-pool-host-<version>.mjs credentials client add sandbox --pools shared   # prints the key once
echo '{"access":"...","expires":<ms>}' | node roadie-pool-host-<version>.mjs credentials add-access-token --provider openai-codex
echo <key> | node roadie-pool-host-<version>.mjs credentials add-key --provider anthropic
node roadie-pool-host-<version>.mjs credentials rotation set gpt openai/gpt-5.4
node roadie-pool-host-<version>.mjs credentials client pi-agent-dir ./pi-agent --base-url http://127.0.0.1:47120 --pools shared
node roadie-pool-host-<version>.mjs credentials serve --port 47120
```

Run the bundle as a privileged user that owns `ROADIE_DATA_DIR`, and Pi as an
unprivileged user with `PI_CODING_AGENT_DIR=./pi-agent` and `ROADIE_PI_KEY`
set to the client key: Pi never reads a credential. `pnpm --filter
@extrachill/roadie run build:pool-host [--out <dir>]`
(`cli/scripts/build-pool-host.ts`) builds it from
`cli/src/credentials/pool-host-standalone.ts`; `scripts/release-package.sh`
uploads it with the other release assets.

#### Externally refreshed accounts

OpenAI's refresh tokens are single-use: a sandbox that pauses, is recycled or
crashes can lose a rotated refresh token and sign the person out. So the
system that owns the sign-in keeps the refresh token and hands the pool host
only a current access token:

```bash
echo '{"access":"<access token>","expires":<epoch ms>}' | \
  roadie credentials add-access-token --provider <openai-codex|anthropic|xai> [--pool <poolId>] [--label <label>]
```

This stores an `oauth` account with no refresh token (`"refresh": null` in
`accounts.json`) in this host's own pool (it refuses to run with
`ROADIE_POOL_URL` set). For `openai-codex` the ChatGPT account id is read from
the access token, as at login, and a token without one is refused.

- The pool serves the account while `expires` is in the future and never
  sends a refresh request for it.
- Once it has expired it is skipped, like a cooling account. If nothing else
  in the rotation is usable, the 401 names the account as expired and
  externally refreshed.
- Importing again replaces the access token in place (same account id,
  position and history), with no host restart: for `openai-codex` the account
  with the same ChatGPT account id (a logged-in account with that id becomes
  externally refreshed); for `anthropic` and `xai`, the externally refreshed
  account with the same `--label`. Without a label they are always added.
- `credentials list`, `credentials usage` and `/credentials` show these
  accounts as `externally refreshed`; `usage` reports an expired one as
  `auth_failed`.

### Roadie bot clients

A Roadie bot uses the host instead of its local pool with:

| variable | value |
| --- | --- |
| `ROADIE_POOL_URL` | the host's base URL, e.g. `http://100.64.0.5:47120` |
| `ROADIE_POOL_KEY_FILE` | file holding the bot's client key; model requests use it |
| `ROADIE_POOL_ADMIN_KEY_FILE` | optional: file holding an `--admin` client key; `/credentials` and the `roadie credentials` account verbs use it |

The bot fetches the host's catalog at startup. If the host is unreachable
(it is down, or the bot started before the tailnet came up), the bot retries
with backoff for up to five minutes before it starts without the pool. A host
that answers but refuses the bot's key fails at once.

With `ROADIE_POOL_ADMIN_KEY_FILE` set, `/credentials` on the bot
add, list, reorder and remove the host's accounts. The OAuth code exchange
runs on the host, so the token never reaches the bot. Without it those
commands report the host and the `client add <name> --admin` fix, and write
nothing locally.

An admin client manages only the pools in its own `pools` list. The host
serves the admin API under `/roadie/pool/admin/`, authenticated by
`x-roadie-key`:

| route | body / query |
| --- | --- |
| `GET accounts?pool=<id>` | accounts (no secrets) and rotations |
| `POST accounts/api-key` | `{pool, provider, key, label?, baseURL?}` |
| `POST oauth/start` | `{pool, provider: anthropic \| openai-codex, label?}` → `{flowId, authorizeUrl}` |
| `POST oauth/complete` | `{pool, flowId, input}` (the pasted `code#state` or redirect URL) |
| `DELETE accounts/<id>?pool=<id>` | `{removed}` |
| `POST accounts/reorder` | `{pool, accountId, position}` |

Every request on one client key bills to that client's pools, so a remote
pool serves one person or one team. Per-person routing (`--credentials
per-person`) is a local-pool feature: a multi-person server keeps its own
pool.

## Model limits and capabilities

The pool asks Anthropic and ChatGPT for model limits and capabilities using its
accounts. It uses models.dev for anything those endpoints don't report, and
keeps the last good answer if a refresh fails. Pi uses its own defaults when
neither source gives a value. A rotation uses the smallest published limits of
its entries and advertises images only if every entry accepts them.

Update the pool host before its bots so the bots can read these values from the
host's catalog. Restart the bots (or regenerate a standalone Pi agent directory)
to pick up changes in `models.json`.

## Any-provider API keys and the models.dev catalog

API keys are not limited to a hardcoded provider list. When you add a key, the
free-text provider id is validated against the [models.dev](https://models.dev)
catalog (cached under `<dataDir>/credentials/models-dev.json` and refreshed
periodically). How a key is served:

1. Anthropic keys on the Anthropic Messages wire;
2. any other provider as OpenAI-compatible against the account's `baseURL`
   override — for custom endpoints and self-hosted gateways — else the
   catalog's `api` URL;
3. a provider with neither is unsupported, with a clear error.

Typos get the closest catalog names as suggestions. The `baseURL` override
always wins over the catalog, and a `baseURL` bypasses catalog validation —
a custom endpoint is exactly the case the catalog cannot know.

## Subscriptions: Anthropic and ChatGPT

`/credentials add` (or `roadie credentials login anthropic`) runs
the Claude Pro/Max OAuth flow: an authorize URL with PKCE, then the code
pasted back into a modal. Tokens are stored per pool, refreshed under that
pool's lock shortly before expiry, and requests are shaped the way Claude Code
sends them (system prefix, beta headers, tool-name round-trip).

A ChatGPT subscription is added through `/credentials add` on Discord (choose OpenAI,
then the ChatGPT subscription), or imported from subrouter or OpenCode (below)
(#198). It is stored under the `openai-codex` provider id and serves the
`openai/<model>` entries of rotations; the proxy translates them to ChatGPT's
Codex Responses endpoint with the account's bearer token and
`chatgpt-account-id`.

A SuperGrok subscription is imported from an OpenCode `xai` OAuth login
(`auth.json` or `xai-oauth-accounts.json`), stored as `xai`, and serves rotation
entries such as `xai/grok-4.6`. Requests use bearer authentication on
`https://api.x.ai/v1/chat/completions`. Interactive xAI login is not supported.
Refresh runs under the pool lock and persists the rotated refresh token.
Because xAI refresh tokens are single-use, stop using the source OpenCode
login after import: two independent holders cannot safely refresh it.
HTTP 429 and xAI's 402 balance-exhausted / 403 spending-limit responses cool
the account down and fail over to the next candidate.

Only these subscriptions are supported; other providers' subscriptions are
not (their OAuth is not public).

## Importing from subrouter

```bash
roadie credentials import-subrouter
```

Copies `~/.subrouter/auth.json` accounts and presets into the `shared` pool:
Anthropic and xAI OAuth accounts, ChatGPT subscriptions (the `openai` OAuth entry,
imported under the pool's `openai-codex` id), API keys for any
catalog-resolvable provider, and each preset as a same-named rotation
(`#variant` suffixes stripped; `openai/<model>` entries are kept as they are
and served by the imported subscription). The run is idempotent —
accounts already present are reported and skipped — and strictly read-only on
subrouter files. `roadie credentials import-opencode --opencode-data <dir>`
imports an OpenCode install's `auth.json` and `<provider>-oauth-accounts.json`
rotation files with the same rules, read-only on OpenCode files.

## Turn affinity

The router holds a session's live route — pool, account, provider and model —
from the first request of a turn until the session goes idle, so tool
follow-ups stay on one account (and, on mixed-provider rotations, one
provider). The route is held in `<dataDir>/credentials/routes.json` and only
moves when the held account itself fails (a 429 cooldown or a failed OAuth
refresh); the answering candidate is then re-pinned for the rest of the turn.
A TTL of 30 minutes bounds a missed idle event. Requests without a session
resolve candidates fresh, exactly as before.

## Person filter: `credentialPool`

The `person` filter (see [Plugins and hooks](../README.md#plugins-and-hooks))
may return `credentialPool` for a person:

```js
roadie.addFilter('person', async () => ({
  allowed: true,
  personId: 'wp:17',
  capabilities: new Set(['sessions']),
  permissions: [],
  credentialPool: 'shared',
}))
```

The override redirects everything that person bills: their pool becomes the
named pool instead of the derived one. Uses: put a team on one pool, pin a
guest to `shared`, or (combined with per-person mode) deny someone their own
billing entirely. The field is optional; an invalid pool id is ignored.

## Security

**Read this before enabling per-person modes.**

Whenever pools are on, proxy-key isolation is on: the bot's pool proxy holds
provider credentials, and Pi processes receive only per-process proxy keys.
Refresh tokens and API keys do not enter Pi through pool routing.

Credentials still live as files under `<dataDir>/credentials/` (mode 0600,
one directory per pool). By default tool shells run as the bot's OS user,
so **an agent with filesystem access can still read every pool's keys and
tokens**. File permissions protect against other OS users, not the bot's own
user. Proxy keys alone are not an OS security boundary.

- `global` mode is unaffected in practice: the credentials are the operator's
  own, the same exposure as Pi's own `auth.json`.
- **Per-person servers should deny the `shell` capability to non-admins
  through the `person` filter** (`capabilities: new Set(['sessions'])`, no `'shell'`),
  and keep `!` shell-prefixed messages and similar power tools admin-only.

Tool shells can additionally run as an unprivileged user (below). Until that
is configured and credential files are inaccessible to the agent user, treat
shell access as credential access. Denying the chat `shell` capability does not
by itself isolate the agent backend's filesystem tools.

### `--isolate-shells <user>` (opt-in OS isolation)

`roadie --isolate-shells <user>` (or
`ROADIE_ISOLATE_SHELLS=<user>`) makes every agent tool shell run as the given
unprivileged user instead of the bot's own OS user. Off by default: with the
flag unset, Pi runs its default shell.

Roadie writes a shell wrapper to `<dataDir>/bin/isolated-shell/bash` (mode
0755, root-owned). Pi takes its tool shell from `shellPath` in its agent dir's
`settings.json`, so Roadie writes the wrapper path there when it owns that dir
(and refuses Pi sessions when it does not); every bash tool call goes through
the wrapper. The wrapper uses util-linux `setpriv`
(`--reuid`/`--regid`/`--init-groups`/`--no-new-privs`) to drop to the agent
user and `env -i` to replace the environment with a fixed allowlist:
`PATH` (a fixed value, not inherited), `HOME` (the agent user's home),
`TERM`, `LANG`, and the `ROADIE_*` attribution vars, `ROADIE_SESSION_ID` and
`ROADIE_AGENT_TOKEN` from #144. Nothing else is inherited — `ROADIE_DB_*`,
`ROADIE_SERVICE_TOKEN_FILE`, `ROADIE_AGENT_TOKEN_SECRET` and provider keys
never reach a tool shell, and the Pi process's `/proc/<pid>/environ` is
unreadable for the agent user.

Requirements, checked at startup (the bot fails fast with a clear message):

- Linux with `setpriv` and `bash` on `PATH` (util-linux).
- The bot runs as root, or with `CAP_SETUID` + `CAP_SETGID` (for example
  `AmbientCapabilities=CAP_SETUID CAP_SETGID` in its service unit).
- The agent user exists (`useradd --system --create-home ...`).

Directory layout the startup check (and an operator should) confirm:

- Project directories are readable **and writable** by the agent user — a
  shared group plus setgid directories:
  `chgrp <agent-group> <project> && chmod 2770 <project>`.
- `<dataDir>` (including Pi's agent dir and the pool files under
  `<dataDir>/credentials/`) are **not** readable by the agent user (root-owned,
  mode 0700).

What isolation costs: root-owned tools and credentials — `gh auth`, ssh keys,
cloud CLIs — are gone from tool shells unless they are provisioned for the
agent user too. That is the point (per-person servers no longer expose the
operator's identity to every session), and it is why this is opt-in per
server.
