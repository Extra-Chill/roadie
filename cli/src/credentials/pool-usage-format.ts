// Secret-free account naming and the pool usage report text (#509).
//
// One formatter for `roadie credentials usage` and Discord `/credentials
// usage`, and one fallback name for unlabeled accounts in every listing.

import type { PoolCapacity } from './capacity.js'
import type { PoolAccount } from './store.js'
import { codexAccountEmail } from './adapters/openai-codex-oauth.js'

/**
 * A stable, non-secret name for an account: its label, else the stored login
 * email (any provider), else the ChatGPT login email carried in a Codex
 * token's profile claim, else a short id prefix. Never a key or token.
 */
export function accountDisplayName(account: PoolAccount): string {
  const label = account.label?.trim()
  if (label) return label
  if (account.type === 'oauth' && account.email?.trim()) return account.email.trim()
  if (account.type === 'oauth' && account.provider === 'openai-codex') {
    const email = codexAccountEmail(account.access)
    if (email) return email
  }
  return `#${account.id.slice(0, 8)}`
}

/** Header plus one line per account: provider, name, state, % used and reset per window, cooling. */
export function formatPoolUsage({ report, location = 'local', now = Date.now() }: {
  report: PoolCapacity
  location?: string
  now?: number
}): string[] {
  const where = location === 'local' ? '' : ` on ${location}`
  const lines = [`Pool ${report.scope}${where}: ${report.state}${report.reset_at ? `, next reset ${report.reset_at}` : ''}`]
  if (report.accounts.length === 0) lines.push('No accounts.')
  for (const account of report.accounts) {
    const windows = account.windows
      .map((entry) => `${entry.name} ${entry.used_percent}% (resets ${entry.reset_at || 'unknown'})`)
      .join(', ')
    const parts = [account.id, account.provider, account.label, account.state, windows || 'no usage windows']
    if (account.externally_refreshed) parts.push('externally refreshed')
    if (account.cooling_until && Date.parse(account.cooling_until) > now) parts.push(`cooling until ${account.cooling_until}`)
    if (account.extra_usage) {
      parts.push(`extra usage ${account.extra_usage.enabled ? (account.extra_usage.limit_reached ? 'limit reached' : 'enabled') : 'disabled'}`)
    }
    if (account.diagnostic) parts.push(account.diagnostic)
    lines.push(parts.join(' | '))
  }
  if (report.diagnostic) lines.push(report.diagnostic)
  return lines
}
