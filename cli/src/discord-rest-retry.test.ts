import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { ChannelType, Events, InteractionResponseType, REST, Routes, SnowflakeUtil, type Client } from 'discord.js'
import { DigitalDiscord } from 'discord-digital-twin/src'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { setAgentBackendProvider } from './agent-backend/registry.js'
import type { AgentBackend } from './agent-backend/types.js'
import { discordRestRetryOptions, installDiscordMessageNonces } from './chat-platform/discord/rest-retry.js'
import { setChannelsConfigPath } from './channel-policy.js'
import { setDataDir } from './config.js'
import { closeDatabase, getThreadSession, setChannelDirectory, setThreadSession } from './database.js'
import { createDiscordClient } from './discord-bot.js'
import { createDiscordRest, getDiscordRestApiUrl } from './discord-urls.js'
import { registerInteractionHandler } from './interaction-handler.js'
import { disposeRuntime } from './session-handler/runtime-registry.js'
import { store } from './store.js'

vi.mock('node:timers/promises', async (importOriginal) => {
  const timers = await importOriginal<typeof import('node:timers/promises')>()
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) }
})

const channelId = '200000000000000619'
const sourceId = '200000000000000620'
const userId = '200000000000000621'
const savedBaseUrl = store.getState().discordBaseUrl
let directory: string
let discord: DigitalDiscord
let client: Client | undefined
let fault: NonNullable<ConstructorParameters<typeof DigitalDiscord>[0]>['messageCreateFault']
let requestFault: NonNullable<ConstructorParameters<typeof DigitalDiscord>[0]>['requestFault']

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'roadie-discord-retry-'))
  setDataDir(directory)
  setChannelsConfigPath(null)
  discord = new DigitalDiscord({
    dbUrl: `file:${join(directory, 'twin.db')}`,
    guild: { ownerId: userId },
    channels: [
      { id: channelId, name: 'project', type: ChannelType.GuildText },
      { id: sourceId, name: 'source', type: ChannelType.PublicThread, parentId: channelId },
    ],
    users: [{ id: userId, username: 'tester' }],
    messageCreateFault: (id) => fault?.(id),
    requestFault: (method, path) => requestFault?.(method, path),
  })
  await discord.start()
  store.setState({ discordBaseUrl: new URL(discord.restUrl).origin })
})

afterAll(async () => {
  await client?.destroy()
  await discord.stop()
  await closeDatabase()
  store.setState({ discordBaseUrl: savedBaseUrl })
  setChannelsConfigPath(undefined)
  rmSync(directory, { recursive: true, force: true })
})

function shortOutage(matches: (id: string) => boolean) {
  const attempts: number[] = []
  fault = (id) => {
    if (!matches(id)) return
    attempts.push(Date.now())
    // Exhaust the old initial attempt plus its three immediate retries.
    if (attempts.length <= 4) return 'unavailable'
  }
  return attempts
}

test('backs off through an 8s outage and creates exactly one message', async () => {
  // Advance only the retry waits; REST, the twin and its database stay real.
  let elapsed = 0
  const attempts: number[] = []
  const waits = vi.mocked(sleep).mockImplementation(async (delay = 0) => { elapsed += delay })
  fault = (id) => {
    if (id !== channelId) return
    attempts.push(elapsed)
    if (elapsed < 8_000) return 'unavailable'
  }
  try {
    await createDiscordRest(discord.botToken).post(Routes.channelMessages(channelId), {
      body: { content: 'survived the outage' },
    })
    expect(attempts.length).toBeGreaterThan(4)
    expect(attempts.every((time, index) => index === 0 || time > attempts[index - 1]!)).toBe(true)
    expect(elapsed).toBeLessThan(15_000)
    expect(await discord.channel(channelId).getMessages()).toMatchObject([{ content: 'survived the outage' }])
  } finally {
    waits.mockReset()
    fault = undefined
  }
})

test('an accepted multipart message followed by a 503 is not duplicated', async () => {
  let attempts = 0
  fault = (id) => {
    if (id === channelId && ++attempts === 1) return 'accepted-but-unavailable'
  }
  const result = await createDiscordRest(discord.botToken).post(Routes.channelMessages(channelId), {
    body: { content: 'accepted before the 503', nonce: 'caller-nonce', attachments: [{ id: '0', filename: 'test.txt' }] },
    files: [{ name: 'test.txt', data: Buffer.from('test') }],
  })
  expect(attempts).toBe(2)
  const messages = (await discord.channel(channelId).getMessages()).filter((message) => message.content === 'accepted before the 503')
  expect(messages).toMatchObject([{ nonce: 'caller-nonce', attachments: [{ filename: 'test.txt' }] }])
  expect(result).toMatchObject({ id: messages[0]!.id })
})

