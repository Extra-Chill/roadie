// The session host's core: many Pi sessions in one process through Pi's SDK,
// one session per conversation, persisted to Pi's normal session files (#511).
//
// It implements wp-coding-agents' turn contract, wca-turn/1
// (docs/session-host.md). A turn prompts the conversation's session and
// streams the contract's records (say, step, turn_result) until the session
// settles. A message for a conversation that is mid-turn is steered into the
// running turn. Sessions are disposed after an idle timeout and reopened from
// their file, and a file replaced on disk is reopened before the
// conversation's next turn. With a session store configured, a conversation
// with no local file is restored before its first turn and saved in the
// background after every turn that wrote to it. `persist: false` turns run on
// an in-memory session.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ImageContent } from '@earendil-works/pi-ai'
import type { AgentSession, ExtensionFactory, ModelRuntime } from '@earendil-works/pi-coding-agent'
import { createLogger, formatErrorChain, LogPrefix } from '../logger.js'
import { createTurnEventMapper, type TurnEventRecord } from './events.js'
import type { PiSdk } from './pi-sdk.js'
import { SessionStore, type SessionStoreCommands } from './store.js'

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
  system_prompt_append?: string[]
  /** Absolute paths of image files attached to the message (png, jpg/jpeg, gif, webp). */
  images?: string[]
  /** False: an in-memory session, never restored, saved or written to disk, forgotten after the turn. */
  persist?: boolean
  /** The only tools this turn may run, by name; empty: none. Unset: all the session's tools. */
  tools?: string[]
}

