// Per-channel policy: who the bot answers, when, whether it starts threads,
// and which directory/agent/model/capabilities a channel's sessions get.
//
// Configured by a host-written file (ROADIE_CHANNELS_CONFIG or
// --channels-config), YAML or JSON:
//
//   channels:
//     "123456789012345678":          # channel id, category id, or "*"
//       respond: always               # always | mention | never
//       who: [owner, "role:team", "user:42", "person:<host id>"]   # or "everyone"
//       threads: per-message          # per-message | existing-only | none
//       directory: /var/www/site
//       agent: build
//       model: anthropic/claude-opus-4-7
//       verbosity: text_and_essential_tools
//       capabilities: [sessions, shell, admin]
//       permissions: ["bash:deny"]
//       sandbox:                      # run the agent's bash isolated (session-sandbox.ts)
//         user: shared-agent
//         writable: [project]         # below directory
//         network: public             # none | public
//     "*":
//       respond: never
//
// Resolution walks thread → channel → category → "*" and merges fields, the
// most specific value winning. Without a config file every getter returns
// undefined and Roadie keeps its built-in per-channel settings (database
// rows, --mention-mode, role checks). With a config file, a channel that
// resolves to no policy at all is not answered.
//
// The file is re-read when its mtime changes (checked at most every 2s). An
// invalid file is reported and the last valid config stays in effect; if no
// valid config was ever loaded, no channel is answered (fail closed).

import { applyFilters, hasFilter } from './hooks.js'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import YAML from 'yaml'
import { z } from 'zod'
import { getRoadieEnv } from './config.js'
import { createLogger, LogPrefix } from './logger.js'
import type { Capability } from './identity.js'
import { VERBOSITY_LEVELS } from './schema.js'

const logger = createLogger(LogPrefix.DISCORD)

const RELOAD_CHECK_MS = 2_000

const whoEntrySchema = z.union([z.literal('owner'), z.string().regex(/^(role|user|person):.+$/)])

/**
 * A workspace path the sandbox may write to. `.pi`, `.git` and `uploads` stay
 * out: Roadie itself (as root) loads, runs or writes through them.
 */
const writablePathSchema = z.string().min(1).refine((value) => {
  if (path.isAbsolute(value) || value.includes('\0')) return false
  const parts = value.split('/').filter((part) => part && part !== '.')
  return parts.length > 0 && parts[0] !== 'uploads' && !parts.some((part) => ['..', '.pi', '.git'].includes(part))
}, 'Use a path below directory: not absolute, not ".", no "..", and not .pi, .git or uploads')

const sandboxSchema = z
  .object({
    user: z.string().regex(/^[a-z_][a-z0-9_-]*$/i, 'Use a system user name'),
    writable: z.array(writablePathSchema).default([]),
    network: z.enum(['none', 'public']).default('none'),
  })
  .strict()

const policySchema = z
  .object({
    /** Voice channel only: the text channel whose new thread orchestrates the voice session. */
    voice: z.object({ channel: z.string().min(1) }).strict().optional(),
    project: z.string().min(1).optional(),
    context: z.string().min(1).optional(),
    respond: z.enum(['always', 'mention', 'never']).optional(),
    intake: z
      .object({
        start: z.enum(['message', 'mention', 'command']).optional(),
        continue: z.enum(['starter', 'participants', 'eligible', 'mention', 'judge']).optional(),
        join: z.enum(['mention', 'message', 'never']).optional(),
        other: z.enum(['context', 'ignore']).optional(),
      })
      .strict()
      .optional(),
    who: z.union([z.literal('everyone'), z.array(whoEntrySchema).min(1)]).optional(),
    threads: z.enum(['per-message', 'existing-only', 'none']).optional(),
    turnOrder: z.array(z.string().min(1)).refine((ids) => new Set(ids).size === ids.length).optional(),
    turnTimeoutMs: z.number().int().positive().max(2_147_483_647).optional(),
    directory: z.string().min(1).optional(),
    agent: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    verbosity: z.enum(VERBOSITY_LEVELS).optional(),
    capabilities: z.array(z.enum(['sessions', 'shell', 'admin'])).optional(),
    permissions: z.array(z.string().min(1)).optional(),
    sandbox: sandboxSchema.optional(),
  })
  .strict()

const configSchema = z
  .object({
    application: z.object({
      channel: z.string().min(1),
      directory: z.string().refine(path.isAbsolute, 'Use an absolute application directory'),
    }).strict().optional(),
    projects: z.record(z.string().min(1), policySchema.omit({ project: true })).optional(),
    dm: policySchema.optional(),
    channels: z.record(z.string().min(1), policySchema),
  })
  .strict()

