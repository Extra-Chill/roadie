import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chooseAvailableLockPort } from '../test-utils.js'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { ChannelType } from 'discord.js'
import { DigitalDiscord } from 'discord-digital-twin/src'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { findPi } from './pi/find-pi.js'
import { fakeModelsJson, startFakeModelServer, type FakeMatcher, type FakePart } from './pi/fake-model-server.js'
import { agentRequest, agentSockets, type AgentStatusSnapshot } from './agent-wire.js'
import { testCliCommand } from '../test-cli.js'

const bin = findPi()
const installed = process.env.ROADIE_PACKED_INSTALL
const botId = '200000000000001062'
const botToken = `${Buffer.from(botId).toString('base64url')}.test.token`
const channel = '200000000000001060'
const user = '200000000000001061'
const finish = (finishReason: 'stop' | 'tool-calls'): FakePart => ({ type: 'finish', finishReason, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })
function reply(text: string, until?: Promise<void>): FakeMatcher['then'] {
  return { parts: [{ type: 'text-start', id: 'answer' }, { type: 'text-delta', id: 'answer', delta: text }, { type: 'text-end', id: 'answer' }, finish('stop')], ...(until && { pause: { beforePart: 2, until } }) }
}
function tool(name: string, args: unknown): FakeMatcher['then'] {
  return { parts: [{ type: 'tool-call', toolCallId: `${name}_restart`, toolName: name, input: JSON.stringify(args) }, finish('tool-calls')] }
}
async function until<T>(check: () => T | Promise<T>, timeout = 18_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + timeout; Date.now() < end; await delay(80)) {
    const result = await check()
    if (result) return result
  }
  throw new Error('Timed out waiting for restart fixture')
}

