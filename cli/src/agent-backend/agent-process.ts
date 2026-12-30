import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { getDataDir, setDataDir } from '../config.js'
import { childProcesses, createShutdown } from '../child-process-lifecycle.js'
import { store } from '../store.js'
import { parseCredentialPoolsEnabled } from '../credentials/person-pool.js'
import { parseShellEnvTemplates } from '../turn-attribution-env.js'
import { getCurrentVersion } from '../upgrade.js'
import { pickerHiddenRotations } from './pi/pool.js'
import { clearStalePiSlots, sharePiProcessLimit } from './pi/rpc.js'
import { assertConfiguredBackend, buildPiProvider, checkPiVersion, setPiPool } from './registry.js'
import { startPiPool } from './pi/pool-startup.js'
import { serveAgents } from './agent-server.js'
import { AGENT_PROTOCOL, AGENT_SOCKET } from './agent-wire.js'
import fs from 'node:fs'

export async function runAgentProcess({ generation, protocol = AGENT_PROTOCOL, ephemeral = false }: {
  generation: string; protocol?: number; ephemeral?: boolean
}) {
  if (!AGENT_SOCKET.test(generation)) throw new Error('Invalid agent generation')
  setDataDir(process.env.ROADIE_DATA_DIR || getDataDir())
  assertConfiguredBackend()
  const bin = process.env.ROADIE_PI_BIN || 'pi'
  const version = checkPiVersion(bin)
  if (version instanceof Error) throw new Error(`${version.message}. Install Pi 1.x or newer`)
  const shellEnvTemplates = parseShellEnvTemplates({ json: process.env.ROADIE_SHELL_ENV })
  if (shellEnvTemplates instanceof Error) throw shellEnvTemplates
  store.setState({ shellEnvTemplates, isolateShellsUser: process.env.ROADIE_ISOLATE_SHELLS || undefined })
  let provider: ReturnType<typeof buildPiProvider> | undefined
  const workerDir = path.join(getDataDir(), `${generation}.pi`)
  const pool = parseCredentialPoolsEnabled(process.env.ROADIE_CREDENTIAL_POOLS)
    ? await startPiPool({ agentDir: workerDir, ephemeral, resolvePools: async sessionId => provider?.poolFor(sessionId) ?? new Error('No billing route for this session') })
    : undefined
  if (pool instanceof Error) {
    // Existing installations without a configured shared pool use Pi auth.
    console.error('Roadie agent process could not start the credential pool proxy; using Pi credentials')
  } else if (pool) setPiPool(pool)
  provider = buildPiProvider()
  sharePiProcessLimit(getDataDir())
  clearStalePiSlots(getDataDir())
  const guard = fork(fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './agent-guard.ts' : './agent-guard.js', import.meta.url)), [], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: {},
  })
  guard.on('error', () => process.exit(1))
  guard.once('exit', () => { childProcesses.forceStop(); process.exit(1) })
  childProcesses.onGroupsChanged = groups => {
    if (guard.connected) guard.send({ groups }, () => {})
  }
  const capture = setInterval(() => childProcesses.captureDescendants(), 250)
  capture.unref()
  let server: Awaited<ReturnType<typeof serveAgents>> | undefined
  const stop = createShutdown({ cleanup: async () => {
    clearInterval(capture)
    server?.stopAcceptingWork()
    // Keep the socket bound until Pi has stopped writing session files.
    await provider.dispose()
    await server?.close()
    if (pool && !(pool instanceof Error)) await pool.close()
    fs.rmSync(workerDir, { recursive: true, force: true })
  } })
  process.once('SIGTERM', () => { void stop() })
  process.once('SIGINT', () => { void stop() })
  process.once('uncaughtException', () => { void stop() })
  process.once('unhandledRejection', () => { void stop() })
  server = await serveAgents({ socket: path.join(getDataDir(), generation), provider, protocol, version: getCurrentVersion(), hidden: pickerHiddenRotations(), stop })
  if (process.connected) process.send?.({ ready: true })
}

// A direct entry point lets the bot spawn just the agent service, not the CLI.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [generation, protocol, ephemeral] = process.argv.slice(2)
  void runAgentProcess({ generation: generation ?? '', protocol: Number(protocol), ephemeral: ephemeral === 'ephemeral' }).catch(error => {
    // Startup errors are relayed to the spawning bot over IPC, never argv.
    const message = error instanceof Error ? error.message : 'Unknown startup failure'
    if (process.connected) process.send?.({ error: message }, () => process.exit(1))
    else {
      console.error(`Cannot start Roadie agent process: ${message}`)
      process.exit(1)
    }
  })
}