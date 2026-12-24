// Per-channel sandbox: runs a session's bash as another user in a private view
// of the host (channel policy `sandbox`, channel-policy.ts).
//
// Every command becomes
//
//   systemd-run --scope → setpriv → bwrap → bash -c <command>
//
// setpriv drops to the user before bwrap starts: a bwrap started by root cannot
// change to another user inside its user namespace. The scope carries the IP
// filter and is how leftover processes are found and killed.
//
// Everything fails closed: any missing requirement is an Error the backend
// turns into a refused session or a denied command, never a normal shell.
// The Pi process itself stays outside, so its file tools are denied
// (sandboxAllowsTool).

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { resolveSandboxPolicy, type SandboxPolicy } from './channel-policy.js'
import { resolveAgentAccount, type IsolatedShellAccount } from './isolated-shell.js'
import { getDataDir } from './config.js'
import { execAsync } from './exec-async.js'
import { roadieToolSchemas } from './roadie-tools.js'

/** Where the outbox of a command is mounted (`$ROADIE_OUTBOX`). */
const OUTBOX_MOUNT = '/outbox'
export const OUTBOX_MAX_FILES = 10
export const OUTBOX_MAX_BYTES = 25 * 1024 * 1024
/** systemd-resolved's stub, the one loopback address `network: public` reaches (port 53 only). */
const DNS_STUB = '127.0.0.53'
const BIN_DIRS = ['/usr/bin', '/usr/sbin', '/bin', '/sbin']

/** Non-public ranges. systemd rejects names such as `localhost` next to CIDRs. */
export const PRIVATE_CIDRS = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4',
  '::/128', '::1/128', '::ffff:0:0/96', '64:ff9b:1::/48', 'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8',
]

export type SessionSandbox = {
  policy: SandboxPolicy
  /** The configured channel directory: the Pi process's cwd. */
  directory: string
  /** `directory` with symlinks resolved; mounted at this path. */
  workspace: string
  /** Real paths mounted read-write. */
  writable: string[]
  account: IsolatedShellAccount
  /** Changes whenever a running process may no longer be reused. */
  key: string
}

export type SandboxCommand = { argv: string[]; unit: string; outbox: string }

function isInside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith('/') ? parent : `${parent}/`)
}

/** Whether a tool may run in a sandboxed session. Applied after, and over, every permission rule. */
export function sandboxAllowsTool(tool: string): boolean {
  return ['bash', 'task', 'question', 'AskUserQuestion'].includes(tool)
    || roadieToolSchemas().some((schema) => schema.name === tool)
}

/** Real paths of the writable directories; refuses any that leave the workspace. */
export function resolveWritablePaths({ workspace, writable }: { workspace: string; writable: string[] }): string[] | Error {
  const resolved: string[] = []
  for (const entry of writable) {
    let real: string
    try {
      real = fs.realpathSync(path.join(workspace, entry))
      if (!fs.statSync(real).isDirectory()) return new Error(`Sandbox writable path "${entry}" is not a directory`)
    } catch (cause) {
      return new Error(`Sandbox writable path "${entry}" does not exist in ${workspace}`, { cause })
    }
    if (real === workspace || !isInside(workspace, real)) {
      return new Error(`Sandbox writable path "${entry}" resolves outside the workspace or to the workspace itself (${real})`)
    }
    const parts = path.relative(workspace, real).split('/')
    if (parts[0] === 'uploads' || parts.includes('.pi') || parts.includes('.git')) {
      return new Error(`Sandbox writable path "${entry}" resolves to a protected path (${real})`)
    }
    resolved.push(real)
  }
  // A nested entry adds nothing, and its parent directory is writable.
  return [...new Set(resolved)].filter((dir) => !resolved.some((other) => other !== dir && isInside(other, dir)))
}

/**
 * The sandbox for a session's current channel policy; undefined when its
 * channel has none, an Error when the session must not run.
 */
