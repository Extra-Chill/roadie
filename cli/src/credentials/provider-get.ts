import { codexAccountId } from './adapters/openai-codex-oauth.js'
import { ensureFreshOAuthAccount, type PoolFetch } from './pool-routing.js'
import type { PoolAccount } from './store.js'

function xaiUserId(token: string): string | undefined {
  try {
    const id: unknown = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')).principal_id
    return typeof id === 'string' ? id : undefined
  } catch { return undefined }
}

/** Refresh under the pool lock before building authentication for a provider GET. */
export async function providerGetAuth({ now = Date.now(), ...options }: { dataDir: string; poolId: string; account: PoolAccount; fetchImpl: PoolFetch; now?: number }): Promise<{ token: string; headers: Record<string, string> } | Error> {
  const fresh = await ensureFreshOAuthAccount({ ...options, now })
  if (fresh instanceof Error) return fresh
  const token = fresh.type === 'oauth' ? fresh.access : fresh.key
  const headers: Record<string, string> = { accept: 'application/json' }
  if (fresh.provider === 'anthropic' && fresh.type === 'api') headers['x-api-key'] = token
  else headers.authorization = fresh.provider === 'zai-coding-plan' ? token : `Bearer ${token}`
  if (fresh.provider === 'anthropic' && fresh.type === 'oauth') headers['anthropic-beta'] = 'oauth-2025-04-20'
  if (fresh.provider === 'openai-codex') {
    const id = codexAccountId(token)
    if (id) headers['chatgpt-account-id'] = id
  }
  if (fresh.provider === 'xai') {
    headers['X-XAI-Token-Auth'] = 'xai-grok-cli'
    const id = xaiUserId(token)
    if (id) headers['x-userid'] = id
  }
  return { token, headers }
}
