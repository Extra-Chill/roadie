import fs from 'node:fs'
import http from 'node:http'
import { claimSocket, listenPrivateSocket } from '../local-socket.js'
import path from 'node:path'
import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { releaseChildExecArgv, runtimeEntry } from '../runtime-layout.js'
import { setTimeout as delay } from 'node:timers/promises'
import { getDataDir } from '../config.js'
import { getChannelsConfigPath } from '../channel-policy.js'
import { resolveSessionSandbox } from '../session-sandbox.js'
import { setPickerHiddenRotationNames } from './pi/pool.js'
import { store } from '../store.js'
import { getCurrentVersion } from '../upgrade.js'
import { resolveTurnAttribution } from '../turn-attribution-env.js'
import { resolveSessionPoolHeader } from '../credentials/session-pools.js'
import { agentToolSchemas, isAgentToolSandboxSafe, resolveAgentTools, runAgentTool } from '../agent-tools.js'
import { runRoadieTool } from '../roadie-tools.js'
import { getThreadIdBySessionId } from '../database.js'
import { AGENT_PROTOCOL, agentRequest, agentSockets, operations, type AgentContext, type AgentStatusSnapshot, type BotCall, type BotCalls, type EventBatch } from './agent-wire.js'
import { AgentRequestError, type AgentBackend, type AgentBackendProvider } from './types.js'

// A dead worker's socket refuses at once, so only a busy machine waits this long.
const RESPONSE_TIMEOUT_MS = 15_000
const status = (socket: string) => agentRequest<AgentStatusSnapshot>(socket, { op: 'status' }, AbortSignal.timeout(RESPONSE_TIMEOUT_MS))
const version = getCurrentVersion()
const entry = runtimeEntry('agent-backend/agent-process')
const generationName = () => `agent-${randomBytes(8).toString('hex')}.sock`

async function scan(dir: string) {
  return (await Promise.all(agentSockets(dir).map(async socket => {
    try { return { socket, state: await status(socket) } }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ECONNREFUSED' || code === 'ENOENT') return undefined
      throw new Error(`Cannot connect to Roadie agent socket ${socket}`, { cause: error })
    }
  }))).filter(item => item !== undefined)
}

export async function startAgentClient({ dir = getDataDir(), protocol = AGENT_PROTOCOL, launch = true, spawnEnv }: {
  dir?: string; protocol?: number; launch?: boolean; spawnEnv?: NodeJS.ProcessEnv
} = {}): Promise<RemoteAgentProvider> {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const provider = new RemoteAgentProvider(dir, protocol, launch, spawnEnv)
  if (launch) {
    fs.rmSync(path.join(dir, 'agents.stopped'), { force: true })
    await provider.connect()
  }
  return provider
}