describe.skipIf(!bin)('agent service survives a real Discord bot restart', () => {
  let root: string
  let model: Awaited<ReturnType<typeof startFakeModelServer>>
  let discord: DigitalDiscord
  let bot: ChildProcess | undefined
  let log: string
  let lockPort: number
  let releaseAnswer: () => void
  let releaseChild: () => void
  async function startBot(protocol = 1) {
    log = ''
    const env = { ...process.env, ROADIE_DATA_DIR: root, ROADIE_PI_BIN: bin, ROADIE_PI_MODEL: 'fake/fake-1', PI_CODING_AGENT_DIR: root, PI_OFFLINE: '1',
      ROADIE_TEST_LOGS: '1', TEST_PROTOCOL: String(protocol), TEST_REST: discord.restUrl, TEST_APP: discord.botUserId, TEST_TOKEN: discord.botToken, TEST_PROJECT: root, TEST_CHANNEL: channel }
    const fixture = testCliCommand('agent-backend/agent-bot-fixture.js')
    const child = bot = installed
      ? spawn(path.join(installed, 'node_modules/.bin/roadie'), ['--no-auto-upgrade', '--data-dir', root, '--channels-config', path.join(root, 'channels.json')], {
        cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, HOME: root, ROADIE_VITEST: undefined, ROADIE_NO_DEFAULT_CHANNEL: '1', ROADIE_LOCK_PORT: String(lockPort), ROADIE_BOT_TOKEN: botToken, ROADIE_CREDENTIAL_POOLS: '0', ROADIE_PLUGINS: path.join(root, 'plugin.mjs') },
      })
      : spawn(fixture.command, fixture.args, { cwd: fileURLToPath(new URL('../../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env })
    child.stdout!.on('data', chunk => { log += String(chunk) })
    child.stderr!.on('data', chunk => { log += String(chunk) })
    const readyFile = path.join(root, 'ready')
    fs.rmSync(readyFile, { force: true })
    let ready = false
    child.on('message', (message: { ready?: boolean }) => {
      ready ||= !!message.ready
    })
    await until(() => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Bot exited (${child.exitCode ?? child.signalCode})`)
      return installed ? fs.existsSync(readyFile) : ready
    }, 90_000).catch(error => { throw new Error(`Bot did not become ready (protocol ${protocol}):\n${log}`, { cause: error }) })
  }
  async function stopBot() {
    const child = bot
    bot = undefined
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill('SIGTERM')
    const watchdog = setTimeout(() => child.kill('SIGKILL'), 10_000)
    try { await exited } finally { clearTimeout(watchdog) }
  }
  async function live() {
    const states = await Promise.all(agentSockets(root).map(socket => agentRequest<AgentStatusSnapshot>(socket, { op: 'status' }, AbortSignal.timeout(1_000)).then(state => ({ socket, state })).catch(() => undefined)))
    return states.filter(state => state !== undefined)
  }
  async function send(text: string) {
    await discord.channel(channel).user(user).sendMessage({ content: text })
    return discord.channel(channel).waitForThread({ timeout: 8_000, predicate: thread => !!thread.name?.includes(text) })
  }
  async function posted(thread: { id: string }, text: string) {
    const get = () => discord.thread(thread.id).text()
    await until(async () => (await get()).includes(text)).catch(error => {
      throw new Error(`${log}\n${JSON.stringify(model.log.map(({ matcher, messages, tools }) => ({ matcher, tools: tools.map(tool => (tool as { function?: { name?: string } }).function?.name), last: messages.at(-1) })), null, 2)}`, { cause: error })
    })
    expect((await get()).split(text)).toHaveLength(2)
  }
  beforeEach(async () => {
    // AF_UNIX has a 104-byte path limit on macOS and 108 on Linux.
    root = fs.mkdtempSync('/tmp/roadie-agents-')
    const answerPaused = new Promise<void>(resolve => { releaseAnswer = resolve })
    const childPaused = new Promise<void>(resolve => { releaseChild = resolve })
    model = await startFakeModelServer({ matchers: [
      { id: 'roadie-tool', priority: 4, when: { latestUserTextEquals: 'ROADIE_TOOL', lastMessageRole: 'user' }, then: tool('roadie_thread_lookup', { query: 'test' }) },
      { id: 'roadie-tool-return', priority: 5, when: { latestUserTextEquals: 'ROADIE_TOOL', lastMessageRole: 'tool', rawPromptIncludes: `<#${channel}>` }, then: reply('roadie-tool-answered') },
      { id: 'packed-tool', priority: 4, when: { latestUserTextEquals: 'PACKED_TOOL', lastMessageRole: 'user' }, then: tool('packed_probe', {}) },
      { id: 'packed-tool-return', priority: 5, when: { latestUserTextEquals: 'PACKED_TOOL', lastMessageRole: 'tool', rawPromptIncludes: 'packed-tool-result' }, then: reply('packed-tool-answered') },
      { id: 'command', priority: 4, when: { latestUserTextEquals: 'HOLD_COMMAND', lastMessageRole: 'user' }, then: tool('bash', { command: 'touch command-started; while [ ! -f release-command ]; do sleep 0.1; done; printf command-result' }) },
      { id: 'command-return', priority: 5, when: { latestUserTextEquals: 'HOLD_COMMAND', lastMessageRole: 'tool', rawPromptIncludes: 'command-result' }, then: reply('command-survived') },
      { id: 'steered', priority: 5, when: { latestUserTextEquals: 'ALSO_THIS' }, then: reply('steer-answered') },
      { id: 'delegate', priority: 4, when: { latestUserTextEquals: 'HOLD_TASK', lastMessageRole: 'user' }, then: tool('task', { description: 'delegated work', subagent_type: 'general', prompt: 'HOLD_CHILD' }) },
      { id: 'child', priority: 5, when: { latestUserTextEquals: 'HOLD_CHILD' }, then: reply('child-result', childPaused) },
      { id: 'delegate-return', priority: 5, when: { latestUserTextEquals: 'HOLD_TASK', lastMessageRole: 'tool', rawPromptIncludes: 'child-result' }, then: reply('delegation-survived') },
      { id: 'answer', priority: 4, when: { latestUserTextEquals: 'HOLD_ANSWER' }, then: reply('answer-survived', answerPaused) },
      { id: 'new', priority: 4, when: { latestUserTextEquals: 'NEW_ANSWER' }, then: reply('new-generation-answered') },
      { id: 'continue', priority: 6, when: { latestUserTextIncludes: 'Roadie restarted while you were working' }, then: reply('continuation-seen') },
    ] })
    fs.writeFileSync(path.join(root, 'models.json'), fakeModelsJson(model.baseUrl))
    discord = new DigitalDiscord({ ...(installed && { botUser: { id: botId }, botToken }), guild: { name: 'Restart', ownerId: user }, channels: [{ id: channel, name: 'test', type: ChannelType.GuildText }], users: [{ id: user, username: 'tester' }], dbUrl: `file:${path.join(root, 'twin.db')}` })
    await discord.start()
    if (installed) {
      lockPort = await chooseAvailableLockPort({ key: root })
      const dist = pathToFileURL(path.join(installed, 'node_modules/@extrachill/roadie/dist/')).href
      fs.writeFileSync(path.join(root, 'channels.json'), JSON.stringify({ channels: {
        [channel]: { directory: root, respond: 'always', threads: 'per-message', who: 'everyone' },
      } }))
      // This plugin is outside both Roadie and the repository. Use the actual
      // installed store and hooks, not copies from a separate compilation.
      fs.writeFileSync(path.join(root, 'plugin.mjs'), `
import fs from 'node:fs'
import { store } from '${dist}store.js'
import { addAction } from '${dist}hooks.js'
export function register(roadie) {
  store.setState({ discordBaseUrl: process.env.TEST_REST })
  addAction('ready', () => fs.writeFileSync('ready', ''))
  roadie.addFilter('agent_tools', tools => [...tools, {
    name: 'packed_probe', description: 'Verify the installed plugin tool',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => 'packed-tool-result',
  }])
}
`)
    }
    await startBot()
  }, 100_000)
  afterEach(async () => {
    await stopBot()
    await Promise.all((await live()).map(({ socket }) => agentRequest(socket, { op: 'stop' }).catch(() => {})))
    await until(async () => !(await live()).length)
    await discord?.stop()
    await model?.close()
    fs.rmSync(root, { recursive: true, force: true })
  }, 30_000)

  test('command, subagent and streamed answer all finish and each reply posts once', async () => {
    if (installed) {
      await posted(await send('PACKED_TOOL'), 'packed-tool-answered')
      await posted(await send('ROADIE_TOOL'), 'roadie-tool-answered')
    }
    const command = await send('HOLD_COMMAND')
    const [task, answer] = await Promise.all([send('HOLD_TASK'), send('HOLD_ANSWER')])
    await until(() => fs.existsSync(path.join(root, 'command-started')) && model.log.some(item => item.matcher === 'child') && model.log.some(item => item.matcher === 'answer'))
    const [old] = await live()
    expect(old!.state.busy).toHaveLength(3)
    expect(fs.statSync(old!.socket).mode & 0o777).toBe(0o600)
    await stopBot()
    expect((await live())[0]?.state.busy).toEqual(old!.state.busy)
    fs.writeFileSync(path.join(root, 'release-command'), '')
    releaseChild()
    releaseAnswer()
    await until(async () => (await live())[0]?.state.busy.length === 0)
    await startBot()
    expect((await live())[0]?.state.pid).toBe(old!.state.pid)
    await Promise.all([posted(command, 'command-survived'), posted(task, 'delegation-survived'), posted(answer, 'answer-survived')])
    expect(model.log.filter(item => item.tools.length && ['command', 'delegate', 'child', 'answer'].includes(item.matcher)).map(item => item.matcher).sort()).toEqual(['answer', 'child', 'command', 'delegate'])
    await until(async () => (await live())[0]?.state.turns.length === 0)
    for (const [thread, text] of [[command, 'command-survived'], [task, 'delegation-survived'], [answer, 'answer-survived']] as const) {
      const messages = await discord.thread(thread.id).text()
      expect(messages.split(text)).toHaveLength(2)
      expect(messages).not.toContain('Roadie restarted')
    }
    expect(model.log.some(item => item.matcher === 'continue')).toBe(false)
  }, 140_000)

  // The installed CLI does not expose a protocol override. Keep the
  // synthetic generation/upgrade scenarios on the source fixture.
  test.skipIf(!!installed)('an incompatible generation drains while new turns use the new process', async () => {
    const command = await send('HOLD_COMMAND')
    await until(() => fs.existsSync(path.join(root, 'command-started')))
    const [old] = await live()
    await stopBot()
    await startBot(2)
    expect((await live()).map(({ state }) => [state.protocol, state.draining]).sort()).toEqual([[1, true], [2, false]])
    await posted(await send('NEW_ANSWER'), 'new-generation-answered')
    fs.writeFileSync(path.join(root, 'release-command'), '')
    await posted(command, 'command-survived')
    await until(async () => !(await live()).some(({ state }) => state.pid === old!.state.pid))
    expect(model.log.some(item => item.matcher === 'continue')).toBe(false)
  }, 140_000)

  test.skipIf(!!installed)('a turn that outlives an upgrade still takes messages, while new threads use the new process', async () => {
    const command = await send('HOLD_COMMAND')
    await until(() => fs.existsSync(path.join(root, 'command-started')))
    const [old] = await live()
    await stopBot()
    await agentRequest(old!.socket, { op: 'drain' }) // as for a worker of an older release
    await startBot()
    await posted(await send('NEW_ANSWER'), 'new-generation-answered')
    await discord.thread(command.id).user(user).sendMessage({ content: 'ALSO_THIS' })
    await until(() => log.split('promptAsync accepted').length > 2)
    fs.writeFileSync(path.join(root, 'release-command'), '')
    await posted(command, 'steer-answered')
    await until(async () => !(await live()).some(({ state }) => state.pid === old!.state.pid))
    expect(await live()).toHaveLength(1)
    expect(fs.readFileSync(path.join(root, 'roadie.log'), 'utf8')).toContain('Agent process')
  }, 140_000)

  test('a dead agent process still gets the continuation prompt', async () => {
    const answer = await send('HOLD_ANSWER')
    await until(() => model.log.some(item => item.matcher === 'answer' && item.tools.length > 0))
    const [old] = await live()
    await stopBot()
    process.kill(old!.state.pid, 'SIGKILL')
    await until(async () => !(await live()).length)
    // The guard must kill Pi even though the agent process could not run cleanup.
    await until(() => model.log.some(item => item.matcher === 'answer' && item.tools.length > 0 && item.aborted))
    await startBot()
    await posted(answer, 'continuation-seen')
    expect((await discord.thread(answer.id).text())).not.toContain('answer-survived')
  }, 140_000)
})
