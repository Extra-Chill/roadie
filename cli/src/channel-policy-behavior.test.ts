import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { ChannelType, Events, RESTJSONErrorCodes, type Client, type Message, type TextChannel } from 'discord.js'
import { DigitalDiscord } from 'discord-digital-twin/src'
import { setDataDir } from './config.js'
import { closeDb } from './db.js'
import { initDatabase, setChannelDirectory } from './database.js'
import { startPiTestBackend, type PiTestBackend } from './pi-test-backend.js'
import { disposeGlobalEventListener } from './session-handler/global-event-listener.js'
import { startDiscordBot } from './discord-bot.js'
import { addFilter, resetHooks } from './hooks.js'
import { clearIdentityCache, resolvePerson, type Person } from './identity.js'
import { createDiscordJsClient } from './queue-advanced-e2e-setup.js'
import { disposeRuntime } from './session-handler/runtime-registry.js'
import { ThreadSessionRuntime } from './session-handler/thread-session-runtime.js'
import { applyChannelBehavior, channelBehavior, channelBehaviors, resolveChannelPolicy, setApplicationChannelBinding, setChannelsConfigPath } from './channel-policy.js'

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'behavior-'))
afterEach(() => setChannelsConfigPath(null))
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }))

test('presets map to canonical policy fields and are detected independently of other settings', () => {
  const expected = [
    { respond: 'always', threads: 'per-message' },
    { respond: 'mention', threads: 'per-message' },
    { respond: 'mention', threads: 'none', intake: { start: 'mention', continue: 'mention', other: 'context' } },
    { respond: 'never' },
  ]
  channelBehaviors.forEach((behavior, index) => {
    const policy = applyChannelBehavior({ context: 'brain', model: 'provider/model', intake: { join: 'never' } }, behavior)
    expect(policy).toEqual({ context: 'brain', model: 'provider/model', ...expected[index] })
    expect(channelBehavior(policy)).toBe(behavior)
  })
  expect(channelBehavior({ respond: 'always', threads: 'none' })).toBe('custom')
  expect(channelBehavior({ respond: 'mention', threads: 'per-message', intake: { continue: 'mention' } })).toBe('custom')
  expect(channelBehavior(undefined)).toBe('custom')
})

test('presets replace inherited intake from wildcard and project policies', () => {
  const file = path.join(directory, 'inherited.json')
  fs.writeFileSync(file, JSON.stringify({
    projects: { shared: { intake: { start: 'command', join: 'never' } } },
    channels: {
      '*': { intake: { continue: 'mention' } },
      work: { project: 'shared', ...applyChannelBehavior({}, 'mention') },
      listening: { project: 'shared', ...applyChannelBehavior({}, 'listen') },
    },
  }))
  setChannelsConfigPath(file)
  expect(resolveChannelPolicy('work')?.intake).toBeUndefined()
  expect(resolveChannelPolicy('listening')?.intake).toEqual({ start: 'mention', continue: 'mention', other: 'context' })
})

test('serialized behavior changes preserve non-behavior settings and bind new destinations', async () => {
  const file = path.join(directory, 'channels.json')
  const application = { channel: 'default', directory }
  const settings = { context: 'private', who: ['user:42'], model: 'a/b', agent: 'build', permissions: ['bash:deny'] }
  fs.writeFileSync(file, JSON.stringify({ application, channels: { default: { respond: 'always' }, work: { ...settings, respond: 'never', intake: { join: 'never' } } } }))
  setChannelsConfigPath(file)
  expect(await setApplicationChannelBinding({ channelId: 'work', bound: true, application, behavior: 'listen' })).toEqual({ changed: true })
  expect(resolveChannelPolicy('work')).toMatchObject({ ...settings, ...applyChannelBehavior({}, 'listen') })
  expect(await setApplicationChannelBinding({ channelId: 'work', bound: true, application, behavior: 'mention' })).toEqual({ changed: true })
  expect(resolveChannelPolicy('work')?.intake).toBeUndefined()
  expect(resolveChannelPolicy('work')).toMatchObject(settings)
  expect(await setApplicationChannelBinding({ channelId: 'new', bound: true, application, behavior: 'always' })).toEqual({ changed: true })
  expect(channelBehavior(resolveChannelPolicy('new'))).toBe('always')
  expect(await setApplicationChannelBinding({ channelId: 'work', bound: false, application, behavior: 'off' })).toEqual({ changed: true })
  expect(resolveChannelPolicy('work')).toMatchObject({ ...settings, respond: 'never' })
})