export async function controlAgents(command: string) {
  const dir = getDataDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const supervisor = path.join(dir, 'agent-manager.sock')
  const live = await scan(dir)
  if (command === 'ready') {
    for (const deadline = Date.now() + 315_000; Date.now() < deadline;) {
      if ((await scan(dir)).some(({ state }) => state.protocol === AGENT_PROTOCOL && state.version === version && !state.draining)) return
      await delay(100)
    }
    throw new Error('Timed out waiting for Roadie agent service')
  }
  if (command === 'stop') {
    fs.writeFileSync(path.join(dir, 'agents.stopped'), '', { mode: 0o600 })
    await agentRequest(supervisor, { op: 'stop' }, AbortSignal.timeout(1_000)).catch(() => {})
    await Promise.all(live.map(({ socket }) => agentRequest(socket, { op: 'stop' }, AbortSignal.timeout(2_000)).catch(() => {})))
    for (let tries = 0; tries < 100 && (await scan(dir)).length; tries++) await delay(100)
    if ((await scan(dir)).length) throw new Error('Timed out waiting for Roadie agent processes to stop')
    return
  }
  if (command !== 'serve') throw new Error('Usage: roadie agents serve|ready|stop (set ROADIE_DATA_DIR to select the installation)')
  if (live.some(({ state }) => state.protocol === AGENT_PROTOCOL && state.version === version && !state.draining)) {
    throw new Error('Roadie agents are already running; stop them before starting a managed agent service')
  }
  // Keep a stable unit main process. It launches replacement workers inside
  // the agent cgroup, even when the requester is in the bot's cgroup.
  const claimed = await claimSocket(supervisor)
  if (claimed instanceof Error) throw claimed
  const env = { ...process.env, ROADIE_DATA_DIR: dir }
  const children = new Set<ReturnType<typeof fork>>()
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    manager.close()
    fs.rmSync(supervisor, { force: true })
    for (const child of children) child.kill('SIGTERM')
  }
  function launchWorker(input: { entry: string; generation: string; protocol: number; ephemeral: boolean }) {
    if (stopping || !path.isAbsolute(input.entry) || !/^agent-[\da-f]{16}\.sock$/.test(input.generation) || !Number.isSafeInteger(input.protocol)) throw new Error('Invalid managed agent launch')
    const child = fork(input.entry, [input.generation, String(input.protocol), ...(input.ephemeral ? ['ephemeral'] : [])], {
      detached: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env, execArgv: releaseChildExecArgv(),
    })
    children.add(child)
    child.once('error', () => console.error('Cannot launch Roadie agent worker'))
    child.once('close', code => {
      children.delete(child)
      if (!stopping && !children.size) {
        stop()
        process.exitCode = code || 1
      }
    })
    return new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', code => reject(new Error(`Roadie agent worker exited (${code})`)))
      child.once('message', (message: { ready?: boolean; error?: string }) => {
        if (message.ready) resolve()
        else {
          const error = new Error(message.error ?? 'Roadie agent worker did not start')
          console.error(`Cannot start Roadie agent worker: ${error.message}`)
          reject(error)
        }
      })
    }).finally(() => { if (child.connected) child.disconnect() })
  }
  const manager = http.createServer((req, res) => {
    void (async () => {
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 8192) throw new Error('Invalid agent manager request')
      }
      const { op, input } = JSON.parse(body)
      if (op === 'stop') {
        res.end('{}')
        stop()
      } else if (op === 'launch') {
        await launchWorker(input)
        res.end('{}')
      } else throw new Error('Unknown agent manager operation')
    })().catch(() => res.end(JSON.stringify({ error: 'Agent manager request failed' })))
  })
  await listenPrivateSocket(manager, supervisor)
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  fs.rmSync(path.join(dir, 'agents.stopped'), { force: true })
  await launchWorker({ entry, generation: generationName(), protocol: AGENT_PROTOCOL, ephemeral: live.length > 0 })
}

export class RemoteAgentProvider implements AgentBackendProvider {
  readonly id = 'pi'
  readonly enforcesSandbox = true
  private sources = new Map<string, AgentStatusSnapshot>()
  private active?: string
  private connecting?: Promise<void>
  private stopped = false
  private closing = false
  private drainingEvents?: Promise<void>
  private handled = new Map<string, number>()
  private replayed = new Set<string>()
  // Keep a completed callback's result until the worker confirms receipt.
  private calls = new Map<string, Promise<unknown>>()
  private answering = new Set<string>()
  private backend: AgentBackend

  constructor(private dir: string, private protocol = AGENT_PROTOCOL, private launch = false, private spawnEnv?: NodeJS.ProcessEnv) {
    const make = (group: keyof typeof operations) => Object.fromEntries(operations[group].map(method => [method, (input: unknown) => this.call(group, method, input)]))
    this.backend = { sessions: make('sessions'), catalog: make('catalog'), mcp: make('mcp') } as AgentBackend
  }

  private get sessionDir() { return this.spawnEnv?.ROADIE_PI_SESSION_DIR || process.env.ROADIE_PI_SESSION_DIR || path.join(this.dir, 'pi-sessions') }
  owns(id: string) {
    return [...this.sources.values()].some(state => state.sessions.includes(id)) ||
      (/^[\da-f-]{8,}$/i.test(id) && fs.existsSync(this.sessionDir) && fs.readdirSync(this.sessionDir).some(name => name.endsWith(`_${id}.jsonl`)))
  }

  getBackend() { return this.backend }
  async initializeForDirectory() { return () => this.backend }
  onStarted() {}
  async dispose() {
    this.closing = true
    await this.drainingEvents
    this.stopped = true
  }

