// `roadie sessions serve` driving a real Pi (its installed SDK) against the
// scripted model server, through the Unix socket (#511). Skipped when no `pi`
// is installed; CI sets ROADIE_REQUIRE_PI=1 so a missing Pi fails instead.

import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { fakeModelsJson, startFakeModelServer } from '../agent-backend/pi/fake-model-server.js'
import { findPi } from '../agent-backend/pi/find-pi.js'
import { PROCESS_GROUP_SPAWN_OPTIONS, terminateProcessGroup } from '../process-group.js'
import type { HostStatus, TurnResult } from './host.js'

const bin = findPi()
const cliDir = fileURLToPath(new URL('../..', import.meta.url))

type Record_ = { type: string; [key: string]: unknown }
type Streamed = { record: Record_; at: number }

function request(socketPath: string, method: string, urlPath: string, body?: unknown, onRecord?: (record: Record_) => void): Promise<{ status: number; records: Streamed[]; startedAt: number }> {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now()
    const records: Streamed[] = []
    const req = http.request({ socketPath, method, path: urlPath, headers: { 'content-type': 'application/json' } }, (res) => {
      let buffer = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        buffer += chunk
        let newline: number
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          if (!line.trim()) continue
          const record = JSON.parse(line) as Record_
          records.push({ record, at: performance.now() })
          onRecord?.(record)
        }
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, records, startedAt }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

async function until<T>(find: () => T | undefined | false, ms = 20_000): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < ms) {
    const found = find()
    if (found) return found
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('timed out')
}

const resultOf = (records: Streamed[]) => records.at(-1)?.record as TurnResult & { reply?: string }

