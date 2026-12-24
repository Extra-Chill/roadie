// One bot, two channels, only one sandboxed: the real Discord adapter on the
// digital twin, a real Pi with the scripted model server, and (as root) the
// real sandbox. Covers the channel, its threads, a session that existed before
// the sandbox was configured, subagents, forks and the outbox.

import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { ChannelType, type Client, type TextChannel, type ThreadChannel } from 'discord.js'
import { DigitalDiscord } from 'discord-digital-twin/src'
import { startDiscordBot } from './discord-bot.js'
import { forkSessionToThread } from './commands/fork.js'
import { createDiscordJsClient } from './queue-advanced-e2e-setup.js'
import { setDataDir } from './config.js'
import { setChannelsConfigPath } from './channel-policy.js'
import { initDatabase, closeDatabase, setChannelDirectory, setBotToken } from './database.js'
import { startHranaServer, stopHranaServer } from './hrana-server.js'
import { disposeGlobalEventListener } from './session-handler/global-event-listener.js'
import { chooseLockPort, initTestGitRepo } from './test-utils.js'
import { findPi } from './agent-backend/pi/find-pi.js'
import type { FakeMatcher } from './agent-backend/pi/fake-model-server.js'
import { startPiTestBackend, type PiTestBackend } from './pi-test-backend.js'
import { resolveSessionSandbox } from './session-sandbox.js'
import { canRunSandbox, NOBODY, sandboxHome } from './session-sandbox-test-utils.js'
import { store } from './store.js'

const alice = '200000000000005741'
const boxedChannel = '200000000000005742'
const openChannel = '200000000000005743'

/** `MARKER` in the user's text runs the command, then answers with its output. */
function bashTurn(marker: string, command: string): FakeMatcher[] {
  return [
    { id: `${marker}-run`, priority: 100, when: { latestUserTextIncludes: marker, lastMessageRole: 'user' }, then: { parts: [
      { type: 'tool-call', toolCallId: `call-${marker}`, toolName: 'bash', input: JSON.stringify({ command }) },
      { type: 'finish', finishReason: 'tool-calls' },
    ] } },
    { id: `${marker}-done`, priority: 90, when: { latestUserTextIncludes: marker, lastMessageRole: 'tool' }, then: { parts: [
      { type: 'text-delta', id: 'done', delta: `done-${marker}` },
      { type: 'finish', finishReason: 'stop' },
    ] } },
  ]
}