export type ChannelPolicy = z.infer<typeof policySchema>
export type ChannelsConfig = z.infer<typeof configSchema>
export type WhoEntry = z.infer<typeof whoEntrySchema>
export type SandboxPolicy = z.infer<typeof sandboxSchema>

export const channelBehaviors = ['always', 'mention', 'listen', 'off'] as const
export type ChannelBehavior = typeof channelBehaviors[number]

export function applyChannelBehavior(policy: ChannelPolicy, behavior: ChannelBehavior): ChannelPolicy {
  const { respond: _respond, threads: _threads, intake: _intake, ...rest } = policy
  switch (behavior) {
    case 'always': return { ...rest, respond: 'always', threads: 'per-message' }
    case 'mention': return { ...rest, respond: 'mention', threads: 'per-message' }
    case 'listen': return { ...rest, respond: 'mention', threads: 'none', intake: { start: 'mention', continue: 'mention', other: 'context' } }
    case 'off': return { ...rest, respond: 'never' }
  }
}

export function channelBehavior(policy: ChannelPolicy | null | undefined): ChannelBehavior | 'custom' {
  if (!policy) return 'custom'
  if (policy.respond === 'never') return 'off'
  const fields = { respond: policy.respond, threads: policy.threads, intake: policy.intake }
  for (const behavior of channelBehaviors) {
    const preset = applyChannelBehavior({}, behavior)
    if (isDeepStrictEqual(fields, { respond: preset.respond, threads: preset.threads, intake: preset.intake })) return behavior
  }
  return 'custom'
}

/** Returns a channel's parent id (thread → channel, channel → category). */
export type ParentResolver = (channelId: string) => string | null | undefined

let configPathOverride: string | null | undefined
// One resolver per platform (#297): several platforms can run in a process,
// each recognizing only its own namespaced channel/thread ids. The first
// resolver returning an id wins.
const parentResolvers = new Map<string, ParentResolver>()

type LoadedState = {
  path: string
  mtimeMs: number
  checkedAt: number
  config: ChannelsConfig | null // null = configured but never valid
}
let loaded: LoadedState | undefined

/** Set or clear the config path (CLI flag, tests). `undefined` = use env. */
export function setChannelsConfigPath(path: string | null | undefined) {
  configPathOverride = path
  loaded = undefined
}

export function getChannelsConfigPath(): string | undefined {
  if (configPathOverride !== undefined) return configPathOverride ?? undefined
  const fromEnv = getRoadieEnv('ROADIE_CHANNELS_CONFIG')?.trim()
  return fromEnv || undefined
}

/**
 * Register how to find a channel's parent (e.g. the Discord client cache).
 * Platforms pass their own `key` so resolvers coexist; registering the same
 * key again replaces that platform's resolver.
 */
export function setChannelParentResolver(
  resolver: ParentResolver,
  { key = 'default' }: { key?: string } = {},
) {
  parentResolvers.set(key, resolver)
}

function resolveChannelParent(channelId: string): string | null | undefined {
  for (const resolver of parentResolvers.values()) {
    const parent = resolver(channelId)
    if (parent != null) return parent
  }
  return undefined
}

/** True when a channels config file or a `channel_policy` filter is in place. */
export function isChannelPolicyConfigured(): boolean {
  return Boolean(getChannelsConfigPath()) || hasFilter('channel_policy')
}

export function parseChannelsConfig(text: string): ChannelsConfig | Error {
  let raw: unknown
  try {
    raw = YAML.parse(text)
  } catch (e) {
    return new Error(`invalid YAML/JSON: ${e instanceof Error ? e.message : String(e)}`)
  }
  const parsed = configSchema.safeParse(raw ?? {})
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return new Error(`${issue?.path.join('.') || 'config'}: ${issue?.message || 'invalid'}`)
  }
  for (const [channelId, policy] of Object.entries(parsed.data.channels)) {
    if (policy.project && !parsed.data.projects?.[policy.project]) {
      return new Error(`channels.${channelId}.project: unknown project "${policy.project}"`)
    }
  }
  if (parsed.data.dm?.project && !parsed.data.projects?.[parsed.data.dm.project]) {
    return new Error(`dm.project: unknown project "${parsed.data.dm.project}"`)
  }
  for (const [name, policy] of [
    ...Object.entries(parsed.data.projects ?? {}).map(([id, entry]) => [`projects.${id}`, entry] as const),
    ...Object.entries(parsed.data.channels).map(([id, entry]) => [`channels.${id}`, entry] as const),
    ...(parsed.data.dm ? [['dm', parsed.data.dm] as const] : []),
  ]) {
    const project = 'project' in policy && policy.project ? parsed.data.projects?.[policy.project] : undefined
    if (policy.sandbox && !policy.directory && !project?.directory && !parsed.data.application) {
      return new Error(`${name}.sandbox: requires directory`)
    }
  }
  if (parsed.data.application && !parsed.data.channels[parsed.data.application.channel]) {
    return new Error('application.channel must name an explicitly configured channel')
  }
  return parsed.data
}

