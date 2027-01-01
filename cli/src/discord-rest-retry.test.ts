import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChannelType, Events, Routes, type Client } from 'discord.js'
import { DigitalDiscord } from 'discord-digital-twin/src'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { setAgentBackendProvider } from './agent-backend/registry.js'
import type { AgentBackend } from './agent-backend/types.js'
import { setChannelsConfigPath } from './channel-policy.js'
import { setDataDir } from './config.js'
import { closeDatabase, getThreadSession, setChannelDirectory, setThreadSession } from './database.js'
import { createDiscordClient } from './discord-bot.js'
import { createDiscordRest } from './discord-urls.js'
import { registerInteractionHandler } from './interaction-handler.js'
import { disposeRuntime } from './session-handler/runtime-registry.js'
import { store } from './store.js'

const channelId = '200000000000000619'
const sourceId = '200000000000000620'
const userId = '200000000000000621'
const savedBaseUrl = store.getState().discordBaseUrl
let directory: string
let discord: DigitalDiscord
let client: Client | undefined
let fault: NonNullable<ConstructorParameters<typeof DigitalDiscord>[0]>['messageCreateFault']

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

test('backs off past four 503s and creates exactly one message', async () => {
  const attempts = shortOutage((id) => id === channelId)
  await createDiscordRest(discord.botToken).post(Routes.channelMessages(channelId), {
    body: { content: 'survived the outage' },
  })
  expect(attempts).toHaveLength(5)
  expect(attempts[4]! - attempts[0]!).toBeGreaterThan(500)
  expect(await discord.channel(channelId).getMessages()).toMatchObject([{ content: 'survived the outage' }])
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
