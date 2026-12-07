// The standalone session host bundle (#517): built by
// scripts/build-session-host.ts, copied alone into an empty directory (no
// node_modules), booted with `node` against the installed `pi`, asked for
// /v1/status and driven through one turn against the scripted model server.
// session-host-conformance.e2e.test.ts runs the turn contract's conformance
// script against the same bundle.
// ROADIE_SESSION_HOST_BUNDLE points at a prebuilt bundle (CI builds it with
// the release script); otherwise the test builds one. Skipped when no `pi` is
// installed; CI sets ROADIE_REQUIRE_PI=1 so a missing Pi fails instead.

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
import type { HostStatus } from './host.js'

const bin = findPi()
const cliDir = fileURLToPath(new URL('../..', import.meta.url))

type Record_ = { type: string; [key: string]: unknown }

function request(socketPath: string, method: string, urlPath: string, body?: unknown): Promise<{ status: number; records: Record_[] }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path: urlPath, headers: { 'content-type': 'application/json' } }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => (text += chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, records: text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as Record_) }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

describe.skipIf(!bin)('standalone session host bundle', () => {
  let server: Awaited<ReturnType<typeof startFakeModelServer>>
  let root: string
  let bundle: string
  let socket: string
  let child: ChildProcess | undefined
  let hostLog = ''
  let ready: HostStatus

  beforeAll(async () => {
    server = await startFakeModelServer()
    root = fs.realpathSync(fs.mkdtempSync(path.join(process.env['TMPDIR'] || os.tmpdir(), 'roadie-session-host-bundle-')))
    let built = process.env['ROADIE_SESSION_HOST_BUNDLE']
    if (!built) {
      const out = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/build-session-host.ts', '--out', path.join(root, 'build')], { cwd: cliDir, encoding: 'utf8' })
      built = out.trim().split('\n').at(-1)!
    }
    const { version } = JSON.parse(fs.readFileSync(path.join(cliDir, 'package.json'), 'utf8')) as { version: string }
    expect(path.basename(built)).toBe(`roadie-session-host-${version}.mjs`)
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(built)).digest('hex')
    expect(fs.readFileSync(`${built}.sha256`, 'utf8')).toBe(`${sha256}  ${path.basename(built)}\n`)

    // The bundle alone, in a directory with no node_modules anywhere near it.
    const standalone = path.join(root, 'standalone')
    fs.mkdirSync(standalone)
    bundle = path.join(standalone, path.basename(built))
    fs.copyFileSync(built, bundle)
    expect(fs.readdirSync(standalone)).toEqual([path.basename(built)])

    const project = path.join(root, 'project')
    fs.mkdirSync(project)
    fs.mkdirSync(path.join(root, 'agent'))
    fs.writeFileSync(path.join(root, 'agent', 'models.json'), fakeModelsJson(server.baseUrl))
    // Unix socket paths are limited to ~104 bytes; TMPDIR can be longer.
    socket = path.join('/tmp', `roadie-shb-${crypto.randomBytes(4).toString('hex')}.sock`)

    // Same flags as `roadie sessions serve`, without the `sessions serve` prefix.
    child = spawn(process.execPath, [bundle, '--socket', socket, '--session-dir', path.join(root, 'sessions'), '--cwd', project, '--model', 'fake/fake-1'], {
      cwd: standalone,
      env: { ...process.env, NODE_PATH: '', ROADIE_TEST_LOGS: '1', ROADIE_PI_BIN: bin, PI_CODING_AGENT_DIR: path.join(root, 'agent'), PI_OFFLINE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      ...PROCESS_GROUP_SPAWN_OPTIONS,
    })
    child.stdout!.on('data', (chunk) => (hostLog += String(chunk)))
    child.stderr!.on('data', (chunk) => (hostLog += String(chunk)))
    const exited = new Promise<never>((_, reject) => child!.once('exit', (code) => reject(new Error(`bundle exited (${code}):\n${hostLog}`))))
    const answered = (async () => {
      for (const started = Date.now(); Date.now() - started < 90_000; await new Promise((r) => setTimeout(r, 100))) {
        try {
          return (await request(socket, 'GET', '/v1/status')).records[0] as unknown as HostStatus
        } catch {}
      }
      throw new Error(`bundle never answered on ${socket}:\n${hostLog}`)
    })()
    ready = await Promise.race([answered, exited])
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

  test('the bundle boots from an empty directory and answers /v1/status with its version and the installed Pi', () => {
    const { version } = JSON.parse(fs.readFileSync(path.join(cliDir, 'package.json'), 'utf8')) as { version: string }
    const piVersion = execFileSync(bin!, ['--version'], { encoding: 'utf8' }).trim()
    expect(ready).toMatchObject({ contract: 'wca-turn/1', implementation: { name: 'roadie-session-host', version }, harness: { name: 'pi' }, conversations: [] })
    expect(piVersion).toContain(ready.harness.version)
  })

  test('the bundle runs a turn against the model server', async () => {
    const result = await request(socket, 'POST', '/v1/turns', { conversation: 'bundle', message: 'hello bundle' })
    expect(result.status).toBe(200)
    expect(result.records).toEqual([{ type: 'turn_result', status: 'ok', reply: 'hello from the fake model' }])
    expect(JSON.stringify(server.log.at(-1)!.messages)).toContain('hello bundle')
  }, 60_000)

  test('SIGTERM closes the bundle, removes its socket and exits 0', async () => {
    const host = child!
    host.removeAllListeners('exit')
    const exited = new Promise<unknown>((resolve) => host.once('exit', (code, signal) => resolve({ code, signal })))
    host.kill('SIGTERM')
    expect(await exited).toEqual({ code: 0, signal: null })
    child = undefined
    expect(fs.existsSync(socket)).toBe(false)
  }, 30_000)
})