  async connect() {
    if (this.stopped) throw new Error('Agent client is stopped')
    this.connecting ??= this.refresh().finally(() => { this.connecting = undefined })
    return this.connecting
  }

  private async refresh() {
    const live = await scan(this.dir)
    this.sources = new Map(live.map(({ socket, state }) => [socket, state]))
    const current = live.find(({ state }) => state.protocol === this.protocol && state.version === version && !state.draining)
    this.active = current?.socket
    if (!this.active) {
      if (!this.launch) return
      if (fs.existsSync(path.join(this.dir, 'agents.stopped'))) throw new Error('Roadie agents were stopped; restart the bot to start them again')
      this.active = await this.spawn(live.length > 0)
      this.sources.set(this.active, await status(this.active))
    }
    if (this.active && this.launch) setPickerHiddenRotationNames(this.sources.get(this.active)?.hidden ?? [])
    if (this.launch) for (const { socket, state } of live) {
      if (socket === this.active || state.draining) continue
      try {
        this.sources.set(socket, await agentRequest(socket, { op: 'drain' }, AbortSignal.timeout(RESPONSE_TIMEOUT_MS)))
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ECONNREFUSED' && code !== 'ENOENT' && code !== 'ECONNRESET') throw error
        this.sources.delete(socket)
      }
    }
  }

  private async spawn(ephemeral: boolean) {
    const name = generationName()
    const socket = path.join(this.dir, name)
    const manager = path.join(this.dir, 'agent-manager.sock')
    let managed = false
    try {
      await agentRequest(manager, { op: 'launch', input: { entry, generation: name, protocol: this.protocol, ephemeral } }, AbortSignal.timeout(315_000))
      managed = true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ECONNREFUSED' && code !== 'ENOENT') throw new Error(`Cannot start Roadie agent process through its service manager: ${error instanceof Error ? error.message : 'launch failed'}`)
    }
    const state = store.getState()
    const child = managed ? undefined : fork(entry, [name, String(this.protocol), ...(ephemeral ? ['ephemeral'] : [])], {
      detached: true,
      execArgv: releaseChildExecArgv(),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: {
        ...process.env,
        ROADIE_BOT_TOKEN: undefined,
        ROADIE_BOT_TOKEN_FILE: undefined,
        ROADIE_SLACK_BOT_TOKEN: undefined,
        ROADIE_SLACK_BOT_TOKEN_FILE: undefined,
        ROADIE_SLACK_SIGNING_SECRET: undefined,
        ROADIE_SLACK_SIGNING_SECRET_FILE: undefined,
        ROADIE_DB_URL: undefined,
        ROADIE_DB_AUTH_TOKEN: undefined,
        ROADIE_DB_AUTH_TOKEN_FILE: undefined,
        ROADIE_DATA_DIR: this.dir,
        ROADIE_CREDENTIAL_POOLS: state.credentialPoolsEnabled ? '1' : '0',
        ROADIE_CHANNELS_CONFIG: getChannelsConfigPath(),
        ROADIE_SHELL_ENV: JSON.stringify(state.shellEnvTemplates),
        ROADIE_ISOLATE_SHELLS: state.isolateShellsUser ?? undefined,
        ...this.spawnEnv,
      },
    })
    child?.unref()
    let failure: string | undefined
    child?.on('error', error => { failure = error.message })
    child?.on('message', ({ error }: { error?: string }) => { if (error) failure = error })
    child?.on('exit', code => { failure ??= `exited with status ${code}` })
    try {
      // Remote pool discovery can wait minutes; an exit or startup failure is
      // detected immediately rather than burning the discovery budget.
      for (const deadline = Date.now() + 315_000; Date.now() < deadline;) {
        const running = await status(socket).catch(() => undefined)
        if (running?.protocol === this.protocol && running.version === version && !running.draining) return socket
        if (failure) break
        await delay(100)
      }
      child?.kill()
      throw new Error(`Cannot start Roadie agent process: ${failure ?? 'timed out waiting for its socket'}`)
    } finally { if (child?.connected) child.disconnect() }
  }

