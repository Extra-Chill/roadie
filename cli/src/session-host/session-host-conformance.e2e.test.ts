// wp-coding-agents' turn contract conformance script (wca-turn/1,
// tests/turn-contract/conformance.py) against the standalone session host
// bundle (#519). The bundle runs with the script's fake session store as its
// restore, save and list commands, and the scripted model server, which holds
// a reply to a `[slow]` message for 3s so the script can steer and abort.
//
// ROADIE_TURN_CONFORMANCE_SCRIPT is the path of conformance.py; CI downloads
// it at a pinned wp-coding-agents commit. Skipped without it (unless
// ROADIE_REQUIRE_TURN_CONFORMANCE=1), or without an installed `pi`. ROADIE_SESSION_HOST_BUNDLE points at a prebuilt bundle;
// otherwise the test builds one.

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

const bin = findPi()
const script = process.env['ROADIE_TURN_CONFORMANCE_SCRIPT']
// CI sets this so a missing script fails instead of skipping.
if (!script && process.env['ROADIE_REQUIRE_TURN_CONFORMANCE'] === '1') {
  throw new Error('ROADIE_REQUIRE_TURN_CONFORMANCE=1 but ROADIE_TURN_CONFORMANCE_SCRIPT is not set')
}
const cliDir = fileURLToPath(new URL('../..', import.meta.url))

function statusAnswers(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request({ socketPath, method: 'GET', path: '/v1/status' }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode === 200))
    })
    req.on('error', () => resolve(false))
    req.end()
  })
}

describe.skipIf(!bin || !script)('turn contract conformance of the standalone bundle', () => {
  let server: Awaited<ReturnType<typeof startFakeModelServer>>
  let root: string
  let socket: string
  let sessionDir: string
  let storeDir: string
  let child: ChildProcess | undefined
  let hostLog = ''

  beforeAll(async () => {
    server = await startFakeModelServer()
    root = fs.realpathSync(fs.mkdtempSync(path.join(process.env['TMPDIR'] || os.tmpdir(), 'roadie-turn-conformance-')))
    let bundle = process.env['ROADIE_SESSION_HOST_BUNDLE']
    if (!bundle) {
      const out = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/build-session-host.ts', '--out', path.join(root, 'build')], { cwd: cliDir, encoding: 'utf8' })
      bundle = out.trim().split('\n').at(-1)!
    }
    const project = path.join(root, 'project')
    fs.mkdirSync(project)
    fs.mkdirSync(path.join(root, 'agent'))
    fs.writeFileSync(path.join(root, 'agent', 'models.json'), fakeModelsJson(server.baseUrl))
    sessionDir = path.join(root, 'sessions')
    storeDir = path.join(root, 'store')
    // Unix socket paths are limited to ~104 bytes; TMPDIR can be longer.
    socket = path.join('/tmp', `roadie-shc-${crypto.randomBytes(4).toString('hex')}.sock`)
    const store = (action: string) => `python3 ${script} store ${storeDir} ${action}`
    child = spawn(
      process.execPath,
      [
        bundle, '--socket', socket, '--session-dir', sessionDir, '--cwd', project, '--model', 'fake/fake-1',
        '--session-restore-command', store('restore'), '--session-save-command', store('save'), '--session-list-command', store('list'),
      ],
      {
        cwd: root,
        env: { ...process.env, NODE_PATH: '', ROADIE_TEST_LOGS: '1', ROADIE_PI_BIN: bin, PI_CODING_AGENT_DIR: path.join(root, 'agent'), PI_OFFLINE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        ...PROCESS_GROUP_SPAWN_OPTIONS,
      },
    )
    child.stdout!.on('data', (chunk) => (hostLog += String(chunk)))
    child.stderr!.on('data', (chunk) => (hostLog += String(chunk)))
    const exited = new Promise<never>((_, reject) => child!.once('exit', (code) => reject(new Error(`bundle exited (${code}):\n${hostLog}`))))
    const answered = (async () => {
      for (const started = Date.now(); Date.now() - started < 90_000; await new Promise((r) => setTimeout(r, 100))) {
        if (await statusAnswers(socket)) return
      }
      throw new Error(`bundle never answered on ${socket}:\n${hostLog}`)
    })()
    await Promise.race([answered, exited])
  }, 120_000)

  afterAll(async () => {
    if (child) {
      child.removeAllListeners('exit')
      await terminateProcessGroup(child)
    }
    await server?.close()
    if (root) fs.rmSync(root, { recursive: true, force: true })
    if (socket) fs.rmSync(socket, { force: true })
  })

  test('conformance.py passes every check', async () => {
    const run = spawn('python3', [script!, '--socket', socket, '--session-dir', sessionDir, '--store-dir', storeDir], { stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    run.stdout.on('data', (chunk) => (output += String(chunk)))
    run.stderr.on('data', (chunk) => (output += String(chunk)))
    const code = await new Promise<number | null>((resolve) => run.once('close', resolve))
    console.log(output)
    expect(output).not.toContain('not ok')
    expect(code, `${output}\n${hostLog}`).toBe(0)
  }, 180_000)
})
