// E2e test for `roadie send --channel` flow.
// Reproduces the race condition where the bot's MessageCreate GuildText handler
// tries to call startThread() on the same message that the CLI already created
// a thread for via REST, causing DiscordAPIError[160004].
//
// The test simulates the exact flow: bot posts a starter message with a
// `start: true` embed marker, then creates a thread on that message via REST.
// The ThreadCreate handler should pick it up and start a session. The
// MessageCreate handler must NOT try to startThread() on the same message.
//
// Runs on real Pi against the scripted fake model server (no real LLM calls).
// Poll timeouts: 4s max, 100ms interval.

import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { builtCliPath, testNodeCommand } from './test-cli.js'
import { checkPromptCard } from './prompt-card-e2e-checks.js'
import { matcherMatches } from './agent-backend/pi/fake-model-server.js'
import path from 'node:path'
import { describe, beforeAll, afterAll, test, expect, vi } from 'vitest'
import { waitAndOutputSession } from './wait-session.js'
import {
  ChannelType,
  Client,
  GatewayIntentBits,
  Partials,
  Routes,
} from 'discord.js'
import { DigitalDiscord } from 'discord-digital-twin/src'
import { findPi } from './agent-backend/pi/find-pi.js'
import type { FakeMatcher } from './agent-backend/pi/fake-model-server.js'
import { startIpcPolling, stopIpcPolling } from './ipc-polling.js'
import { startPiTestBackend, type PiTestBackend } from './pi-test-backend.js'
import { setDataDir } from './config.js'
import { store } from './store.js'
import { startDiscordBot } from './discord-bot.js'
import {
  setBotToken,
  getThreadSession,
  initDatabase,
  closeDatabase,
  setChannelDirectory,
  setChannelVerbosity,
  type VerbosityLevel,
} from './database.js'
import { startHranaServer, stopHranaServer } from './hrana-server.js'
import {
  chooseAvailableLockPort,
  initTestGitRepo,
  waitForBotMessageContaining,
  waitForFooterMessage, removeTestDataDir } from './test-utils.js'
import YAML from 'yaml'
import type { ThreadStartMarker } from './system-message.js'

const TEST_USER_ID = '200000000000000830'
const TEXT_CHANNEL_ID = '200000000000000831'
const BOT_USER_ID = '200000000000000832'
const EMPTY_CONTENT_CHANNEL_ID = '200000000000000833'
const MENTION_MODE_EMPTY_CONTENT_CHANNEL_ID = '200000000000000834'
const THREAD_EMPTY_CONTENT_CHANNEL_ID = '200000000000000835'

const LONG_REPLY_TEXT = `${'long reply line. '.repeat(60)}reply-end`

function createRunDirectories() {
  const root = path.resolve(process.cwd(), 'tmp', 'cli-send-thread-e2e')
  fs.mkdirSync(root, { recursive: true })
  const dataDir = fs.mkdtempSync(path.join(root, 'data-'))
  const projectDirectory = path.join(root, 'project')
  fs.mkdirSync(projectDirectory, { recursive: true })
  initTestGitRepo(projectDirectory)
  return { root, dataDir, projectDirectory }
}

function createDiscordJsClient({ restUrl }: { restUrl: string }) {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildVoiceStates,
    ],
    partials: [
      Partials.Channel,
      Partials.Message,
      Partials.User,
      Partials.ThreadMember,
    ],
    rest: {
      api: restUrl,
      version: '10',
    },
  })
}

function createMatchers(): FakeMatcher[] {
  const userReplyMatcher: FakeMatcher = {
    id: 'user-reply',
    priority: 10,
    when: {
      lastMessageRole: 'user',
      latestUserTextIncludes: 'Reply with exactly:',
    },
    then: {
      parts: [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 'default-reply' },
        { type: 'text-delta', id: 'default-reply', delta: 'ok' },
        { type: 'text-end', id: 'default-reply' },
        {
          type: 'finish',
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ],
      partDelaysMs: [0, 100, 0, 0, 0],
    },
  }

  const longReplyMatcher: FakeMatcher = {
    id: 'long-reply',
    priority: 20,
    when: { lastMessageRole: 'user', latestUserTextIncludes: 'Reply at length' },
    then: {
      parts: [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 'long' },
        { type: 'text-delta', id: 'long', delta: `${LONG_REPLY_TEXT}` },
        { type: 'text-end', id: 'long' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ],
    },
  }

  // Catch-all: any user message gets a reply
  const catchAll: FakeMatcher = {
    id: 'catch-all',
    priority: 0,
    when: { lastMessageRole: 'user' },
    then: {
      parts: [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 'catch' },
        { type: 'text-delta', id: 'catch', delta: 'caught-by-model' },
        { type: 'text-end', id: 'catch' },
        {
          type: 'finish',
          finishReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ],
    },
  }

  return [longReplyMatcher, userReplyMatcher, catchAll]
}