export async function resolveSessionSandbox({ channelIds, directory, resolveAccount = resolveAgentAccount }: {
  channelIds: string[]
  directory: string
  /** Injectable for tests. */
  resolveAccount?: typeof resolveAgentAccount
}): Promise<SessionSandbox | undefined | Error> {
  const resolved = resolveSandboxPolicy({ channelIds, directory })
  if (!resolved) return undefined
  if (resolved instanceof Error) return refusal(resolved.message)
  const policy = resolved.sandbox
  if (process.platform !== 'linux') return refusal('it requires Linux')
  if (process.getuid?.() !== 0) return refusal('Roadie must run as root to start it')
  if (!fs.existsSync('/sys/fs/cgroup/cgroup.controllers')) return refusal('it requires cgroup v2')
  const account = await resolveAccount({ username: policy.user })
  if (account instanceof Error) return refusal(account.message)
  let workspace: string
  try {
    workspace = fs.realpathSync(resolved.directory)
    if (!fs.statSync(workspace).isDirectory()) return refusal(`${resolved.directory} is not a directory`)
  } catch {
    return refusal(`the workspace ${resolved.directory} does not exist`)
  }
  // The persistent home is mounted read-write, so it must be the user's own
  // and must not expose the workspace or anything of the bot.
  let home: string
  try {
    home = fs.realpathSync(account.home)
    const stat = fs.statSync(home)
    if (!stat.isDirectory() || stat.uid !== account.uid) return refusal(`${home} is not a home directory owned by ${policy.user}`)
  } catch {
    return refusal(`the home directory ${account.home} of ${policy.user} does not exist`)
  }
  if (isInside(home, workspace) || isInside(workspace, home)) return refusal(`the workspace and the home of ${policy.user} must not contain each other`)
  const dataDir = realpathOr(getDataDir())
  if (isInside(workspace, dataDir) || isInside(home, dataDir)) return refusal(`Roadie's data directory ${dataDir} is inside the sandbox`)
  const writable = resolveWritablePaths({ workspace, writable: policy.writable })
  if (writable instanceof Error) return refusal(writable.message)
  return {
    policy,
    directory: resolved.directory,
    workspace,
    writable,
    account: { ...account, home },
    key: JSON.stringify([account.uid, account.gid, home, workspace, writable, policy.network]),
  }
}

function refusal(reason: string): Error {
  return new Error(`This channel is sandboxed, and the sandbox cannot run: ${reason}`)
}

function realpathOr(value: string): string {
  try {
    return fs.realpathSync(value)
  } catch {
    return path.resolve(value)
  }
}

/** Every address this host answers on, including interfaces that are down. */
export function hostAddresses({ fibTrie, ifInet6 }: { fibTrie: string; ifInet6: string }): string[] {
  const v4 = [...fibTrie.matchAll(/\|-- (\d+\.\d+\.\d+\.\d+)\n\s+\/(\d+) host LOCAL/g)].map((match) => `${match[1]}/${match[2]}`)
  const v6 = ifInet6.split('\n').flatMap((line) => {
    const hex = /^[0-9a-f]{32}/.exec(line)?.[0]
    return hex ? [`${hex.match(/.{4}/g)!.join(':')}/128`] : []
  })
  return [...new Set([...v4, ...v6])]
}

function currentHostAddresses(): string[] {
  // No if_inet6 means the kernel has no IPv6.
  const ifInet6 = fs.existsSync('/proc/net/if_inet6') ? fs.readFileSync('/proc/net/if_inet6', 'utf8') : ''
  return hostAddresses({ fibTrie: fs.readFileSync('/proc/net/fib_trie', 'utf8'), ifInet6 })
}

/** nft ruleset: at the DNS stub address, the sandbox user reaches port 53 and nothing else. */
export function dnsStubRules(uid: number): string {
  const table = `inet roadie_sandbox_${uid}`
  const match = `meta skuid ${uid} ip daddr ${DNS_STUB}`
  // add + delete replaces the table in one transaction, whether or not it exists.
  return `add table ${table}
delete table ${table}
table ${table} {
  chain output {
    type filter hook output priority 0; policy accept;
    ${match} meta l4proto { tcp, udp } th dport 53 accept
    ${match} reject
  }
}
`
}