describe('Discord peer conversation intake', () => {
  const human = '200000000000001101'
  const peer = '200000000000001102'
  const unlinked = '200000000000001103'
  const outsideAudience = '200000000000001104'
  const channelId = '200000000000001110'
  const linked: Person = { allowed: true, personId: 'linked-peer', capabilities: new Set(['sessions']), permissions: [] }
  let discord: DigitalDiscord
  let client: Client
  let intake: (message: Message) => Promise<void>
  let runDirectory: string
  let pi: PiTestBackend | undefined
  const runtimeIds = new Set<string>()

  beforeEach(async () => {
    runDirectory = fs.mkdtempSync(path.join(directory, 'discord-'))
    setDataDir(runDirectory)
    const config = path.join(runDirectory, 'channels.json')
    fs.writeFileSync(config, JSON.stringify({ channels: {
      [channelId]: { directory: runDirectory, respond: 'always', threads: 'per-message', who: [`user:${human}`, 'person:linked-peer', `user:${unlinked}`] },
    } }))
    setChannelsConfigPath(config)
    await closeDb()
    await initDatabase()
    discord = new DigitalDiscord({
      dbUrl: `file:${path.join(runDirectory, 'discord.db')}`,
      guild: { name: 'Peers', ownerId: human },
      channels: [{ id: channelId, type: ChannelType.GuildText, name: 'project' }],
      users: [
        { id: human, username: 'human' },
        { id: peer, username: 'peer', bot: true },
        { id: unlinked, username: 'unlinked', bot: true },
        { id: outsideAudience, username: 'outside', bot: true },
      ],
    })
    await discord.start()
    await setChannelDirectory({ channelId, directory: runDirectory, channelType: 'text', guildId: discord.guildId })
    client = createDiscordJsClient({ restUrl: discord.restUrl })
    await startDiscordBot({ token: discord.botToken, appId: discord.botUserId, discordClient: client })
    addFilter('person', (_, { actor }) => {
      if (actor.id === peer || actor.id === human) return linked
      if (actor.id === outsideAudience) return { ...linked, personId: 'outside' }
      return null
    })

    // Await the actual registered intake listener, including when it drops a
    // message. The twin still delivers the real discord.js Message via gateway.
    intake = client.listeners(Events.MessageCreate)[0] as typeof intake
    client.off(Events.MessageCreate, intake)
    vi.spyOn(ThreadSessionRuntime.prototype, 'enqueueIncoming').mockImplementation(async function (this: ThreadSessionRuntime) {
      runtimeIds.add(this.threadId)
      await this.chat.sendMessage('test answer')
      return { queued: false }
    })
  }, 20_000)

  afterEach(async () => {
    for (const id of runtimeIds) disposeRuntime(id)
    runtimeIds.clear()
    vi.restoreAllMocks()
    if (pi) {
      disposeGlobalEventListener()
      await pi.dispose()
      pi = undefined
    }
    resetHooks()
    clearIdentityCache()
    await client?.destroy()
    await discord?.stop()
    await closeDb()
  })

  async function receive(actor: string, content: string, { replyTo, destination = channelId }: { replyTo?: string; destination?: string } = {}) {
    const received = new Promise<Message>((resolve) => {
      const listener = (message: Message) => {
        if (message.author.id !== actor || message.channelId !== destination || message.content !== content) return
        client.off(Events.MessageCreate, listener)
        resolve(message)
      }
      client.on(Events.MessageCreate, listener)
    })
    await discord.channel(destination).user(actor).sendMessage({
      content,
      messageReference: replyTo ? { message_id: replyTo, channel_id: destination } : undefined,
    })
    return received
  }

  test('a cold-cache linked peer gets a reply when it mentions Roadie', async () => {
    const message = await receive(peer, `<@${discord.botUserId}> hello`)
    await intake(message)
    expect(await discord.thread(message.id).getMessages()).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: 'test answer' }),
    ]))
  })

  test('unlinked and out-of-audience peers do not get a reply even when they mention Roadie', async () => {
    for (const actor of [unlinked, outsideAudience]) {
      await intake(await receive(actor, `<@${discord.botUserId}> hello`))
    }
    expect(await discord.channel(channelId).getThreads()).toHaveLength(0)
    expect((await discord.channel(channelId).getMessages()).every((message) => message.author.id !== discord.botUserId)).toBe(true)
  })

  test('a linked peer needs an explicit mention, even when replying to Roadie', async () => {
    // Warm identity so the test isolates the mention gate from cold-cache denial.
    await resolvePerson({ actor: { platform: 'discord', id: peer }, context: { channelId } })
    const channel = await client.channels.fetch(channelId) as TextChannel
    const botMessage = await channel.send('a message from Roadie')
    await intake(await receive(peer, 'untagged chatter'))
    await intake(await receive(peer, 'reply without a tag', { replyTo: botMessage.id }))
    expect(await discord.channel(channelId).getThreads()).toHaveLength(0)
    expect((await discord.channel(channelId).getMessages()).filter((message) => message.author.id === discord.botUserId).map(({ id }) => id)).toEqual([botMessage.id])
  })

  async function startPeerTurns(other?: 'context' | 'ignore', inline = false) {
    vi.mocked(ThreadSessionRuntime.prototype.enqueueIncoming).mockRestore()
    const config = path.join(runDirectory, 'peer-turns.json')
    fs.writeFileSync(config, JSON.stringify({ channels: {
      [channelId]: {
        ...resolveChannelPolicy(channelId),
        ...(inline && { threads: 'none', respond: 'mention' }),
        ...(other && { intake: { other } }),
      },
    } }))
    setChannelsConfigPath(config)
    const busy = Promise.withResolvers<void>()
    pi = await startPiTestBackend({
      root: runDirectory, dataDir: runDirectory,
      matchers: ['hold this turn', 'peer last part', 'peer queued first', 'peer queued second'].map((text) => ({
        id: text,
        when: { latestUserTextIncludes: text },
        then: {
          parts: [
            { type: 'text-start', id: 'answer' },
            { type: 'text-delta', id: 'answer', delta: 'peer test answer' },
            { type: 'text-end', id: 'answer' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ],
          ...(text === 'hold this turn' && { pause: { beforePart: 0, until: busy.promise } }),
        },
      })),
    })
    const starter = await receive(human, `<@${discord.botUserId}> hold this turn`)
    const destination = inline ? channelId : starter.id
    runtimeIds.add(destination)
    await intake(starter)
    const requests = () => pi!.modelServer.log.filter(({ messages }) =>
      !JSON.stringify(messages[0]).includes('Generate a concise descriptive chat title'))
    await vi.waitFor(() => expect(requests().map(({ matcher }) => matcher)).toEqual(['hold this turn']), { timeout: 10_000 })
    const sendPeer = async (text: string) => intake(await receive(peer, text, { destination }))
    const finish = () => busy.resolve()
    const chat = inline ? discord.channel(destination) : discord.thread(destination)
    const answers = async () => (await chat.getMessages()).filter(({ content }) => content === 'peer test answer')
    return { sendPeer, requests, finish, answers }
  }

  test.each([
    { other: undefined, inline: false },
    { other: 'context', inline: false },
    { other: 'ignore', inline: false },
    { other: undefined, inline: true },
  ] as const)('handles a split peer reply (other: $other, inline: $inline)', async ({ other, inline }) => {
    const { sendPeer, requests, finish, answers } = await startPeerTurns(other, inline)
    if (other !== 'context') {
      finish()
      await vi.waitFor(async () => expect(await answers()).toHaveLength(1), { timeout: 10_000 })
    }
    await sendPeer('peer untagged first part')
    expect(requests()).toHaveLength(1)
    await sendPeer(`peer last part\n<@${discord.botUserId}>`)
    finish()
    await vi.waitFor(() => expect(requests().map(({ matcher }) => matcher)).toEqual(['hold this turn', 'peer last part']), { timeout: 10_000 })
    await vi.waitFor(async () => expect(await answers()).toHaveLength(2), { timeout: 10_000 })
    const prompt = JSON.stringify(requests()[1]?.messages)
    if (other === 'ignore') expect(prompt).not.toContain('peer untagged first part')
    else expect(prompt).toMatch(/peer untagged first part.*peer last part/)
  }, 30_000)

  test('tagged messages queued by one peer arrive in a single following turn', async () => {
    const { sendPeer, requests, finish, answers } = await startPeerTurns()
    await sendPeer(`peer queued first\n<@${discord.botUserId}>`)
    await sendPeer(`peer queued second\n<@${discord.botUserId}>`)
    expect(requests()).toHaveLength(1)
    finish()
    await vi.waitFor(async () => expect(await answers()).toHaveLength(2), { timeout: 10_000 })
    expect(requests().map(({ matcher }) => matcher)).toEqual(['hold this turn', 'peer queued first'])
    expect(JSON.stringify(requests()[1]?.messages)).toMatch(/peer queued first.*peer queued second/)
  }, 30_000)

  test.each(['already exists', 'creation race'])('joins the shared starter thread without turnOrder: %s', async (scenario) => {
    const message = await receive(human, `<@${discord.botUserId}> please talk to <@${peer}>`)
    async function createPeerThread() {
      const thread = await (message.channel as TextChannel).threads.create({ name: 'peer thread', startMessage: message })
      // The twin's REST calls act as this bot. Leave to model a peer-owned
      // thread that this bot has not yet joined.
      await discord.prisma.threadMember.deleteMany({ where: { channelId: thread.id, userId: discord.botUserId } })
    }
    if (scenario === 'already exists') {
      await createPeerThread()
    } else {
      const startThread = message.startThread.bind(message)
      vi.spyOn(message, 'startThread').mockImplementationOnce(async (options) => {
        await createPeerThread()
        const lost = startThread(options)
        await expect(lost).rejects.toMatchObject({ code: RESTJSONErrorCodes.ThreadAlreadyCreatedForMessage })
        return lost
      })
    }
    await intake(message)
    expect((await discord.channel(channelId).getThreads()).map(({ id }) => id)).toEqual([message.id])
    expect(await discord.prisma.threadMember.findFirst({ where: { channelId: message.id, userId: discord.botUserId } })).not.toBeNull()
    expect(await discord.thread(message.id).getMessages()).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: 'test answer' }),
    ]))
    expect((await discord.channel(channelId).getMessages()).every((entry) => entry.author.id !== discord.botUserId)).toBe(true)

    await intake(await receive(peer, `<@${discord.botUserId}> follow-up`, { destination: message.id }))
    expect((await discord.thread(message.id).getMessages()).filter((entry) => entry.content === 'test answer')).toHaveLength(2)
  })
})
