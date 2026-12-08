// Terminal commands for managing credential pools.
// Phase 1a/1b operate on the shared pool by default; phase 2a adds --pool so
// per-person servers can manage other pools:
//   roadie credentials list [--pool <id>]
//   roadie credentials add-key --provider <anthropic|openai|...> [--label] [--pool <id>]
//   roadie credentials add-access-token --provider <openai-codex|anthropic|xai> [--label] [--pool <id>]   ({access, expires} on stdin)
//   roadie credentials login <anthropic|openai-codex> [--label] [--pool <id>]
//   roadie credentials remove <id> [--pool <id>]
//   roadie credentials rotation set <name> <provider/model>... [--pool <id>] [--hidden|--shown]
//   roadie credentials import-subrouter [--dry-run] [--subrouter-home <dir>]
//   roadie credentials import-opencode --opencode-data <dir> [--pool <id>] [--dry-run]
//   roadie credentials mcp set --person <key> --credential <name>   (OAuth token JSON on stdin)
//   roadie credentials mcp list --person <key>
//   roadie credentials mcp remove --person <key> --credential <name>
//   roadie credentials client add <name> [--pools <id,id>] [--admin]   (prints the key once)
//   roadie credentials client list
//   roadie credentials client remove <name>
//   roadie credentials client pi-agent-dir <dir> --base-url <url> [--pools <id,id>]
//   roadie credentials serve [--host <addr>] [--port <n>]   (headless pool host, #226)
// list, add-key, login, remove, move (reorder) and rotation set go through
// the PoolAccounts seam: this host's pool, or the pool host's admin API when
// ROADIE_POOL_URL is set (#238). API keys are read from stdin (never argv); no
// key or token is ever printed. `list` shows an OAuth account's access expiry
// instead, and marks accounts without a refresh token `externally refreshed`.
import { goke } from 'goke'
import fs from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { createLogger, LogPrefix } from '../logger.js'
import { getDataDir } from '../config.js'
import {
  isPoolOAuthProvider,
  type PoolAccountView,
} from '../credentials/pool-accounts.js'
import { isAgentMode, runAgentOperatorRequest } from '../agent-remote.js'
import {
  formatSubrouterImportReport,
  importSubrouterCredentials,
} from '../credentials/import-subrouter.js'
import {
  formatOpencodeImportReport,
  importOpencodeCredentials,
} from '../credentials/import-opencode.js'
import {
  listPersonMcpCredentials,
  removePersonMcpToken,
  setPersonMcpToken,
} from '../credentials/person-mcp-store.js'
import { readPoolClients, removePoolClient } from '../credentials/pool-clients.js'
import { exitWithError, poolAccounts, poolHostCommands, resolvePoolId } from './credentials-pool-host.js'
import { formatPoolUsage } from '../credentials/pool-usage-format.js'

const cliLogger = createLogger(LogPrefix.CLI)
const cli = goke()

/** One-line summary of a secret-free account view. */
function describeAccount(account: PoolAccountView, now: number): string {
  const parts: string[] = [account.id, account.provider, account.type]
  if (account.expiresAt) {
    parts.push(Date.parse(account.expiresAt) <= now ? `expires ${account.expiresAt} (expired)` : `expires ${account.expiresAt}`)
  }
  if (account.externallyRefreshed) parts.push('externally refreshed')
  if (account.baseURL) parts.push(account.baseURL)
  const name = account.name ?? account.label
  if (name) parts.push(name)
  parts.push(`added ${account.addedAt}`)
  if (account.lastUsed) parts.push(`last used ${account.lastUsed}`)
  if (typeof account.coolingUntil === 'number' && account.coolingUntil > now) {
    parts.push(`cooling ${Math.ceil((account.coolingUntil - now) / 1000)}s`)
  }
  return parts.join(' | ')
}

/** Credential pool management is operator-only: agent shells never read pool files. */
async function refuseAgentMode(): Promise<void> {
  if (isAgentMode()) process.exit(await runAgentOperatorRequest(process.argv.slice(2)))
}

// The headless pool verbs (serve, client add, client pi-agent-dir, add-key,
// add-access-token, rotation set) live in ./credentials-pool-host.ts, shared
// with the standalone pool host bundle.
cli.use(poolHostCommands({ guard: refuseAgentMode }))

cli
  .command('credentials usage', 'Report per-account plan usage and reset without inference')
  .option('--pool <id>', 'Pool to probe (default: shared)')
  .option('--json', 'Print the capacity object as JSON')
  .action(async (options) => {
    await refuseAgentMode()
    const accounts = poolAccounts()
    const report = await accounts.usage({ poolId: resolvePoolId(options.pool) })
    if (report instanceof Error) exitWithError(report.message)
    if (options.json) {
      cliLogger.log(JSON.stringify(report))
      return
    }
    for (const line of formatPoolUsage({ report, location: accounts.location })) cliLogger.log(line)
  })

