// Channel sandbox: policy validation, wrapper arguments, final tool
// enforcement and every fail-closed path. The real wrapper is covered by
// session-sandbox.e2e.test.ts (root only).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { channelSandbox, parseChannelsConfig, resolveSandboxPolicy, setChannelParentResolver, setChannelsConfigPath, validateSandboxCwd } from './channel-policy.js'
import {
  contextFileIsSafe,
  dnsStubRules,
  hostAddresses,
  PRIVATE_CIDRS,
  readOutbox,
  resolveSessionSandbox,
  resolveWritablePaths,
  sandboxAllowsTool,
  sandboxArgv,
  sandboxPrompt,
  type SessionSandbox,
} from './session-sandbox.js'
import { PiBackendProvider, decidePermission } from './agent-backend/pi/backend.js'
import { runSandboxed } from './agent-backend/pi/roadie-extension.js'
import { rawShellRefusal } from './commands/run-command.js'
import { setDataDir } from './config.js'
import { closeDatabase, initDatabase } from './database.js'
import { addFilter, resetHooks } from './hooks.js'
import { clearIdentityCache, getCachedPerson, resolvePerson } from './identity.js'
import { requestContext } from './context-provider.js'

let root: string
let workspace: string

function configure(sandbox: unknown = { user: 'shared-agent', writable: ['project'] }) {
  const file = path.join(root, 'channels.json')
  fs.writeFileSync(file, JSON.stringify({ channels: { boxed: { directory: workspace, sandbox }, open: { directory: path.join(root, 'open') } } }))
  setChannelsConfigPath(file)
}