describe.skipIf(!findPi())('roadie send --channel thread creation', () => {
  let piBackend: PiTestBackend | undefined
  let directories: ReturnType<typeof createRunDirectories>
  let discord: DigitalDiscord
  let botClient: Client
  let previousDefaultVerbosity: VerbosityLevel | null = null

  beforeAll(async () => {
    directories = createRunDirectories()
    const lockPort = await chooseAvailableLockPort({ key: 'cli-send-thread-e2e' })

    process.env['ROADIE_LOCK_PORT'] = String(lockPort)
    setDataDir(directories.dataDir)
    previousDefaultVerbosity = store.getState().defaultVerbosity
    store.setState({ defaultVerbosity: 'tools_and_text' })

    const digitalDiscordDbPath = path.join(
      directories.dataDir,
      'digital-discord.db',
    )

    discord = new DigitalDiscord({
      botUser: { id: BOT_USER_ID },
      guild: {
        name: 'CLI Send E2E Guild',
        ownerId: TEST_USER_ID,
      },
      channels: [
        {
          id: TEXT_CHANNEL_ID,
          name: 'cli-send-e2e',
          type: ChannelType.GuildText,
        },
        {
          id: EMPTY_CONTENT_CHANNEL_ID,
          name: 'empty-content-e2e',
          type: ChannelType.GuildText,
        },
        {
          id: MENTION_MODE_EMPTY_CONTENT_CHANNEL_ID,
          name: 'mention-mode-empty-content-e2e',
          type: ChannelType.GuildText,
        },
        {
          id: THREAD_EMPTY_CONTENT_CHANNEL_ID,
          name: 'thread-empty-content-e2e',
          type: ChannelType.GuildText,
        },
      ],
      users: [
        {
          id: TEST_USER_ID,
          username: 'cli-send-tester',
        },
      ],
      dbUrl: `file:${digitalDiscordDbPath}`,
    })

    await discord.start()

    piBackend = await startPiTestBackend({
      root: directories.root,
      dataDir: directories.dataDir,
      projectDirectory: directories.projectDirectory,
      matchers: createMatchers(),
    })

    const dbPath = path.join(directories.dataDir, 'discord-sessions.db')
    const hranaResult = await startHranaServer({ dbPath })
    if (hranaResult instanceof Error) {
      throw hranaResult
    }
    process.env['ROADIE_DB_URL'] = hranaResult
    await initDatabase()
    await setBotToken(discord.botUserId, discord.botToken)

    await setChannelDirectory({
      channelId: TEXT_CHANNEL_ID,
      directory: directories.projectDirectory,
      channelType: 'text',
    })
    await setChannelDirectory({
      channelId: EMPTY_CONTENT_CHANNEL_ID,
      directory: directories.projectDirectory,
      channelType: 'text',
    })
    await setChannelDirectory({
      channelId: MENTION_MODE_EMPTY_CONTENT_CHANNEL_ID,
      directory: directories.projectDirectory,
      channelType: 'text',
    })
    await setChannelDirectory({
      channelId: THREAD_EMPTY_CONTENT_CHANNEL_ID,
      directory: directories.projectDirectory,
      channelType: 'text',
    })
    await setChannelVerbosity(TEXT_CHANNEL_ID, 'tools_and_text')

    botClient = createDiscordJsClient({ restUrl: discord.restUrl })
    await startDiscordBot({
      token: discord.botToken,
      appId: discord.botUserId,
      discordClient: botClient,
    })

    // The bot entrypoint starts IPC polling, not startDiscordBot.
    await startIpcPolling({ discordClient: botClient })
  }, 20_000)

  afterAll(async () => {
    if (botClient) {
      void botClient.destroy()
    }
    stopIpcPolling()
    await piBackend?.dispose()
    await Promise.all([
      closeDatabase().catch(() => {
        return
      }),
      stopHranaServer().catch(() => {
        return
      }),
      discord?.stop().catch(() => {
        return
      }),
    ])
    delete process.env['ROADIE_LOCK_PORT']
    delete process.env['ROADIE_DB_URL']
    if (previousDefaultVerbosity) {
      store.setState({ defaultVerbosity: previousDefaultVerbosity })
    }
    if (directories) {
      removeTestDataDir(directories.dataDir)
    }
  }, 5_000)

  test(
    'empty project-channel message asks user to mention the bot instead of creating a thread',
    async () => {
      await discord
        .channel(EMPTY_CONTENT_CHANNEL_ID)
        .user(TEST_USER_ID)
        .sendMessage({
          content: '',
        })

      await waitForBotMessageContaining({
        discord,
        threadId: EMPTY_CONTENT_CHANNEL_ID,
        userId: discord.botUserId,
        text: 'Mention me and send it again',
        timeout: 4_000,
      })

      expect(
        await discord.channel(EMPTY_CONTENT_CHANNEL_ID).text(),
      ).toMatchInlineSnapshot(`
        "--- from: user (cli-send-tester)
        --- from: assistant (TestBot)
        I can see you sent a message, but Discord did not include its text.
        Mention me and send it again, like \`@Roadie fix the failing test\`, so I can read it.
        To avoid this reminder, start Roadie with \`--mention-mode\` so it only reacts to mentioned messages."
      `)

      const threads = await discord.channel(EMPTY_CONTENT_CHANNEL_ID).getThreads()
      expect(threads).toHaveLength(0)
    },
    8_000,
  )

  test(
    'mention mode silently ignores empty project-channel messages without warning',
    async () => {
      const previousMentionMode = store.getState().defaultMentionMode
      store.setState({ defaultMentionMode: true })
      await discord
        .channel(MENTION_MODE_EMPTY_CONTENT_CHANNEL_ID)
        .user(TEST_USER_ID)
        .sendMessage({
          content: '',
        })

      await new Promise((resolve) => {
        setTimeout(resolve, 300)
      })

      expect(
        await discord.channel(MENTION_MODE_EMPTY_CONTENT_CHANNEL_ID).text(),
      ).toMatchInlineSnapshot(`"--- from: user (cli-send-tester)"`)

      const threads = await discord
        .channel(MENTION_MODE_EMPTY_CONTENT_CHANNEL_ID)
        .getThreads()
      expect(threads).toHaveLength(0)
      store.setState({ defaultMentionMode: previousMentionMode })
    },
    8_000,
  )

  test(
    'empty existing-thread message asks user to mention the bot instead of enqueueing a prompt',
    async () => {
      await discord
        .channel(THREAD_EMPTY_CONTENT_CHANNEL_ID)
        .user(TEST_USER_ID)
        .sendMessage({
          content: 'thread empty content seed',
        })

      const thread = await discord
        .channel(THREAD_EMPTY_CONTENT_CHANNEL_ID)
        .waitForThread({
          timeout: 4_000,
          predicate: (t) => {
            return t.name === 'thread empty content seed'
          },
        })

      await waitForFooterMessage({
        discord,
        threadId: thread.id,
        timeout: 4_000,
        afterMessageIncludes: 'caught-by-model',
        afterAuthorId: discord.botUserId,
      })

      await discord.thread(thread.id).user(TEST_USER_ID).sendMessage({
        content: '',
      })

      await waitForBotMessageContaining({
        discord,
        threadId: thread.id,
        userId: discord.botUserId,
        text: 'Mention me and send it again',
        timeout: 4_000,
      })

      expect(await discord.thread(thread.id).text()).toMatchInlineSnapshot(`
        "--- from: user (cli-send-tester)
        thread empty content seed
        --- from: assistant (TestBot)
        -# *using fake/fake-1*
        caught-by-model
        -# *project ⋅ main ⋅ Ns ⋅ N% ⋅ fake-1*
        --- from: user (cli-send-tester)
        --- from: assistant (TestBot)
        I can see you sent a message, but Discord did not include its text.
        Mention me and send it again, like \`@Roadie fix the failing test\`, so I can read it.
        To avoid this reminder, start Roadie with \`--mention-mode\` so it only reacts to mentioned messages."
      `)
    },
    12_000,
  )

  test(
    'roadie send --prompt "/hello-test-cmd" falls through as text when registeredUserCommands is empty (repro #97)',
    async () => {
      // Reproduce GitHub #97: when registeredUserCommands is empty (gateway mode
      // startup race, or backgroundInit not complete), the prompt "/hello-test-cmd"
      // is NOT detected as a command and is sent to the model as plain text.

      const prevCommands = store.getState().registeredUserCommands
      // Ensure store is empty — this is the bug condition
      store.setState({ registeredUserCommands: [] })

      try {
        const prompt = '/hello-test-cmd'
        const embedMarker: ThreadStartMarker = {
          start: true,
          username: 'cli-send-tester',
          userId: TEST_USER_ID,
        }

        const starterMessage = (await botClient.rest.post(
          Routes.channelMessages(TEXT_CHANNEL_ID),
          {
            body: {
              content: prompt,
              embeds: [
                { color: 0x2b2d31, footer: { text: YAML.stringify(embedMarker) } },
              ],
            },
          },
        )) as { id: string }

        await new Promise((resolve) => {
          setTimeout(resolve, 200)
        })

        const threadData = (await botClient.rest.post(
          Routes.threads(TEXT_CHANNEL_ID, starterMessage.id),
          {
            body: { name: 'cmd-detection-test', auto_archive_duration: 1440 },
          },
        )) as { id: string }

        await botClient.rest.put(
          Routes.threadMembers(threadData.id, TEST_USER_ID),
        )

        // The prompt took the command route: the backend looked up the
        // command (Pi has no /hello-test, so it refuses) instead of the model
        // receiving "/hello-test-cmd" as plain text. Waiting after the starter
        // message, since new-session model banners are bot replies too.
        await waitForBotMessageContaining({
          discord,
          threadId: threadData.id,
          userId: discord.botUserId,
          text: 'Unknown command /hello-test',
          afterMessageId: starterMessage.id,
          timeout: 4_000,
        })
        expect(
          piBackend!.modelServer.log.some((request) => JSON.stringify(request.messages).includes('hello-test')),
        ).toBe(false)
      } finally {
        store.setState({ registeredUserCommands: prevCommands })
      }
    },
    15_000,
  )

  test(
    'bot-posted starter message with start marker creates thread without DiscordAPIError[160004]',
    async () => {
      // Simulate what `roadie send --channel` does:
      // 1. Bot posts a starter message with `start: true` embed marker
      // 2. Bot creates a thread on that message via REST
      // The ThreadCreate handler should pick it up. The MessageCreate GuildText
      // handler must NOT try to startThread() on the same message (race).

      const prompt = 'Reply with exactly: cli-send-test'
      const embedMarker: ThreadStartMarker = {
        start: true,
        username: 'cli-send-tester',
        userId: TEST_USER_ID,
      }

      // Step 1: Bot posts the starter message (same as CLI's sendDiscordMessageWithOptionalAttachment)
      const starterMessage = (await botClient.rest.post(
        Routes.channelMessages(TEXT_CHANNEL_ID),
        {
          body: {
            content: prompt,
            embeds: [
              { color: 0x2b2d31, footer: { text: YAML.stringify(embedMarker) } },
            ],
          },
        },
      )) as { id: string }

      // Give the bot's MessageCreate handler time to process the starter
      // message. Without the fix, the handler enters the GuildText path and
      // tries to startThread() on this message, which races the CLI's thread
      // creation below. The digital twin enforces Discord's 160004 uniqueness
      // constraint, so the second startThread call fails.
      await new Promise((resolve) => {
        setTimeout(resolve, 200)
      })

      // Verify the MessageCreate handler did NOT create a thread on this
      // message. If the handler ignored the start marker (correct behavior),
      // no thread exists yet and the REST call below succeeds.
      const threadsBeforeCliCreate = await discord
        .channel(TEXT_CHANNEL_ID)
        .getThreads()
      const preExistingThread = threadsBeforeCliCreate.find((t) => {
        return t.name?.includes('cli-send-test')
      })
      // This is the core regression assertion: without the fix in discord-bot.ts
      // (skipping start markers in the GuildText handler), the MessageCreate
      // handler would create a thread here, and the CLI's REST call below would
      // fail with 160004.
      expect(preExistingThread).toBeUndefined()

      // Step 2: Bot creates a thread on the starter message (same as CLI's Routes.threads call)
      const threadData = (await botClient.rest.post(
        Routes.threads(TEXT_CHANNEL_ID, starterMessage.id),
        {
          body: {
            name: 'cli-send-test',
            auto_archive_duration: 1440,
          },
        },
      )) as { id: string; name: string }

      // Add test user to thread
      await botClient.rest.put(
        Routes.threadMembers(threadData.id, TEST_USER_ID),
      )

      // Wait for the bot to reply (proves ThreadCreate handler picked up
      // the starter message and started a session)
      await waitForBotMessageContaining({
        discord,
        threadId: threadData.id,
        userId: discord.botUserId,
        text: 'ok',
        timeout: 4_000,
      })

      // Wait for footer message (proves session completed successfully)
      await waitForFooterMessage({
        discord,
        threadId: threadData.id,
        timeout: 4_000,
        afterMessageIncludes: 'ok',
        afterAuthorId: discord.botUserId,
      })

      // Verify no DiscordAPIError[160004] or other errors in the thread.
      // Before the fix, the MessageCreate GuildText handler would race the
      // CLI's thread creation and produce an error message here.
      const messages = await discord.thread(threadData.id).getMessages()
      const errorMessages = messages.filter((m) => {
        return m.content.includes('Error:') || m.content.includes('160004')
      })
      expect(errorMessages).toHaveLength(0)

      // Verify at least one reply exists (session produced output)
      const botReplies = messages.filter((m) => {
        return m.author.id === discord.botUserId
      })
      expect(botReplies.length).toBeGreaterThanOrEqual(1)
    },
    15_000,
  )

  test('send --thread posts an expandable card and delivers the prefixed prompt and file', async () => {
    const startThread = async (name: string) => {
      await discord.channel(TEXT_CHANNEL_ID).user(TEST_USER_ID).sendMessage({ content: name })
      const thread = await discord.channel(TEXT_CHANNEL_ID).waitForThread({
        timeout: 4_000, predicate: (thread) => thread.name === name,
      })
      await waitForBotMessageContaining({ discord, threadId: thread.id, timeout: 8_000, text: 'caught-by-model' })
      return thread.id
    }
    const source = await startThread('Prompt card source')
    const target = await startThread('Prompt card target')
    const session = await getThreadSession(source)
    expect(session).toBeTruthy()
    const userFile = 'prompt-card-notes.txt'
    const file = path.join(directories.dataDir, userFile)
    fs.writeFileSync(file, 'The original user attachment')
    const prompt = 'Review **this**\n\n' + '  Full  instructions 漢字\n'.repeat(250) + 'Last line'
    const fullPrompt = `» **roadie-cli** from <#${source}> (session \`${session}\`):\n${prompt}`
    const script = `
      delete process.env.ROADIE_VITEST;
      const { store } = await import(${JSON.stringify(pathToFileURL(builtCliPath('store.js')).href)});
      store.setState({ discordBaseUrl: ${JSON.stringify(new URL(discord.restUrl).origin)} });
      const { default: cli } = await import(${JSON.stringify(pathToFileURL(builtCliPath('cli-commands/send.js')).href)});
      await cli.parse(${JSON.stringify(['node', 'roadie', 'send', '--thread', target, '--source-session', session, '--prompt', prompt, '--file', file])});
    `
    const child = testNodeCommand('--input-type=module', '-e', script)
    await promisify(execFile)(child.command, child.args, {
      cwd: path.resolve(import.meta.dirname, '..'),
      env: { ...process.env, ROADIE_DATA_DIR: directories.dataDir, ROADIE_BOT_TOKEN: discord.botToken },
    })
    await vi.waitFor(() => {
      expect(piBackend!.modelServer.log.some((request) => matcherMatches({
        id: 'card-with-attachment',
        when: { latestUserTextIncludes: `${fullPrompt}\n\n<attachment `, promptTextIncludes: 'The original user attachment' },
        then: { parts: [] },
      }, request))).toBe(true)
    }, { timeout: 8_000, interval: 100 })
    await checkPromptCard({ discord, threadId: target, userId: TEST_USER_ID, summary: `-# ↪ From <#${source}> · Review this`, prompt, userFile })
  }, 40_000)

  test(
    'send --wait prints the whole turn: long prompt with a channel link, and a long reply',
    async () => {
      const body = `Reply at length. ${'context line. '.repeat(50)}prompt-end`
      const prompt = `» **roadie-cli** from <#${TEXT_CHANNEL_ID}> (session \`source\`):\n${body}`
      const waitStartedAtMs = Date.now()
      const marker: ThreadStartMarker = { start: true, username: 'cli-send-tester', userId: TEST_USER_ID }
      const starter = (await botClient.rest.post(Routes.channelMessages(TEXT_CHANNEL_ID), {
        body: { content: prompt, embeds: [{ color: 0x2b2d31, footer: { text: YAML.stringify(marker) } }] },
      })) as { id: string }
      const thread = (await botClient.rest.post(Routes.threads(TEXT_CHANNEL_ID, starter.id), {
        body: { name: 'wait-long-turn', auto_archive_duration: 1440 },
      })) as { id: string }
      await botClient.rest.put(Routes.threadMembers(thread.id, TEST_USER_ID))

      const written: string[] = []
      const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        written.push(String(chunk))
        return true
      })
      try {
        await waitAndOutputSession({ threadId: thread.id, waitStartedAtMs, completionTimeoutMs: 40_000 })
      } finally {
        write.mockRestore()
      }
      const output = written.join('')
      expect(output).toContain(body)
      expect(output).toContain(LONG_REPLY_TEXT)
    },
    60_000,
  )
})
