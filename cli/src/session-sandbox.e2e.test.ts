// Root-only e2e for the channel sandbox: runs the real systemd-run → setpriv →
// bwrap wrapper. Skipped unless root on Linux with those tools and systemd.
// `nobody` with a temporary home stands in for the sandbox account.

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { finishSandboxCommand, prepareSandboxCommand, probeSandbox, resolveWritablePaths, type SessionSandbox } from './session-sandbox.js'
import { runSandboxed } from './agent-backend/pi/roadie-extension.js'
import { canRunSandbox, NOBODY, sandboxHome } from './session-sandbox-test-utils.js'

let root: string
let workspace: string
let sandbox: SessionSandbox
let posted: Array<{ name: string; data: Buffer }> = []

async function run(command: string, options: { timeout?: number; network?: 'none' | 'public' } = {}) {
  const chunks: Buffer[] = []
  let current: Exclude<Awaited<ReturnType<typeof prepareSandboxCommand>>, Error> | undefined
  const result = await runSandboxed({
    command,
    options: { onData: (data) => chunks.push(data), timeout: options.timeout ?? 20 },
    ui: {
      input: async (title) => {
        if (title === 'roadie:sandbox-prepare') {
          const prepared = await prepareSandboxCommand({ ...sandbox, policy: { ...sandbox.policy, network: options.network ?? 'none' } })
          if (prepared instanceof Error) throw prepared
          current = prepared
          return JSON.stringify(prepared)
        }
        return JSON.stringify({ output: await finishSandboxCommand({ command: current!, post: async (files) => { posted.push(...files) } }) })
      },
    },
  })
  return { ...result, output: Buffer.concat(chunks).toString() }
}