/** The full argv before the command's own `bash -c <command>`. Host paths are read, nothing is changed. */
export function sandboxArgv({ sandbox, unit, outbox, identity, bins, addresses, canExpand }: {
  sandbox: Pick<SessionSandbox, 'policy' | 'workspace' | 'writable' | 'account'>
  unit: string
  outbox: string
  /** Directory with the sandbox's own `passwd` and `group`. */
  identity: string
  bins: { 'systemd-run': string; setpriv: string; bwrap: string }
  addresses: string[]
  /** systemd-run may replace `${...}` and `$$` in the command, and must be told not to. */
  canExpand: boolean
}): string[] {
  const { policy, workspace, writable, account } = sandbox
  const isPublic = policy.network === 'public'
  // On merged-/usr systems these are symlinks into /usr.
  const system = ['/bin', '/sbin', '/lib', '/lib32', '/lib64'].flatMap((dir) => {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) return []
    return stat.isSymbolicLink() ? ['--symlink', fs.readlinkSync(dir), dir] : ['--ro-bind', dir, dir]
  })
  const etc = ['/etc/alternatives', '/etc/ssl/certs', '/etc/ssl/openssl.cnf', '/etc/pki/tls/certs', '/etc/pki/ca-trust', '/etc/ca-certificates', ...(isPublic ? ['/etc/resolv.conf'] : [])]
    .filter((file) => fs.existsSync(file))
    .flatMap((file) => ['--ro-bind', fs.realpathSync(file), file])
  // The workspace is read-only, so a missing .pi cannot appear later.
  const pi = path.join(workspace, '.pi')
  const hiddenPi = fs.lstatSync(pi, { throwIfNoEntry: false })?.isDirectory() ? ['--tmpfs', pi] : []
  const env = {
    HOME: account.home,
    USER: account.username,
    LOGNAME: account.username,
    PATH: `/usr/bin:/bin:/usr/sbin:/sbin:${account.home}/.local/bin`,
    LANG: 'C.UTF-8',
    ROADIE_OUTBOX: OUTBOX_MOUNT,
  }
  return [
    bins['systemd-run'], '--scope', '--quiet', '--collect', '--slice=system.slice', `--unit=${unit}`,
    ...(canExpand ? ['--expand-environment=no'] : []),
    ...(isPublic ? ['-p', `IPAddressAllow=${DNS_STUB}/32`, '-p', `IPAddressDeny=${[...PRIVATE_CIDRS, ...addresses].join(' ')}`] : []),
    '--',
    bins.setpriv, `--reuid=${account.uid}`, `--regid=${account.gid}`, '--clear-groups', '--no-new-privs', '--inh-caps=-all', '--',
    bins.bwrap, '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try',
    ...(isPublic ? [] : ['--unshare-net']),
    '--die-with-parent', '--new-session', '--clearenv',
    ...Object.entries(env).flatMap(([name, value]) => ['--setenv', name, value]),
    '--ro-bind', '/usr', '/usr', '--tmpfs', '/usr/local', ...system,
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', ...etc,
    ...['passwd', 'group'].flatMap((name) => ['--ro-bind', path.join(identity, name), `/etc/${name}`]),
    '--bind', account.home, account.home,
    '--ro-bind', workspace, workspace, ...hiddenPi,
    ...writable.flatMap((dir) => ['--bind', dir, dir]),
    '--bind', outbox, OUTBOX_MOUNT,
    '--chdir', workspace, '--',
  ]
}

function findBinary(name: string): string | Error {
  const found = BIN_DIRS.map((dir) => path.join(dir, name)).find((file) => fs.existsSync(file))
  return found ?? refusal(`${name} is not installed`)
}

/**
 * Newer systemd-run versions expand variables in a scope's arguments, which
 * would change the agent's command before bash sees it. Versions before 254
 * never do, and refuse the option that turns it off.
 */
function canExpandEnvironment(systemdRun: string): boolean {
  return execFileSync(systemdRun, ['--help'], { encoding: 'utf8', timeout: 10_000 }).includes('--expand-environment')
}

async function limitDnsStub(uid: number): Promise<void | Error> {
  const nft = findBinary('nft')
  if (nft instanceof Error) return nft
  return new Promise((resolve) => {
    const child = spawn(nft, ['-f', '-'], { stdio: ['pipe', 'ignore', 'pipe'], timeout: 10_000 })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    child.on('error', (cause) => resolve(refusal(`nft failed: ${cause.message}`)))
    child.on('close', (code) => resolve(code === 0 ? undefined : refusal(`nft could not limit the DNS address: ${stderr.trim()}`)))
    child.stdin.on('error', () => {})
    child.stdin.end(dnsStubRules(uid))
  })
}

/**
 * A passwd and group with only the sandbox user. Programs such as ssh refuse to
 * run for a uid without a name, and the host's own files would list its accounts.
 * Under /run, not the data directory: bwrap reads them as the sandbox user.
 */