function currentConfig(): ChannelsConfig | null | undefined {
  const path = getChannelsConfigPath()
  if (!path) return undefined

  const now = Date.now()
  if (loaded && loaded.path === path && now - loaded.checkedAt < RELOAD_CHECK_MS) {
    return loaded.config
  }

  let mtimeMs: number
  try {
    mtimeMs = fs.statSync(path).mtimeMs
  } catch (e) {
    if (!loaded || loaded.path !== path) {
      logger.error(`[CHANNEL POLICY] cannot read ${path}; no channel will be answered`)
      loaded = { path, mtimeMs: -1, checkedAt: now, config: null }
    } else {
      loaded.checkedAt = now
    }
    return loaded.config
  }

  if (loaded && loaded.path === path && loaded.mtimeMs === mtimeMs) {
    loaded.checkedAt = now
    return loaded.config
  }

  const result = parseChannelsConfig(fs.readFileSync(path, 'utf8'))
  const previous = loaded && loaded.path === path ? loaded.config : null
  if (result instanceof Error) {
    logger.error(
      `[CHANNEL POLICY] ${path} is invalid (${result.message}); ${previous ? 'keeping the previous config' : 'no channel will be answered'}`,
    )
    loaded = { path, mtimeMs, checkedAt: now, config: previous }
    return previous
  }
  logger.log(
    `[CHANNEL POLICY] loaded ${Object.keys(result.channels).length} policy entries from ${path}`,
  )
  loaded = { path, mtimeMs, checkedAt: now, config: result }
  return result
}

/** Channel id, then each ancestor, then "*". */
function lookupChain(channelId: string): string[] {
  const chain: string[] = []
  let current: string | null | undefined = channelId
  const seen = new Set<string>()
  while (current && !seen.has(current) && chain.length < 4) {
    seen.add(current)
    chain.push(current)
    current = resolveChannelParent(current)
  }
  chain.push('*')
  return chain
}

/**
 * Effective policy for a channel or thread, or:
 *   undefined → no config file: use Roadie's built-in settings
 *   null      → config file present but nothing matches: do not answer
 */
// Discord registers authenticated DM channel IDs before any policy lookup.
// Keep their policy isolated from channel ancestors, wildcard and host filters.
const discordDmChannels = new Set<string>()
export function registerDiscordDmChannel(channelId: string): void {
  discordDmChannels.add(channelId)
}

export function resolveDmPolicy(): ChannelPolicy | null {
  const config = currentConfig()
  const dm = config?.dm
  if (!dm) return null
  const project = dm.project ? config?.projects?.[dm.project] : undefined
  return { ...project, ...dm, threads: 'none',
    ...(project?.intake || dm.intake ? { intake: { ...project?.intake, ...dm.intake } } : {}),
  }
}

export function resolveChannelPolicy(channelId: string): ChannelPolicy | null | undefined {
  if (discordDmChannels.has(channelId)) return resolveDmPolicy()
  const config = currentConfig()
  if (config?.application && !lookupChain(channelId).some((id) => id !== '*' && config.channels[id])) {
    return null
  }
  const policy = applyFilters('channel_policy', configuredChannelPolicy(channelId), { channelId })
  if (policy && config?.application) return { ...policy, directory: config.application.directory }
  return policy
}

/** The channel's sandbox as host filters see it; undefined when it has none. */
export function channelSandbox(channelId: string | undefined): SandboxPolicy | undefined {
  return (channelId && resolveChannelPolicy(channelId)?.sandbox) || undefined
}

/** `roadie send --cwd` would move the session out of the sandboxed workspace. */
export function validateSandboxCwd(channelIds: Array<string | null | undefined>, cwd: string | undefined): Error | undefined {
  if (!cwd || !channelIds.some((id) => id && channelSandbox(id))) return undefined
  return new Error('--cwd is not available in a sandboxed channel: its sessions always work in the channel directory')
}