  async snapshots() {
    await this.connect()
    return [...this.sources.values()]
  }

  async recover() {
    const live = await this.snapshots()
    const surviving = new Set(live.flatMap(state => [...state.turns, ...state.busy, ...state.pending]))
    const resident = new Set(live.flatMap(state => state.sessions))
    const interrupted = new Set<string>()
    for (const name of fs.readdirSync(this.dir)) {
      if (!/^agent-[\da-f]{16}\.sock\.turns$/.test(name) || live.some(state => name === `${state.generation}.turns`)) continue
      const file = path.join(this.dir, name)
      try {
        if (Date.now() - fs.statSync(file).mtimeMs < 15 * 60_000) {
          for (const id of JSON.parse(fs.readFileSync(file, 'utf8')) as string[]) if (!surviving.has(id)) interrupted.add(id)
        }
        fs.rmSync(file, { force: true })
      } catch {}
    }
    const owners = new Map(live.flatMap(state => Object.entries(state.owners)))
    return { surviving, resident, interrupted, owners }
  }

  private async call(group: string, method: string, input: any): Promise<unknown> {
    try {
      if (!this.active || !this.launch || this.sources.size > 1 || input?.sessionId || input?.requestId || method === 'status' || method === 'questions') await this.connect()
      const previous = [...this.sources].filter(([, state]) => state.draining)
      // An idle event can drain the bot's local queue before being acked.
      // Once Pi is idle, writes must go to the new generation, not its journal.
      const owner = previous.find(([, state]) => state.busy.includes(input?.sessionId) || state.requests.includes(input?.requestId) || (method === 'messages' && state.pending.includes(input?.sessionId)))
      const socket = owner?.[0] ?? this.active
      if (!socket) throw new Error('Roadie agent process is not running')
      const invoke = (target: string, context?: AgentContext) => agentRequest(target, { op: `${group}.${method}`, input, protocol: this.protocol, context })
      if (group === 'sessions' && ['status', 'questions', 'list'].includes(method) && previous.length) {
        const results = await Promise.all([...new Set([socket, ...previous.map(([s]) => s)])].map(s => invoke(s).catch(() => undefined)))
        if (method === 'status') return Object.assign({}, ...results.filter(Boolean))
        const entries = results.flatMap(result => Array.isArray(result) ? result : [])
        return [...new Map(entries.map(item => [item.id, item])).values()]
      }
      if (group === 'mcp' && method !== 'status') {
        await Promise.all(previous.map(([target]) => invoke(target).catch(() => undefined)))
      }
      if (group === 'sessions' && method === 'create') {
        const sandbox = await resolveSessionSandbox({ channelIds: input.channelIds ?? [], directory: input.directory })
        if (sandbox instanceof Error) throw sandbox
        return await invoke(socket, { sandbox: sandbox ?? null })
      }
      if (group === 'sessions' && input?.sessionId && ['prompt', 'command', 'summarize', 'generateTitle'].includes(method)) {
        const [attribution, pool] = await Promise.all([
          resolveTurnAttribution(input.sessionId).catch(() => undefined),
          resolveSessionPoolHeader({ sessionId: input.sessionId, env: {
            ROADIE_CREDENTIALS: store.getState().credentialsMode,
            ROADIE_THREAD_BILLING: store.getState().threadBilling,
          } }),
        ])
        if (pool instanceof Error) throw pool
        let sandbox: AgentContext['sandbox']
        if (method !== 'generateTitle') {
          const threadId = await getThreadIdBySessionId(input.sessionId)
          const channelIds = [threadId, ...(!threadId || threadId === attribution?.threadId ? [attribution?.channelId] : [])].filter((id): id is string => Boolean(id))
          const resolved = await resolveSessionSandbox({ channelIds, directory: input.directory })
          if (resolved instanceof Error) throw resolved
          sandbox = resolved ?? null
        }
        return await invoke(socket, { attribution, pool, sandbox })
      }
      return await invoke(socket)
    } catch (error) {
      return new AgentRequestError({ detail: error instanceof Error ? error.message : 'Agent operation failed' })
    }
  }