function writeIdentity({ uid, gid, username, home }: IsolatedShellAccount): string {
  const dir = `/run/roadie-sandbox/${uid}`
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 })
  const files = {
    passwd: `${username}:x:${uid}:${gid}::${home}:/bin/bash\n`,
    group: `${username}:x:${gid}:\n`,
  }
  for (const [name, content] of Object.entries(files)) {
    // Renamed into place, so a command starting now never reads half a file.
    const temporary = path.join(dir, `.${name}-${crypto.randomUUID()}`)
    fs.writeFileSync(temporary, content, { mode: 0o644 })
    fs.chmodSync(temporary, 0o644)
    fs.renameSync(temporary, path.join(dir, name))
  }
  return dir
}

/** Set up one command: its fresh outbox, the network filter, and the wrapper argv. */
export async function prepareSandboxCommand(sandbox: SessionSandbox): Promise<SandboxCommand | Error> {
  const bins = { 'systemd-run': '', setpriv: '', bwrap: '' }
  for (const name of Object.keys(bins) as Array<keyof typeof bins>) {
    const found = findBinary(name)
    if (found instanceof Error) return found
    bins[name] = found
  }
  let outbox: string | undefined
  try {
    if (sandbox.policy.network === 'public') {
      const limited = await limitDnsStub(sandbox.account.uid)
      if (limited instanceof Error) return limited
    }
    const addresses = sandbox.policy.network === 'public' ? currentHostAddresses() : []
    const identity = writeIdentity(sandbox.account)
    // Not os.tmpdir(): the sandbox user must be able to reach it.
    outbox = fs.mkdtempSync('/var/tmp/roadie-outbox-')
    fs.chownSync(outbox, sandbox.account.uid, sandbox.account.gid)
    const unit = `roadie-sandbox-${crypto.randomUUID()}`
    return { argv: sandboxArgv({ sandbox, unit, outbox, identity, bins, addresses, canExpand: canExpandEnvironment(bins['systemd-run']) }), unit, outbox }
  } catch (cause) {
    if (outbox) fs.rmSync(outbox, { recursive: true, force: true })
    return refusal(cause instanceof Error ? cause.message : String(cause))
  }
}

