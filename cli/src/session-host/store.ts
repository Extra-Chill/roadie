// The caller's session store (wca-turn/1 "Session persistence",
// docs/session-host.md): shell commands that restore, save and list
// conversations' session files somewhere that outlives the machine.
//
// Each command runs as `/bin/sh -c '<command> "$1"' sh <conversation>` (or
// without the appended "$1" when the command uses $1 itself); list
// runs without the conversation, once, in the background at startup; a
// restore waits for it before deciding whether to skip. Saves run in the background, one at a time
// per conversation, each reading the session file as it is when it starts,
// so the latest state is saved last. A failed save is retried at the next
// save or flush.

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createLogger, LogPrefix } from '../logger.js'

const logger = createLogger(LogPrefix.SESSION)

/** Restore's exit code for "none stored": the conversation is new. */
export const EXIT_NOT_STORED = 3

export type SessionStoreCommands = {
  restore?: string
  save?: string
  list?: string
}

type CommandResult = { code: number | null; signal: NodeJS.Signals | null; stdout: Buffer; stderr: string }

function runCommand(command: string, args: string[], stdin?: Buffer): Promise<CommandResult | Error> {
  return new Promise((resolve) => {
    // A command that uses $1 itself gets the conversation only as $1.
    const script = args.length > 0 && !command.includes('$1') ? `${command} "$1"` : command
    const child = spawn('/bin/sh', ['-c', script, 'sh', ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
    const stdout: Buffer[] = []
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
    child.once('error', (error) => resolve(error))
    child.once('close', (code, signal) => resolve({ code, signal, stdout: Buffer.concat(stdout), stderr: stderr.trim() }))
    // A command that doesn't read its stdin closes the pipe early; that's fine.
    child.stdin.on('error', () => {})
    child.stdin.end(stdin)
  })
}

function failure(what: string, result: CommandResult | Error): Error {
  if (result instanceof Error) return new Error(`${what} failed: ${result.message}`)
  const how = result.signal ? `was killed by ${result.signal}` : `exited ${result.code}`
  return new Error(`${what} ${how}${result.stderr ? `: ${result.stderr.slice(-500)}` : ''}`)
}

type SaveState = {
  conversation: string
  file: string
  /** A save was asked for and hasn't started yet (or the last one failed). */
  pending: boolean
  running?: Promise<void>
  error?: Error
}

export class SessionStore {
  private readonly commands: SessionStoreCommands
  /** The startup list: conversations it printed, or undefined without list or when it failed. */
  private listing?: Promise<Set<string> | undefined>
  private readonly saves = new Map<string, SaveState>()

  constructor(commands: SessionStoreCommands) {
    this.commands = commands
  }

  /**
   * Start list in the background, once, at startup, and return immediately.
   * A restore waits for it. A failing list is logged and every conversation is restored.
   */
  async init(): Promise<void> {
    if (!this.commands.list || !this.commands.restore) return
    this.listing = this.list(this.commands.list)
  }

  private async list(command: string): Promise<Set<string> | undefined> {
    const result = await runCommand(command, [])
    if (result instanceof Error || result.code !== 0) {
      logger.warn(`${failure('Session list command', result).message}; restoring every new conversation`)
      return undefined
    }
    const listed = new Set(
      result.stdout
        .toString('utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    )
    logger.log(`Session store lists ${listed.size} conversation(s)`)
    return listed
  }

  /**
   * Restore a conversation's session into `file`, written atomically.
   * Returns false when nothing is stored (a new conversation).
   */
  async restore(conversation: string, file: string): Promise<boolean | Error> {
    if (!this.commands.restore) return false
    if (this.listing) {
      const listed = await this.listing
      if (listed && !listed.has(conversation)) return false
    }
    const result = await runCommand(this.commands.restore, [conversation])
    if (!(result instanceof Error) && result.code === EXIT_NOT_STORED) return false
    if (result instanceof Error || result.code !== 0) return failure(`Session restore command for ${conversation}`, result)
    if (result.stdout.length === 0) return false
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomBytes(6).toString('hex')}.tmp`)
    try {
      fs.writeFileSync(temp, result.stdout)
      fs.renameSync(temp, file)
    } catch (error) {
      fs.rmSync(temp, { force: true })
      return error instanceof Error ? error : new Error(String(error))
    }
    logger.log(`Restored the session for ${conversation} from the store`)
    return true
  }

  /** Save the conversation's session file in the background. */
  save(conversation: string, file: string): void {
    if (!this.commands.save) return
    let state = this.saves.get(conversation)
    if (!state) {
      state = { conversation, file, pending: false }
      this.saves.set(conversation, state)
    }
    state.file = file
    state.pending = true
    this.drain(state)
  }

  isSaving(conversation: string): boolean {
    return this.saves.get(conversation)?.running !== undefined
  }

  /** Conversations with a save running. */
  saving(): string[] {
    return [...this.saves.values()].filter((state) => state.running).map((state) => state.conversation)
  }

  /** Wait for every pending save, retrying failed ones. Returns the failures. */
  async flush(): Promise<Error[]> {
    const states = [...this.saves.values()]
    for (const state of states) if (state.pending) this.drain(state)
    await Promise.all(states.map((state) => state.running))
    return states.flatMap((state) => (state.error ? [state.error] : []))
  }

  private drain(state: SaveState) {
    if (state.running) return
    state.running = this.runSaves(state).finally(() => {
      state.running = undefined
      if (!state.pending && !state.error && this.saves.get(state.conversation) === state) this.saves.delete(state.conversation)
    })
  }

  private async runSaves(state: SaveState): Promise<void> {
    while (state.pending) {
      state.pending = false
      let data: Buffer
      try {
        data = await fs.promises.readFile(state.file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          state.error = undefined
          continue
        }
        state.error = error instanceof Error ? error : new Error(String(error))
        state.pending = true
        logger.warn(`Could not read the session for ${state.conversation} to save it: ${state.error.message}`)
        return
      }
      const result = await runCommand(this.commands.save!, [state.conversation], data)
      if (result instanceof Error || result.code !== 0) {
        state.error = failure(`Session save command for ${state.conversation}`, result)
        // Retried at the next save or flush.
        state.pending = true
        logger.warn(state.error.message)
        return
      }
      state.error = undefined
    }
  }
}