/**
 * The sandbox and workspace of a session, from the current policy of the
 * channels it is known by (its thread and that thread's channel). A session
 * whose channel cannot be told is refused when it works in the directory of a
 * sandboxed channel, instead of running there without the sandbox.
 */
export function resolveSandboxPolicy({ channelIds, directory }: {
  channelIds: string[]
  directory: string
}): { sandbox: SandboxPolicy; directory: string } | undefined | Error {
  if (!isChannelPolicyConfigured()) return undefined
  const config = currentConfig()
  if (config === null) return new Error('The channel policy file is invalid, so the session sandbox cannot be determined')
  for (const channelId of channelIds) {
    const policy = resolveChannelPolicy(channelId)
    if (!policy?.sandbox) continue
    // A channel_policy filter can supply a sandbox the file schema never saw.
    const parsed = sandboxSchema.safeParse(policy.sandbox)
    if (!parsed.success) return new Error(`Invalid channel sandbox: ${parsed.error.issues[0]?.message}`)
    if (!policy.directory) return new Error('The channel sandbox requires a directory')
    return { sandbox: parsed.data, directory: policy.directory }
  }
  const known = channelIds.some((id) => config?.channels[id] || discordDmChannels.has(id) || resolveChannelParent(id) != null)
  if (!known && isSandboxedDirectory(directory)) {
    return new Error(`Cannot tell which channel this session belongs to, and ${directory} is a sandboxed channel's workspace`)
  }
  return undefined
}

/** Whether any configured channel is sandboxed in this directory. */
export function isSandboxedDirectory(directory: string): boolean {
  const config = currentConfig()
  if (!config) return false
  const target = path.resolve(directory)
  return [...Object.keys(config.channels).map(configuredChannelPolicy), resolveDmPolicy()].some((policy) =>
    policy?.sandbox && [policy.directory, config.application?.directory].some((dir) => dir && path.resolve(dir) === target))
}

/** Application routing is explicit configuration, never a caller-directory lookup. */
export function resolveSendChannel(channelId?: string): string | Error {
  const config = currentConfig()
  if (config === null) return new Error('Cannot send: application channel configuration is unavailable')
  const target = channelId || config?.application?.channel
  if (!target) return new Error('Pass --channel, --thread or --session, or configure application.channel')
  if (config?.application && !config.channels[target]) {
    return new Error(`Channel ${target} is not explicitly configured for this Roadie application`)
  }
  const policy = resolveChannelPolicy(target)
  if (config && !policy) return new Error(`Channel ${target} is not configured`)
  if (config?.application && policy?.respond === 'never') return new Error(`Channel ${target} is unbound from this Roadie application`)
  return target
}

export function applicationBinding(): ChannelsConfig['application'] {
  const binding = currentConfig()?.application
  return binding ? { ...binding } : undefined
}

/** Snapshot for command routing and project selection; callers cannot mutate cached policy. */
export function channelBindingConfig(): ChannelsConfig | null | undefined {
  return structuredClone(currentConfig())
}

// One writer for the application policy. Serialized fresh reads keep different
// channel commands from overwriting each other's bindings.
let bindingWrites: Promise<unknown> = Promise.resolve()

