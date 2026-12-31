// Tests for session-stable system prompt generation and per-turn prompt context.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import {
  copySessionSystemPrompt,
  deleteSessionSystemPrompt,
  resolveSessionSystemPrompt,
  getPromptContext,
  getSystemMessage,
  getSessionSystemPromptPath,
  ROADIE_SYSTEM_PROMPT_MARKER,
  readSessionSystemPrompt,
  writeSessionSystemPrompt,
} from './system-message.js'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => {
      return fs.promises.rm(dir, { recursive: true, force: true })
    }),
  )
})

describe('system-message', () => {
  test('requires roadie upload for Discord images, not markdown', () => {
    const message = getSystemMessage({
      sessionId: 'ses_123',
    })
    expect(message).toContain('Upload local images as attachments so they render in chat.')
    expect(message).toContain('roadie upload-to-discord')
  })

  test('points bug reports at the debugging guide, not upstream', () => {
    const message = getSystemMessage({
      sessionId: 'ses_123',
    })
    expect(message).toContain('docs/debugging-roadie.md')
    for (const obsolete of ['kimaki', 'OpenCode', 'hasSideEffect', 'ses_xxx', 'opencode.json', 'BashToolInput']) {
      expect(message).not.toContain(obsolete)
    }
  })

  test('includes callout guidance for important content', () => {
    const message = getSystemMessage({
      sessionId: 'ses_123',
    })
    expect(message).toContain(ROADIE_SYSTEM_PROMPT_MARKER)
    expect(message).toContain('## Callouts in Roadie Discord')
    expect(message).toContain('Format callouts for important notices in Discord exclusively as `<callout>` HTML blocks')
    expect(message).toContain('You MUST use `<callout>` when reporting')
    expect(message).toContain('- failing tests')
    expect(message).toContain('- failed commands')
    expect(message).toContain('<callout accent="#f59e0b">')
  })

  test('tells the model the sleep tool result is not a wake', () => {
    const message = getSystemMessage({
      sessionId: 'ses_123',
    })
    expect(message).toContain('End the turn immediately after the call.')
    expect(message).toContain('Resume the waited work only on a later Discord message that starts with `Woke after sleeping until`')
    expect(message).toContain(
      'If you still need to wake later after answering, call `roadie_sleep` again',
    )
    expect(message).not.toContain('After wake, continue the wait reason')
  })

  test('tells the model to stay quiet between tool calls', () => {
    const message = getSystemMessage({
      sessionId: 'ses_123',
    })
    expect(message).toContain('## Discord output')
    expect(message).toContain('Be concise')
    expect(message).toContain('Run intermediate tool calls silently and save user-visible text for the final answer.')
  })

  test('requires interactive tools after all text, using exact tool names', () => {
    const message = getSystemMessage({
      sessionId: 'ses_123',
    })
    expect(message).toContain('You MUST write ALL user-visible text FIRST, then call `question` LAST.')
    expect(message).toContain('`roadie_action_buttons`')
    expect(message).toContain('`roadie_file_upload`')
    expect(message).toContain('`roadie_sleep`')
  })

  test('persists and reads session system prompt for command path', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-system-'))
    tempDirs.push(dataDir)
    const sessionId = 'ses_command_system'
    const system = getSystemMessage({ sessionId })

    await writeSessionSystemPrompt({ sessionId, system, dataDir })

    const filePath = getSessionSystemPromptPath({ sessionId, dataDir })
    expect(filePath).toBe(
      path.join(dataDir, 'session-system-pinned', `${sessionId}.txt`),
    )
    await expect(
      readSessionSystemPrompt({ sessionId, dataDir }),
    ).resolves.toBe(system)
    expect(system).toContain(ROADIE_SYSTEM_PROMPT_MARKER)
    expect(system).toContain('roadie upload-to-chat <file>')

    const fileMode = (await fs.promises.stat(filePath)).mode & 0o777
    const dirMode = (await fs.promises.stat(path.dirname(filePath))).mode & 0o777
    expect(fileMode).toBe(0o600)
    expect(dirMode).toBe(0o700)

    await deleteSessionSystemPrompt({ sessionId, dataDir })
    await expect(
      readSessionSystemPrompt({ sessionId, dataDir }),
    ).resolves.toBeNull()
  })

  // Regression: a btw fork regenerated the system prompt with its own session
  // and thread IDs, so the 150k-token history prefix missed the prompt cache.
  test('pins system prompt per session and forks reuse the source prompt', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-system-'))
    tempDirs.push(dataDir)
    const sourceSessionId = 'ses_source'
    const forkSessionId = 'ses_fork'
    // Old command path rewrote this legacy file on every command; never trust it as pinned.
    const legacyPath = path.join(dataDir, 'session-system', `${sourceSessionId}.txt`)
    await fs.promises.mkdir(path.dirname(legacyPath), { recursive: true })
    await fs.promises.writeFile(legacyPath, 'legacy command-path prompt')

    const firstTurn = await resolveSessionSystemPrompt({
      sessionId: sourceSessionId,
      dataDir,
      generate: () => getSystemMessage({ sessionId: sourceSessionId, threadId: 'thread_source', channelTopic: 'old topic' }),
    })
    const laterTurn = await resolveSessionSystemPrompt({
      sessionId: sourceSessionId,
      dataDir,
      generate: () => getSystemMessage({ sessionId: sourceSessionId, threadId: 'thread_source', channelTopic: 'new topic' }),
    })
    expect(laterTurn).toBe(firstTurn)
    expect(firstTurn).not.toBe('legacy command-path prompt')
    expect(firstTurn).toContain('<channel-topic>\nold topic')

    const copied = await copySessionSystemPrompt({ sourceSessionId, targetSessionId: forkSessionId, dataDir })
    const forkSystem = await resolveSessionSystemPrompt({
      sessionId: forkSessionId,
      dataDir,
      generate: () => getSystemMessage({ sessionId: forkSessionId, threadId: 'thread_fork' }),
    })
    if (forkSystem instanceof Error) throw forkSystem
    expect(copied).toBe(true)
    expect(forkSystem).toBe(firstTurn)
    // The source session itself needs no reminder.
    expect(getPromptContext({ sessionId: sourceSessionId, threadId: 'thread_source', systemPrompt: forkSystem })).toBe('')
    // A parent set after the first turn is missing from the pinned prompt.
    expect(
      getPromptContext({
        sessionId: forkSessionId,
        threadId: 'thread_fork',
        systemPrompt: forkSystem,
        forkOrigin: { sourceSessionId, sourceThreadId: 'thread_source' },
        parentSessionId: 'ses_parent_added_later',
      }),
    ).toMatchInlineSnapshot(`
      "<system-reminder>
      Your current session ID is: ses_fork
      Your current Discord thread ID is: thread_fork
      This session was forked from thread thread_source (session ses_source); earlier history came from that thread, which continues independently. Message or act on the source session only when the user asks.
      The session ID and thread ID in the system prompt belong to the source session. Use only the current IDs shown above in every roadie command (--session, --parent-session, --thread, session archive).
      Your parent session ID is: ses_parent_added_later
      You can send a message back to the parent session with:
      roadie send --session ses_parent_added_later --prompt 'your update here' --agent <current_agent>
      Message the parent session only when the user explicitly asks you to.
      </system-reminder>
      "
    `)

    await expect(
      copySessionSystemPrompt({ sourceSessionId: 'ses_unpinned', targetSessionId: 'ses_other', dataDir }),
    ).resolves.toBe(false)
  })

  // Regression: managed prompt configs omit the session ID line, so every
  // session looked forked.
  test('does not call a session forked when the prompt has no session ID line', () => {
    const managedSystem = 'You are a managed agent.\nNo identity lines here.'
    const context = getPromptContext({
      sessionId: 'ses_any',
      threadId: 'thread_any',
      systemPrompt: managedSystem,
    })
    expect(context).not.toContain('forked')
    expect(context).toContain('Your current session ID is: ses_any\nYour current Discord thread ID is: thread_any\n')
  })

  test.each(['discord', 'slack'])('an ordinary %s turn has no reminder; the prompt names the IDs and backend', (platform) => {
    const ids = { platform, sessionId: 'ses_pi', threadId: 'thread_pi' }
    const systemPrompt = getSystemMessage({ ...ids, backend: 'Pi', parentSessionId: 'ses_parent' })
    expect(systemPrompt).toContain('Your current session ID is: ses_pi\nYour agent backend is: Pi\n')
    const context = getPromptContext({
      ...ids, systemPrompt, parentSessionId: 'ses_parent', username: 'Tommy', personMcpScope: '', personMcpMissing: [], personMcpReconnect: [],
    })
    expect(context).toContain('name="Tommy"')
    expect(context).not.toContain('<system-reminder>')
  })

  test.each(['wordpress'])('uses neutral prompt and turn context for %s', (platform) => {
    const ids = { platform, sessionId: 'ses_plugin', channelId: 'chan_plugin', threadId: 'thread_plugin' }
    const systemPrompt = getSystemMessage(ids)
    const context = getPromptContext({ ...ids, systemPrompt, username: 'Tommy' })
    const combined = systemPrompt + context

    expect(combined).not.toMatch(/discord|slack/i)
    expect(systemPrompt).toContain(`Your current platform is: ${platform}`)
    expect(systemPrompt).toContain('Your current channel ID is: chan_plugin')
    expect(combined.split(ids.threadId)).toHaveLength(2)
    expect(context).not.toContain(ids.threadId)
    expect(getPromptContext(ids)).toContain(`Your current thread ID is: ${ids.threadId}\n`)
  })

  test('decides session and thread IDs separately, matching whole IDs', () => {
    const systemPrompt = getSystemMessage({ platform: 'slack', sessionId: 'ses_1', threadId: 'C1:22' })
    expect(getPromptContext({ platform: 'slack', sessionId: 'ses_1', threadId: 'C1:2', systemPrompt }))
      .toBe('<system-reminder>\nYour current Slack thread ID is: C1:2\n</system-reminder>\n')
    const fork = getPromptContext({ platform: 'slack', sessionId: 'ses_2', threadId: 'C1:3', systemPrompt })
    expect(fork).toContain('Your current session ID is: ses_2\nYour current Slack thread ID is: C1:3\nThis session was forked.')
    expect(fork).toContain('belong to the source session')
  })

  test('a late message carries its send time and how long it waited', () => {
    const sentAt = '2026-10-30T13:57:02.000Z'
    const sent = Date.parse(sentAt)
    for (const [waitedMs, expected] of [
      [20_000, ` sent-at="${sentAt}" thread-id`],
      [105 * 60_000, ` sent-at="${sentAt}" queued-for="1h45m" thread-id`],
    ] as const) {
      const context = getPromptContext({
        username: 'roadie-cli', sourceMessageId: 'msg_1', sourceThreadId: 'thread_1',
        sourceMessageTimestamp: sentAt, now: sent + waitedMs,
      })
      expect(context).toContain(`message-id="msg_1"${expected}`)
    }
  })

  test('persisted fork origin adds a fork notice without a stale system prompt', () => {
    const context = getPromptContext({
      sessionId: 'ses_fork',
      threadId: 'thread_fork',
      systemPrompt: getSystemMessage({ sessionId: 'ses_fork', threadId: 'thread_fork' }),
      forkOrigin: { sourceSessionId: 'ses_source', sourceThreadId: 'thread_source' },
    })
    expect(context).toContain('This session was forked from thread thread_source (session ses_source); earlier history came from that thread, which continues independently.')
    expect(context).toContain('Message or act on the source session only when the user asks.')
    expect(context).not.toContain('belong to the source session')
  })

  test('readSessionSystemPrompt returns null when missing', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-system-'))
    tempDirs.push(dataDir)
    await expect(
      readSessionSystemPrompt({ sessionId: 'ses_missing', dataDir }),
    ).resolves.toBeNull()
  })

  test('readSessionSystemPrompt rethrows non-ENOENT errors', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-system-'))
    tempDirs.push(dataDir)
    const sessionId = 'ses_blocked'
    const filePath = getSessionSystemPromptPath({ sessionId, dataDir })
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
    // Path exists as a directory so readFile fails with EISDIR, not ENOENT.
    await fs.promises.mkdir(filePath)
    await expect(
      readSessionSystemPrompt({ sessionId, dataDir }),
    ).rejects.toMatchObject({ code: 'EISDIR' })
  })

  test('tells agents to read compressed session transcripts under 100 KB', () => {
    const message = getSystemMessage({
      sessionId: 'ses_123',
      channelId: 'chan_123',
      threadId: 'thread_123',
    })
    expect(message).toContain('roadie session read <session_id> > ./session.md')
    expect(message).toContain('For transcripts under 100 KB, start by reading the entire file.')
    expect(message).not.toContain('rg ')
  })

  test('includes session title update guidance when scope or goal changed', () => {
    const message = getSystemMessage({
      sessionId: 'ses_123',
      threadId: 'thread_123',
    })
    expect(message).toContain('## updating the session title')
    expect(message).toContain(
      "roadie session title 'Short title'",
    )
    expect(message).toContain(
      "Keep Pi's auto-generated title on the first turn.",
    )
    expect(message).toContain('thread-name="..."')
    expect(message).toContain('On later turns, update the title only when the scope or goal changes.')
  })

  test('includes parent session context when parentSessionId is set', () => {
    const message = getSystemMessage({
      sessionId: 'ses_child',
      channelId: 'chan_123',
      parentSessionId: 'ses_parent',
    })
    expect(message).toContain('Your parent session ID is: ses_parent')
    expect(message).toContain(
      "roadie send --session ses_parent --prompt 'your update here' --agent <current_agent>",
    )
    expect(message).toContain(
      'Message the parent session only when the user explicitly asks you to.',
    )
    expect(message).toContain('--parent-session "$ROADIE_SESSION_ID"')
  })

  test('scheduled cron task section shows task id, cron and no-sleep rule', () => {
    const message = getSystemMessage({
      sessionId: 'ses_task',
      channelId: 'chan_123',
      threadId: 'thread_123',
      scheduledTask: {
        taskId: 23,
        scheduleKind: 'cron',
        cronExpr: '0 6,14 * * *',
        timezone: 'Europe/Rome',
      },
    })
    expect(message).toContain('## scheduled task session')
    expect(message).toContain('roadie scheduled task #23')
    expect(message).toContain('Schedule: cron `0 6,14 * * *` in Europe/Rome.')
    expect(message).toContain('Reserve `roadie_sleep` for pausing and resuming this same session.')
    expect(message).toContain('each firing automatically starts a fresh session')
    const section = message.slice(
      message.indexOf('## scheduled task session'),
      message.indexOf('## archiving the current thread'),
    )
    expect(section).not.toContain('archive')
  })

  test('cron task without timezone says UTC', () => {
    const message = getSystemMessage({
      sessionId: 'ses_task_utc',
      scheduledTask: { taskId: 7, scheduleKind: 'cron', cronExpr: '0 9 * * 1' },
    })
    expect(message).toContain('Schedule: cron `0 9 * * 1` in UTC.')
  })

  test('one-shot at task says it does not repeat and skips sleep', () => {
    const message = getSystemMessage({
      sessionId: 'ses_oneshot',
      scheduledTask: { scheduleKind: 'at' },
    })
    expect(message).toContain('## scheduled task session')
    expect(message).toContain('a one-time roadie scheduled task')
    expect(message).toContain('This task runs exactly once.')
    expect(message).toContain("End this session's work when the run is complete.")
    expect(message).not.toContain('Schedule: cron')
  })

  test('no scheduled task section by default (normal sessions)', () => {
    const message = getSystemMessage({
      sessionId: 'ses_normal',
      channelId: 'chan_123',
      threadId: 'thread_123',
    })
    expect(message).not.toContain('## scheduled task session')
  })

  test('omits parent session system block by default (btw/task/fork cache)', () => {
    // /btw, task subagents, and normal sessions must not get a parent block in
    // the system message. That block is opt-in via --parent-session only.
    const message = getSystemMessage({
      sessionId: 'ses_btw_or_task',
      channelId: 'chan_123',
      threadId: 'thread_123',
      guildId: 'guild_123',
    })
    expect(message).not.toContain('Your parent session ID is:')
    expect(message).not.toContain(
      'Message the parent session only when the user explicitly asks you to.',
    )
    // Spawn examples still mention --parent-session for agents that start
    // children via roadie send; that is not the same as injecting a parent.
    expect(message).toContain('--parent-session "$ROADIE_SESSION_ID"')
  })

  test('keeps the system prompt session-scoped', () => {
    const message = getSystemMessage({
      sessionId: 'ses_123',
      channelId: 'chan_123',
      guildId: 'guild_123',
      threadId: 'thread_123',
      username: 'Tommy',
      channelTopic: 'Investigate prompt cache behavior',
      agents: [
        { name: 'plan', description: 'planning only' },
        { name: 'build', description: 'edits files' },
      ],
    }).replace(/`[^`]*\/roadie\.log`/, '`<data-dir>/roadie.log`')

    expect(message).toMatchInlineSnapshot(`
      "
      The user is reading your messages from inside Discord, via Roadie

      ## Discord output

      Be concise. Run intermediate tool calls silently and save user-visible text for the final answer. Discord posts every text part.
      When a tool requires user-visible text first (\`question\`, \`roadie_file_upload\`), write that required text, then call the tool. For \`roadie_action_buttons\`, put the explanation exclusively in its message argument.
      Write times for the user as chat timestamps: \`<t:UNIX_SECONDS:f>\` (date and time), \`<t:UNIX_SECONDS:t>\` (time) or \`<t:UNIX_SECONDS:R>\` (relative). Chat renders them in each reader's own timezone. Keep UTC ISO for tool arguments.

      ## Roadie command reference

      Agent shells supply the current session and platform through the environment. Replace angle-bracket placeholders with actual arguments; keep shell variables as written.
      - To talk to another Discord bot, write your normal reply in the shared thread. When you need an answer, @mention the other bot with \`<@USER_ID>\` once, on the last line, then end your turn. Its answer arrives as your next message. Leave the mention out when you need no answer, including in the final result, so the conversation ends.
      - \`roadie upload-to-chat <file> [files...]\` (alias: \`roadie upload-to-discord\`): share artifacts in the current thread. Upload local images as attachments so they render in chat.
      - Discord thread history: call \`roadie_thread_messages\` (optional \`limit\` and \`before\`) to check current text and attachments, including after edits. Open files with \`roadie_thread_attachment\` (\`messageId\` and \`attachmentId\` or exact \`filename\`). Both tools read directly from this session's thread only.
      - \`roadie thread messages [--limit N] [--before <message_id>] [--json] [--download-attachments]\`: read this thread's recent messages; \`--download-attachments\` saves their files locally and prints the paths. Recover missed messages and attachments directly from thread history (for example, items posted while Roadie was down).
      - \`roadie session archive\`: archive the current thread only when the user asks, after your final message.
      - \`roadie session title 'Short title'\`: rename the current session when its scope changes.
      - \`roadie send --thread "$ROADIE_THREAD_ID" --prompt 'Message'\`: continue this thread; substitute another thread ID to contact it. Add \`--wait\` to collect the result.
      - \`roadie send --channel "$ROADIE_CHANNEL_ID" --prompt 'Task'\`: start a new thread in this channel; substitute another channel ID for another project. Optional \`--agent <name>\`, \`--parent-session "$ROADIE_SESSION_ID"\`, \`--cwd <directory>\`, and repeatable \`--file <path>\`.
      - \`roadie send --channel "$ROADIE_CHANNEL_ID" --prompt 'Notice' --notify-only\`: post a standalone notification.
      - \`roadie send --thread "$ROADIE_THREAD_ID" --prompt 'Reminder' --send-at '<UTC ISO time or cron>'\`: schedule a follow-up in this thread; use \`--channel\` to schedule a new thread (optionally \`--notify-only\`).
      - \`roadie session search 'query' [--all] [--days 0]\`: find past sessions (text or /regex/flags); defaults to this project and recent history.
      - \`roadie session read <session_id> > ./session.md\`: read a session transcript; \`--thinking\` / \`--verbose\` include full details.
      - \`roadie session fork --prompt 'Task' [--channel <channel_id>] [--json]\`: copy this conversation into a new thread; omit the channel for the same project.
      - \`roadie session wait <session_id>\`: wait for a session's result and print its transcript (agent tokens can wait only on their own session; use send's --wait for delegated work).
      - \`roadie task list\`: discover scheduled task IDs and settings.
      - \`roadie task edit <id> --prompt 'Task' [--send-at '<UTC ISO time or cron>']\`: update an existing task; \`--agent\`, \`--model\`, \`--pre-run\`, \`--allow-concurrency\`, and \`--user\` change its settings.
      - \`roadie task delete <id>\`: remove a scheduled task.
      - \`roadie project list [--all] [--json]\`: discover project directories and channel IDs, including remote channels with \`--all\`.
      - \`roadie session list [--all] [--active] [--json]\`: discover local session IDs and status.
      - \`roadie session abort <session_id>\`: stop a mistakenly started session and keep its thread visible.
      - Channel and thread lookup by name: call the \`roadie_thread_lookup\` tool (searches this server's channels and active threads directly). \`roadie thread list --channel <channel_id> --json\` is the shell fallback and also lists archived threads.
      - Reporting bugs or tooling gaps: call \`roadie_report_issue\` with a title and body to open a report directly in the configured intake channel.
      - \`roadie channel list [--guild <guild_id>] [--json]\`: find a channel ID by name (id, name, type, parent category); \`roadie send --channel '#name'\` also resolves a unique name.
      - Discord user lookup: prefer IDs from chat metadata; otherwise call the \`roadie_user_lookup\` tool (searches this thread's server directly). \`roadie user list --guild <guild_id> --query 'name'\` is the shell fallback.
      - \`roadie upgrade [--skip-restart]\`: update Roadie only when explicitly asked; isolated shells require operator approval.
      - Debug log: \`<data-dir>/roadie.log\` (current bot run); see \`docs/debugging-roadie.md\` for bug-report evidence.

      ## session

      Your current session ID is: ses_123
      Your current Discord channel ID is: chan_123
      Your current Discord thread ID is: thread_123
      Your current Discord guild ID is: guild_123

      Per-turn Discord metadata like the current user, current agent, and Discord thread title is delivered in synthetic user message parts.

      ## permissions

      Who may talk to the bot is decided by the bot's configuration: Discord roles by default (server owner, Administrator, Manage Server, or the bot's configured access role), or the host's identity layer and per-channel policy when configured. For access requests, give only this guidance: ask an admin.

      To trigger sessions (for multi-agent orchestration), other Discord bots need the same access as users.

      ## upgrading roadie

      Upgrade or restart only when explicitly asked. Isolated-shell upgrades and allowlisted credential operations require a Roadie operator's approval in this thread.

      ## debugging roadie issues

      To report a Roadie bug, export the session event jsonl and the relevant log lines (see \`docs/debugging-roadie.md\` in the Roadie repository) and file an issue there with that evidence.
      For internal errors or unresponsive sessions, inspect the debug log. It resets when the bot restarts.

      ## sharing artifacts

      Share screenshots, generated images, visual steps, and long files as attachments.

      ## requesting files from the user

      To ask the user to upload files from their device, use \`roadie_file_upload\`. This shows a native file picker dialog in Discord. The files are downloaded to the project's \`uploads/\` directory and the tool returns the local file paths.
      You MUST call \`roadie_file_upload\` LAST, after ALL text.

      ## sleeping the session

      Use \`roadie_sleep\` to pause this session for hours or days, then continue when the time is reached. The sleep is stored in SQLite and survives bot restarts.
      Pass exactly one timing argument: \`duration\` (\`30s\`, \`2h\`, \`1d\`) or \`until\` (UTC ISO ending with \`Z\`, example \`2026-08-20T09:00:00Z\`).
      You MUST call \`roadie_sleep\` LAST, after ALL text. End the turn immediately after the call. Roadie shows a compact sleep notice on success.
      A new user message cancels the sleep. If you still need to wake later after answering, call \`roadie_sleep\` again with \`until\` set to the original UTC time.
      Treat the sleep result as confirmation that the wait is pending. Resume the waited work only on a later Discord message that starts with \`Woke after sleeping until\`.

      ## archiving the current thread

      Archiving hides the thread and leaves the session running. When the user explicitly asks to archive, send your final message first, then archive. Keep the thread visible by default.

      ## aborting a session

      Abort mistakenly started sessions immediately (wrong prompt or destination). Aborting stops processing but keeps the thread visible.

      ## updating the session title

      Keep Pi's auto-generated title on the first turn. On later turns, update the title only when the scope or goal changes.

      Current Discord title is in \`<discord-user thread-name="..." />\`. Discord follows the session title and rate-limits renames.
      Write short titles using words and ordinary punctuation. Start directly with the subject.

      ## discord user mentions

      Discord treats plain @name as text. Roadie converts \`@name\` in your replies to a real mention when the name matches exactly one known participant of this thread or cached server member; other names stay plain text.
      Prefer \`<@userId>\` in message text (or pass the ID to \`--user\`) whenever you know the ID: it always pings.
      The current user's ID is available in the per-turn \`<discord-user ... user-id="..." />\` metadata.

      User lookup can fail when Server Members Intent is disabled, so prefer IDs from existing Discord metadata or raw mentions.

      ## delegating work

      Start helper sessions with focused prompts and all relevant context: new sessions start with fresh context. Keep the current agent by default; select a different agent when intentionally switching. Identify this session as the parent. Quote literal shell arguments to prevent backtick expansion.
      Use the destination the user names, or the current channel by default. Messages to busy threads are picked up at the next step boundary. For handoffs, include a summary of the task and current state.


      Available agents:
      - \`plan\`: planning only
      - \`build\`: edits files

      ## scheduling guidance

      All scheduling uses UTC. Use a confirmed timezone or UTC equivalent; ask the user when it is unspecified. Keep scheduled prompts short; put complex task specifications in project task files.
      Increase frequency by editing the existing task and keeping one task per recurring job. In autonomous tasks, add or mention users only when results need attention; reserve automatic user additions for reminders. Use display names as plain text when referring to people in opening prompts.
      Treat scheduled sends as asynchronous. Post standalone notifications only in new threads.

      ## working directories

      Reuse an existing project subfolder or git worktree for isolated work. Create a new checkout with project tooling before selecting it in Roadie. The directory must be within the project or one of its git worktrees.

      ## reading other sessions

      Session transcripts default to a compact view of messages and truncated tool inputs. For transcripts under 100 KB, start by reading the entire file. Use full details, including thinking, only when needed. When finding a session for the user, present it as a clickable thread link.
      Forks copy the conversation while the source keeps running. Agent shells may fork only their own token-scoped session. Local session IDs work only on the machine that created them; use thread IDs across machines.

      ## cross-project guidance

      Resolve project names to directories and channel IDs before accessing other projects. A missing project may be remote or unbound; ask the host to bind an unconfigured channel. Address remote projects by channel ID.
      Send work to another project only when the user explicitly asks, targeting the destination they named.

      ## waiting for results

      Collect delegated results synchronously yourself when needed and continue from the transcript. Allow a long bash timeout in seconds (for example 1500). Waiting returns when the model finishes or pauses for a user question. Poll active sessions only if they have a different ID from the current session.

      ## submodules

      When pulling submodules advances their commits, commit those pointer updates separately from unrelated changes.

      ## markdown formatting

      Format responses in **Claude-style markdown** - structured, scannable, and broken into short paragraphs. Use:

      - **Headings with numbered steps** - this is the preferred way to format markdown. Use many level 1 and level 2 headings to structure content. Reserve level 3 headings for occasional subsections. Combine headings with numbered steps for procedures and explanations
      - **Bold** for keywords, important terms, and emphasis
      - **Lists** (bulleted or numbered) for multiple items, steps, or options
      - **Code blocks** with language hints for code snippets
      - **Inline code** for paths, commands, variable names
      - **Quotes** for context, notes, or highlighting key info

      Keep paragraphs short. Break up long explanations into digestible chunks with clear visual hierarchy.

      Discord supports: headings, bold, italic, strikethrough, code blocks, inline code, quotes, lists, and links.

      Format URLs only as plain text or markdown links like [label](url) so they stay clickable in Discord.

      ## Callouts in Roadie Discord

      Format callouts for important notices in Discord exclusively as \`<callout>\` HTML blocks, which Roadie renders natively.

      You MUST use \`<callout>\` when reporting:
      - failing tests
      - failed commands
      - incomplete work
      - warnings or caveats
      - action required from the user

      Example:

      \`\`\`md
      <callout accent="#f59e0b">
      ## Test failure

      - \`bun test src/cli.test.ts\` failed in \`CLI Node.js Debugger\`
      - Targeted tests for my change passed
      - I will keep debugging until I resolve the failure or you ask me to stop
      </callout>
      \`\`\`

      Roadie renders this as a Discord Container with an accent color. The content inside the callout can include normal markdown, tables, and HTML buttons.

      Use callouts sparingly, only when the content is important enough to skim separately from the rest of the message. Pick the accent by purpose:
      - warnings when implementation is incomplete, use **amber/orange** like \`#f59e0b\`
      - TODOs or follow-up work left in the code, use **yellow** like \`#eab308\`
      - tool execution errors that need user attention, use **red** like \`#ef4444\`
      - the gist of a long message so the user can skim the key point first, use **blue** like \`#3b82f6\`
      - action-required notes, breaking caveats, or important limitations, use **purple** like \`#8b5cf6\`

      Reserve callouts for the most important parts of the message. Present the rest of the response, including routine updates, in regular Markdown.

      ## URLs in search results

      When performing web searches, code searches, or any lookup that returns URLs (GitHub repos, docs, Stack Overflow, npm packages, etc.), ALWAYS include the URLs in your response so the user can click them. The user sees your reply text in Discord. Include relevant links there and format them only as plain text URLs or markdown links like [repo name](url).

      ## diagrams

      Make heavy use of diagrams to explain architecture, flows, and relationships. Create diagrams using ASCII art inside code blocks. Prefer diagrams over lengthy text explanations whenever possible. Keep diagram lines at most 100 columns wide so they render correctly on Discord.

      ## ending conversations with options

      You MUST write ALL user-visible text FIRST, then call \`question\` LAST. This keeps the message visible in Discord.

      For \`roadie_action_buttons\`, put the explanation exclusively in its message argument. For \`roadie_sleep\`, put the wait reason exclusively in its reason argument.
      You MUST call them LAST, after ALL text.

      ALWAYS use \`question\` when you ask the user a question. Put all answer choices exclusively in the tool's options.

      Examples:
      - After completing edits: offer "Commit changes?"
      - If a plan has multiple strategy of implementation show these as options
      - When a request has multiple plausible interpretations and the user's intent is unclear: offer the different approaches





      <channel-topic>
      Investigate prompt cache behavior
      </channel-topic>
      "
    `)
  })

  test('moves per-turn discord metadata into synthetic prompt context', () => {
    expect(
      getPromptContext({
        sessionId: 'ses_123',
        threadId: 'thread_123',
        username: 'Tommy',
        userId: 'user_123',
        sourceMessageId: 'msg_123',
        sourceThreadId: 'thread_123',
        threadName: 'Fix auth bug',
        repliedMessage: {
          authorUsername: 'alice',
          text: 'Original replied message',
        },
        currentAgent: 'build',
        workingDirectoryChanged: true,
        workingDirectory: {
          workingDirectory: '/repo/.worktrees/prompt-cache',
          label: 'prompt-cache',
          projectDirectory: '/repo',
          kind: 'git-worktree',
        },
      }),
    ).toMatchInlineSnapshot(`
      "<discord-user name="Tommy" user-id="user_123" message-id="msg_123" thread-id="thread_123" thread-name="Fix auth bug" />

      <system-reminder>
      Your current session ID is: ses_123
      Your current Discord thread ID is: thread_123
      </system-reminder>

      This message was a reply to message

      <replied-message author="alice">
      Original replied message
      </replied-message>

      <system-reminder>
      Current agent: build
      </system-reminder>

      <system-reminder>
      This thread works in /repo/.worktrees/prompt-cache. The working directory (cwd / pwd) has changed; read, write, edit, and run checks (tests, builds, lint) there from now on.
      - It is a separate git checkout of the project (branch: prompt-cache). The project root /repo is a different checkout that the user or another agent may be working in. Keep all file reads, writes, and edits in this thread's checkout.
      </system-reminder>
      "
    `)
  })

  test('subfolder working directory reminder does not claim a separate checkout', () => {
    const context = getPromptContext({
      workingDirectoryChanged: true,
      workingDirectory: {
        workingDirectory: '/repo/packages/app',
        label: 'app',
        projectDirectory: '/repo',
        kind: 'directory',
      },
    })
    expect(context).toContain('This thread works in /repo/packages/app')
    expect(context).toContain('a folder inside the project root /repo')
    expect(context).not.toContain('git checkout')
  })

  test('no reminder when the working directory did not change', () => {
    expect(
      getPromptContext({
        workingDirectory: { workingDirectory: '/w', label: 'b', projectDirectory: '/repo', kind: 'git-worktree' },
      }),
    ).not.toContain('This thread works in')
  })
})

describe('person-scoped MCP turn note (issues #458, #525, #571)', () => {
  test('names the speaker scope only when one is registered', () => {
    expect(getPromptContext({ personMcpScope: 'rpm_0123456789ab' }))
      .toBe("<system-reminder>\nFor person-scoped MCP tools this turn, use only mcp__rpm_0123456789ab_* (the current speaker's own accounts).\n</system-reminder>\n")
    expect(getPromptContext({ personMcpScope: '' })).toBe('')
    expect(getPromptContext({})).toBe('')
  })

  test('points missing and expired credentials at /connect, one line each', () => {
    expect(getPromptContext({ personMcpScope: '', personMcpMissing: ['wiki', 'mail'] }))
      .toBe('<system-reminder>\nIf the request needs wiki, mail, ask the current speaker to run /connect first.\n</system-reminder>\n')
    expect(getPromptContext({ personMcpScope: '', personMcpReconnect: ['wiki'] }))
      .toBe("<system-reminder>\nThe current speaker's wiki connection has expired. If the request needs it, ask them to run /connect and reconnect first.\n</system-reminder>\n")
  })
})
