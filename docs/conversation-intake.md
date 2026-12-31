# Conversation intake

Admission and response are separate decisions. A person may be eligible in a
channel without every message starting agent work. The same policy and host
filter are used by Discord and native Slack:

```yaml
projects:
  shared-workspace:
    directory: /srv/workspace
    context: shared-brain
    intake:
      start: mention
      continue: participants
      join: mention
      other: context
channels:
  CHANNEL_ONE:
    project: shared-workspace
    respond: mention
    who: everyone
  CHANNEL_TWO:
    project: shared-workspace
    respond: mention
    who: everyone
    intake:
      other: ignore
```

Multiple channels share a workspace/context, while each conversation has its
own durable admission. Individual intake fields inherit and override through
the existing project/channel/category/default policy lookup.

| Field | Values | Meaning |
| --- | --- | --- |
| `start` | `message`, `mention`, `command` | Start from any eligible message, explicit direction to the agent, or a command. |
| `continue` | `starter`, `participants`, `eligible`, `mention`, `judge` | Who can continue without another explicit direction to the agent. `mention` requires explicit direction on every turn. `judge` lets the agent decide whether to answer in group conversations. |
| `join` | `mention`, `message`, `never` | Admit another eligible actor through explicit direction, any message, or never. |
| `other` | `context`, `ignore` | Record other eligible messages as data in an existing session, or ignore them. |

Explicit commands and native interactions are directed to the agent, so they
can satisfy mention-style start/join rules. `command`-only initiation still
requires a command. Messages directed elsewhere take the `other` path rather
than starting a judged turn. On Discord and Slack, a message is directed
elsewhere if it opens with a user or role mention (a user group on Slack)
or mentions another bot anywhere. Later mentions of humans or ordinary roles
that do not include Roadie do not establish direction. An explicit mention of
Roadie always wins, including through a Discord role it belongs to.

On Discord, another bot's managed role counts as a mention of that bot. A
reply to another bot is directed elsewhere, and a reply to Roadie still counts
as directed at it when it mentions a human mid-sentence. On Slack, the thread's
root author does not establish direction or count as a mention. Slack uses
`users.info` when it needs to determine whether a user is a bot; a failed
lookup does not establish bot direction.

When Roadie leaves a message unanswered because of its direction, it logs
`[IGNORED]` with the identifiers and reason, noting if it saved the message
as context. The log does not include the message text.

The default continuation is `eligible`, join is `mention`, and other is
`ignore`. Start defaults to the channel's existing response rule. Without an
`intake` object, the adapter's legacy response rules apply. An optional
[policy provider](policy-provider.md) can replace the local response mode for
inbound messages. An effective `never` mode, channel audience/capability
restrictions, and identity/platform access checks still bound intake.

## Bot-to-bot conversation (Discord)

On each host, link the other bot's Discord user ID to a person with the
`sessions` capability in your identity provider. Include that peer in the
channel's `who` audience (for example, `who: ["person:peer-bot", "person:operator"]`).
A peer must explicitly @mention the receiving bot to start a turn, even with
`respond: always`; replying without a mention does not count. An authorized
peer's untagged messages are saved as context only in an existing conversation
when there is no `intake` policy or `intake.other` is `context`.

Write a normal reply in the shared thread. If you need an answer, mention the
peer once with `<@USER_ID>` on the last line and end the turn. The peer's answer
arrives as the next message, with untagged parts of a split reply available as
context. Consecutive compatible messages queued from the same peer during a
busy turn are delivered in order in one follow-up turn. Leave the mention out
when no answer is needed, including in the final result.

Use matching thread placement on both hosts: `threads: per-message` puts bots
mentioned in the same starter message in one shared thread; `threads: none`
keeps both in the channel. Sharing a thread does not require `turnOrder`.

## Shell-free issue reports (Discord)

Set `ROADIE_REPORT_CHANNEL_ID` on the running bot to the ID of one Discord
server text channel with an existing Roadie project directory. The channel
must be a valid `roadie send --channel` destination, and the bot needs access
to post messages and create public threads there. Leave the variable unset to
disable reporting. Set these environment variables through the install's
service manager (for example, via the `wp-coding-agents` installer).

From a Discord thread, a session can call `roadie_report_issue` with a `title`
and `body`, even if its shell is denied. Roadie opens a thread and starts a
triage session using the intake channel's project and model/agent defaults.
The starter includes the current Discord speaker's name and ID when available,
plus a link back to the source thread. Only include information appropriate for
people who can read the intake channel. Reports cannot be opened from within
the intake channel itself.

`ROADIE_REPORT_PERMISSIONS` controls which tools the spawned triage session can use:

- Unset or blank: deny all tools (`*:deny`).
- `inherit` (case-insensitive): use the intake channel/project's normal permission policy
  only if the reporter is a member of the intake server and the intake channel's
  `who` policy admits them. Everyone else, including unknown reporters and those
  whose admission cannot be verified, gets `*:deny`.
- A comma-separated list of rules, in the same format as `roadie send --permission`:
  `tool:action` or `tool:pattern:action`, with `allow`, `deny`, or `ask` as the action.
  For example: `*:deny,read:docs/*:allow`. If any entry is invalid, Roadie returns
  a configuration error and posts nothing to Discord.

Report text can steer a triage session that has tool access. With `inherit`,
only admitted reporters get that access. Explicit rules apply to everyone who
can call the report tool, so grant tools explicitly only where reporters are
trusted.

`ROADIE_REPORT_HOURLY_LIMIT` sets the maximum attempts per Discord user per
rolling hour (default: `5`; use a positive integer). When the user is unknown,
Roadie limits by source session instead. The quota is tracked in the bot process
and resets when it restarts.

## Mention-only channels with ambient context