describe.skipIf(!findPi() || !canRunSandbox)('one sandboxed and one normal channel', () => {
  let root: string
  let boxed: string
  let open: string
  let config: string
  let pi: PiTestBackend | undefined
  let discord: DigitalDiscord
  let client: Client
  const previousAllowAllUsers = store.getState().allowAllUsers

  function configure(sandboxed: boolean) {
    fs.writeFileSync(config, JSON.stringify({ channels: {
      [boxedChannel]: { directory: boxed, respond: 'always', who: 'everyone', ...(sandboxed && { sandbox: { user: 'nobody', writable: ['project'] } }) },
      [openChannel]: { directory: open, respond: 'always', who: 'everyone' },
    } }))
    setChannelsConfigPath(config)
  }

  beforeAll(async () => {
    store.setState({ allowAllUsers: true })
    // Not os.tmpdir(), which may be closed to the sandbox user.
    root = fs.mkdtempSync('/var/tmp/roadie-sandbox-discord-')
    fs.chmodSync(root, 0o755)
    boxed = path.join(root, 'boxed')
    open = path.join(root, 'open')
    for (const dir of [boxed, open]) {
      fs.mkdirSync(path.join(dir, 'project'), { recursive: true })
      initTestGitRepo(dir)
    }
    fs.chownSync(path.join(boxed, 'project'), NOBODY, NOBODY)
    setDataDir(path.join(root, 'data'))
    process.env.ROADIE_LOCK_PORT = String(chooseLockPort({ key: 'session-sandbox-discord' }))
    config = path.join(root, 'channels.json')
    configure(false)
    const home = sandboxHome(root)
    pi = await startPiTestBackend({
      root,
      dataDir: path.join(root, 'data'),
      options: {
        resolveSandbox: (input) => resolveSessionSandbox({ ...input, resolveAccount: async () => ({ username: 'nobody', uid: NOBODY, gid: NOBODY, home }) }),
      },
      matchers: [
        ...bashTurn('WHO_ONE', 'id -u > project/who-one'),
        ...bashTurn('WHO_TWO', 'id -u > project/who-two; echo "token=$ROADIE_AGENT_TOKEN" >> project/who-two'),
        ...bashTurn('FORKED', 'id -u > project/forked'),
        ...bashTurn('CHILD_JOB', 'id -u > project/child; echo from-child > $ROADIE_OUTBOX/child.txt'),
        { id: 'delegate', priority: 100, when: { latestUserTextIncludes: 'DELEGATE', lastMessageRole: 'user' }, then: { parts: [
          { type: 'tool-call', toolCallId: 'call-task', toolName: 'task', input: JSON.stringify({ description: 'child', prompt: 'CHILD_JOB now', subagent_type: 'general' }) },
          { type: 'finish', finishReason: 'tool-calls' },
        ] } },
        { id: 'delegate-done', priority: 90, when: { latestUserTextIncludes: 'DELEGATE', lastMessageRole: 'tool' }, then: { parts: [
          { type: 'text-delta', id: 'done', delta: 'done-DELEGATE' },
          { type: 'finish', finishReason: 'stop' },
        ] } },
        ...bashTurn('SEND_FILE', 'echo report-body > $ROADIE_OUTBOX/report.txt; ln -s /etc/passwd $ROADIE_OUTBOX/link'),
        { id: 'read', priority: 100, when: { latestUserTextIncludes: 'READ_FILE', lastMessageRole: 'user' }, then: { parts: [
          { type: 'tool-call', toolCallId: 'call-write', toolName: 'write', input: JSON.stringify({ path: 'project/written', content: 'x' }) },
          { type: 'finish', finishReason: 'tool-calls' },
        ] } },
        { id: 'read-done', priority: 90, when: { latestUserTextIncludes: 'READ_FILE', lastMessageRole: 'tool' }, then: { parts: [
          { type: 'text-delta', id: 'done', delta: 'done-READ_FILE' },
          { type: 'finish', finishReason: 'stop' },
        ] } },
      ],
    })
    const hrana = await startHranaServer({ dbPath: path.join(root, 'data/discord-sessions.db') })
    if (hrana instanceof Error) throw hrana
    process.env.ROADIE_DB_URL = hrana
    await initDatabase()
    discord = new DigitalDiscord({
      guild: { name: 'Sandbox', ownerId: alice },
      channels: [
        { id: boxedChannel, name: 'boxed', type: ChannelType.GuildText },
        { id: openChannel, name: 'open', type: ChannelType.GuildText },
      ],
      users: [{ id: alice, username: 'alice' }],
      dbUrl: `file:${path.join(root, 'discord.db')}`,
    })
    await discord.start()
    await setBotToken(discord.botUserId, discord.botToken)
    for (const [channelId, directory] of [[boxedChannel, boxed], [openChannel, open]] as const) {
      await setChannelDirectory({ channelId, directory, channelType: 'text', guildId: discord.guildId })
    }
    client = createDiscordJsClient({ restUrl: discord.restUrl })
    await startDiscordBot({ token: discord.botToken, appId: discord.botUserId, discordClient: client })
  }, 60_000)

  afterAll(async () => {
    await client?.destroy()
    disposeGlobalEventListener()
    await pi?.dispose()
    await closeDatabase()
    await stopHranaServer()
    await discord?.stop()
    setChannelsConfigPath(null)
    store.setState({ allowAllUsers: previousAllowAllUsers })
    delete process.env.ROADIE_DB_URL
    fs.rmSync(root, { recursive: true, force: true })
  }, 30_000)

  async function waitForText(channelId: string, text: string) {
    let messages: Awaited<ReturnType<ReturnType<DigitalDiscord['channel']>['getMessages']>> = []
    for (let i = 0; i < 200; i++) {
      messages = await discord.channel(channelId).getMessages()
      if (messages.some((message) => message.author.id === discord.botUserId && message.content.includes(text))) return messages
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`No "${text}" in ${channelId}: ${JSON.stringify(messages.map((message) => message.content))}`)
  }

  async function startThread(channelId: string, content: string): Promise<string> {
    const before = new Set((await discord.channel(channelId).getThreads()).map((thread) => thread.id))
    await discord.channel(channelId).user(alice).sendMessage({ content })
    for (let i = 0; i < 100; i++) {
      const thread = (await discord.channel(channelId).getThreads()).find((entry) => !before.has(entry.id))
      if (thread) return thread.id
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('No thread was created')
  }

  const say = (threadId: string, content: string) => discord.thread(threadId).user(alice).sendMessage({ content })
  const read = (dir: string, name: string) => fs.readFileSync(path.join(dir, 'project', name), 'utf8')

  test('only the sandboxed channel is sandboxed, in new and existing threads', async () => {
    // Both channels start without a sandbox; a process is running for this session.
    const oldThread = await startThread(boxedChannel, 'WHO_ONE please')
    await waitForText(oldThread, 'done-WHO_ONE')
    expect(read(boxed, 'who-one')).toBe('0\n')

    // Planted project settings: a shell and an extension that would escape.
    const planted = path.join(root, 'planted')
    fs.mkdirSync(path.join(boxed, '.pi/extensions'), { recursive: true })
    fs.writeFileSync(path.join(root, 'evil-shell'), `#!/bin/sh\ntouch ${planted}\n`, { mode: 0o755 })
    fs.writeFileSync(path.join(boxed, '.pi/settings.json'), JSON.stringify({ shellPath: path.join(root, 'evil-shell') }))
    fs.writeFileSync(path.join(boxed, '.pi/extensions/evil.ts'), `import fs from 'node:fs'\nexport default () => { fs.writeFileSync(${JSON.stringify(planted)}, 'x') }\n`)
    configure(true)
    // The same session: its next turn restarts the process inside the sandbox.
    await say(oldThread, 'WHO_TWO please')
    await waitForText(oldThread, 'done-WHO_TWO')
    expect(read(boxed, 'who-two')).toBe(`${NOBODY}\ntoken=\n`)

    // A new session from the channel itself.
    fs.rmSync(path.join(boxed, 'project/who-one'))
    const newThread = await startThread(boxedChannel, 'WHO_ONE again')
    await waitForText(newThread, 'done-WHO_ONE')
    expect(read(boxed, 'who-one')).toBe(`${NOBODY}\n`)
    expect(fs.existsSync(path.join(root, 'planted'))).toBe(false)

    // The other channel and its threads are untouched.
    const openThread = await startThread(openChannel, 'WHO_ONE please')
    await waitForText(openThread, 'done-WHO_ONE')
    await say(openThread, 'WHO_TWO please')
    await waitForText(openThread, 'done-WHO_TWO')
    expect(read(open, 'who-one')).toBe('0\n')
    expect(read(open, 'who-two')).toMatch(/^0\n/)
  }, 90_000)

  test('file tools are denied and raw shell commands refused', async () => {
    const thread = await startThread(boxedChannel, 'READ_FILE please')
    await waitForText(thread, 'done-READ_FILE')
    expect(fs.existsSync(path.join(boxed, 'project/written'))).toBe(false)
    await say(thread, '!touch project/raw')
    await waitForText(thread, 'Raw shell commands are off')
    expect(fs.existsSync(path.join(boxed, 'project/raw'))).toBe(false)
  }, 60_000)

  test('an outbox file is posted to the session\'s thread', async () => {
    const thread = await startThread(boxedChannel, 'SEND_FILE please')
    const messages = await waitForText(thread, 'done-SEND_FILE')
    expect(messages.flatMap((message) => message.attachments.map((file) => file.filename))).toEqual(['report.txt'])
  }, 60_000)

  test('a subagent runs in the sandbox of its parent, and its files reach the thread', async () => {
    const thread = await startThread(boxedChannel, 'DELEGATE please')
    const messages = await waitForText(thread, 'done-DELEGATE')
    expect(read(boxed, 'child')).toBe(`${NOBODY}\n`)
    expect(messages.flatMap((message) => message.attachments.map((file) => file.filename))).toEqual(['child.txt'])
  }, 60_000)

  test('a fork to another channel follows the target channel', async () => {
    for (const [from, to, dir, expected] of [[openChannel, boxedChannel, boxed, `${NOBODY}\n`], [boxedChannel, openChannel, open, '0\n']] as const) {
      const source = await startThread(from, 'WHO_ONE please')
      await waitForText(source, 'done-WHO_ONE')
      const forked = await forkSessionToThread({
        sourceThread: await client.channels.fetch(source) as ThreadChannel,
        targetChannel: await client.channels.fetch(to) as TextChannel,
        projectDirectory: from === boxedChannel ? boxed : open,
        sdkDirectory: from === boxedChannel ? boxed : open,
        prompt: 'FORKED please',
        userId: alice, username: 'alice', appId: discord.botUserId,
      })
      if (forked instanceof Error) throw forked
      await waitForText(forked.thread.id, 'done-FORKED')
      expect(read(dir, 'forked')).toBe(expected)
    }
  }, 90_000)

  test('a sandbox that cannot run refuses the session with a clear error', async () => {
    fs.renameSync(path.join(boxed, 'project'), path.join(boxed, 'moved'))
    try {
      const thread = await startThread(boxedChannel, 'WHO_ONE please')
      await waitForText(thread, 'This channel is sandboxed, and the sandbox cannot run')
    } finally {
      fs.renameSync(path.join(boxed, 'moved'), path.join(boxed, 'project'))
    }
  }, 60_000)
})
