import { z } from 'zod'
import { getRoadieEnv } from './config.js'
import { createLogger, LogPrefix } from './logger.js'
import { execProvider } from './provider-command.js'

const logger = createLogger(LogPrefix.SESSION)
const mode = z.enum(['always', 'mentioned', 'never', 'judge'])
const output = z.object({
  policy: mode.optional(),
  order: z.number().finite().optional(),
  members: z.array(z.object({ id: z.string().min(1), policy: mode, order: z.number().finite() })).optional(),
})
export type ProvidedPolicy = z.infer<typeof output>
export type PolicyRequest = {
  platform: string
  guild_id: string | null
  channel_id: string
  thread_id: string | null
  message_id: string
  bot_user_id: string
  agent: string | null
}

let commandOverride: string | null | undefined
const cache = new Map<string, { expires: number; result: Promise<ProvidedPolicy | undefined> }>()

export function setPolicyProviderCommand(command: string | null | undefined): void {
  commandOverride = command
  cache.clear()
}

export function policyProviderCommand(): string | undefined {
  return commandOverride === undefined
    ? getRoadieEnv('ROADIE_POLICY_PROVIDER')?.trim() || undefined
    : commandOverride ?? undefined
}

function duration(name: string, fallback: number): number {
  const value = Number(getRoadieEnv(name))
  return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647 ? value : fallback
}

export async function requestPolicy(request: PolicyRequest): Promise<ProvidedPolicy | undefined> {
  const command = policyProviderCommand()
  if (!command) return undefined
  const { platform, guild_id, channel_id, thread_id, bot_user_id, agent } = request
  const key = JSON.stringify([command, platform, guild_id, channel_id, thread_id, bot_user_id, agent])
  const now = Date.now()
  const cached = cache.get(key)
  if (cached && cached.expires > now) return cached.result
  // Share in-flight lookups; start TTL when the command finishes.
  const entry = { expires: Infinity, result: runPolicyProvider(command, request) }
  cache.set(key, entry)
  if (cache.size > 1024) cache.delete(cache.keys().next().value!)
  try {
    return await entry.result
  } finally {
    entry.expires = Date.now() + duration('ROADIE_POLICY_PROVIDER_TTL_MS', 60_000)
  }
}

async function runPolicyProvider(command: string, request: PolicyRequest): Promise<ProvidedPolicy | undefined> {
  try {
    const raw = await execProvider({ command, input: JSON.stringify(request), timeoutMs: duration('ROADIE_POLICY_PROVIDER_TIMEOUT_MS', 3000) })
    if (raw) return output.parse(JSON.parse(raw))
  } catch {
    logger.warn(`[POLICY] provider failed for ${request.platform} channel ${request.channel_id}; using local policy`)
  }
  return undefined
}