cli
  .command('credentials list', 'List the accounts and rotations in a credential pool (default: shared)')
  .option('--pool <id>', 'Pool to list (default: shared)')
  .action(async (options) => {
    await refuseAgentMode()
    const poolId = resolvePoolId(options.pool)
    const accounts = poolAccounts()
    const listing = await accounts.list({ poolId })
    if (listing instanceof Error) exitWithError(listing.message)
    const where = accounts.location === 'local' ? '' : ` on ${accounts.location}`
    const now = Date.now()
    if (listing.accounts.length === 0) {
      cliLogger.log(`Pool ${poolId}${where} has no accounts`)
    } else {
      cliLogger.log(`Pool ${poolId}${where} accounts:`)
      for (const account of listing.accounts) cliLogger.log(describeAccount(account, now))
    }

    const rotations = listing.rotations
    const rotationNames = Object.keys(rotations).sort()
    if (rotationNames.length === 0) {
      cliLogger.log(`Pool ${poolId} has no rotations`)
      process.exit(0)
    }
    cliLogger.log(`Pool ${poolId} rotations:`)
    for (const name of rotationNames) {
      const rotation = rotations[name]!
      cliLogger.log(`${name}: ${rotation.entries.join(' ')}${rotation.description ? ` — ${rotation.description}` : ''}${rotation.hidden ? ' (hidden)' : ''}`)
    }
    process.exit(0)
  })

cli
  .command(
    'credentials login <provider>',
    'Log in an OAuth subscription account and add it to a credential pool (default: shared): anthropic (Claude Pro/Max) or openai-codex (ChatGPT).',
  )
  .option('--label <label>', 'Optional human-readable label for the account')
  .option('--pool <id>', 'Pool to add the account to (default: shared)')
  .action(async (provider: string, options) => {
    await refuseAgentMode()
    if (!isPoolOAuthProvider(provider)) {
      exitWithError(`Unsupported OAuth provider: ${provider}. Use anthropic or openai-codex.`)
    }
    const poolId = resolvePoolId(options.pool)
    const accounts = poolAccounts()
    const flow = await accounts.startOAuth({ poolId, provider, ...(options.label && { label: options.label }) })
    if (flow instanceof Error) exitWithError(flow.message)
    // The browser redirects to a localhost page nothing listens on; the code
    // and state stay visible in the address bar for pasting.
    cliLogger.log('Open this URL in your browser and sign in with the account to add:')
    cliLogger.log(flow.authorizeUrl)
    cliLogger.log('Then paste the code#state or the full redirect URL:')
    const readline = createInterface({ input: process.stdin })
    const pasted = await readline.question('')
    readline.close()
    if (!pasted.trim()) exitWithError('No authorization code received')
    const added = await accounts.completeOAuth({ poolId, flowId: flow.flowId, input: pasted })
    if (added instanceof Error) exitWithError(added.message)
    cliLogger.log(
      `Added ${added.account.provider} oauth account ${added.account.id}${added.account.expiresAt ? ` (access expires ${added.account.expiresAt})` : ''} to pool ${poolId}`,
    )
    if (added.note) cliLogger.warn(added.note)
    process.exit(0)
  })

cli
  .command(
    'credentials import-subrouter',
    'Import subrouter accounts and presets into the shared credential pool. Read-only on subrouter files: they are never written, moved or deleted.',
  )
  .option('--dry-run', 'Print the import plan without writing anything')
  .option(
    '--subrouter-home <dir>',
    'Subrouter home directory (default: $SUBROUTER_HOME, then ~/.subrouter)',
  )
  .action(async (options) => {
    await refuseAgentMode()
    const result = await importSubrouterCredentials({
      dataDir: getDataDir(),
      ...(options.subrouterHome && { subrouterHome: options.subrouterHome }),
      dryRun: options.dryRun === true,
    })
    if (result instanceof Error) exitWithError(result.message)
    for (const line of formatSubrouterImportReport(result)) {
      cliLogger.log(line)
    }
    process.exit(0)
  })

cli
  .command(
    'credentials import-opencode',
    'Import credentials from an OpenCode install (auth.json and <provider>-oauth-accounts.json rotation files) into a credential pool (default: shared), so existing logins carry over without signing in again. Read-only on OpenCode files: they are never written, moved or deleted.',
  )
  .option(
    '--opencode-data <dir>',
    'OpenCode data directory holding auth.json (e.g. ~/.local/share/opencode)',
  )
  .option('--pool <id>', 'Pool to add the accounts to (default: shared)')
  .option('--dry-run', 'Print the import plan without writing anything')
  .action(async (options) => {
    await refuseAgentMode()
    const result = await importOpencodeCredentials({
      dataDir: getDataDir(),
      poolId: resolvePoolId(options.pool),
      opencodeData: options.opencodeData,
      dryRun: options.dryRun === true,
    })
    if (result instanceof Error) exitWithError(result.message)
    for (const line of formatOpencodeImportReport(result)) {
      cliLogger.log(line)
    }
    process.exit(0)
  })

