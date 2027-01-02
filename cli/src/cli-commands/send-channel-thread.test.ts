import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChannelType, MessageFlags, Routes } from 'discord.js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { setChannelsConfigPath } from '../channel-policy.js'
import cli from './send.js'

const { get, post, channelDirectory, schedule, wait, logError } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  channelDirectory: vi.fn(),
  schedule: vi.fn(),
  wait: vi.fn(),
  logError: vi.fn(),
}))

vi.mock('../discord-urls.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../discord-urls.js')>(),
  createDiscordRest: () => ({ get, post }),
}))
vi.mock('../discord-bot.js', () => ({ initDatabase: vi.fn(), getChannelDirectory: channelDirectory }))
vi.mock('../database.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../database.js')>(),
  createScheduledTask: schedule,
  getThreadSession: vi.fn(),
  insertPromptCard: vi.fn(),
  updatePromptCard: vi.fn(),
}))
vi.mock('../wait-session.js', () => ({
  waitAndOutputSession: wait,
  waitForSessionId: async () => undefined,
}))
vi.mock('../remote-send.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../remote-send.js')>(),
  shouldSendRemotely: () => false,
}))
vi.mock('../agent-remote.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent-remote.js')>(),
  resolveAgentCredentials: () => new Error('Not in an agent shell'),
}))
vi.mock('../logger.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../logger.js')>(),
  createLogger: () => ({ log: vi.fn(), error: logError }),
}))
vi.mock('@clack/prompts', async (importOriginal) => ({
  ...await importOriginal<typeof import('@clack/prompts')>(),
  note: vi.fn(),
}))

const parentId = '100'
const threadId = '101'
const messageId = '102'
const prompt = 'Hello, Discord!'
let configDir: string | undefined

function configureApplication(channelId = parentId) {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-send-channel-thread-'))
  const config = path.join(configDir, 'channels.json')
  fs.writeFileSync(config, JSON.stringify({
    application: { channel: channelId, directory: configDir },
    channels: { [channelId]: {} },
  }))
  setChannelsConfigPath(config)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('ROADIE_BOT_TOKEN', 'fake-token')
  vi.stubEnv('ROADIE_PLATFORM', 'discord')
  setChannelsConfigPath(null)
  channelDirectory.mockReset()
  get.mockImplementation(async (route: string) => {
    if (route === Routes.channel(threadId)) {
      return { id: threadId, type: ChannelType.PublicThread, name: 'existing-thread', guild_id: '99', parent_id: parentId }
    }
    if (route === Routes.channel(parentId)) {
      return { id: parentId, type: ChannelType.GuildText, name: 'general', guild_id: '99' }
    }
    throw new Error(`Unexpected GET ${route}`)
  })
  post.mockImplementation(async (route: string) => {
    if (route === Routes.channelMessages(threadId) || route === Routes.channelMessages(parentId)) return { id: messageId }
    if (route === Routes.threads(parentId, messageId)) return { id: '103', name: 'new-thread' }
    throw new Error(`Unexpected POST ${route}`)
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  setChannelsConfigPath(undefined)
  if (configDir) fs.rmSync(configDir, { recursive: true, force: true })
  configDir = undefined
})

async function send(channelId: string, ...flags: string[]) {
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
  vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  await cli.parse(['node', 'roadie', 'send', '--channel', channelId, '--prompt', prompt, ...flags])
  expect(exit).toHaveBeenCalledTimes(1)
  return exit.mock.calls[0]![0]
}

function expectSingleThreadPost() {
  expect(post.mock.calls.map(([route]) => route)).toEqual([Routes.channelMessages(threadId)])
}

test.each([{ flags: [] }, { flags: ['--wait'] }])('prompts the existing thread with flags $flags', async ({ flags }) => {
  // Only the parent channel is bound; the thread ID need not be configured.
  configureApplication()
  expect(await send(threadId, ...flags)).toBe(0)
  expectSingleThreadPost()
  expect(post.mock.calls[0]![1].body.flags).toBe(MessageFlags.IsComponentsV2)
  if (flags.includes('--wait')) {
    expect(wait).toHaveBeenCalledExactlyOnceWith({ threadId, waitStartedAtMs: expect.any(Number) })
  } else {
    expect(wait).not.toHaveBeenCalled()
  }
})

test.each(['none', 'stored channel directory', 'application directory'])('notifies the thread with %s', async (mapping) => {
  if (mapping === 'stored channel directory') channelDirectory.mockResolvedValue({ directory: '/project' })
  if (mapping === 'application directory') configureApplication()
  expect(await send(threadId, '--notify-only')).toBe(0)
  expectSingleThreadPost()
  expect(post.mock.calls[0]![1].body).toMatchObject({ content: prompt })
  expect(post.mock.calls[0]![1].body.embeds).toBeUndefined()
  expect(post.mock.calls[0]![1].body.components).toBeUndefined()
})

test.each([
  { flag: '--name', args: ['new thread'] },
  { flag: '--name', args: [] },
  { flag: '--cwd', args: ['/project'] },
])('rejects $flag before delivery or scheduling', async ({ flag, args }) => {
  configureApplication()
  expect(await send(threadId, flag, ...args, '--send-at', '0 12 * * *')).toBe(64)
  expect(logError.mock.lastCall?.join(' ')).toContain(`Cannot use ${flag}`)
  expect(post).not.toHaveBeenCalled()
  expect(schedule).not.toHaveBeenCalled()
})

test('schedules a thread prompt against the parent project without posting', async () => {
  configureApplication()
  schedule.mockResolvedValue(1)
  expect(await send(threadId, '--send-at', '0 12 * * *')).toBe(0)
  expect(post).not.toHaveBeenCalled()
  expect(schedule).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    channelId: parentId, threadId, projectDirectory: configDir,
  }))
  expect(JSON.parse(schedule.mock.calls[0]![0].payloadJson)).toMatchObject({ kind: 'thread', threadId, prompt })
})

test('does not schedule a thread notification as a prompt', async () => {
  configureApplication()
  expect(await send(threadId, '--notify-only', '--send-at', '0 12 * * *')).toBe(64)
  expect(logError.mock.lastCall?.join(' ')).toContain('Cannot use --notify-only with --send-at')
  expect(post).not.toHaveBeenCalled()
  expect(schedule).not.toHaveBeenCalled()
})

test.each([{ flags: [] }, { flags: ['--notify-only'] }])('checks the parent channel policy with flags $flags', async ({ flags }) => {
  configureApplication(threadId)
  expect(await send(threadId, ...flags)).toBe(64)
  expect(logError.mock.lastCall?.join(' ')).toContain(`Channel ${parentId} is not explicitly configured`)
  expect(post).not.toHaveBeenCalled()
})

test('still checks policy for ordinary channels before posting', async () => {
  configureApplication(threadId)
  expect(await send(parentId)).toBe(64)
  expect(logError.mock.lastCall?.join(' ')).toContain(`Channel ${parentId} is not explicitly configured`)
  expect(post).not.toHaveBeenCalled()
})

test('posts a starter and creates a thread for an ordinary channel', async () => {
  const exit = await send(parentId)
  expect(exit, logError.mock.lastCall?.join(' ')).toBe(0)
  expect(post.mock.calls.map(([route]) => route)).toEqual([
    Routes.channelMessages(parentId),
    Routes.threads(parentId, messageId),
  ])
})
