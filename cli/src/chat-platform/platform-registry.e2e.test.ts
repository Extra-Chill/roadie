// Chat platform registry e2e (#297): a plugin-registered platform and Discord
// run in one process through the registry, against the real Pi backend driven
// by the scripted model server. Sessions, intake, and the database are shared;
// each platform keeps its own namespaced thread ids.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { ChannelType, REST, type Client } from 'discord.js'
import { DigitalDiscord } from 'discord-digital-twin/src'
import { setDataDir } from '../config.js'
import { setChannelsConfigPath } from '../channel-policy.js'
import {
  closeDatabase,
  createScheduledTask,
  getScheduledTask,
  getSessionSleep,
  getSessionTurnAttribution,
  setChannelVerbosity,
  getThreadSession,
  setBotToken,
  setChannelDirectory,
  setThreadSession,
  updateScheduledTask,
  upsertSessionSleep,
} from '../database.js'
import { stopHranaServer } from '../hrana-server.js'
import { chooseLockPort, initTestGitRepo } from '../test-utils.js'
import { disposeGlobalEventListener } from '../session-handler/global-event-listener.js'
import { disposeRuntime, getOrCreateRuntime, getRuntime } from '../session-handler/runtime-registry.js'
import { findPi } from '../agent-backend/pi/find-pi.js'
import { startPiTestBackend, type PiTestBackend } from '../pi-test-backend.js'
import { addAction, addFilter } from '../hooks.js'
import { loadPlugins } from '../plugins.js'
import { store } from '../store.js'
import { createDiscordJsClient } from '../queue-advanced-e2e-setup.js'
import { startDiscordBot } from '../discord-bot.js'
import { createTestChatPlatform, TestChatThread } from './test-chat-platform.js'
import { registerChatPlatform, resetChatPlatforms, type ChatPlatformDefinition } from './registry.js'
import { runChatPlatforms } from './run-platforms.js'
import { createDiscordRuntimeResolver } from './discord.js'
import { getAgentBackendProvider } from '../agent-backend/registry.js'
import { sendViaRunningBot } from '../remote-send.js'
import { Writable } from 'node:stream'
import type { ChatTurnStep, ChatWait } from './types.js'
import { wakeDueSessionSleeps } from '../task-runner.js'
import type { FakeMatcher } from '../agent-backend/pi/fake-model-server.js'

const answerMatcher = (id: string, marker: string, answer: string, defaultPartDelayMs?: number): FakeMatcher => ({
  id,
  priority: 100,
  when: { latestUserTextIncludes: marker, rawPromptIncludes: 'PLATFORM_SHARED_CONTEXT' },
  then: {
    defaultPartDelayMs,
    parts: [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id },
      { type: 'text-delta', id, delta: answer },
      { type: 'text-end', id },
      { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
    ],
  },
})