A channel can reply only to explicit mentions or commands while every other
eligible message is recorded into the session as context. With `continue:
mention`, untagged follow-ups never respond; they take the `other` path, so
with `other: context` they become context-only input once a session exists
(and are ignored before one does):

```yaml
intake:
  start: mention
  continue: mention
  other: context
```

Paired with `threads: none` (one channel-keyed session), teammates can talk
untagged, then tag the bot; the reply has their earlier discussion in history
without the bot answering every message.

`threads: existing-only` prevents physical thread creation, including a relayed
Slack root whose `thread_ts` equals its own timestamp. It can still start an
agent conversation inside an already existing platform thread when allowed.

## Letting the agent judge group conversation

```yaml
intake:
  start: mention
  continue: judge
```

In an existing session, an untagged message from a human can be judged once
another eligible human has spoken in the conversation. The current speaker
counts, even on their first message. Roadie counts recorded chat messages,
including context-only messages, not channel membership or bot/CLI posts.
Mentions, commands, and one-human conversations do not use the judge
instruction. Discord replies to Roadie also bypass the judge. Slack retains
its existing judge bypass for follow-ups in Roadie-rooted threads. Start
rules and `/off` still apply.

A judged message runs a normal model turn with conversation history. If the
model returns exactly `<roadie:skip/>` without calling a tool, Roadie logs the
skip, posts no text, activity card, or footer, and leaves any planned wake
intact. The user's message stays in history. To override the instruction,
use `replace.conversation-judge` in prompt-config and keep the sentinel if
silence is desired.

A small pre-turn model could classify messages as `respond` or `context`
more cheaply, but would have less context. Judge mode uses the normal turn
so it can make the decision with the conversation and task history in view.

## Durable admission

Roadie records platform + workspace/server + thread scope. The authenticated
start event establishes the starter. Explicitly admitted participants can
continue after process/backend restart. Admission does not become a WordPress
user, tool permission, credential binding, approval owner, or asynchronous job
owner; those remain host/backend contracts.

Local CLI user assertions and automation do not establish authenticated
starters or participants. Existing conversations without recorded admission
can explicitly admit eligible participants through their configured join rule;
Roadie does not infer a trusted starter from display names or model text.

## Pausing a conversation

Discord `/off` pauses replies in the current conversation; `/on` resumes them.
The durable admission includes `pausedAt` (an ISO timestamp or `null`), so the
pause survives restart. While paused, the built-in intake decision records
eligible messages as context when a session exists, without admitting new
participants; without a session it ignores them. Mentions do not bypass the
pause. Eligibility and disabled-channel checks still apply. The host filter
receives this paused admission and can refine the decision.

## Host filter

```js
export function register(roadie) {
  roadie.addFilter('conversation_intake', (decision, { request, admission, policy }) => {
    // Actor/person attribution is supplied by the adapter/host, and text is
    // message data. Return a response/admission decision for eligible actors.
    if (request.text.startsWith('FYI:')) return { outcome: 'context', admit: false }
    return decision
  })
}
```

The typed request carries actor, optional host person ID, platform space,
channel/thread/message identifiers, text, new-conversation/thread status,
existing-session status, mentions, command intent, direction and eligibility.
The context also contains the effective policy and durable starter/participants.

Outcomes are `respond`, `context`, and `ignore`. A context outcome cannot
establish a session or admit a participant. The filter cannot override failed
eligibility, a disabled channel or a physical thread-creation restriction.

## Context-only semantics

Context-only messages are recorded through the existing backend's `noReply`
operation, with speaker attribution and attachments. They do not invoke named
commands, start an agent loop, change the active execution actor or preferences,
load personal context, dismiss interactive prompts, or cancel a planned wake.
The next response-producing turn can see that data in conversation history.
Shared history remains shared; intake is not a private-context boundary.

Discord message edits in a thread with a Roadie session appear as context-only
notes with the current text and attachments. When Discord still has the previous
state in Roadie's message cache, the note also names removed files. Edits that
only change embeds, pins, or CDN signatures do not produce a note when the
previous state is known.

Use `roadie_thread_messages` to check the current state without a shell. It
reads only the session's own Discord thread, defaults to 20 messages, caps a
page at 50, and accepts the oldest returned message ID as `before` for pagination.
It only lists attachments still on each message and includes their IDs. Use
`roadie_thread_attachment` with the `messageId` and `attachmentId` (or exact
`filename`) to open a file from the same thread. It resizes and converts PNG,
JPEG, GIF, WebP, HEIC, and HEIF images to JPEG, with a 20 MiB source limit and
a 4.5 MB base64 limit. If an image is too large or cannot be processed, the tool
returns metadata and an explanation instead. It also returns previews of
text-like files up to 100 KiB and metadata for other files. Image and text
content come back in the tool result, so seats without shell or filesystem
access can still open them.

Roadie caches original inbound files up to 25 MiB each in the background so the
bytes can survive CDN expiry or message deletion. The attachment tool uses the
cache before trying the current CDN URL, and can recover a cached file from a
deleted message when given both IDs and the cache entry can be tied to the
current thread. Older session-keyed entries without thread metadata require a
live message lookup. A new thread's first upload is stored under
`<data dir>/attachments/thread-<thread id>/` if no session ID exists yet.

## Verification

The same scenario runs through both native adapters, their digital twins and
a real Pi backend against a scripted model server: unmentioned root ignored, mention
starts, starter replies naturally, eligible non-participant messages are
context-only, outside-audience messages are excluded, another actor joins,
speaker context switches, admission/session identity survive restart, and the
starter returns. SQLite tests also verify space isolation and rejection of
CLI assertions. Context-only tests retain the active actor/model and planned
wake, and record command-shaped text without executing it.
