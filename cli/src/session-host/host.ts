// The session host's core: many Pi sessions in one process through Pi's SDK,
// one session per conversation, persisted to Pi's normal session files (#511).
//
// A turn prompts the conversation's session and streams its events, in the
// shapes `pi --mode json` prints, until the session settles. A message for a
// conversation that is mid-turn is steered into the running turn. Sessions
// are disposed after an idle timeout and reopened from their file, and a file
// replaced on disk is reopened before the conversation's next turn.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ImageContent } from '@earendil-works/pi-ai'
import type { AgentSession, AgentSessionEvent, ExtensionFactory, ModelRuntime } from '@earendil-works/pi-coding-agent'
import { createLogger, formatErrorChain, LogPrefix } from '../logger.js'
import type { PiSdk } from './pi-sdk.js'

const logger = createLogger(LogPrefix.SESSION)

export type TurnRequest = {
  conversation: string
  message: string
  /** Extra environment for this turn's tool shells, over the host's own. */
  env?: Record<string, string>
  /** `provider/id`; the session keeps it for later turns. */
  model?: string
  deadline_ms?: number
  /** Appended to the system prompt for this turn only. */
  append_system_prompt?: string[]
  /** Absolute paths of image files attached to the message (png, jpg/jpeg, gif, webp). */
  images?: string[]
}

const IMAGE_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}

/** Read a turn's image files as Pi image content; the MIME type comes from the extension. */
export async function loadTurnImages(paths: readonly string[]): Promise<ImageContent[] | Error> {
  const images: ImageContent[] = []
  for (const file of paths) {
    if (!path.isAbsolute(file)) return new Error(`image ${file} is not an absolute path`)
    const mimeType = IMAGE_MIME_TYPES[path.extname(file).toLowerCase()]
    if (!mimeType) return new Error(`image ${file} has an unsupported type (expected png, jpg, jpeg, gif or webp)`)
    let data: Buffer
    try {
      data = await fs.promises.readFile(file)
    } catch (error) {
      return new Error(`image ${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`)
    }
    images.push({ type: 'image', data: data.toString('base64'), mimeType })
  }
  return images
}

export type TurnStatus = 'ok' | 'error' | 'aborted' | 'timeout'

export type TurnResult =
  | { type: 'turn_result'; status: TurnStatus; reply: string; error?: string }
  | { type: 'turn_result'; status: 'steered' }

/** One NDJSON record of a turn stream: Pi's JSON-mode event or the session header. */
export type TurnEvent = Record<string, unknown> & { type: string }

export type SessionHostOptions = {
  sdk: PiSdk
  piVersion: string
  sessionDir: string
  cwd: string
  /** Default model, `provider/id`. Unset: Pi's own default (settings, then first available). */
  model?: string
  idleTimeoutMs: number
  /**
   * Pi's `--approve` (true) / `--no-approve` (false): trust or ignore project-local
   * files in every session, over the trust store. Unset: the trust store decides.
   */
  projectTrustOverride?: boolean
}

export type SessionStatus = {
  conversation: string
  session_id: string | undefined
  session_file: string
  busy: boolean
  idle_ms: number
}

export type HostStatus = {
  pid: number
  pi_version: string
  uptime_ms: number
  cwd: string
  session_dir: string
  sessions: SessionStatus[]
}

type ActiveTurn = {
  /** Resolves once the run started (agent_start) or the turn ended. */
  started: Promise<void>
  /** Resolves when the turn ended. */
  done: Promise<void>
  abortRequested: boolean
  timedOut: boolean
  session?: AgentSession
}

type Conversation = {
  id: string
  file: string
  session?: AgentSession
  /** Stat of the session file when the host last wrote or read it. */
  fileStamp?: string | null
  busy: boolean
  turn?: ActiveTurn
  /** Read by the session's bash spawn hook and system prompt extension. */
  env: Record<string, string>
  appendSystemPrompt: string[]
  lastActive: number
  idleTimer?: NodeJS.Timeout
}