export function setApplicationChannelBinding({ channelId, bound, application, behavior, project }: {
  channelId: string
  bound: boolean
  behavior?: ChannelBehavior
  application?: NonNullable<ChannelsConfig['application']>
  project?: string
}): Promise<{ changed: boolean } | Error> {
  const write = bindingWrites.then(() => {
    const configPath = getChannelsConfigPath()
    if (!configPath) return new Error('Configure ROADIE_CHANNELS_CONFIG before binding channels')
    let temporary: string | undefined
    try {
      // Follow an operator's config symlink without replacing the symlink itself.
      const file = fs.realpathSync(configPath)
      const stat = fs.statSync(file)
      fs.accessSync(file, fs.constants.W_OK)
      const text = fs.readFileSync(file, 'utf8')
      const config = parseChannelsConfig(text)
      if (config instanceof Error) return new Error(`Fix the channel policy before changing bindings: ${config.message}`)
      if (Boolean(config.application) !== Boolean(application) || (config.application && application &&
        (config.application.channel !== application.channel || config.application.directory !== application.directory))) {
        return new Error('Application configuration changed; run the channel command again')
      }
      if (!bound && channelId === application?.channel) return new Error('The application default cannot be unbound; change application.channel first')
      const previous = config.channels[channelId]
      const enabled = Boolean(previous && previous.respond !== 'never')
      let selectedProject: string | undefined
      if (!application) {
        const projects = Object.keys(config.projects ?? {})
        if (!projects.length) return new Error('Channels config has no projects or application block; configure one before binding channels')
        selectedProject = project ?? previous?.project ?? (projects.length === 1 ? projects[0] : undefined)
        if (bound && !selectedProject) return new Error('Choose a project with the project option; channels config has multiple projects')
        if (selectedProject && !config.projects?.[selectedProject]) return new Error(`Unknown project "${selectedProject}"; choose a configured project`)
      }
      if (!behavior && enabled === bound && (application || !project || previous?.project === project)) return { changed: false }
      const source: ChannelPolicy = application ? config.channels[application.channel]! : { project: selectedProject }
      if (application && bound && !behavior && source.respond === 'never') return new Error('Enable the application default channel policy before binding another channel')
      // Disabling is a canonical respond: never policy, so category/wildcard
      // policies cannot re-enable an unbound channel or discard its settings.
      const base = structuredClone(previous ?? source)
      const policy: ChannelPolicy = !application && bound
        ? applyChannelBehavior({ ...base, project: selectedProject }, behavior ?? 'always')
        : behavior
          ? applyChannelBehavior(base, behavior)
          : bound
            ? { ...structuredClone(source), respond: source.respond ?? 'always' }
            : { ...previous, respond: 'never' }
      if (isDeepStrictEqual(previous, policy)) return { changed: false }
      config.channels[channelId] = policy
      const document = YAML.parseDocument(text)
      document.setIn(['channels', channelId], policy)
      const contents = path.extname(file).toLowerCase() === '.json'
        ? `${JSON.stringify(config, null, 2)}\n`
        : document.toString()
      const validated = parseChannelsConfig(contents)
      if (validated instanceof Error) return validated
      if (!isDeepStrictEqual(validated, config)) return new Error('Cannot change this binding without altering an aliased policy; use an independent channel policy')
      temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`)
      fs.writeFileSync(temporary, contents, { flag: 'wx', mode: stat.mode & 0o777 })
      fs.chmodSync(temporary, stat.mode & 0o777)
      fs.chownSync(temporary, stat.uid, stat.gid)
      fs.renameSync(temporary, file)
      temporary = undefined
      loaded = undefined
      return { changed: true }
    } catch (cause) {
      return new Error('Could not persist the channel binding; the previous policy is unchanged', { cause })
    } finally {
      if (temporary) {
        try { fs.rmSync(temporary, { force: true }) } catch (cause) {
          logger.error('Could not clean up the channel policy temporary file', cause)
        }
      }
    }
  })
  bindingWrites = write.catch(() => undefined)
  return write
}

/** One runtime/context directory for an application, independent of repository work. */
export function applicationDirectory(): string | undefined {
  return currentConfig()?.application?.directory
}

export function validateApplicationDirectory(directory?: string): Error | undefined {
  const fixed = applicationDirectory()
  if (fixed && directory && path.resolve(directory) !== path.resolve(fixed)) {
    return new Error('Session directory is fixed by application.directory; use the host development workspace for repository work')
  }
  return undefined
}

function configuredChannelPolicy(channelId: string): ChannelPolicy | null | undefined {
  const config = currentConfig()
  if (config === undefined) return undefined
  if (config === null) return null

  const matches = lookupChain(channelId)
    .map((id) => config.channels[id])
    .filter((p): p is ChannelPolicy => Boolean(p))
  if (matches.length === 0) return null

  // Least specific first so more specific entries override field by field.
  // A complete named behavior replaces inherited intake as a unit. In
  // particular, mention/always must not retain a parent's listen rules.
  const channel = matches
    .reverse()
    .reduce<ChannelPolicy>(
      (acc, policy) => ({
        ...acc,
        ...policy,
        ...(channelBehavior(policy) !== 'custom'
          ? { intake: policy.intake }
          : acc.intake || policy.intake ? { intake: { ...acc.intake, ...policy.intake } } : {}),
      }),
      {},
    )
  const project = channel.project ? config.projects?.[channel.project] : undefined
  return {
    ...project,
    ...channel,
    ...(channelBehavior(channel) !== 'custom'
      ? { intake: channel.intake }
      : project?.intake || channel.intake
        ? { intake: { ...project?.intake, ...channel.intake } }
        : {}),
  }
}

/** Opaque host context shared by every channel bound to the same project. */
export function channelContextBinding(channelId: string): {
  projectId?: string
  contextId?: string
} {
  const policy = resolveChannelPolicy(channelId)
  if (!policy) return {}
  return {
    ...(policy.project ? { projectId: policy.project } : {}),
    ...(policy.context ? { contextId: policy.context } : {}),
  }
}

/**
 * Every channel id (or ancestor id, such as a category) the config lists
 * explicitly. The `*` wildcard is not a channel and is left out.
 */
export function configuredChannelIds(): string[] {
  const config = currentConfig()
  if (!config) return []
  return Object.keys(config.channels).filter((id) => id !== '*')
}

/** All explicit channel bindings for a named project or canonical directory. */
export function channelsForProject(project: string): string[] {
  const config = currentConfig()
  if (!config) return []
  return Object.keys(config.channels).filter((id) => {
    if (id === '*') return false
    const policy = configuredChannelPolicy(id)
    return policy?.project === project || policy?.directory === project
  })
}

// ── Decisions used by the message pipeline ─────────────────────────

export type RespondDecision = 'answer' | 'ignore' | 'needs-mention' | 'builtin'

/** Whether the bot should consider a message in this channel at all. */
export function decideRespond(channelId: string): RespondDecision {
  return responseForPolicy(resolveChannelPolicy(channelId))
}

export function responseForPolicy(policy: ChannelPolicy | null | undefined): RespondDecision {
  if (policy === undefined) return 'builtin'
  if (policy === null) return 'ignore'
  if (policy.capabilities && !policy.capabilities.includes('sessions')) return 'ignore'
  switch (policy.respond ?? 'always') {
    case 'never':
      return 'ignore'
    case 'mention':
      return 'needs-mention'
    default:
      return 'answer'
  }
}

export type WhoSubject = {
  userId: string
  isGuildOwner: boolean
  roleNames: string[]
  roleIds: string[]
  personId?: string
}

export function matchesWho(who: ChannelPolicy['who'], subject: WhoSubject): boolean {
  if (who === undefined || who === 'everyone') return true
  return who.some((entry) => {
    if (entry === 'owner') return subject.isGuildOwner
    const separator = entry.indexOf(':')
    const kind = entry.slice(0, separator)
    const value = entry.slice(separator + 1)
    if (kind === 'user') return subject.userId === value
    if (kind === 'person') return Boolean(subject.personId) && subject.personId === value
    if (kind === 'role') {
      return (
        subject.roleIds.includes(value) ||
        subject.roleNames.some((name) => name.toLowerCase() === value.toLowerCase())
      )
    }
    return false
  })
}

/** Whether the channel allows this speaker. True without a config file. */
export function channelAllowsSpeaker(channelId: string, subject: WhoSubject): boolean {
  const policy = resolveChannelPolicy(channelId)
  if (policy === undefined) return true
  if (policy === null) return false
  return matchesWho(policy.who, subject)
}

/**
 * Whether the channel permits a capability. True without a config file or
 * when the channel sets no `capabilities` (no channel-level cap).
 */
export function channelAllowsCapability(channelId: string, capability: Capability): boolean {
  const policy = resolveChannelPolicy(channelId)
  if (policy === undefined) return true
  if (policy === null) return false
  return !policy.capabilities || policy.capabilities.includes(capability)
}

/** Whether a new thread may be started from a channel message. */
export function channelStartsThreads(channelId: string): boolean {
  const policy = resolveChannelPolicy(channelId)
  if (!policy) return true
  return (policy.threads ?? 'per-message') === 'per-message'
}

/** True when channel messages belong to one long-running channel conversation. */
export function channelUsesChannelConversation(channelId: string): boolean {
  return resolveChannelPolicy(channelId)?.threads === 'none'
}

/** Per-channel overrides for settings Roadie otherwise stores in SQLite. */
export function channelPolicyOverrides(
  channelId: string,
): Pick<ChannelPolicy, 'directory' | 'agent' | 'model' | 'verbosity' | 'permissions'> {
  const policy = resolveChannelPolicy(channelId)
  if (!policy) return {}
  return {
    ...(policy.directory ? { directory: policy.directory } : {}),
    ...(policy.agent ? { agent: policy.agent } : {}),
    ...(policy.model ? { model: policy.model } : {}),
    ...(policy.verbosity ? { verbosity: policy.verbosity } : {}),
    ...(policy.permissions ? { permissions: policy.permissions } : {}),
  }
}