/** Whether two turns may run the same tools, so a message of one can join the other. */
function sameTools(a: string[] | undefined, b: string[] | undefined): boolean {
  if (!a || !b) return a === b
  return [...new Set(a)].sort().join('\n') === [...new Set(b)].sort().join('\n')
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

export type TurnStatus = 'ok' | 'error' | 'aborted' | 'timeout' | 'steered'

/** The last record of every turn stream. `reply` is non-empty only when `status` is `ok`. */
export type TurnResult = { type: 'turn_result'; status: TurnStatus; reply: string; error?: string }

/** One NDJSON record of a turn stream. */
export type TurnRecord = TurnEventRecord | TurnResult

export const CONTRACT = 'wca-turn/1'
export const IMPLEMENTATION_NAME = 'roadie-session-host'

export type SessionHostOptions = {
  sdk: PiSdk
  piVersion: string
  /** Roadie's version, reported as the implementation's. */
  version: string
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
  /** The caller's session store commands; none configured: local files only. */
  store?: SessionStoreCommands
}

export type ConversationStatus = {
  conversation: string
  busy: boolean
  saving: boolean
  idle_ms: number
}

export type HostStatus = {
  contract: typeof CONTRACT
  implementation: { name: typeof IMPLEMENTATION_NAME; version: string }
  harness: { name: 'pi'; version: string }
  uptime_ms: number
  conversations: ConversationStatus[]
}

type ActiveTurn = {
  /** Resolves once the run started (agent_start) or the turn ended. */
  started: Promise<void>
  /** Resolves when the turn ended and its result was emitted. */
  done: Promise<void>
  markStarted: () => void
  abortRequested: boolean
  timedOut: boolean
  session?: AgentSession
  /** Stat of the session file once the session opened; undefined for an ephemeral turn or one that never opened. */
  stampBefore?: string | null
  unsubscribe?: () => void
  /** Gives the session back the tools a turn's `tools` took away. */
  restoreTools?: () => void
}

type Conversation = {
  id: string
  file: string
  session?: AgentSession
  /** The live session is in memory only (`persist: false`); it is forgotten after its turn. */
  ephemeral: boolean
  /** Stat of the session file when the host last wrote or read it. */
  fileStamp?: string | null
  busy: boolean
  turn?: ActiveTurn
  /** Read by the session's bash spawn hook and system prompt extension. */
  env: Record<string, string>
  systemPromptAppend: string[]
  /** The running turn's `tools`, enforced on each call. */
  tools?: string[]
  lastActive: number
  idleTimer?: NodeJS.Timeout
}

/** Session file for a conversation: its id, URL-encoded, or a hash when too long for a file name. */
export function conversationFileName(conversation: string): string {
  const encoded = encodeURIComponent(conversation)
  return `${encoded.length <= 200 ? encoded : crypto.createHash('sha256').update(conversation).digest('hex')}.jsonl`
}

/** The session IDs Pi accepts; a conversation ID can also have `:`, or `.`, `_` or `-` at its ends. */
const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/

function fileStamp(file: string): string | null {
  try {
    const stat = fs.statSync(file)
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`
  } catch {
    return null
  }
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

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))
const failed = (error: string): TurnResult => ({ type: 'turn_result', status: 'error', reply: '', error })

type AssistantMessage = { role: 'assistant'; content?: Array<{ type?: string; text?: string }>; stopReason?: string; errorMessage?: string }

/** The result a settled run ends with, from its last assistant message. */
export function resultOfLastMessage(last: AssistantMessage | undefined): TurnResult {
  if (!last) return failed('the turn produced no reply')
  switch (last.stopReason) {
    case 'stop': {
      const reply = (last.content ?? [])
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('')
      return reply.trim() ? { type: 'turn_result', status: 'ok', reply } : failed('the agent ended its turn with an empty message')
    }
    case 'aborted':
      return { type: 'turn_result', status: 'aborted', reply: '' }
    case 'toolUse':
      return failed('the agent stopped for a tool call that never ran')
    case 'length':
      return failed('the reply was cut off at the length limit')
    case 'error':
      return failed(last.errorMessage ?? 'model request failed')
    default:
      return failed(`the agent stopped with ${last.stopReason ?? 'no stop reason'}`)
  }
}

export class SessionHost {
  private readonly sdk: PiSdk
  private readonly options: SessionHostOptions
  private readonly conversations = new Map<string, Conversation>()
  private readonly store: SessionStore
  private readonly startedAt = Date.now()
  private modelRuntime!: ModelRuntime
  private agentDir!: string
  private closed = false

  constructor(options: SessionHostOptions) {
    this.sdk = options.sdk
    this.options = options
    this.store = new SessionStore(options.store ?? {})
  }

  async init(): Promise<void | Error> {
    fs.mkdirSync(this.options.sessionDir, { recursive: true })
    this.agentDir = this.sdk.getAgentDir()
    this.modelRuntime = await this.sdk.ModelRuntime.create()
    if (this.options.model && !this.resolveModel(this.options.model)) {
      return new Error(`Unknown model ${this.options.model} (expected provider/id from Pi's model registry)`)
    }
    await this.store.init()
  }

  private resolveModel(value: string) {
    const parts = splitModel(value)
    return parts ? this.modelRuntime.getModel(parts.provider, parts.id) : undefined
  }

  private conversation(id: string): Conversation {
    let conversation = this.conversations.get(id)
    if (!conversation) {
      conversation = {
        id,
        file: path.join(this.options.sessionDir, conversationFileName(id)),
        ephemeral: false,
        busy: false,
        env: {},
        systemPromptAppend: [],
        lastActive: Date.now(),
      }
      this.conversations.set(id, conversation)
    }
    return conversation
  }

  private dropSession(conversation: Conversation) {
    conversation.session?.dispose()
    conversation.session = undefined
  }

  /**
   * The conversation's live session. A persistent one is reopened when its
   * file changed on disk since the host last saw it, and restored from the
   * store when there is no local file. An ephemeral one is in memory only.
   */
  private async ensureSession(conversation: Conversation, ephemeral: boolean): Promise<AgentSession> {
    if (conversation.session && conversation.ephemeral !== ephemeral) this.dropSession(conversation)
    conversation.ephemeral = ephemeral
    if (ephemeral) {
      // It has no file to name it, so extensions find the turn's conversation by its session ID.
      const id = SESSION_ID.test(conversation.id) ? { id: conversation.id } : undefined
      conversation.session ??= await this.openSession(conversation, this.sdk.SessionManager.inMemory(this.options.cwd, id))
      return conversation.session
    }
    if (conversation.session && fileStamp(conversation.file) !== conversation.fileStamp) {
      logger.log(`Session file for ${conversation.id} changed on disk; reopening it`)
      this.dropSession(conversation)
    }
    if (conversation.session) return conversation.session
    if (!fs.existsSync(conversation.file)) {
      const restored = await this.store.restore(conversation.id, conversation.file)
      if (restored instanceof Error) throw restored
    }
    const { sessionDir, cwd } = this.options
    const session = await this.openSession(conversation, this.sdk.SessionManager.open(conversation.file, sessionDir, cwd))
    conversation.session = session
    conversation.fileStamp = fileStamp(conversation.file)
    return session
  }

  private async openSession(conversation: Conversation, sessionManager: ReturnType<PiSdk['SessionManager']['inMemory']>): Promise<AgentSession> {
    const { sdk } = this
    const { cwd } = this.options
    const agentDir = this.agentDir
    const projectTrusted =
      this.options.projectTrustOverride ?? (!sdk.hasTrustRequiringProjectResources(cwd) || new sdk.ProjectTrustStore(agentDir).get(cwd) === true)
    const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted })
    // Per-turn system prompt additions, read when each run starts.
    const hostExtension: ExtensionFactory = (pi) => {
      pi.on('before_agent_start', (event) => {
        if (conversation.systemPromptAppend.length === 0) return undefined
        return { systemPrompt: [event.systemPrompt, ...conversation.systemPromptAppend].join('\n\n') }
      })
      // Every call is checked, so a tool another extension activates mid-turn is refused too.
      pi.on('tool_call', (event) =>
        conversation.tools && !conversation.tools.includes(event.toolName) ? { block: true, reason: `${event.toolName} is not available in this turn` } : undefined,
      )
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
      sessionManager,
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
   * Run a turn, streaming its contract records through `emit`; the last one is
   * the turn_result, also returned. Mid-turn, the message is steered into the
   * running turn and the result is `steered`. `images` are the request's image
   * files, already read with loadTurnImages(). A message whose `tools` differ
   * from the running turn's waits for a turn of its own. The session is saved to the
   * store after the turn_result is emitted.
   */
  async turn(request: TurnRequest, emit: (record: TurnRecord) => void, images: ImageContent[] = []): Promise<TurnResult> {
    const settle = (result: TurnResult) => {
      emit(result)
      return result
    }
    if (this.closed) return settle(failed('session host is shutting down'))
    for (;;) {
      const conversation = this.conversation(request.conversation)
      if (!conversation.busy) return this.runTurn(conversation, request, emit, images)
      const active = conversation.turn!
      await active.started
      if (conversation.turn === active && active.session?.isStreaming && sameTools(conversation.tools, request.tools)) {
        try {
          await active.session.steer(request.message, images.length > 0 ? images : undefined, { source: 'rpc' })
        } catch (error) {
          return settle(failed(errorMessage(error)))
        }
        return settle({ type: 'turn_result', status: 'steered', reply: '' })
      }
      await active.done
      if (this.closed) return settle(failed('session host is shutting down'))
    }
  }

  private async runTurn(conversation: Conversation, request: TurnRequest, emit: (record: TurnRecord) => void, images: ImageContent[]): Promise<TurnResult> {
    conversation.busy = true
    conversation.tools = request.tools
    clearTimeout(conversation.idleTimer)
    const ephemeral = request.persist === false
    const started = deferred()
    const done = deferred()
    const active: ActiveTurn = { started: started.promise, done: done.promise, markStarted: started.resolve, abortRequested: false, timedOut: false }
    conversation.turn = active
    const deadline = request.deadline_ms
      ? setTimeout(() => {
          active.timedOut = true
          void active.session?.abort()
        }, request.deadline_ms)
      : undefined
    let result: TurnResult
    try {
      result = await this.execute(conversation, request, emit, images, active, ephemeral)
    } catch (error) {
      logger.error(`Turn for ${conversation.id} failed: ${formatErrorChain(error)}`)
      result = failed(errorMessage(error))
    }
    clearTimeout(deadline)
    active.unsubscribe?.()
    active.restoreTools?.()
    // The result goes out first; the save runs after it, in the background.
    emit(result)
    if (ephemeral) {
      this.dropSession(conversation)
      if (this.conversations.get(conversation.id) === conversation) this.conversations.delete(conversation.id)
    } else {
      const stamp = fileStamp(conversation.file)
      if (active.stampBefore !== undefined && stamp !== null && stamp !== active.stampBefore) this.store.save(conversation.id, conversation.file)
      conversation.fileStamp = stamp
      conversation.lastActive = Date.now()
      this.scheduleIdle(conversation)
    }
    conversation.busy = false
    conversation.turn = undefined
    started.resolve()
    done.resolve()
    return result
  }

  private async execute(
    conversation: Conversation,
    request: TurnRequest,
    emit: (record: TurnRecord) => void,
    images: ImageContent[],
    active: ActiveTurn,
    ephemeral: boolean,
  ): Promise<TurnResult> {
    const stopped = (): TurnStatus | undefined => (active.timedOut ? 'timeout' : active.abortRequested ? 'aborted' : undefined)

    let session: AgentSession
    try {
      session = await this.ensureSession(conversation, ephemeral)
    } catch (error) {
      logger.error(`Could not open the session for ${conversation.id}: ${formatErrorChain(error)}`)
      return failed(errorMessage(error))
    }
    if (!ephemeral) active.stampBefore = fileStamp(conversation.file)
    active.session = session
    const early = stopped()
    if (early) return { type: 'turn_result', status: early, reply: '' }

    conversation.env = request.env ?? {}
    conversation.systemPromptAppend = request.system_prompt_append ?? []
    if (request.model) {
      const model = this.resolveModel(request.model)
      if (!model) return failed(`Unknown model ${request.model}`)
      await session.setModel(model)
    }

    if (request.tools) {
      const before = session.getActiveToolNames()
      active.restoreTools = () => session.setActiveToolsByName(before)
      session.setActiveToolsByName(before.filter((name) => request.tools!.includes(name)))
    }

    const settled = deferred()
    let settledAborted: boolean | undefined
    // The run's last assistant message, as streamed: compaction can rewrite session.messages.
    let last: AssistantMessage | undefined
    const map = createTurnEventMapper()
    active.unsubscribe = session.subscribe((event) => {
      if (event.type === 'agent_start') active.markStarted()
      if (event.type === 'message_end' && event.message.role === 'assistant') last = event.message as AssistantMessage
      const record = map(event)
      if (record) emit(record)
      if (event.type === 'agent_settled') {
        settledAborted = event.aborted
        settled.resolve()
      }
    })
    let promptError: unknown
    // An extension command acts without a tool call, so a turn with limited tools runs none.
    const prompted = session.prompt(request.message, { source: 'rpc', ...(request.tools ? { expandPromptTemplates: false } : {}), ...(images.length > 0 ? { images } : {}) }).then(
      () => {},
      (error: unknown) => {
        promptError = error
      },
    )
    await Promise.race([settled.promise, prompted])
    // prompt() resolves without a run when an extension command handled the message.
    if (settledAborted === undefined && promptError === undefined && !session.isIdle) await settled.promise

    const status = stopped() ?? (settledAborted ? 'aborted' : undefined)
    if (status) return { type: 'turn_result', status, reply: '' }
    if (promptError !== undefined) return failed(errorMessage(promptError))
    return resultOfLastMessage(last)
  }

  private scheduleIdle(conversation: Conversation) {
    clearTimeout(conversation.idleTimer)
    conversation.idleTimer = setTimeout(() => {
      if (conversation.busy) return
      this.dropSession(conversation)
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

  /** Wait for every pending session save. Returns the saves that failed. */
  flush(): Promise<Error[]> {
    return this.store.flush()
  }

  status(): HostStatus {
    const now = Date.now()
    const saving = new Set(this.store.saving())
    const listed = [...this.conversations.values()].filter((conversation) => conversation.session || conversation.busy)
    const conversations: ConversationStatus[] = listed.map((conversation) => ({
      conversation: conversation.id,
      busy: conversation.busy,
      saving: saving.delete(conversation.id),
      idle_ms: conversation.busy ? 0 : now - conversation.lastActive,
    }))
    // Conversations whose session was disposed while its save still runs.
    for (const id of saving) conversations.push({ conversation: id, busy: false, saving: true, idle_ms: now - (this.conversations.get(id)?.lastActive ?? now) })
    return {
      contract: CONTRACT,
      implementation: { name: IMPLEMENTATION_NAME, version: this.options.version },
      harness: { name: 'pi', version: this.options.piVersion },
      uptime_ms: now - this.startedAt,
      conversations,
    }
  }

  /** Abort running turns, finish pending saves, then dispose every session. */
  async close(): Promise<void> {
    this.closed = true
    const conversations = [...this.conversations.values()]
    await Promise.all(
      conversations.map(async (conversation) => {
        clearTimeout(conversation.idleTimer)
        const active = conversation.turn
        if (!conversation.busy || !active) return
        active.abortRequested = true
        await active.session?.abort().catch(() => {})
        await active.done
      }),
    )
    const failures = await this.store.flush()
    for (const failure of failures) logger.error(`Session not saved before exit: ${failure.message}`)
    for (const conversation of this.conversations.values()) {
      clearTimeout(conversation.idleTimer)
      this.dropSession(conversation)
    }
    this.conversations.clear()
  }
}
