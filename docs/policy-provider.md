# Conversation policy provider

Like the [context provider](../README.md#plugins-and-hooks), a policy provider is a host command. Set `--policy-provider <command>` or `ROADIE_POLICY_PROVIDER` (the flag wins). Roadie sends one JSON object on stdin for an inbound Discord or native Slack message when the conversation needs a fresh lookup:

```json
{
  "platform": "discord",
  "guild_id": "server-id",
  "channel_id": "channel-id",
  "thread_id": null,
  "message_id": "trigger-id",
  "bot_user_id": "bot-user-id",
  "agent": "build"
}
```

`guild_id` is the server or workspace ID (null if absent), `thread_id` is null for a channel message that isn't already in a platform thread, and `agent` is the configured agent preference or null. Slack thread IDs are Roadie's workspace-scoped IDs. Print one JSON object on stdout, for example:

```json
{
  "policy": "always",
  "order": 2,
  "members": [
    { "id": "111111111111111111", "policy": "always", "order": 1 },
    { "id": "222222222222222222", "policy": "always", "order": 2 }
  ]
}
```

- `policy` is optional: `always` answers eligible messages not directed elsewhere; `mentioned` requires explicit direction on starts and follow-ups; `never` ignores; `judge` uses Roadie's [group conversation judge](conversation-intake.md#letting-the-agent-judge-group-conversation) for existing sessions. A provider mode replaces the local start/continue/join rules but keeps the local `other` setting. It cannot grant access, bind an unconfigured channel, change thread placement, or bypass a conversation pause.
- `members` is optional. For Discord turn-taking, return the same roster of Discord bot **user IDs** to each bot. Only `always` members are ordered, by ascending `order`, with ID as the tie-breaker. Top-level `order` overrides this bot's rank; without `members`, it ranks this bot against the zero-based positions in the local `turnOrder` list. Use a shared roster for consistent ordering across processes.
- Empty output, invalid JSON, nonzero exit, or a timeout falls back to local configuration. The default timeout is 3 seconds (`ROADIE_POLICY_PROVIDER_TIMEOUT_MS`). Results, including fallback, are cached by platform, server, channel/thread, bot and agent for 60 seconds (`ROADIE_POLICY_PROVIDER_TTL_MS`). The message ID is lookup context, not part of the cache key: return conversation policy, not a decision that varies per message.

## Discord turn-taking without a provider

Set the same `turnOrder` list on each participating bot, listing only the bots that should answer together with `respond: always`. Use the same thread placement for all participants:

```yaml
channels:
  "333333333333333333":
    respond: always
    threads: none
    turnOrder: ["111111111111111111", "222222222222222222"]
    turnTimeoutMs: 120000
```

Later bots watch the conversation for earlier bots' quiet completion markers, which are tied to the original trigger and posted after their replies land (or after a turn passes with no reply). Each later bot includes those replies as context when it starts. For `threads: per-message`, bots share the public thread created from the trigger even without turn ordering. Use `turnTimeoutMs` to bound the wait; by default a bot proceeds after 120 seconds if a predecessor is unavailable or doesn't respond. Bots outside the order do not wait. Earlier output already arrives as shared-turn context; a peer message only starts its own turn if it [explicitly mentions the receiving bot](conversation-intake.md#bot-to-bot-conversation-discord). [Conversation direction](conversation-intake.md) still applies: leading user or role mentions, mentions of another bot anywhere, and replies to another bot direct the message elsewhere unless it explicitly mentions this bot.