/** Kill what is left of a command. False when something survived. */
async function killSandbox(unit: string): Promise<boolean> {
  const cgroup = `/sys/fs/cgroup/system.slice/${unit}.scope`
  const populated = () => {
    try {
      return !/^populated 0$/m.test(fs.readFileSync(`${cgroup}/cgroup.events`, 'utf8'))
    } catch (error) {
      return !['ENOENT', 'ENODEV'].includes((error as NodeJS.ErrnoException).code ?? '')
    }
  }
  for (let attempt = 0; attempt < 50; attempt++) {
    if (!populated()) return true
    await execAsync({ command: 'systemctl', args: ['kill', '--signal=KILL', `${unit}.scope`] }).catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return !populated()
}

/** Read the regular files of an outbox. Never follows a symlink. */
export function readOutbox(outbox: string): { files: Array<{ name: string; data: Buffer }>; skipped: string[] } {
  const files: Array<{ name: string; data: Buffer }> = []
  const skipped: string[] = []
  let total = 0
  for (const name of fs.readdirSync(outbox).sort()) {
    if (files.length >= OUTBOX_MAX_FILES) {
      skipped.push(`${name} (more than ${OUTBOX_MAX_FILES} files)`)
      continue
    }
    let fd: number | undefined
    try {
      // O_NONBLOCK: opening a FIFO must not hang.
      fd = fs.openSync(path.join(outbox, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      const stat = fs.fstatSync(fd)
      if (!stat.isFile()) skipped.push(`${name} (not a regular file)`)
      else if (stat.size === 0) skipped.push(`${name} (empty)`)
      else if (total + stat.size > OUTBOX_MAX_BYTES) skipped.push(`${name} (over the ${OUTBOX_MAX_BYTES / 1024 / 1024} MB limit)`)
      else {
        files.push({ name, data: fs.readFileSync(fd) })
        total += stat.size
      }
    } catch {
      skipped.push(`${name} (not a regular file)`)
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
    }
  }
  return { files, skipped }
}

/**
 * End a command: kill its leftovers, then post its outbox with `post` and
 * remove it. Returns the line for the tool output, or '' without files.
 */
export async function finishSandboxCommand({ command, post }: {
  command: Pick<SandboxCommand, 'unit' | 'outbox'>
  post?: (files: Array<{ name: string; data: Buffer }>) => Promise<void | Error>
}): Promise<string> {
  try {
    if (!await killSandbox(command.unit)) return '[Outbox: nothing posted, sandboxed processes are still running]'
    if (!post) return ''
    // Now only Roadie can change it, whatever else runs as the user.
    fs.chownSync(command.outbox, 0, 0)
    const { files, skipped } = readOutbox(command.outbox)
    const posted = files.length ? await post(files) : undefined
    const names = files.map((file) => file.name).join(', ')
    return [
      ...(files.length ? [posted instanceof Error ? `[Outbox: could not post ${names}: ${posted.message}]` : `[Outbox: posted ${names} to the thread]`] : []),
      ...(skipped.length ? [`[Outbox: skipped ${skipped.join(', ')}]`] : []),
    ].join('\n')
  } catch (error) {
    return `[Outbox: failed: ${error instanceof Error ? error.message : String(error)}]`
  } finally {
    fs.rmSync(command.outbox, { recursive: true, force: true })
  }
}

/** Run the real wrapper once and check it reports the sandbox user. */
export async function probeSandbox(sandbox: SessionSandbox): Promise<void | Error> {
  const command = await prepareSandboxCommand(sandbox)
  if (command instanceof Error) return command
  const [bin, ...args] = command.argv
  // systemd only warns when it cannot apply the IP filter. A filtered datagram
  // fails at once, so a send that works means loopback is open.
  const check = `id -u${sandbox.policy.network === 'public' ? '; (echo x > /dev/udp/127.0.0.1/9) 2>/dev/null && echo open; true' : ''}`
  const result = await execAsync({ command: bin!, args: [...args, '/usr/bin/bash', '-c', check] }, { cwd: '/', env: SANDBOX_SPAWN_ENV, timeout: 15_000 })
    .catch((error: Error & { stderr?: string }) => new Error(error.stderr?.trim() || error.message))
  await finishSandboxCommand({ command })
  if (result instanceof Error) return refusal(result.message)
  if (/^open$/m.test(result.stdout)) return refusal('the network filter does not block loopback (needs systemd with BPF support)')
  if (result.stdout.trim() !== String(sandbox.account.uid)) {
    return refusal(`its test command ran as uid ${result.stdout.trim() || '(none)'}, expected ${sandbox.account.uid}`)
  }
}

/** The wrapper's own environment: bwrap's stays readable at /proc/1/environ inside. */
export const SANDBOX_SPAWN_ENV = { PATH: BIN_DIRS.join(':') }

const CONTEXT_FILE_NAMES = ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']

/**
 * Whether Pi may load the workspace's context file. Pi follows symlinks as
 * root, so one that leaves the workspace, or passes through a path the sandbox
 * can write to, would hand it any host file. Pi reads the first that exists.
 */
export function contextFileIsSafe({ workspace, writable }: Pick<SessionSandbox, 'workspace' | 'writable'>): boolean {
  for (const name of CONTEXT_FILE_NAMES) {
    const file = path.join(workspace, name)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (stat?.isFile()) return true
    if (!stat?.isSymbolicLink()) continue
    const target = path.resolve(workspace, fs.readlinkSync(file))
    if (realpathOr(target) !== target || !isInside(workspace, target) || writable.some((dir) => isInside(dir, target))) return false
  }
  return true
}

/** What the model must know; added to the system prompt of every run. */
export function sandboxPrompt({ policy, workspace }: Pick<SessionSandbox, 'policy' | 'workspace'>): string {
  const writable = policy.writable.length
    ? `You can create, change and delete files in: ${policy.writable.map((dir) => path.join(workspace, dir)).join(', ')}. When someone asks for a change there, make it.`
    : 'No workspace path is writable.'
  return `## Sandbox

This channel is sandboxed. This section overrides other instructions about tools, the \`roadie\` CLI and read-only access.

- bash runs as the user "${policy.user}" in an isolated sandbox. The workspace ${workspace} is readable. ${writable} Your home directory ($HOME) persists; /tmp lasts for one command.
- The file tools (read, edit, write, grep, find, ls) and MCP tools are off. Use bash to read, search and edit files.
- To post files in this thread, copy them to the directory $ROADIE_OUTBOX in a bash command. They are posted when that command ends (up to ${OUTBOX_MAX_FILES} files, ${OUTBOX_MAX_BYTES / 1024 / 1024} MB together); the tool output says which.
- ${policy.network === 'public' ? 'bash can reach the public internet, but not localhost or private networks.' : 'bash has no network access.'}
- bash has no \`roadie\` CLI, no host credentials and no other host files. Background processes end with their command.`
}