cli
  .command('credentials remove <id>', 'Remove an account from a credential pool (default: shared) by id')
  .option('--pool <id>', 'Pool to remove the account from (default: shared)')
  .action(async (id: string, options) => {
    await refuseAgentMode()
    const poolId = resolvePoolId(options.pool)
    const removed = await poolAccounts().remove({ poolId, accountId: id })
    if (removed instanceof Error) exitWithError(removed.message)
    if (!removed) exitWithError(`Account ${id} not found in pool ${poolId}`)
    cliLogger.log(`Removed account ${id} from pool ${poolId}`)
    process.exit(0)
  })

function requirePersonKey(person: string | undefined): string {
  const key = person?.trim()
  if (!key) exitWithError('--person is required: the person filter personId, or <platform>:<actorId>')
  return key
}

cli
  .command(
    'credentials mcp set',
    'Store a person\'s own OAuth token for an MCP server. Token JSON on stdin: {"access_token","refresh_token","expires_in","token_endpoint","client_id","client_secret"} (only access_token is required)',
  )
  .option('--person <key>', 'Person key: the person filter personId, or <platform>:<actorId>')
  .option('--credential <name>', 'Credential name referenced by the person filter mcpServers entry (default: the server name)')
  .action(async (options) => {
    await refuseAgentMode()
    const personKey = requirePersonKey(options.person)
    const credential = options.credential?.trim()
    if (!credential) exitWithError('--credential is required')
    if (process.stdin.isTTY) {
      exitWithError('Pipe the token JSON on stdin: cat token.json | roadie credentials mcp set --person <key> --credential <name>')
    }
    const raw = (() => {
      try {
        return JSON.parse(fs.readFileSync(0, 'utf8')) as unknown
      } catch (cause) {
        return new Error('Stdin must be a JSON object', { cause })
      }
    })()
    if (raw instanceof Error) exitWithError(raw.message)
    const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const str = (field: string) => (typeof record[field] === 'string' && record[field] ? (record[field] as string) : undefined)
    const access = str('access_token')
    if (!access) exitWithError('Token JSON needs an access_token')
    const expiresIn = typeof record.expires_in === 'number' && record.expires_in > 0 ? record.expires_in : undefined
    const result = await setPersonMcpToken({
      dataDir: getDataDir(),
      personKey,
      credential,
      token: {
        access,
        ...(expiresIn && { expires: Date.now() + expiresIn * 1000 }),
        ...(str('refresh_token') && { refresh: str('refresh_token')! }),
        ...(str('token_endpoint') && { tokenEndpoint: str('token_endpoint')! }),
        ...(str('client_id') && { clientId: str('client_id')! }),
        ...(str('client_secret') && { clientSecret: str('client_secret')! }),
      },
    })
    if (result instanceof Error) exitWithError(result.message)
    cliLogger.log(`Stored MCP credential ${credential} for ${personKey}`)
    process.exit(0)
  })

cli
  .command('credentials mcp list', 'List the MCP credential names stored for a person (never the tokens)')
  .option('--person <key>', 'Person key: the person filter personId, or <platform>:<actorId>')
  .action(async (options) => {
    await refuseAgentMode()
    const personKey = requirePersonKey(options.person)
    const names = listPersonMcpCredentials({ dataDir: getDataDir(), personKey })
    cliLogger.log(names.length === 0 ? `No MCP credentials stored for ${personKey}` : names.join('\n'))
    process.exit(0)
  })

cli
  .command('credentials mcp remove', 'Remove a person\'s stored MCP credential')
  .option('--person <key>', 'Person key: the person filter personId, or <platform>:<actorId>')
  .option('--credential <name>', 'Credential name to remove')
  .action(async (options) => {
    await refuseAgentMode()
    const personKey = requirePersonKey(options.person)
    const credential = options.credential?.trim()
    if (!credential) exitWithError('--credential is required')
    const removed = await removePersonMcpToken({ dataDir: getDataDir(), personKey, credential })
    if (removed instanceof Error) exitWithError(removed.message)
    if (!removed) exitWithError(`No MCP credential ${credential} for ${personKey}`)
    cliLogger.log(`Removed MCP credential ${credential} for ${personKey}`)
    process.exit(0)
  })

cli
  .command('credentials client list', 'List registered external pool clients (never their keys)')
  .action(async () => {
    await refuseAgentMode()
    const clients = readPoolClients(getDataDir())
    if (clients instanceof Error) exitWithError(clients.message)
    if (clients.length === 0) cliLogger.log('No pool clients registered.')
    for (const client of clients) {
      cliLogger.log(`${client.name}  pools: ${client.pools.join(', ')}${client.admin ? '  admin' : ''}  created ${new Date(client.createdAt).toISOString()}`)
    }
    process.exit(0)
  })

cli
  .command('credentials client remove <name>', 'Revoke an external pool client; its key stops working on the next request')
  .action(async (name: string) => {
    await refuseAgentMode()
    const removed = removePoolClient({ dataDir: getDataDir(), name })
    if (removed instanceof Error) exitWithError(removed.message)
    if (!removed) exitWithError(`Pool client ${name} not found`)
    cliLogger.log(`Removed pool client ${name}`)
    process.exit(0)
  })

export default cli