describe.skipIf(!canRunSandbox)('real sandbox', () => {
  beforeAll(() => {
    root = fs.mkdtempSync('/var/tmp/roadie-sandbox-e2e-')
    fs.chmodSync(root, 0o755)
    workspace = path.join(root, 'workspace')
    fs.mkdirSync(path.join(workspace, 'project'), { recursive: true })
    fs.mkdirSync(path.join(workspace, '.pi'))
    fs.writeFileSync(path.join(workspace, '.pi/settings.json'), '{"planted":true}')
    fs.writeFileSync(path.join(workspace, 'README.md'), 'readable')
    fs.writeFileSync(path.join(root, 'host-secret'), 'HOST-SECRET')
    fs.symlinkSync(path.join(root, 'host-secret'), path.join(workspace, 'link'))
    fs.chownSync(path.join(workspace, 'project'), NOBODY, NOBODY)
    const writable = resolveWritablePaths({ workspace, writable: ['project'] })
    if (writable instanceof Error) throw writable
    sandbox = {
      policy: { user: 'nobody', writable: ['project'], network: 'none' },
      directory: workspace,
      workspace,
      writable,
      account: { username: 'nobody', uid: NOBODY, gid: NOBODY, home: sandboxHome(root) },
      key: 'test',
    }
  })
  afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })

  test('probes, and runs as the user without capabilities or inherited environment', async () => {
    expect(await probeSandbox(sandbox)).toBeUndefined()
    expect(await probeSandbox({ ...sandbox, policy: { ...sandbox.policy, network: 'public' } })).toBeUndefined()
    process.env.ROADIE_AGENT_TOKEN = 'TOKEN-SECRET'
    const { output, exitCode } = await run('id -u; grep CapEff /proc/self/status; env; tr "\\0" "\\n" < /proc/1/environ; exit 3')
    delete process.env.ROADIE_AGENT_TOKEN
    expect(exitCode).toBe(3)
    expect(output).toMatch(new RegExp(`^${NOBODY}\\n`))
    expect(output).toMatch(/CapEff:\s+0000000000000000/)
    expect(output).not.toContain('TOKEN-SECRET')
    expect(output).not.toContain('VITEST')
  })

  test('has a user list with only its own user, which ssh needs', async () => {
    const { output, exitCode } = await run('whoami; wc -l < /etc/passwd; wc -l < /etc/group; echo x >> /etc/passwd')
    expect(output).toMatch(/^nobody\n1\n1\n/)
    expect(exitCode).not.toBe(0)
  })

  test('bash gets the command exactly as written', async () => {
    const { output } = await run("X=hi; echo \"${X} ${NOPE:-default}\"; [ $$ -gt 0 ] && echo pid; echo '`${foo}` ${bar.baz} $HOME $$'")
    expect(output).toBe('hi default\npid\n`${foo}` ${bar.baz} $HOME $$\n')
  })

  test('hides the host, workspace symlinks to it, .pi and /usr/local', async () => {
    const { output } = await run(`ls /; ls ${root}; cat link; ls -A .pi /usr/local; ls /etc; ls /home /root /var /run /opt; ls ${os.homedir()}`)
    expect(output).not.toContain('HOST-SECRET')
    expect(output).not.toContain('host-secret\n')
    expect(output).not.toContain('settings.json')
    for (const dir of ['/home', '/root', '/run', '/opt']) expect(output).toContain(`cannot access '${dir}'`)
    expect(output).not.toMatch(/^(shadow|roadie.*)$/m)
  })

  test('writes only below writable paths, home and /tmp; home persists and /tmp does not', async () => {
    const { output } = await run(`cat README.md; echo ok > project/new; echo ok > README.md; mkdir .agents; echo kept > ~/kept; echo gone > /tmp/gone; mv project moved; rm -rf .pi; echo x > /usr/x`)
    expect(output).toContain('readable')
    expect(fs.readFileSync(path.join(workspace, 'project/new'), 'utf8')).toBe('ok\n')
    expect(fs.readFileSync(path.join(workspace, 'README.md'), 'utf8')).toBe('readable')
    expect(fs.existsSync(path.join(workspace, '.agents'))).toBe(false)
    expect(fs.existsSync(path.join(workspace, '.pi/settings.json'))).toBe(true)
    expect(output.match(/Read-only file system/g)?.length).toBeGreaterThanOrEqual(3)
    expect((await run('cat ~/kept /tmp/gone')).output).toMatch(/^kept\n[\s\S]*No such file/)
  })

  test('cannot reach loopback, the DNS address beyond port 53, or host addresses', async () => {
    const server = http.createServer((_request, response) => response.end('HOST-SERVICE'))
    await new Promise<void>((resolve) => server.listen(0, '::', resolve))
    const { port } = server.address() as AddressInfo
    const addresses = Object.values(os.networkInterfaces()).flatMap((list) => list ?? []).filter((entry) => !entry.scopeid)
      .map((entry) => (entry.family === 'IPv6' ? `[${entry.address}]` : entry.address))
    const targets = [...new Set(['127.0.0.1', '127.0.0.53', '0.0.0.0', '[::1]', '[::ffff:127.0.0.1]', '169.254.169.254', ...addresses])]
    try {
      // The service answers outside the sandbox, at the DNS stub address too.
      expect(await (await fetch(`http://127.0.0.53:${port}`)).text()).toBe('HOST-SERVICE')
      for (const network of ['none', 'public'] as const) {
        const { output } = await run(targets.map((host, index) => `(curl -gs -m 2 'http://${host}:${port}' > /tmp/${index}; echo "rc=$?" >> /tmp/${index}) &`).join('\n') + '\nwait; cat /tmp/*', { network })
        expect(output).not.toContain('HOST-SERVICE')
        expect(output.match(/^rc=[1-9]\d*$/gm)).toHaveLength(targets.length)
      }
    } finally {
      server.close()
    }
  }, 30_000)

  test('posts regular outbox files only, after killing what the command left behind', async () => {
    posted = []
    const { output } = await run(`
      echo report > $ROADIE_OUTBOX/a.txt; ln -s ${root}/host-secret $ROADIE_OUTBOX/b; ln -s /etc/shadow $ROADIE_OUTBOX/c
      mkfifo $ROADIE_OUTBOX/d; mkdir $ROADIE_OUTBOX/e; truncate -s 30M $ROADIE_OUTBOX/f
      (setsid sh -c 'sleep 2; echo late > project/late' &) >/dev/null 2>&1`)
    expect(posted.map((file) => [file.name, file.data.toString()])).toEqual([['a.txt', 'report\n']])
    expect(output).toContain('posted a.txt')
    expect(output).toMatch(/skipped b \(not a regular file\), c .*, d .*, e .*, f \(over the 25 MB limit\)/)
    await new Promise((resolve) => setTimeout(resolve, 2_500))
    expect(fs.existsSync(path.join(workspace, 'project/late'))).toBe(false)
    expect((await run('ls -A $ROADIE_OUTBOX')).output).toBe('')
  }, 15_000)

  test('a timeout ends the sandboxed processes', async () => {
    const started = Date.now()
    await expect(run('sleep 30', { timeout: 1 })).rejects.toThrow('timeout:1')
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  // Needs the internet; a host without it cannot show the difference.
  test('public network reaches HTTPS', async (context) => {
    const online = await fetch('https://example.com', { signal: AbortSignal.timeout(5_000) }).catch(() => undefined)
    if (!online?.ok) return context.skip()
    const { output } = await run(`curl -sS -m 10 -o /dev/null -w '%{http_code}' https://example.com`, { network: 'public' })
    expect(output).toBe('200')
  }, 20_000)
})
