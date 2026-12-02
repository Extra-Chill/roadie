# Essential tool filtering

`cli/src/session-handler/essential-tools.ts` determines which tool parts are visible in `text_and_essential_tools` verbosity. Known read-only tools (`read`, `glob`, `grep`, `describe-media`, `todoread`, including namespaced variants) are hidden. Other tools, including bash and custom tools, are shown.

Pi's bash input schema accepts `command` and optional `timeout` in seconds. Bash visibility does not depend on extra input fields or inferred side effects.

`cli/src/session-handler/thread-session-runtime.ts` applies this filtering to streamed messages and tool notifications. `text_only` hides all tools; `tools_and_text` shows all tools.

## Verbosity levels

| Level | Behavior |
|---|---|
| `tools_and_text` | Every tool, thinking and status line is posted as its own subtext message. |
| `collapsed` (default) | Text replies post as usual. Each run of tool, thinking, subtask and status lines between two replies becomes one activity card instead. |
| `text_and_essential_tools` | Text plus essential tools (filtered as above). |
| `text_only` | Text replies only. |

## Where a channel's verbosity comes from

The first layer that sets a level wins:

1. **Channel policy**: the `verbosity` field in the channels config, resolved thread → channel → category → `"*"`. A `"*"` entry sets every channel and overrides `/verbosity`.
2. **Channel override**: `/verbosity` → "This channel".
3. **Global default**: `/verbosity` → "Global default". Stored in the `global_verbosity` table, so it survives restarts.
4. **`--verbosity` flag** on the `roadie` command.
5. **Built-in default**: `collapsed`.

`/verbosity` shows the level in effect for the channel and which layer set it. Its channel menu also offers "follow global default", which removes the channel override.

### Activity cards (`collapsed`)

On Discord each run is one Components V2 message (`cli/src/activity-cards.ts`). While the run has fewer than three steps, the message is just its `┣` lines, as `tools_and_text` would show them; a card would take more room than they do. At the third step the same message becomes a card: one subtext line with an **Expand** button beside it, in a container with an accent bar. While the run works the line reads `⚙️ <Agent> is working · N steps · latest: <tool> <arg>` (blurple accent). When the next text reply arrives, or the run ends, it settles to `✓ <Agent> worked · N steps · <counts by kind> · <duration>` (green accent). `<Agent>` is the bot's display name. Edits are throttled to one per 1.5 seconds per thread to respect Discord rate limits.

The card's **Expand** button re-renders it, for everyone in the thread, with the run's log: the same `formatPart` lines `tools_and_text` would post, ending in `┗`. When the log exceeds the Components V2 text limit, the card shows the latest lines and attaches the full log as `activity-log.md`. **Collapse** restores the compact view. Card snapshots are stored in `activity_cards` by message id for 14 days; a click on an older or unknown card gets a private "no longer available" reply.

Platforms without activity cards (Slack) post each run when it settles: the lines of a run shorter than three steps, or the one-line summary of a longer one.