describe.skipIf(!findPi())('chat platform registry', () => {
  const hostChannelId = 'HOSTCH1'
  const discordChannelId = '300000000000000401'
  const aliceId = '300000000000000402'
  const platform = createTestChatPlatform({ id: 'host-chat', spaceId: 'HOSTSPACE' })
  const recoveredThread = new TestChatThread({
    platform: 'host-chat', spaceId: 'HOSTSPACE', channelId: hostChannelId,
    threadId: `host-chat:HOSTSPACE:${hostChannelId}:surviving`,
  })
  const onRecoveryComplete = vi.fn()
  const discordThreadLookups: string[] = []
  const missingThreadId = 'host-chat:HOSTSPACE:missing'
  let root: string
  let project: string
  let pi: PiTestBackend | undefined
  let discord: DigitalDiscord
  let client: Client
  let discordThreadId = ''
  let stopPlatforms: (() => Promise<void>) | undefined
  let hranaUrl = ''
  let removeContext: (() => boolean) | undefined
  let previousAllowAllUsers: boolean

  beforeAll(async () => {
    previousAllowAllUsers = store.getState().allowAllUsers
    store.setState({ allowAllUsers: true })
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-platform-registry-'))
    project = path.join(root, 'project')
    fs.mkdirSync(project)
    initTestGitRepo(project)
    process.env.ROADIE_LOCK_PORT = String(chooseLockPort({ key: `platform-registry-e2e:${root}` }))
    setDataDir(path.join(root, 'data'))
    const config = path.join(root, 'channels.json')
    fs.writeFileSync(
      config,
      JSON.stringify({
        projects: { shared: { directory: project } },
        channels: {
          [hostChannelId]: { project: 'shared', who: 'everyone', respond: 'always' },
          [discordChannelId]: { project: 'shared', who: 'everyone', respond: 'always' },
        },
      }),
    )
    setChannelsConfigPath(config)
    removeContext = addFilter('context_sections', (sections) => [
      ...sections,
      { id: 'shared-brain', content: 'PLATFORM_SHARED_CONTEXT' },
    ])
    pi = await startPiTestBackend({
      root,
      dataDir: path.join(root, 'data'),
      matchers: [
        answerMatcher('host-answer', 'HOST_PLATFORM', 'host platform answer'),
        answerMatcher('host-abort', 'HOST_ABORT', 'should not finish', 10_000),
        answerMatcher('discord-answer', 'DISCORD_DUAL', 'discord dual answer'),
        answerMatcher('host-wake', 'Woke after sleeping until', 'host wake answer'),
        {
          ...answerMatcher('host-private-wake', 'Woke after sleeping until', 'private wake resumed'),
          priority: 150,
          when: { latestUserTextIncludes: 'Woke after sleeping until', rawPromptIncludes: 'Private notes for this wake:\\nPRIVATE_WAKE_CONTEXT' },
        },
        {
          ...answerMatcher('host-wait-followup', 'HOST_WAIT_FOLLOWUP', 'wait still pending'),
          priority: 150,
          when: { latestUserTextIncludes: 'HOST_WAIT_FOLLOWUP', rawPromptIncludes: 'A wake is still pending for' },
        },
        answerMatcher('host-send', 'HOST_SEND_NOW', 'host send answer'),
        answerMatcher('host-schedule', 'HOST_SEND_LATER', 'host scheduled answer'),
        {
          id: 'host-buttons', priority: 130,
          when: { lastMessageRole: 'user', latestUserTextIncludes: 'HOST_BUTTONS' },
          then: { parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'tool-call', toolCallId: 'host-buttons-1', toolName: 'roadie_action_buttons', input: JSON.stringify({ message: 'Ship it?', buttons: [{ label: 'Ship' }] }) },
            { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ] },
        },
        {
          id: 'host-upload', priority: 130,
          when: { lastMessageRole: 'user', latestUserTextIncludes: 'HOST_UPLOAD' },
          then: { parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'tool-call', toolCallId: 'host-upload-1', toolName: 'roadie_file_upload', input: JSON.stringify({ prompt: 'Send the logo' }) },
            { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ] },
        },
        {
          id: 'host-sleep', priority: 130,
          when: { lastMessageRole: 'user', latestUserTextIncludes: 'HOST_SLEEP' },
          then: { parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'tool-call', toolCallId: 'host-sleep-1', toolName: 'roadie_sleep', input: JSON.stringify({ duration: '1s', reason: 'host continuation' }) },
            { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ] },
        },
        {
          id: 'host-native-wait', priority: 130,
          when: { lastMessageRole: 'user', latestUserTextIncludes: 'HOST_NATIVE_WAIT' },
          then: { parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'tool-call', toolCallId: 'native-wait', toolName: 'roadie_sleep', input: JSON.stringify({ duration: '2h', reason: 'check status', notes: 'PRIVATE_WAKE_CONTEXT' }) },
            { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ] },
        },
        {
          id: 'host-sleep-stop', priority: 138,
          when: { lastMessageRole: 'tool', rawPromptIncludes: 'Sleeping until', promptTextIncludes: 'End the turn immediately.' },
          then: { parts: [
            { type: 'stream-start', warnings: [] },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ] },
        },
      ],
    })

    // The host platform arrives through the plugin API, exactly as a
    // host-supplied platform would: register(roadie) → registerChatPlatform.
    const pluginPath = path.join(root, 'host-chat-plugin.mjs')
    fs.writeFileSync(
      pluginPath,
      'export function register(roadie) { roadie.registerChatPlatform(globalThis.__roadieHostChatDefinition) }\n',
    )
    const surviving = 'surviving-session'
    const missing = 'missing-session'
    await setThreadSession(recoveredThread.id, surviving)
    await setThreadSession(missingThreadId, missing)
    // Only the backend is faked at the restart boundary: it reports a surviving
    // session and replays the rest of its turn as soon as Roadie subscribes.
    Object.assign(getAgentBackendProvider(), {
      recover: async () => ({
        surviving: new Set([missing, surviving]), resident: new Set(), interrupted: new Set(), owners: new Map(),
      }),
    })
    const subscribe = pi.pi.subscribeEvents.bind(pi.pi)
    vi.spyOn(pi.pi, 'subscribeEvents').mockImplementationOnce(async ({ signal }) => {
      const events = await subscribe({ signal })
      const now = Date.now()
      return (async function* () {
        yield { raw: null, events: [
          { type: 'message' as const, message: { id: 'user', sessionId: surviving, role: 'user' as const, createdAt: now - 2 } },
          { type: 'message' as const, message: {
            id: 'assistant', sessionId: surviving, role: 'assistant' as const, parentId: 'user',
            createdAt: now - 1, completedAt: now, finish: 'stop', parts: [
              { kind: 'text' as const, id: 'reply', sessionId: surviving, messageId: 'assistant', text: 'surviving platform reply' },
            ],
          } },
        ] }
        if (!(events instanceof Error)) yield* events
      })()
    })

    const definition: ChatPlatformDefinition = {
      ...platform.definition,
      async start(context) {
        const handle = await platform.definition.start(context)
        if (handle instanceof Error) return handle
        platform.threads.set(recoveredThread.id, recoveredThread)
        return {
          ...handle,
          async resolveRuntime(threadId) {
            if (threadId === missingThreadId) throw new Error('Missing host conversation')
            if (threadId !== recoveredThread.id) return undefined
            return getOrCreateRuntime({
              threadId, chat: recoveredThread, projectDirectory: project, sdkDirectory: project,
              channelId: hostChannelId, sessionId: await getThreadSession(threadId),
            })
          },
          onRecoveryComplete,
        }
      },
    }
    ;(globalThis as Record<string, unknown>).__roadieHostChatDefinition = definition
    const loaded = await loadPlugins([pluginPath])
    if (loaded instanceof Error) throw loaded

    // Discord goes through the same registry, backed by the digital twin
    // (the full `roadie` onboarding flow is not part of this suite).
    const registered = registerChatPlatform({
      id: 'discord',
      start: async ({ sessionRecovery }) => {
        discord = new DigitalDiscord({
          guild: { name: 'Registry', ownerId: aliceId },
          channels: [{ id: discordChannelId, name: 'shared', type: ChannelType.GuildText }],
          users: [{ id: aliceId, username: 'alice' }],
          dbUrl: `file:${path.join(root, 'discord.db')}`,
        })
        await discord.start()
        await setBotToken(discord.botUserId, discord.botToken)
        await setChannelDirectory({
          channelId: discordChannelId,
          directory: project,
          channelType: 'text',
          guildId: discord.guildId,
        })
        client = createDiscordJsClient({ restUrl: discord.restUrl })
        const fetchChannel = client.channels.fetch.bind(client.channels)
        vi.spyOn(client.channels, 'fetch').mockImplementation((id, options) => {
          discordThreadLookups.push(id)
          return fetchChannel(id, options)
        })
        await startDiscordBot({
          sessionRecovery,
          token: discord.botToken,
          appId: discord.botUserId,
          discordClient: client,
          sharedTaskRunner: true,
        })
        return {
          resolveRuntime: createDiscordRuntimeResolver(client, discord.botUserId),
          stop: async () => {
            if (discordThreadId) disposeRuntime(discordThreadId)
            await client?.destroy()
            await discord?.stop()
          },
        }
      },
    })
    if (registered instanceof Error) throw registered

    // A platform that fails to start must not take the others down (#304);
    // /health reports it under failedPlatforms instead.
    const broken = registerChatPlatform({
      id: 'broken-chat',
      start: async () => new Error('broken-chat refused'),
    })
    if (broken instanceof Error) throw broken

    const started = await runChatPlatforms({
      platformIds: ['discord', 'host-chat', 'broken-chat'],
      options: {},
    })
    if (started instanceof Error) throw started
    hranaUrl = started.url
    process.env.ROADIE_DB_URL = started.url
    stopPlatforms = started.stop
  }, 60_000)

  afterAll(async () => {
    await stopPlatforms?.()
    disposeGlobalEventListener()
    await pi?.dispose()
    await closeDatabase()
    await stopHranaServer()
    resetChatPlatforms()
    removeContext?.()
    setChannelsConfigPath(null)
    store.setState({ allowAllUsers: previousAllowAllUsers })
    delete process.env.ROADIE_DB_URL
    delete (globalThis as Record<string, unknown>).__roadieHostChatDefinition
  }, 20_000)

  test('a surviving plugin session delivers its remaining reply when the Discord bot restarts', async () => {
    await recoveredThread.waitForMessage({
      timeout: 5_000,
      predicate: (message) => message.kind === 'part' && message.text.includes('surviving platform reply'),
    })
    expect(onRecoveryComplete).toHaveBeenCalledExactlyOnceWith({ reattached: [recoveredThread.id], resumed: [] })
    expect(getRuntime(missingThreadId)).toBeUndefined()
    expect(discordThreadLookups.filter((id) => id.startsWith('host-chat:'))).toEqual([])
  })

  test('a plugin platform receives a message, runs a session and gets parts back', async () => {
    const delivered = await platform.deliverMessage({
      channelId: hostChannelId,
      threadKey: 'root-1',
      text: 'HOST_PLATFORM hello',
      userId: 'UHOST1',
      username: 'Host person',
    })
    if (delivered instanceof Error) throw delivered
    expect(delivered.threadId).toBe('host-chat:HOSTSPACE:HOSTCH1:root-1')
    await delivered.thread.waitForMessage({
      predicate: (message) => message.kind === 'part' && message.text.includes('host platform answer'),
    })
    const sessionId = await getThreadSession(delivered.threadId)
    expect(sessionId).toBeTruthy()
    // Identity is shared and platform-tagged: the actor carries the plugin
    // platform's id, not a vendor name baked into the core.
    const attribution = await getSessionTurnAttribution(sessionId!)
    expect(attribution?.actor?.platform).toBe('host-chat')
    expect(attribution?.actor?.id).toBe('UHOST1')

    // A follow-up in the same conversation continues the same session.
    const followUp = await platform.deliverMessage({
      channelId: hostChannelId,
      threadKey: 'root-1',
      text: 'HOST_PLATFORM again',
      userId: 'UHOST1',
    })
    if (followUp instanceof Error) throw followUp
    await followUp.thread.waitForMessage({
      predicate: (message) =>
        message.kind === 'part' &&
        message.text.includes('host platform answer') &&
        followUp.thread.messages.filter((entry) => entry.text.includes('host platform answer'))
          .length >= 2,
    })
    expect(await getThreadSession(delivered.threadId)).toBe(sessionId)
  }, 30_000)

  test('button and file requests reach a plugin platform', async () => {
    const ask = async (text: string) => {
      const sent = await platform.deliverMessage({ channelId: hostChannelId, threadKey: 'root-1', text, userId: 'UHOST1' })
      if (sent instanceof Error) throw sent
    }
    const { interactions } = getRuntime(`host-chat:HOSTSPACE:${hostChannelId}:root-1`)!.chat
    const actions = vi.spyOn(interactions, 'actions')
    const upload = vi.spyOn(interactions, 'upload')
    await ask('HOST_BUTTONS')
    await vi.waitFor(() => expect(actions).toHaveBeenCalledWith(
      expect.objectContaining({ buttons: [expect.objectContaining({ label: 'Ship' })] }),
    ), 15_000)
    await ask('HOST_UPLOAD')
    await vi.waitFor(() => expect(upload).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'Send the logo' }),
    ), 15_000)
  }, 45_000)

  test('a plugin observes both Roadie and backend aborts with idle lineage', async () => {
    const aborted = vi.fn()
    const idle = vi.fn()
    const failed = vi.fn()
    const remove = [addAction('session_aborted', aborted), addAction('session_idle', idle), addAction('session_error', failed)]
    try {
      for (const source of ['roadie', 'backend']) {
        const started = await platform.deliverMessage({ channelId: hostChannelId, threadKey: `abort-${source}`, text: 'HOST_PLATFORM', userId: 'UHOST1' })
        if (started instanceof Error) throw started
        await started.thread.waitForMessage({ predicate: (message) => message.text === 'host platform answer' })
        const sessionId = (await getThreadSession(started.threadId))!
        await expect.poll(() => started.runtime.isBusy()).toBe(false)
        const requests = pi!.modelServer.requests
        const parentSessionId = 'host-parent'
        await started.runtime.enqueueIncoming({ prompt: 'HOST_ABORT', userId: 'UHOST1', username: 'Host person', parentSessionId })
        await expect.poll(() => pi!.modelServer.requests).toBeGreaterThan(requests)
        if (source === 'roadie') await started.runtime.abortActiveRun('test')
        else {
          const getClient = await pi!.pi.initializeForDirectory()
          if (getClient instanceof Error) throw getClient
          expect(await getClient().sessions.abort({ sessionId, directory: project })).not.toBeInstanceOf(Error)
        }
        const payload = { sessionId, threadId: started.threadId, parentSessionId }
        await expect.poll(() => idle.mock.calls).toContainEqual([payload])
        expect(aborted.mock.calls.filter(([event]) => event.sessionId === sessionId)).toEqual([[payload]])
        expect(failed.mock.calls.filter(([event]) => event.sessionId === sessionId)).toEqual([])
      }
    } finally {
      for (const unsubscribe of remove) unsubscribe()
    }
  }, 30_000)

  test('a transcript thread can decline status footers without losing the reply', async () => {
    const threadKey = 'transcript'
    const thread = new TestChatThread({
      platform: 'host-chat', spaceId: 'HOSTSPACE', channelId: hostChannelId,
      threadId: `host-chat:HOSTSPACE:${hostChannelId}:${threadKey}`, footers: false,
    })
    platform.threads.set(thread.id, thread)
    const idle = vi.fn()
    const remove = addAction('session_idle', idle)
    try {
      const delivered = await platform.deliverMessage({ channelId: hostChannelId, threadKey, text: 'HOST_PLATFORM', userId: 'UHOST1' })
      if (delivered instanceof Error) throw delivered
      await expect.poll(() => idle.mock.calls.some(([event]) => event.threadId === thread.id)).toBe(true)
      expect(thread.messages.map(({ text }) => text)).toEqual(['host platform answer'])
    } finally {
      remove()
    }
  })

  test('discord runs in the same process through the registry', async () => {
    await discord.channel(discordChannelId).user(aliceId).sendMessage({ content: 'DISCORD_DUAL hello' })
    const thread = await discord.channel(discordChannelId).waitForThread({
      timeout: 15_000,
      predicate: (candidate) => Boolean(candidate.name?.includes('DISCORD_DUAL')),
    })
    discordThreadId = thread.id
    await discord.thread(thread.id).waitForMessage({
      timeout: 15_000,
      predicate: (message) => message.content.includes('discord dual answer'),
    })
    await discord.thread(thread.id).waitForMessage({
      predicate: (message) => /^-# \*.+ ⋅ .+\*$/.test(message.content),
    })
    await discord.thread(thread.id).waitForMessage({
      predicate: (message) => message.content.startsWith('-# *using '),
    })
    const discordSession = await getThreadSession(thread.id)
    expect(discordSession).toBeTruthy()
    // Both platforms share one database but never one thread namespace.
    expect(await getThreadSession('host-chat:HOSTSPACE:HOSTCH1:root-1')).not.toBe(discordSession)
  }, 30_000)

  test('native waits survive a message and wake without leaking notes into the transcript or steps', async () => {
    const threadKey = 'native-wait'
    const setWait = vi.fn<(wait: ChatWait | null) => Promise<void>>(async () => {})
    const updateTurnStep = vi.fn<(step: ChatTurnStep) => Promise<void>>(async () => {})
    const thread = new TestChatThread({
      platform: 'host-chat', spaceId: 'HOSTSPACE', channelId: hostChannelId,
      threadId: `host-chat:HOSTSPACE:${hostChannelId}:${threadKey}`, footers: false,
    })
    Object.assign(thread, { setWait, updateTurnStep })
    platform.threads.set(thread.id, thread)
    const send = async (text: string) => {
      const delivered = await platform.deliverMessage({ channelId: hostChannelId, threadKey, text, userId: 'UHOST1' })
      if (delivered instanceof Error) throw delivered
      return delivered.runtime
    }
    await setChannelDirectory({ channelId: hostChannelId, directory: project, channelType: 'text', guildId: 'HOSTSPACE' })
    await setChannelVerbosity(hostChannelId, 'text_only')
    const runtime = await send('HOST_NATIVE_WAIT')
    await expect.poll(() => setWait.mock.calls.length).toBe(1)
    await expect.poll(() => runtime.isBusy()).toBe(false)
    const wait = setWait.mock.calls[0]![0] as ChatWait
    expect(wait).toEqual({ wakeAt: expect.any(Date), reason: 'check status', wakeNow: expect.any(Function), cancel: expect.any(Function) })
    expect(thread.messages).toEqual([])
    expect(updateTurnStep).toHaveBeenCalledWith(expect.objectContaining({
      tool: 'roadie_sleep', label: expect.any(String), input: { duration: '2h', reason: 'check status' },
      result: expect.stringContaining('Sleeping until'), state: 'completed',
    }))
    await send('HOST_WAIT_FOLLOWUP')
    await thread.waitForMessage({ predicate: ({ text }) => text === 'wait still pending' })
    expect(setWait).toHaveBeenCalledTimes(1)
    const sessionId = (await getThreadSession(thread.id))!
    expect((await getSessionSleep({ sessionId }))?.status).toBe('planned')
    await wakeDueSessionSleeps({ now: wait.wakeAt })
    await thread.waitForMessage({ predicate: ({ text }) => text === 'private wake resumed' })
    expect(setWait.mock.calls.map(([value]) => value)).toEqual([wait, null])
    expect(JSON.stringify([thread.messages, setWait.mock.calls, updateTurnStep.mock.calls])).not.toContain('PRIVATE_WAKE_CONTEXT')
    expect(thread.messages.some(({ text }) => text.includes('Woke after sleeping until'))).toBe(false)
    expect((await getSessionSleep({ sessionId }))?.status).toBe('consumed')

    await send('HOST_NATIVE_WAIT')
    await expect.poll(() => setWait.mock.calls.length).toBe(3)
    const replacement = setWait.mock.calls[2]![0]!
    await wait.cancel()
    await wait.wakeNow()
    expect((await getSessionSleep({ sessionId }))?.status).toBe('planned')
    await replacement.cancel()
    expect(setWait).toHaveBeenLastCalledWith(null)
    expect((await getSessionSleep({ sessionId }))?.status).toBe('cancelled')
  }, 30_000)

  test('wakes, CLI sends and scheduled prompts stay in their platform conversation', async () => {
    const discordGet = vi.spyOn(REST.prototype, 'get')
    const discordPost = vi.spyOn(REST.prototype, 'post')
    const discordPatch = vi.spyOn(REST.prototype, 'patch')
    const token = 'host-chat-service-test'
    vi.stubEnv('ROADIE_SERVICE_TOKEN', token)
    const send = (...args: string[]) => promisify(execFile)(process.execPath, [
      '--import', 'tsx', fileURLToPath(new URL('../cli.ts', import.meta.url)), 'send', ...args,
    ], { env: { ...process.env, ROADIE_SERVICE_TOKEN: token }, timeout: 45_000 })
    try {
      const delivered = await platform.deliverMessage({ channelId: hostChannelId, threadKey: 'automation', text: 'HOST_SLEEP', userId: 'UHOST1' })
      if (delivered instanceof Error) throw delivered
      const { thread, threadId } = delivered
      const waitFor = (text: string, kind: 'part' | 'notice' = 'part') => thread.waitForMessage({
        predicate: (message) => message.kind === kind && message.text.includes(text),
        timeout: 30_000,
      })
      await waitFor('Sleeping until')
      const sessionId = (await getThreadSession(threadId))!
      await waitFor('Woke after sleeping until', 'notice')
      await waitFor('host wake answer')
      expect((await getSessionSleep({ sessionId }))?.status).toBe('consumed')

      await send('--thread', threadId, '--prompt', 'HOST_SEND_NOW')
      await waitFor('HOST_SEND_NOW', 'notice')
      await waitFor('host send answer')
      const scheduled = await send('--thread', threadId, '--prompt', 'HOST_SEND_LATER', '--send-at', new Date(Date.now() + 3_600_000).toISOString())
      const { taskId: scheduledId } = JSON.parse(scheduled.stdout) as { taskId: number }
      const task = await getScheduledTask(scheduledId)
      expect(task).toMatchObject({ status: 'planned', thread_id: threadId })
      // Make it due without putting a wall-clock deadline on CLI startup.
      await updateScheduledTask({
        taskId: scheduledId, payloadJson: task!.payload_json, promptPreview: 'HOST_SEND_LATER', nextRunAt: new Date(),
      })
      await waitFor('HOST_SEND_LATER', 'notice')
      await waitFor('host scheduled answer')
      expect(await getThreadSession(threadId)).toBe(sessionId)

      const backend = await getAgentBackendProvider().initializeForDirectory(project)
      if (backend instanceof Error) throw backend
      expect(await backend().sessions.setTitle!({ directory: project, sessionId, title: 'Native {conversation}' })).toBeUndefined()
      await expect.poll(() => thread.name).toBe('Native {conversation}')
      const missingThread = 'broken-chat:HOSTSPACE:missing'
      let errorOutput = ''
      const stderr = new Writable({ write(chunk, _encoding, callback) { errorOutput += String(chunk); callback() } })
      expect(await sendViaRunningBot({
        port: Number(new URL(hranaUrl).port), token, stderr,
        options: { thread: missingThread, prompt: 'must not reach Discord' },
      })).toBe(1)
      expect(errorOutput).toContain('Chat platform "broken-chat" has no active task delivery')
      const missingSession = 'missing-delivery-session'
      const due = new Date(Date.now() - 1000)
      await setThreadSession(missingThread, missingSession)
      await upsertSessionSleep({ sessionId: missingSession, wakeAt: due })
      const taskId = await createScheduledTask({
        scheduleKind: 'cron', cronExpr: '* * * * *', nextRunAt: due,
        threadId: missingThread, promptPreview: 'missing delivery',
        payloadJson: JSON.stringify({ kind: 'thread', threadId: missingThread, prompt: 'missing delivery' }),
      })
      await expect.poll(() => getSessionSleep({ sessionId: missingSession }), { timeout: 10_000 })
        .toMatchObject({ status: 'failed', attempts: 1 })
      expect(await getScheduledTask(taskId)).toMatchObject({
        status: 'failed', last_error: 'Chat platform "broken-chat" has no active task delivery',
      })
      expect([...discordGet.mock.calls, ...discordPost.mock.calls, ...discordPatch.mock.calls]
        .filter(([route]) => /host-chat:|broken-chat:/.test(route))).toEqual([])
    } finally {
      discordGet.mockRestore()
      discordPost.mockRestore()
      discordPatch.mockRestore()
      vi.unstubAllEnvs()
    }
  }, 160_000)

  test('/health reports every ready platform and each failed start', async () => {
    const response = await fetch(new URL('/health', hranaUrl))
    const health = (await response.json()) as {
      chatPlatforms: string[]
      chatReady: boolean
      failedPlatforms: { id: string; error: string }[]
    }
    expect(health.chatReady).toBe(true)
    expect([...health.chatPlatforms].sort()).toEqual(['discord', 'host-chat'])
    expect(health.failedPlatforms).toEqual([{ id: 'broken-chat', error: 'broken-chat refused' }])
  }, 10_000)
})