/** Session file for a conversation: its id, URL-encoded, or a hash when too long for a file name. */
export function conversationFileName(conversation: string): string {
  const encoded = encodeURIComponent(conversation)
  return `${encoded.length <= 200 ? encoded : crypto.createHash('sha256').update(conversation).digest('hex')}.jsonl`
}

function fileStamp(file: string): string | null {
  try {
    const stat = fs.statSync(file)
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`
  } catch {
    return null
  }
}

/** `pi --mode json`'s wire form: message_update without the cumulative message and partial snapshots. */
export function toJsonEvent(event: AgentSessionEvent): TurnEvent {
  if (event.type !== 'message_update') return event as unknown as TurnEvent
  const assistantEvent = event.assistantMessageEvent as Record<string, unknown> & { type: string; contentIndex?: number; partial?: { content?: Array<{ type?: string; id?: string; name?: string }> } }
  const { partial, ...delta } = assistantEvent
  const wire: Record<string, unknown> = delta
  if (assistantEvent.type === 'toolcall_start' && partial?.content && assistantEvent.contentIndex !== undefined) {
    const call = partial.content[assistantEvent.contentIndex]
    if (call?.type === 'toolCall') Object.assign(wire, { id: call.id, toolName: call.name })
  }
  const message = event.message as { usage?: unknown }
  return { type: 'message_update', usage: message.usage, assistantMessageEvent: wire }
}

function splitModel(value: string): { provider: string; id: string } | undefined {
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) return undefined
  return { provider: value.slice(0, slash), id: value.slice(slash + 1) }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => (resolve = r))
  return { promise, resolve }
}

export class SessionHost {
  private readonly sdk: PiSdk
  private readonly options: SessionHostOptions
  private readonly conversations = new Map<string, Conversation>()
  private readonly startedAt = Date.now()
  private modelRuntime!: ModelRuntime
  private agentDir!: string
  private closed = false

  constructor(options: SessionHostOptions) {
    this.sdk = options.sdk
    this.options = options
  }

  async init(): Promise<void | Error> {
    fs.mkdirSync(this.options.sessionDir, { recursive: true })
    this.agentDir = this.sdk.getAgentDir()
    this.modelRuntime = await this.sdk.ModelRuntime.create()
    if (this.options.model && !this.resolveModel(this.options.model)) {
      return new Error(`Unknown model ${this.options.model} (expected provider/id from Pi's model registry)`)
    }
  }

  private resolveModel(value: string) {
    const parts = splitModel(value)
    return parts ? this.modelRuntime.getModel(parts.provider, parts.id) : undefined
  }

  private conversation(id: string): Conversation {
    let conversation = this.conversations.get(id)
    if (!conversation) {
      conversation = { id, file: path.join(this.options.sessionDir, conversationFileName(id)), busy: false, env: {}, appendSystemPrompt: [], lastActive: Date.now() }
      this.conversations.set(id, conversation)
    }
    return conversation
  }

  /** The conversation's live session, reopened when its file changed on disk since the host last saw it. */
  private async ensureSession(conversation: Conversation): Promise<AgentSession> {
    if (conversation.session && fileStamp(conversation.file) !== conversation.fileStamp) {
      logger.log(`Session file for ${conversation.id} changed on disk; reopening it`)
      conversation.session.dispose()
      conversation.session = undefined
    }
    if (conversation.session) return conversation.session
    const session = await this.openSession(conversation)
    conversation.session = session
    conversation.fileStamp = fileStamp(conversation.file)
    return session
  }

  private async openSession(conversation: Conversation): Promise<AgentSession> {
    const { sdk } = this
    const { cwd, sessionDir } = this.options
    const agentDir = this.agentDir
    const projectTrusted =
      this.options.projectTrustOverride ?? (!sdk.hasTrustRequiringProjectResources(cwd) || new sdk.ProjectTrustStore(agentDir).get(cwd) === true)
    const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted })
    // Per-turn system prompt additions, read when each run starts.
    const hostExtension: ExtensionFactory = (pi) => {
      pi.on('before_agent_start', (event) => {
        if (conversation.appendSystemPrompt.length === 0) return undefined
        return { systemPrompt: [event.systemPrompt, ...conversation.appendSystemPrompt].join('\n\n') }
      })
    }
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      // The CLI's built-in extensions, which SDK sessions only get when asked (docs/sdk.md).
      extensionFactories: [
        { name: 'codemode', factory: sdk.createCodemodeExtension(), replaceable: true, builtin: true },
        { name: 'tool-search', factory: sdk.createToolSearchExtension(), replaceable: true, builtin: true },
        { name: 'mcp', factory: sdk.createMcpExtension(), replaceable: true, builtin: true },
        { name: 'roadie-session-host', factory: hostExtension, hidden: true },
      ],
    })
    await resourceLoader.reload()
    for (const { path: extensionPath, error } of resourceLoader.getExtensions().errors) {
      logger.warn(`Failed to load extension ${extensionPath}: ${error}`)
    }
    // Registered as `bash`, it replaces the built-in tool; the hook applies the turn's env.
    const bash = sdk.createBashToolDefinition(cwd, {
      spawnHook: (context) => ({ ...context, env: { ...context.env, ...conversation.env } }),
    })
    const model = this.options.model ? this.resolveModel(this.options.model) : undefined
    const { session } = await sdk.createAgentSession({
      cwd,
      agentDir,
      modelRuntime: this.modelRuntime,
      settingsManager,
      resourceLoader,
      sessionManager: sdk.SessionManager.open(conversation.file, sessionDir, cwd),
      ...(model ? { model } : {}),
      customTools: [bash as never],
    })
    await session.bindExtensions({
      mode: 'json',
      onError: (error) => logger.warn(`Extension error (${error.extensionPath}): ${error.error}`),
    })
    return session
  }

  /**
   * Run a turn, streaming events through `emit`. Mid-turn, the message is
   * steered into the running turn and the result is `steered`. `images` are
   * the request's image files, already read with loadTurnImages().
   */
  async turn(request: TurnRequest, emit: (event: TurnEvent) => void, images: ImageContent[] = []): Promise<TurnResult> {
    if (this.closed) return { type: 'turn_result', status: 'error', reply: '', error: 'session host is shutting down' }
    const conversation = this.conversation(request.conversation)
    while (conversation.busy) {
      const active = conversation.turn!
      await active.started
      if (conversation.turn === active && active.session?.isStreaming) {
        try {
          await active.session.steer(request.message, images.length > 0 ? images : undefined, { source: 'rpc' })
        } catch (error) {
          return { type: 'turn_result', status: 'error', reply: '', error: error instanceof Error ? error.message : String(error) }
        }
        return { type: 'turn_result', status: 'steered' }
      }
      await active.done
    }
    return this.runTurn(conversation, request, emit, images)
  }

  private async runTurn(conversation: Conversation, request: TurnRequest, emit: (event: TurnEvent) => void, images: ImageContent[]): Promise<TurnResult> {
    conversation.busy = true
    clearTimeout(conversation.idleTimer)
    const started = deferred()
    const done = deferred()
    const active: ActiveTurn = { started: started.promise, done: done.promise, abortRequested: false, timedOut: false }
    conversation.turn = active
    const deadline = request.deadline_ms
      ? setTimeout(() => {
          active.timedOut = true
          void active.session?.abort()
        }, request.deadline_ms)
      : undefined
    let unsubscribe: (() => void) | undefined
    const finish = (result: TurnResult): TurnResult => {
      clearTimeout(deadline)
      unsubscribe?.()
      conversation.fileStamp = fileStamp(conversation.file)
      conversation.busy = false
      conversation.turn = undefined
      conversation.lastActive = Date.now()
      this.scheduleIdle(conversation)
      started.resolve()
      done.resolve()
      return result
    }
    const stopped = (): TurnStatus | undefined => (active.timedOut ? 'timeout' : active.abortRequested ? 'aborted' : undefined)

    let session: AgentSession
    try {
      session = await this.ensureSession(conversation)
    } catch (error) {
      logger.error(`Could not open the session for ${conversation.id}: ${formatErrorChain(error)}`)
      return finish({ type: 'turn_result', status: 'error', reply: '', error: error instanceof Error ? error.message : String(error) })
    }
    active.session = session
    const early = stopped()
    if (early) return finish({ type: 'turn_result', status: early, reply: '' })

    conversation.env = request.env ?? {}
    conversation.appendSystemPrompt = request.append_system_prompt ?? []
    if (request.model) {
      const model = this.resolveModel(request.model)
      if (!model) return finish({ type: 'turn_result', status: 'error', reply: '', error: `Unknown model ${request.model}` })
      await session.setModel(model)
    }

    const header = session.sessionManager.getHeader()
    if (header) emit(header as unknown as TurnEvent)
    const settled = deferred()
    let settledAborted: boolean | undefined
    unsubscribe = session.subscribe((event) => {
      if (event.type === 'agent_start') started.resolve()
      emit(toJsonEvent(event))
      if (event.type === 'agent_settled') {
        settledAborted = event.aborted
        settled.resolve()
      }
    })
    let promptError: unknown
    const prompted = session.prompt(request.message, { source: 'rpc', ...(images.length > 0 ? { images } : {}) }).then(
      () => {},
      (error: unknown) => {
        promptError = error
      },
    )
    await Promise.race([settled.promise, prompted])
    // prompt() resolves without a run when an extension command handled the message.
    if (settledAborted === undefined && promptError === undefined && !session.isIdle) await settled.promise

    if (promptError !== undefined) {
      const message = promptError instanceof Error ? promptError.message : String(promptError)
      return finish({ type: 'turn_result', status: stopped() ?? 'error', reply: '', error: message })
    }
    const reply = session.getLastAssistantText() ?? ''
    const status = stopped() ?? (settledAborted ? 'aborted' : undefined)
    if (status) return finish({ type: 'turn_result', status, reply })
    const last = [...session.messages].reverse().find((message) => message.role === 'assistant') as { stopReason?: string; errorMessage?: string } | undefined
    if (last?.stopReason === 'error') return finish({ type: 'turn_result', status: 'error', reply, error: last.errorMessage ?? 'model request failed' })
    return finish({ type: 'turn_result', status: 'ok', reply })
  }

  private scheduleIdle(conversation: Conversation) {
    clearTimeout(conversation.idleTimer)
    conversation.idleTimer = setTimeout(() => {
      if (conversation.busy) return
      conversation.session?.dispose()
      this.conversations.delete(conversation.id)
      logger.log(`Disposed idle session for ${conversation.id}`)
    }, this.options.idleTimeoutMs)
    conversation.idleTimer.unref()
  }

  /** Abort the conversation's running turn. False when nothing is running. */
  async abort(id: string): Promise<boolean> {
    const conversation = this.conversations.get(id)
    const active = conversation?.turn
    if (!conversation?.busy || !active) return false
    active.abortRequested = true
    await active.session?.abort()
    return true
  }

  status(): HostStatus {
    const now = Date.now()
    return {
      pid: process.pid,
      pi_version: this.options.piVersion,
      uptime_ms: now - this.startedAt,
      cwd: this.options.cwd,
      session_dir: this.options.sessionDir,
      sessions: [...this.conversations.values()]
        .filter((conversation) => conversation.session || conversation.busy)
        .map((conversation) => ({
          conversation: conversation.id,
          session_id: conversation.session?.sessionId,
          session_file: conversation.file,
          busy: conversation.busy,
          idle_ms: conversation.busy ? 0 : now - conversation.lastActive,
        })),
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const conversations = [...this.conversations.values()]
    this.conversations.clear()
    await Promise.all(
      conversations.map(async (conversation) => {
        clearTimeout(conversation.idleTimer)
        if (conversation.busy) await conversation.session?.abort().catch(() => {})
        conversation.session?.dispose()
      }),
    )
  }
}
