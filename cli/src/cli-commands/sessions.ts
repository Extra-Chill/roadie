// Headless session host (#511, docs/session-host.md):
//   roadie sessions serve --socket <path> --session-dir <dir> --cwd <dir> [--model <provider/id>] [--idle-timeout <s>]
// Runs many Pi sessions in this one process through the installed Pi's SDK
// and serves a turn API on a Unix socket. It starts no chat platform and
// opens no bot database.
import { goke } from 'goke'
import { createLogger, LogPrefix } from '../logger.js'
import { EXIT_NO_RESTART } from '../cli-runner.js'

const cliLogger = createLogger(LogPrefix.CLI)
const cli = goke()

function exitWithError(message: string): never {
  cliLogger.error(message)
  process.exit(EXIT_NO_RESTART)
}

cli
  .command(
    'sessions serve',
    'Run a headless Pi session host: many Pi sessions in this process, one per conversation, served as an NDJSON turn API on a Unix socket. No chat platform, no bot database.',
  )
  .option('--socket <path>', 'Unix socket to listen on (required)')
  .option('--session-dir <dir>', "Directory for the conversations' Pi session files (required)")
  .option('--cwd <dir>', 'Working directory of every session (required)')
  .option('--model <provider/id>', "Default model (default: Pi's configured default)")
  .option('--idle-timeout <s>', 'Dispose a session after this many idle seconds (default: 600)')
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
    const { serveSessionHost } = await import('../session-host/server.js')
    const running = await serveSessionHost({
      socket,
      sessionDir,
      cwd,
      model: options.model ? String(options.model) : undefined,
      idleTimeoutS,
    })
    if (running instanceof Error) exitWithError(running.message)
    const stop = async (signal: string) => {
      cliLogger.log(`${signal}: closing the session host`)
      await running.close().catch(() => {})
      process.exit(0)
    }
    process.once('SIGTERM', () => void stop('SIGTERM'))
    process.once('SIGINT', () => void stop('SIGINT'))
    await new Promise<never>(() => {})
  })

export default cli