  async subscribeEvents({ signal }: { signal: AbortSignal }) {
    const self = this
    const polling = new AbortController()
    const callbacks = this.pollBotCalls(AbortSignal.any([signal, polling.signal])).catch(() => {})
    return (async function* () {
      let drained!: () => void
      self.drainingEvents = new Promise(resolve => { drained = resolve })
      try { while (!signal.aborted && !self.closing) {
        if (!self.active) await self.connect()
        let received = false
        for (const socket of self.sources.keys()) {
          let batch: EventBatch
          try {
            batch = await agentRequest(socket, { op: 'poll', input: { replay: !self.replayed.has(socket) } }, AbortSignal.any([signal, AbortSignal.timeout(RESPONSE_TIMEOUT_MS)]))
          } catch {
            if (signal.aborted || self.stopped) return
            self.sources.delete(socket)
            if (socket === self.active) self.active = undefined
            continue
          }
          let seq = self.handled.get(socket) ?? 0
          for (const item of batch.events) {
            if (self.closing) break
            received = true
            if (item.seq > seq) yield item.event
            if (signal.aborted || self.stopped) return
            seq = Math.max(seq, item.seq)
            self.handled.set(socket, seq)
          }
          if (!self.closing) self.replayed.add(socket)
          // An ack can lose its response (including when a drained worker exits).
          // The next poll retries the ack without dispatching these events again.
          if (batch.events.length) await agentRequest(socket, { op: 'ack', input: { seq } }, AbortSignal.any([signal, AbortSignal.timeout(RESPONSE_TIMEOUT_MS)])).catch(() => {})
        }
        if (!received && !self.closing) await delay(80, undefined, { signal })
      } } finally {
        polling.abort()
        await callbacks
        drained()
      }
    })()
  }

  private async pollBotCalls(signal: AbortSignal) {
    // The last event handler can drain a queued prompt that needs tool schemas.
    while (!signal.aborted && !this.stopped) {
      await Promise.all([...this.sources.keys()].map(async socket => {
        const calls = await agentRequest<BotCalls>(socket, { op: 'calls' }, AbortSignal.any([signal, AbortSignal.timeout(RESPONSE_TIMEOUT_MS)])).catch(() => undefined)
        if (!calls) return
        const pending = new Set(calls.map(({ id }) => `${socket}:${id}`))
        for (const key of this.calls.keys()) {
          if (key.startsWith(`${socket}:`) && !pending.has(key)) this.calls.delete(key)
        }
        for (const { id, call } of calls) this.answer(socket, id, call, signal)
      }))
      await delay(80, undefined, { signal })
    }
  }

  private answer(socket: string, id: number, call: BotCall, signal: AbortSignal) {
    const key = `${socket}:${id}`
    if (this.answering.has(key)) return
    this.answering.add(key)
    let result = this.calls.get(key)
    if (!result) {
      result = executeBotCall(call).catch(() => new Error('Bot tool failed'))
      this.calls.set(key, result)
    }
    void result.then(value => {
      if (signal.aborted || this.stopped) return
      return agentRequest(socket, { op: 'answer', input: { id, ...(value instanceof Error ? { error: value.message } : { value }) } }, AbortSignal.any([signal, AbortSignal.timeout(RESPONSE_TIMEOUT_MS)]))
    }).catch(() => {}).finally(() => this.answering.delete(key))
  }
}

async function executeBotCall(call: BotCall) {
  if (call.kind === 'schemas') {
    const turn = await resolveAgentTools(call.request)
    return agentToolSchemas(turn).map(schema => ({ ...schema, sandboxSafe: isAgentToolSandboxSafe(turn, schema.name) }))
  }
  if (call.kind === 'tool') {
    if (call.request) return runAgentTool({ turn: await resolveAgentTools(call.request), name: call.name, args: call.args })
    return runRoadieTool(call)
  }
  const { getRuntime } = await import('../session-handler/runtime-registry.js')
  const threadId = await getThreadIdBySessionId(call.sessionId)
  const chat = threadId ? getRuntime(threadId)?.chat : undefined
  if (!chat?.sendFiles) return new Error('this chat cannot receive files')
  return chat.sendFiles(call.files.map(file => ({ name: file.name, data: Buffer.from(file.data, 'base64') })))
}
