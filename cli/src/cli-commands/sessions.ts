// Headless session host (#511, docs/session-host.md):
//   roadie sessions serve --socket <path> --session-dir <dir> --cwd <dir> [--model <provider/id>] [--idle-timeout <s>] [--approve | --no-approve]
//     [--session-restore-command <cmd>] [--session-save-command <cmd>] [--session-list-command <cmd>]
// Runs many Pi sessions in this one process through the installed Pi's SDK
// and serves wp-coding-agents' turn contract (wca-turn/1) on a Unix socket. It starts no chat platform and
// opens no bot database.
//
// bin.ts runs `sessions serve` through runSessionsServe() instead of cli.ts,
// so the host boots without the bot's setup: no plugins (ROADIE_PLUGINS), no
// agent backend provider, no bot database, no Roadie config directory reads.
// Keep this module's imports light for the same reason, and keep everything
// this path loads within Node 22 syntax (no `await using`): CI boots the built
// host on Node 22.
import fs from 'node:fs'
import { goke } from 'goke'
import { createLogger, LogPrefix } from '../logger.js'

// Same value as EXIT_NO_RESTART in cli-runner.ts, which is too heavy to import here.
const EXIT_NO_RESTART = 64

const cliLogger = createLogger(LogPrefix.CLI)
const cli = goke()

/** `roadie sessions serve ...`: argv as node sees it (node, script, ...args). */
export function isSessionsServeInvocation(argv: readonly string[] = process.argv): boolean {
  return argv[2] === 'sessions' && argv[3] === 'serve'
}

/**
 * Run `sessions serve` on its own, without cli.ts and the bot's setup.
 * `argv` is as node sees it, `sessions serve` included (default: process.argv).
 */
export function runSessionsServe(argv: string[] = process.argv): void {
  const standalone = goke('roadie')
  standalone.use(cli)
  standalone.help()
  void standalone.parse(argv)
}

function exitWithError(message: string): never {
  cliLogger.error(message)
  process.exit(EXIT_NO_RESTART)
}

cli
  .command(
    'sessions serve',
    "Run a headless Pi session host: many Pi sessions in this process, one per conversation, serving wp-coding-agents' turn contract (wca-turn/1) on a Unix socket. No chat platform, no bot database.",
  )
  .option('--socket <path>', 'Unix socket to listen on (required)')
  .option('--session-dir <dir>', "Directory for the conversations' Pi session files (required)")
  .option('--cwd <dir>', 'Working directory of every session (required)')
  .option('--model <provider/id>', "Default model (default: Pi's configured default)")
  .option('--idle-timeout <s>', 'Dispose a session after this many idle seconds (default: 600)')
  .option('--approve', "Trust project-local files (.pi/ extensions, settings, skills) in every session, as Pi's --approve")
  .option('--no-approve', "Ignore project-local files in every session, as Pi's --no-approve")
  .option('--session-restore-command <cmd>', 'Shell command that writes a stored session to stdout; the conversation ID is appended. Exit 3: none stored')
  .option('--session-save-command <cmd>', 'Shell command that stores the session read from stdin; the conversation ID is appended')
  .option('--session-list-command <cmd>', 'Shell command that prints every stored conversation ID, one per line; runs once in the background at startup and a restore waits for it')
  .action(async (options) => {
    const socket = options.socket ? String(options.socket) : ''
    const sessionDir = options.sessionDir ? String(options.sessionDir) : ''
    const cwd = options.cwd ? String(options.cwd) : ''
    if (!socket || !sessionDir || !cwd) exitWithError('sessions serve needs --socket, --session-dir and --cwd')
    let idleTimeoutS: number | undefined
    if (options.idleTimeout !== undefined) {
      idleTimeoutS = Number(options.idleTimeout)
      if (!Number.isFinite(idleTimeoutS) || idleTimeoutS <= 0) exitWithError('--idle-timeout must be a positive number of seconds')
    }
    if (options.approve && options.noApprove) exitWithError('Pass --approve or --no-approve, not both')
    const projectTrustOverride = options.approve ? true : options.noApprove ? false : undefined
    const command = (value: unknown) => (typeof value === 'string' && value.trim() ? value : undefined)
    const store = {
      restore: command(options.sessionRestoreCommand),
      save: command(options.sessionSaveCommand),
      list: command(options.sessionListCommand),
    }
    if (store.list && !store.restore) exitWithError('--session-list-command needs --session-restore-command')
    const { serveSessionHost } = await import('../session-host/server.js')
    const running = await serveSessionHost({
      socket,
      sessionDir,
      cwd,
      model: options.model ? String(options.model) : undefined,
      idleTimeoutS,
      projectTrustOverride,
      store,
    })
    if (running instanceof Error) exitWithError(running.message)
    // Close the host in order (abort turns, finish pending session saves, dispose sessions), then remove the socket.
    const stop = async (signal: string) => {
      cliLogger.log(`${signal}: closing the session host`)
      await running.close().catch((error: unknown) => cliLogger.error(`Session host close failed: ${error instanceof Error ? error.message : String(error)}`))
      fs.rmSync(running.socket, { force: true })
      process.exit(0)
    }
    process.once('SIGTERM', () => void stop('SIGTERM'))
    process.once('SIGINT', () => void stop('SIGINT'))
    await new Promise<never>(() => {})
  })

export default cli
