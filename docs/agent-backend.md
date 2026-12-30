# Agent backend

Roadie's session runtime talks to an *agent backend* through an interface: session operations, catalog listings (providers, models, agents, commands), auth, MCP and a merged event stream. **Pi** (`pi` coding agent) implements it (#177): each session is a `pi --mode rpc` child of a separate Roadie agent service. The bot connects over a `0600` Unix socket in the Roadie data directory.

## Running Pi

- **Version gate.** Roadie needs the `pi` binary (from `ROADIE_PI_BIN`, default `pi`) at major version 1 or newer. If it is missing or older, startup fails with a clear error.
- **`ROADIE_BACKEND`.** Optional; when set it must be `pi`. Any other value stops startup with an error.
- **Variables.** `ROADIE_PI_BIN`, `ROADIE_PI_MODEL`, `ROADIE_PI_TITLE_MODEL`, `ROADIE_PI_SESSION_DIR`, `ROADIE_PI_MAX_PROCESSES` (global cap on live Pi processes, default 64).
  `ROADIE_PI_AGENT_DIR` overrides the pool-managed agent directory (default
  `<dataDir>/pi-agent`). With pools off, `PI_CODING_AGENT_DIR` selects Pi's own
  agent directory (otherwise `~/.pi/agent`). With pools on, Roadie gives each agent generation its own Pi agent directory
  prepared from the pool-managed directory, so a draining generation keeps using
  its own model proxy.
  `ROADIE_PI_KEY` is the per-process proxy key injected by Roadie, not a provider
  credential; standalone pool clients set it to their registered client key.
  `ROADIE_PI_MCP_FILE` points to Roadie's private per-process MCP configuration
  file, including auth headers; it is managed internally, not a host config knob.
- **Catalogs and logins.** `/model` and `/agent` show Pi's models and agents, plus whatever plugins add through the `agent_providers`, `agent_definitions` and `agent_backend` filters. `/model` skips provider selection when exactly one connected provider has pickable models; otherwise it shows the provider menu first. Hidden pool rotations stay out of the menu (unless all rotations are hidden). Model and thinking-level changes retain session/channel/global scope selection. Use the **Change thinking level** and **Clear session/channel override** buttons on `/model`; there is no separate thinking-level slash command.
- **Credential pools.** When credential pools are enabled (the default), Pi sessions bill to the pools through the loopback pool proxy, which runs in the agent service. See [Credential pools](credential-pools.md).
- **Channel setup.** Bind channels to project directories with `--channels-config` / `ROADIE_CHANNELS_CONFIG`.

The startup log line names the backend: `Agent backend: pi`. If the socket path is too long for the OS, use a shorter `ROADIE_DATA_DIR`.

## Restarting and stopping

Restarting only the chat bot leaves answers, shell commands and delegated work running. Roadie reconnects and delivers queued output in order. Questions, permission requests and bot-side tools wait for the bot. If the agent service dies, the bot can send the usual continuation prompt on its next start, but it cannot recover a running shell or an in-flight model response. `/abort` stops the active turn and its subagents. To stop everything intentionally, stop the bot first, then run `roadie agents stop` with the same `ROADIE_DATA_DIR` (or stop the separate agent unit).

The bot normally starts the agent service in a separate session and process group. A different Roadie release or protocol version starts a new generation for new turns; the previous generation keeps its current turns and exits after the bot has received their output. A message to a thread still running in the old generation joins that turn, unless the new release changed the protocol version; then it must wait until the turn settles. Restart the agent service itself to apply changes to its startup environment, such as a different Pi binary or pool endpoint; doing so interrupts active work.

### Managed installs

A detached process is **not** outside a systemd service's cgroup. Until a separate agent unit is installed, stopping the bot unit can still interrupt work; the restart continuation prompt remains enabled. For the follow-up in `Extra-Chill/wp-coding-agents`, render a separate `roadie-agents.service` with `Type=simple`, `ExecStart=<same absolute roadie binary> agents serve`, `ExecStartPost=<same absolute roadie binary> agents ready`, `TimeoutStartSec=330`, `Restart=on-failure`, and `KillMode=control-group`. Use the same `User`, `Group`, `WorkingDirectory`, data directory, Pi executable and agent settings, pool configuration and credential files as the bot. Propagate agent-side options provided as bot flags into the agent unit's environment (`ROADIE_DATA_DIR`, `ROADIE_CHANNELS_CONFIG`, `ROADIE_CREDENTIAL_POOLS`, `ROADIE_ISOLATE_SHELLS`, `ROADIE_SHELL_ENV`). Keep credentials in environment/credential files, not `ExecStart`. Add `Wants=roadie-agents.service` and `After=roadie-agents.service` to the bot unit; do not tie the agent to the bot with `PartOf`, `BindsTo`, or a stop action. A bot-only restart must not stop the agent unit. The foreground process launches replacement workers in the agent unit, not the bot unit. Restarting the agent unit itself interrupts work. On launchd a separate process group is not a guarantee against job cleanup; use a separate foreground job for the agent service (launchd behavior has not been verified here).

## Sessions Pi does not own

A thread bound to a session Pi does not own — for example one started on a retired backend — starts a new Pi session on its next prompt. The new session is seeded with one context-only message: the thread's recent chat history (bounded), plus a note that files, tool results and the earlier transcript did not carry over.

## Project configuration

Prompt templates and skills are Pi's own: `.pi/prompts`, `.pi/skills`, `.agents/skills` and the user-level equivalents. Roadie also reads OpenCode-format project configuration for agents and MCP servers and passes it to Pi:

- **Agents:** `.opencode/agent[s]/*.md` and `agent` entries in `opencode.json`, plus the built-in primary and subagent agents. A selected agent contributes its system prompt, model and permission rules to the turn.
- **MCP servers:** `mcp` entries in `opencode.json` (local and remote), plus per-person servers.

`opencode.jsonc` is read as well as `opencode.json`. These and the
`.opencode/agent[s]` directory names are intentional legacy compatibility names;
they do not require an OpenCode backend.

## Person-scoped MCP servers

Per-person servers (credentials/person MCP, see `src/person-mcp.ts`) are registered under scoped names (`roadie_pm_<hash>_<name>`) and their tools surface as `mcp__<server>__<tool>`, so session permission rules and the `roadie_pm_*` deny/allow pair scope them per person.

A remote person server that advertises protocol revision `2026-07-28` in `server/discover` is registered through Roadie's own stateless MCP client instead of Pi's built-in one: every request carries the revision envelope (`_meta`, `MCP-Protocol-Version`, `Mcp-Method`) and the person's bearer token stays in headers. Servers without the revision, or where discovery fails, keep the built-in client as before.

Form elicitation: a `tools/call` answered with `elicitation/create` form requests surfaces as a `form.asked` event and a dialog (Discord) showing the server's message with Accept / Decline / Cancel plus fields for simple schemas (choice, boolean, string, number). Only the person the server was registered for can answer; nobody else's click is accepted, and the decision never goes through permission rules or "always" choices. Unrenderable schemas answer cancel with an explanatory tool result. Answers continue the same call (`inputResponses` + `requestState`) for up to five rounds; a timeout, an abort or a session end answers cancel so the server runs nothing.

## Plugins

Plugins can replace or wrap the provider with the `agent_backend` filter; the default it receives is Pi. Per-directory catalog listings pass through the `agent_providers` and `agent_definitions` filters. See [Plugins and hooks](../README.md#plugins-and-hooks).