function fakeSandbox(key = 'one'): SessionSandbox {
  return {
    policy: { user: 'shared-agent', writable: ['project'], network: 'none' },
    directory: workspace,
    workspace,
    writable: [path.join(workspace, 'project')],
    account: { username: 'shared-agent', uid: 1234, gid: 1235, home: '/home/shared-agent' },
    key,
  }
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-sandbox-')))
  workspace = path.join(root, 'workspace')
  fs.mkdirSync(path.join(workspace, 'project'), { recursive: true })
  setChannelParentResolver((id) => (id === 'boxed-thread' ? 'boxed' : id === 'open-thread' ? 'open' : null))
})
afterEach(() => {
  setChannelsConfigPath(null)
  setChannelParentResolver(() => null)
  resetHooks()
  clearIdentityCache()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('policy', () => {
  const parse = (policy: unknown) => parseChannelsConfig(JSON.stringify({ channels: { a: policy } }))

  test('accepts a sandbox with defaults', () => {
    const config = parse({ directory: '/w', sandbox: { user: 'shared-agent' } })
    if (config instanceof Error) throw config
    expect(config.channels.a!.sandbox).toEqual({ user: 'shared-agent', writable: [], network: 'none' })
  })

  test('rejects unsafe or incomplete settings', () => {
    expect(parse({ sandbox: { user: 'a' } })).toBeInstanceOf(Error)
    for (const sandbox of [{}, { user: 'a', network: 'host' }, { user: 'a', extra: 1 }, { user: '../a' }]) {
      expect(parse({ directory: '/w', sandbox })).toBeInstanceOf(Error)
    }
    for (const entry of ['/etc', '.', './', '', '..', 'a/../..', '.pi', 'a/.pi', '.git', 'uploads']) {
      expect(parse({ directory: '/w', sandbox: { user: 'a', writable: [entry] } }), entry).toBeInstanceOf(Error)
    }
  })

  test('threads inherit it, and an unknown channel in the workspace is refused', () => {
    configure()
    const resolve = (channelIds: string[], directory = workspace) => resolveSandboxPolicy({ channelIds, directory })
    expect(resolve(['boxed-thread'])).toMatchObject({ sandbox: { user: 'shared-agent' }, directory: workspace })
    // The thread's parent may be known only from its last turn.
    expect(resolve(['uncached', 'boxed'], '/elsewhere')).toMatchObject({ directory: workspace })
    expect(resolve(['open-thread'])).toBeUndefined()
    expect(resolve([])).toBeInstanceOf(Error)
    expect(resolve([], '/elsewhere')).toBeUndefined()
    expect(channelSandbox('open')).toBeUndefined()
  })

  test('raw shell commands and --cwd are refused only in the sandboxed channel', () => {
    configure()
    expect(rawShellRefusal('boxed-thread')).toContain('sandboxed')
    expect(rawShellRefusal('uncached', 'boxed')).toContain('sandboxed')
    expect(rawShellRefusal('open-thread', 'open')).toBeUndefined()
    expect(validateSandboxCwd(['boxed'], '/x')).toBeInstanceOf(Error)
    expect(validateSandboxCwd(['boxed'], undefined)).toBeUndefined()
    expect(validateSandboxCwd(['open'], '/x')).toBeUndefined()
  })
})

describe('paths', () => {
  test('writable paths may not leave the workspace or reach protected ones through symlinks', () => {
    fs.mkdirSync(path.join(workspace, '.pi'))
    fs.symlinkSync(root, path.join(workspace, 'out'))
    fs.symlinkSync(workspace, path.join(workspace, 'self'))
    fs.symlinkSync(path.join(workspace, '.pi'), path.join(workspace, 'config'))
    fs.symlinkSync(path.join(workspace, 'project'), path.join(workspace, 'alias'))
    const resolve = (entry: string) => resolveWritablePaths({ workspace, writable: [entry] })
    for (const entry of ['out', 'self', 'config', 'missing']) expect(resolve(entry), entry).toBeInstanceOf(Error)
    expect(resolve('alias')).toEqual([path.join(workspace, 'project')])
  })

  test('context files may not lead out of the workspace', () => {
    const safe = () => contextFileIsSafe({ workspace, writable: [path.join(workspace, 'project')] })
    const agents = path.join(workspace, 'AGENTS.md')
    expect(safe()).toBe(true)
    for (const [target, expected] of [['/etc/hostname', false], ['project/notes.md', false], ['docs.md', true]] as const) {
      fs.writeFileSync(path.join(workspace, 'project/notes.md'), 'x')
      fs.writeFileSync(path.join(workspace, 'docs.md'), 'x')
      fs.rmSync(agents, { force: true })
      fs.symlinkSync(target, agents)
      expect(safe(), target).toBe(expected)
    }
  })

  test('the outbox yields regular files within the limits', () => {
    const outbox = path.join(root, 'outbox')
    fs.mkdirSync(path.join(outbox, 'dir'), { recursive: true })
    fs.writeFileSync(path.join(root, 'secret'), 'secret')
    fs.symlinkSync(path.join(root, 'secret'), path.join(outbox, 'a-link'))
    for (let i = 10; i < 22; i++) fs.writeFileSync(path.join(outbox, `f${i}`), 'x')
    const { files, skipped } = readOutbox(outbox)
    expect(files.map((file) => file.name)).toEqual(Array.from({ length: 10 }, (_, i) => `f${i + 10}`))
    expect(skipped).toHaveLength(4)
  })
})

describe('wrapper', () => {
  const argv = (network: 'none' | 'public') => sandboxArgv({
    sandbox: { ...fakeSandbox(), policy: { ...fakeSandbox().policy, network } },
    unit: 'u', outbox: '/var/tmp/o', identity: '/run/i', addresses: ['203.0.113.7/32'], canExpand: true,
    bins: { 'systemd-run': '/usr/bin/systemd-run', setpriv: '/usr/bin/setpriv', bwrap: '/usr/bin/bwrap' },
  })

  test.skipIf(process.platform !== 'linux')('drops the user before bwrap and mounts only what is needed', () => {
    fs.mkdirSync(path.join(workspace, '.pi'))
    const args = argv('none')
    const line = args.join(' ')
    expect(args.indexOf('/usr/bin/setpriv')).toBeLessThan(args.indexOf('/usr/bin/bwrap'))
    expect(line).toContain('--reuid=1234 --regid=1235 --clear-groups')
    for (const flag of ['--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net', '--clearenv', '--die-with-parent']) expect(args).toContain(flag)
    const order = [`--ro-bind ${workspace} ${workspace}`, `--tmpfs ${workspace}/.pi`, `--bind ${workspace}/project ${workspace}/project`].map((part) => line.indexOf(part))
    expect(order.every((at) => at > 0) && order[0]! < order[1]! && order[1]! < order[2]!).toBe(true)
    expect(args.flatMap((arg, i) => (arg === '--bind' ? [args[i + 1]] : []))).toEqual(['/home/shared-agent', `${workspace}/project`, '/var/tmp/o'])
    expect(line).not.toContain('IPAddressAllow')
  })

  test.skipIf(process.platform !== 'linux')('public network denies private ranges and host addresses', () => {
    const args = argv('public')
    expect(args).not.toContain('--unshare-net')
    expect(args).toContain('IPAddressAllow=127.0.0.53/32')
    expect(args.find((arg) => arg.startsWith('IPAddressDeny='))).toBe(`IPAddressDeny=${[...PRIVATE_CIDRS, '203.0.113.7/32'].join(' ')}`)
    expect(dnsStubRules(1234)).toMatch(/skuid 1234 ip daddr 127\.0\.0\.53 meta l4proto \{ tcp, udp \} th dport 53 accept\n.*reject/)
  })

  test('host addresses come from the kernel tables', () => {
    expect(hostAddresses({
      fibTrie: 'Local:\n  +-- 0.0.0.0/0 3 0 5\n     |-- 203.0.113.7\n        /32 host LOCAL\n     |-- 203.0.113.255\n        /32 link BROADCAST\n',
      ifInet6: '20010db8000000000000000000000007 02 40 00 80 eth0\n',
    })).toEqual(['203.0.113.7/32', '2001:0db8:0000:0000:0000:0000:0000:0007/128'])
  })
})

describe('final tool enforcement', () => {
  const decide = (tool: string, action: 'allow' | 'deny', sandboxed = true, input: Record<string, unknown> = {}) =>
    decidePermission({ rules: [{ permission: '*', pattern: '*', action }], tool, input, cwd: '/w', sandboxed }).action

  test('denies tools of the Pi process over an allow-everything rule', () => {
    for (const tool of ['read', 'edit', 'write', 'grep', 'find', 'ls', 'powershell', 'mcp__files__read', 'roadie_unknown', 'anything']) {
      expect(decide(tool, 'allow'), tool).toBe('deny')
    }
    for (const tool of ['bash', 'task', 'question', 'AskUserQuestion', 'roadie_file_upload']) {
      expect(sandboxAllowsTool(tool), tool).toBe(true)
      expect(decide(tool, 'allow'), tool).toBe('allow')
    }
    expect(decide('read', 'allow', false)).toBe('allow')
  })

  test('a plugin tool runs only when it is sandbox-safe, and rules can still deny it', () => {
    const plugin = (action: 'allow' | 'deny', sandboxSafe: boolean) => decidePermission({
      rules: [{ permission: 'remember', pattern: '*', action }], tool: 'remember', input: {}, cwd: '/w', sandboxed: true, sandboxSafe,
    }).action
    expect(plugin('allow', false)).toBe('deny')
    expect(plugin('allow', true)).toBe('allow')
    expect(plugin('deny', true)).toBe('deny')
  })

  test('other rules can still deny bash, and the external_directory scan does not apply to it', () => {
    expect(decide('bash', 'deny')).toBe('deny')
    const rules = [{ permission: '*', pattern: '*', action: 'allow' as const }, { permission: 'external_directory', pattern: '*', action: 'deny' as const }]
    const call = { rules, tool: 'bash', input: { command: 'cat /etc/hostname' }, cwd: '/w' }
    expect(decidePermission(call).action).toBe('deny')
    expect(decidePermission({ ...call, sandboxed: true }).action).toBe('allow')
  })
})

describe('fail closed', () => {
  test('bash runs nothing without a wrapper', async () => {
    const marker = path.join(root, 'ran')
    for (const answer of [undefined, '{}', '{"error":"no bwrap"}', '{"argv":[],"unit":"u"}']) {
      await expect(runSandboxed({ command: `touch ${marker}`, options: { onData: () => {} }, ui: { input: async () => answer } }))
        .rejects.toThrow(answer?.includes('bwrap') ? 'no bwrap' : 'bash is denied')
    }
    expect(fs.existsSync(marker)).toBe(false)
  })

  test('without root, Linux or the user, resolution is an error, not "no sandbox"', async () => {
    configure()
    const resolve = () => resolveSessionSandbox({ channelIds: ['boxed'], directory: workspace })
    const uid = vi.spyOn(process as { getuid: () => number }, 'getuid')
    const platform = vi.spyOn(process, 'platform', 'get')
    try {
      uid.mockReturnValue(1000)
      platform.mockReturnValue('linux')
      expect(String(await resolve())).toContain('must run as root')
      platform.mockReturnValue('darwin')
      expect(String(await resolve())).toContain('requires Linux')
      platform.mockReturnValue('linux')
      uid.mockReturnValue(0)
      if (fs.existsSync('/sys/fs/cgroup/cgroup.controllers')) {
        configure({ user: 'roadie-no-such-user' })
        expect(String(await resolve())).toContain('roadie-no-such-user')
      }
    } finally {
      uid.mockRestore()
      platform.mockRestore()
    }
  })

  test('a failed probe refuses the session before Pi starts', async () => {
    const provider = new PiBackendProvider({
      bin: '/nonexistent/pi', sessionDir: path.join(root, 'sessions'),
      resolveSandbox: async () => fakeSandbox(),
      probeSandbox: async () => new Error('This channel is sandboxed, and the sandbox cannot run: bwrap is not installed'),
    })
    const backend = await provider.initializeForDirectory()
    if (backend instanceof Error) throw backend
    expect(String(await backend().sessions.create({ directory: workspace }))).toContain('bwrap is not installed')
    await provider.dispose()
  })
})

/** A `pi` stand-in: records how it was started, then answers every request. */
function fakePi(): { bin: string; starts: () => Array<{ pid: number; args: string[]; sandboxed: boolean; cwd: string }> } {
  const bin = path.join(root, 'fake-pi')
  const log = path.join(root, 'starts.log')
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs')
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, args, sandboxed: process.env.ROADIE_PI_SANDBOX === '1', cwd: process.cwd() }) + '\\n')
const at = args.indexOf('--session')
const file = at >= 0 ? args[at + 1] : ${JSON.stringify(path.join(root, 'sessions'))} + '/2026-01-01T00-00-00-000Z_s1.jsonl'
if (at < 0) fs.writeFileSync(file, JSON.stringify({ type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: process.cwd() }) + '\\n')
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, type } = JSON.parse(line)
  console.log(JSON.stringify({ type: 'response', id, command: type, success: true, data: type === 'get_state' ? { sessionId: 's1', sessionFile: file } : {} }))
})
`, { mode: 0o755 })
  return { bin, starts: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []) }
}

describe('process reuse', () => {
  test('a process started without the sandbox is replaced on the next turn, and again when the settings change', async () => {
    setDataDir(path.join(root, 'data'))
    await initDatabase()
    const pi = fakePi()
    let sandbox: SessionSandbox | undefined
    const provider = new PiBackendProvider({
      bin: pi.bin, sessionDir: path.join(root, 'sessions'),
      resolveSandbox: async () => sandbox,
      probeSandbox: async () => undefined,
    })
    try {
      const { sessions } = provider.getBackend()
      const elsewhere = path.join(root, 'open')
      fs.mkdirSync(elsewhere)
      const created = await sessions.create({ directory: elsewhere })
      if (!created || created instanceof Error) throw created ?? new Error('no session')
      const turn = async () => {
        const result = await sessions.summarize!({ sessionId: created.id, directory: elsewhere, model: { providerId: 'p', modelId: 'm' } })
        if (result instanceof Error) throw result
      }
      await turn()
      expect(pi.starts().map((start) => start.sandboxed)).toEqual([false])
      expect(pi.starts()[0]!.args).toContain('--approve')

      sandbox = fakeSandbox('one')
      await turn()
      await turn()
      expect(pi.starts().map((start) => start.sandboxed)).toEqual([false, true])
      const boxed = pi.starts()[1]!
      expect(boxed.args).toContain('--no-approve')
      expect(boxed.args).not.toContain('--approve')
      expect(boxed.cwd).toBe(workspace)
      expect(() => process.kill(pi.starts()[0]!.pid, 0)).toThrow()

      sandbox = fakeSandbox('two')
      await turn()
      expect(pi.starts()).toHaveLength(3)
    } finally {
      await provider.dispose()
      await closeDatabase()
    }
  }, 20_000)
})

describe('plugins and prompt', () => {
  test('person and context_sections filters see the sandbox, cached apart from other channels', async () => {
    configure()
    const seen: unknown[] = []
    addFilter('person', (_person, { sandbox }) => {
      seen.push(sandbox)
      return { allowed: true, permissions: sandbox ? [] : ['bash:deny'], capabilities: new Set(['sessions'] as const) }
    })
    const actor = { platform: 'discord', id: 'u1' }
    await resolvePerson({ actor, context: { channelId: 'open' } })
    await resolvePerson({ actor, context: { channelId: 'boxed-thread' } })
    const sandbox = { user: 'shared-agent', writable: ['project'], network: 'none' }
    expect(seen).toEqual([undefined, sandbox])
    expect(getCachedPerson(actor, 'open')!.permissions).toEqual(['bash:deny'])
    expect(getCachedPerson(actor, 'boxed')!.permissions).toEqual([])
    clearIdentityCache(actor)
    expect(getCachedPerson(actor, 'boxed') ?? getCachedPerson(actor)).toBeUndefined()

    const requests: unknown[] = []
    addFilter('context_sections', (sections, request) => {
      requests.push(request.sandbox)
      return sections
    })
    for (const channelId of ['boxed', 'open']) {
      await requestContext({ event: 'session_start', sessionId: 's', channelId, directory: workspace } as unknown as Parameters<typeof requestContext>[0])
    }
    expect(requests).toEqual([sandbox, undefined])
  })

  test('the prompt names the writable paths and the outbox', () => {
    const text = sandboxPrompt(fakeSandbox())
    expect(text).toContain(path.join(workspace, 'project'))
    expect(text).toContain('$ROADIE_OUTBOX')
  })
})