test('a hanging message request times out and retries with a fresh deadline', async () => {
  const route = Routes.channelMessages(channelId)
  const content = 'survived a request timeout'
  const rest = new REST({ api: getDiscordRestApiUrl(), ...discordRestRetryOptions(250) }).setToken(discord.botToken)
  installDiscordMessageNonces(rest)
  let attempts = 0
  requestFault = (method, path) => {
    if (method === 'POST' && path === `/api/v10${route}` && ++attempts === 1) return 'hang'
  }
  try {
    await rest.post(route, { body: { content } })
    expect(attempts).toBe(2)
    expect((await discord.channel(channelId).getMessages()).filter((message) => message.content === content)).toHaveLength(1)
  } finally {
    requestFault = undefined
  }
})

test('/fork completes with one notice when Discord briefly fails message creates', async () => {
  await setChannelDirectory({ channelId, directory, channelType: 'text' })
  await setThreadSession(sourceId, 'source-session')
  const forkSession = vi.fn(async () => ({ id: 'forked-session', title: 'Fork' }))
  // Stub only the agent: the slash command, session binding, and Discord REST
  // and gateway traffic all run as they do in the bot.
  const backend = {
    catalog: { config: async () => ({}), providers: async () => ({ providers: [], defaults: {}, connected: [] }) },
    sessions: { fork: forkSession, messages: async () => [], prompt: async () => {}, delete: async () => {} },
  } as unknown as AgentBackend
  const restore = setAgentBackendProvider({
    id: 'test', owns: () => true, getBackend: () => backend, initializeForDirectory: async () => () => backend,
    subscribeEvents: () => null, onStarted: () => {},
  })
  let forkId: string | undefined
  try {
    client = await createDiscordClient()
    const ready = new Promise<void>((resolve) => client!.once(Events.ClientReady, () => resolve()))
    await client.login(discord.botToken)
    await ready
    registerInteractionHandler({ discordClient: client, appId: discord.botUserId })

    const attempts = shortOutage((id) => id !== sourceId && id !== channelId)
    const source = discord.thread(sourceId)
    const interaction = await source.user(userId).runSlashCommand({ name: 'fork' })
    await source.waitForInteractionAck({ interactionId: interaction.id, timeout: 2_500 })
    const reply = await source.waitForMessage({
      timeout: 5_000,
      predicate: (message) => /^(Session forked!|Failed to fork session:)/.test(message.content),
    })
    const forks = (await discord.channel(channelId).getThreads()).filter((thread) => thread.id !== sourceId)
    forkId = forks[0]?.id
    expect(reply.content).toBe(`Session forked! Continue in <#${forkId}>`)
    expect(forks).toHaveLength(1)
    expect(forkSession).toHaveBeenCalledOnce()
    expect(attempts).toHaveLength(5)
    expect(await getThreadSession(forkId!)).toBe('forked-session')
    expect(await discord.thread(forkId!).getMessages()).toMatchObject([
      { content: `Forked from <#${sourceId}>. Continue the conversation here.` },
    ])
  } finally {
    if (forkId) disposeRuntime(forkId)
    restore()
  }
})

test('message edits, thread creates and skewed interaction callbacks survive a single 503', async () => {
  fault = undefined
  const rest = createDiscordRest(discord.botToken)
  const { id: messageId } = await discord.simulateUserMessage({ channelId, userId, content: 'edit fixture' })
  const interactionId = SnowflakeUtil.generate({ timestamp: Date.now() - 4_000 }).toString()
  const interactionToken = 'skewed-interaction'
  await discord.prisma.interactionResponse.create({
    data: { interactionId, interactionToken, applicationId: discord.botUserId, channelId, type: 0, messageId },
  })
  const cases = [
    { method: 'PATCH', route: Routes.channelMessage(channelId, messageId), body: { content: 'edited' }, waits: 1 },
    { method: 'PATCH', route: Routes.channel(sourceId), body: { name: 'renamed' }, waits: 1 },
    { method: 'PATCH', route: Routes.webhookMessage(discord.botUserId, interactionToken), body: { content: 'reply edited' }, waits: 1 },
    { method: 'POST', route: Routes.threads(channelId), body: { name: 'retried', type: ChannelType.PublicThread }, waits: 0 },
    { method: 'POST', route: Routes.interactionCallback(interactionId, interactionToken), body: { type: InteractionResponseType.DeferredChannelMessageWithSource }, waits: 0 },
  ] as const
  const sleepMock = vi.mocked(sleep)
  try {
    for (const { method, route, body, waits } of cases) {
      let attempts = 0
      requestFault = (requestMethod, path) => {
        if (requestMethod === method && decodeURIComponent(path) === `/api/v10${route}` && ++attempts === 1) {
          return 'unavailable'
        }
      }
      sleepMock.mockClear()
      const request = method === 'PATCH' ? rest.patch.bind(rest) : rest.post.bind(rest)
      await request(route, { body })
      expect(attempts, `${method} ${route}`).toBe(2)
      expect(sleepMock, `${method} ${route}`).toHaveBeenCalledTimes(waits)
    }
  } finally {
    requestFault = undefined
  }
})