describe.skipIf(!bin)('session host over a real pi', () => {
  let server: Awaited<ReturnType<typeof startFakeModelServer>>
  let root: string
  let project: string
  let socket: string
  let child: ChildProcess | undefined
  let hostLog = ''
  let plugin: string
  /** The socket's mode as first seen while the host started. */
  let firstSocketMode: number | undefined

  const status = async () => JSON.parse(JSON.stringify((await request(socket, 'GET', '/status')).records[0]!.record)) as HostStatus
  const turn = (body: Record<string, unknown>, onRecord?: (record: Record_) => void) => request(socket, 'POST', '/turns', body, onRecord)

  /** Pids of the host's direct child processes. */
  const hostChildren = () =>
    execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter(([, ppid]) => ppid === String(child!.pid))
      .map(([pid]) => pid)
      .sort()

  async function startHost() {
    hostLog = ''
    firstSocketMode = undefined
    child = spawn(
      process.execPath,
      ['--import', 'tsx', 'src/bin.ts', 'sessions', 'serve', '--socket', socket, '--session-dir', path.join(root, 'sessions'), '--cwd', project, '--model', 'fake/fake-1'],
      {
        cwd: cliDir,
        // A bot plugin the host must never load (#513).
        env: { ...process.env, ROADIE_TEST_LOGS: '1', ROADIE_PI_BIN: bin, PI_CODING_AGENT_DIR: path.join(root, 'agent'), PI_OFFLINE: '1', ROADIE_PLUGINS: plugin },
        stdio: ['ignore', 'pipe', 'pipe'],
        ...PROCESS_GROUP_SPAWN_OPTIONS,
      },
    )
    child.stdout!.on('data', (chunk) => (hostLog += String(chunk)))
    child.stderr!.on('data', (chunk) => (hostLog += String(chunk)))
    const exited = new Promise<never>((_, reject) => child!.once('exit', (code) => reject(new Error(`host exited (${code}):\n${hostLog}`))))
    // Stat the socket as soon as it exists, before the host could chmod it.
    void (async () => {
      while (child && firstSocketMode === undefined) {
        try {
          firstSocketMode = fs.statSync(socket).mode & 0o777
        } catch {
          await new Promise((r) => setImmediate(r))
        }
      }
    })()
    const ready = (async () => {
      for (const started = Date.now(); Date.now() - started < 90_000; await new Promise((r) => setTimeout(r, 100))) {
        try {
          return await status()
        } catch {}
      }
      throw new Error(`host never answered on ${socket}:\n${hostLog}`)
    })()
    return Promise.race([ready, exited])
  }

  async function stopHost() {
    if (!child) return
    child.removeAllListeners('exit')
    await terminateProcessGroup(child)
    child = undefined
  }

  beforeAll(async () => {
    server = await startFakeModelServer({ matchers: [
      // A run with a slow tool, so a second message can arrive mid-turn.
      { id: 'steer-slow-tool', when: { latestUserTextIncludes: 'STEER_START', lastMessageRole: 'user' }, then: { parts: [
        { type: 'tool-call', toolCallId: 'slow', toolName: 'bash', input: JSON.stringify({ command: 'sleep 1.5 && echo slow-done' }) },
        { type: 'finish', finishReason: 'tool-calls' },
      ] } },
      // A reply held open, so the turn can be aborted or time out.
      { id: 'hold', when: { latestUserTextIncludes: 'HOLD_REPLY', lastMessageRole: 'user' }, then: { parts: [
        { type: 'text-delta', id: 'held', delta: 'too late' },
        { type: 'finish', finishReason: 'stop' },
      ], partDelaysMs: [15_000] } },
    ] })
    root = fs.realpathSync(fs.mkdtempSync(path.join(process.env['TMPDIR'] || os.tmpdir(), 'roadie-session-host-')))
    project = path.join(root, 'project')
    fs.mkdirSync(project)
    fs.mkdirSync(path.join(root, 'agent'))
    fs.writeFileSync(path.join(root, 'agent', 'models.json'), fakeModelsJson(server.baseUrl))
    plugin = path.join(root, 'bot-plugin.mjs')
    fs.writeFileSync(plugin, "console.error('BOT_PLUGIN_LOADED')\nexport function register() { throw new Error('BOT_PLUGIN_REGISTERED') }\n")
    // Unix socket paths are limited to ~104 bytes; TMPDIR can be longer.
    socket = path.join(process.platform === 'win32' ? root : '/tmp', `roadie-sh-${crypto.randomBytes(4).toString('hex')}.sock`)
    await startHost()
  }, 120_000)

  afterAll(async () => {
    await stopHost()
    await server?.close()
    if (root) fs.rmSync(root, { recursive: true, force: true })
    if (socket) fs.rmSync(socket, { force: true })
  })

  let firstSessionId: string | undefined

  test('the host loads no bot plugin and creates its socket 0600', () => {
    expect(hostLog).not.toContain('BOT_PLUGIN')
    expect(hostLog).not.toContain('[PLUGINS]')
    expect(firstSocketMode).toBe(0o600)
    expect(fs.statSync(socket).mode & 0o777).toBe(0o600)
  })

  test('two turns on one conversation share one session, with no Pi startup', async () => {
    const first = await turn({ conversation: 'alpha', message: 'remember MARK_ALPHA' })
    expect(first.status).toBe(200)
    expect(first.records[0]!.record.type).toBe('session')
    expect(resultOf(first.records)).toEqual({ type: 'turn_result', status: 'ok', reply: 'hello from the fake model' })
    const before = await status()
    firstSessionId = before.sessions.find((s) => s.conversation === 'alpha')?.session_id
    expect(firstSessionId).toBeTruthy()

    const childrenBefore = hostChildren()
    const second = await turn({ conversation: 'alpha', message: 'second message' })
    expect(resultOf(second.records)).toMatchObject({ status: 'ok' })
    const agentStart = second.records.find((r) => r.record.type === 'agent_start')!
    expect(agentStart.at - second.startedAt).toBeLessThan(100)
    // Same events `pi --mode json` prints.
    const types = second.records.map((r) => r.record.type)
    expect(types).toEqual(expect.arrayContaining(['agent_start', 'turn_start', 'message_start', 'message_update', 'message_end', 'turn_end', 'agent_end', 'agent_settled']))
    const update = second.records.find((r) => r.record.type === 'message_update')!.record
    expect(update).not.toHaveProperty('message')

    const after = await status()
    expect(after.pid).toBe(child!.pid)
    expect(after.sessions.find((s) => s.conversation === 'alpha')?.session_id).toBe(firstSessionId)
    // The second model request carries the first turn: one shared session.
    expect(JSON.stringify(server.log.at(-1)!.messages)).toContain('MARK_ALPHA')
    // The turn started no process (the host's own helpers, like tsx's esbuild, predate it).
    expect(hostChildren()).toEqual(childrenBefore)
  }, 60_000)

  test('a message sent mid-turn is steered into the running turn', async () => {
    let toolStarted = false
    const running = turn({ conversation: 'bravo', message: 'STEER_START' }, (record) => {
      if (record.type === 'tool_execution_start') toolStarted = true
    })
    await until(() => toolStarted)
    const steered = await turn({ conversation: 'bravo', message: 'STEERED_IN' })
    expect(steered.records.map((r) => r.record)).toEqual([{ type: 'turn_result', status: 'steered' }])
    const result = await running
    expect(resultOf(result.records)).toMatchObject({ status: 'ok' })
    expect(result.records.some((r) => r.record.type === 'message_start' && JSON.stringify(r.record['message']).includes('STEERED_IN'))).toBe(true)
    const steeredRequest = server.log.find((entry) => JSON.stringify(entry.messages).includes('STEERED_IN'))
    expect(steeredRequest).toBeDefined()
    expect(JSON.stringify(steeredRequest!.messages)).toContain('slow-done')
  }, 30_000)

  test('abort ends a running turn with aborted', async () => {
    let started = false
    const running = turn({ conversation: 'charlie', message: 'HOLD_REPLY' }, (record) => {
      if (record.type === 'agent_start') started = true
    })
    await until(() => started)
    const aborted = await request(socket, 'POST', '/conversations/charlie/abort')
    expect(aborted.records[0]!.record).toEqual({ aborted: true })
    expect(resultOf((await running).records)).toMatchObject({ type: 'turn_result', status: 'aborted' })
    expect((await status()).sessions.find((s) => s.conversation === 'charlie')?.busy).toBe(false)
  }, 30_000)

  test('a turn past its deadline ends with timeout', async () => {
    const result = await turn({ conversation: 'delta', message: 'HOLD_REPLY', deadline_ms: 500 })
    expect(resultOf(result.records)).toMatchObject({ status: 'timeout' })
  }, 30_000)

  test("a turn's env reaches its bash tool and not another conversation's", async () => {
    const command = 'RUN_TOOL echo "token=${SESSION_HOST_TOKEN:-none}"'
    const withEnv = await turn({ conversation: 'echo', message: command, env: { SESSION_HOST_TOKEN: 'secret-echo' } })
    expect(withEnv.records.some((r) => r.record.type === 'tool_execution_end' && JSON.stringify(r.record['result']).includes('token=secret-echo'))).toBe(true)
    expect(resultOf(withEnv.records)).toMatchObject({ status: 'ok', reply: 'tool said: token=secret-echo' })
    const other = await turn({ conversation: 'foxtrot', message: command })
    expect(resultOf(other.records)).toMatchObject({ status: 'ok', reply: 'tool said: token=none' })
  }, 30_000)

  test('a session file replaced on disk is picked up before the next turn', async () => {
    const sessions = (await status()).sessions
    const echo = sessions.find((s) => s.conversation === 'echo')!
    const foxtrot = sessions.find((s) => s.conversation === 'foxtrot')!
    fs.copyFileSync(echo.session_file, foxtrot.session_file)
    const result = await turn({ conversation: 'foxtrot', message: 'after replacement' })
    expect(resultOf(result.records)).toMatchObject({ status: 'ok' })
    expect(JSON.stringify(server.log.at(-1)!.messages)).toContain('token=secret-echo')
    expect((await status()).sessions.find((s) => s.conversation === 'foxtrot')?.session_id).toBe(echo.session_id)
  }, 30_000)

  test('after a host restart the conversation continues from its session file', async () => {
    // SIGTERM closes the host, removes its socket and exits 0.
    const host = child!
    host.removeAllListeners('exit')
    const exited = new Promise<unknown>((resolve) => host.once('exit', (code, signal) => resolve({ code, signal })))
    host.kill('SIGTERM')
    expect(await exited).toEqual({ code: 0, signal: null })
    child = undefined
    expect(fs.existsSync(socket)).toBe(false)
    const restarted = await startHost()
    expect(hostLog).not.toContain('BOT_PLUGIN')
    expect(firstSocketMode).toBe(0o600)
    expect(restarted.sessions).toEqual([])
    const result = await turn({ conversation: 'alpha', message: 'after restart' })
    expect(resultOf(result.records)).toMatchObject({ status: 'ok' })
    const lastRequest = JSON.stringify(server.log.at(-1)!.messages)
    expect(lastRequest).toContain('MARK_ALPHA')
    expect(lastRequest).toContain('after restart')
    expect((await status()).sessions.find((s) => s.conversation === 'alpha')?.session_id).toBe(firstSessionId)
  }, 120_000)
})
