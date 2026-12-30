// The headless credential pool verbs (#226, #530): what a pool host needs to
// serve registered clients, with no chat platform, bot database or agent
// backend.
//   roadie credentials serve [--host <addr>] [--port <n>]
//   roadie credentials client add <name> [--pools <id,id>] [--admin]   (prints the key once)
//   roadie credentials client pi-agent-dir <dir> --base-url <url> [--pools <id,id>]
//   roadie credentials add-key --provider <provider> [--base-url] [--label] [--pool <id>]   (key on stdin)
//   roadie credentials add-access-token --provider <openai-codex|anthropic|xai> [--label] [--pool <id>]   ({access, expires} on stdin)
//   roadie credentials rotation set <name> <provider/model>... [--pool <id>] [--description] [--hidden|--shown]
//
// `roadie credentials` (./credentials.ts) adds these to its own commands, and
// the standalone pool host bundle (credentials/pool-host-standalone.ts,
// scripts/build-pool-host.ts) serves them alone. Keep this module's imports
// light for the bundle: nothing that loads the chat platform, the bot
// database or the agent backend (no cli-runner.ts, no agent-remote.ts).
// The data dir is ROADIE_DATA_DIR (default ~/.roadie), via getDataDir().
import { goke } from 'goke'
import fs from 'node:fs'
import { createLogger, LogPrefix } from '../logger.js'
import { getDataDir } from '../config.js'
import { isValidPoolId, SHARED_POOL_ID } from '../credentials/store.js'
import {
  POOL_OAUTH_PROVIDERS,
  importPoolAccessToken,
  isPoolOAuthProvider,
  resolvePoolAccounts,
  type PoolAccounts,
} from '../credentials/pool-accounts.js'
import { addPoolClient, readPoolClients } from '../credentials/pool-clients.js'
import { resolvePoolServeAddress, servePool } from '../credentials/serve.js'
import { writePiPoolAgentDir } from '../agent-backend/pi/pool.js'
import { poolCatalog } from '../credentials/messages-proxy.js'
import { poolModelCache } from '../credentials/pool-models.js'

// Same value as EXIT_NO_RESTART in cli-runner.ts, which is too heavy to import here.
const EXIT_NO_RESTART = 64

const cliLogger = createLogger(LogPrefix.CLI)

export function exitWithError(message: string): never {
  cliLogger.error(message)
  process.exit(EXIT_NO_RESTART)
}

/** Resolve --pool (default `shared`), exiting when the id is malformed. */
export function resolvePoolId(poolId: string | undefined): string {
  const value = poolId?.trim() || SHARED_POOL_ID
  if (!isValidPoolId(value)) {
    exitWithError(
      `Invalid pool id: ${value}. Use lowercase letters, digits, dots, dashes, colons or underscores (max 128 chars).`,
    )
  }
  return value
}

/** Parse `--pools a,b` into validated pool ids (default: shared). */
export function resolvePoolIds(value: string | undefined): string[] {
  const ids = (value ?? '').split(',').map((id) => id.trim()).filter(Boolean)
  return (ids.length > 0 ? ids : [SHARED_POOL_ID]).map((id) => resolvePoolId(id))
}

/**
 * The account seam: this host's pool, or the pool host's admin API when
 * ROADIE_POOL_URL is set (ROADIE_POOL_ADMIN_KEY_FILE holds an admin key, #238).
 */
export function poolAccounts(): PoolAccounts {
  const accounts = resolvePoolAccounts({ env: process.env, dataDir: getDataDir() })
  if (accounts instanceof Error) exitWithError(accounts.message)
  return accounts
}

/** Read all of stdin, exiting with `hint` when it is a terminal. */
function readStdin(hint: string): string {
  if (process.stdin.isTTY) exitWithError(hint)
  try {
    return fs.readFileSync(0, 'utf8')
  } catch {
    exitWithError('Failed to read stdin')
  }
}

/**
 * The pool host commands. `guard` runs before every action: `roadie
 * credentials` passes its agent-mode refusal; the standalone bundle has none.
 */
export function poolHostCommands({ guard = async () => {} }: { guard?: () => Promise<void> } = {}) {
  const cli = goke()

  cli
    .command(
      'credentials add-key',
      'Add an API key account to a credential pool (default: shared). The key is read from stdin: echo <key> | roadie credentials add-key --provider <provider>',
    )
    .option('--provider <provider>', 'Provider the key belongs to, as named in the models.dev catalog (anthropic, zai-coding-plan, groq, ...)')
    .option('--base-url <url>', 'Optional base URL override for custom or self-hosted endpoints (wins over the models.dev catalog)')
    .option('--label <label>', 'Optional human-readable label for the account')
    .option('--pool <id>', 'Pool to add the account to (default: shared)')
    .action(async (options) => {
      await guard()
      const poolId = resolvePoolId(options.pool)
      const provider = options.provider?.trim()
      if (!provider) {
        exitWithError('Provider is required. Use --provider <anthropic|zai-coding-plan|groq|...>')
      }
      const key = readStdin('Pipe the API key on stdin: echo <key> | roadie credentials add-key --provider <provider>').trim()
      if (!key) exitWithError('No API key received on stdin')

      // The seam checks the free-text provider against the models.dev catalog;
      // an explicit --base-url bypasses the check (custom endpoints are exactly
      // the case the catalog cannot know).
      const added = await poolAccounts().addApiKey({
        poolId,
        provider,
        key,
        ...(options.baseUrl && { baseURL: options.baseUrl }),
        ...(options.label && { label: options.label }),
      })
      if (added instanceof Error) exitWithError(added.message)
      cliLogger.log(`Added ${added.account.provider} account ${added.account.id} to pool ${poolId}`)
      if (added.note) cliLogger.warn(added.note)
      process.exit(0)
    })

  cli
    .command(
      'credentials add-access-token',
      `Add an externally refreshed OAuth account to this host's credential pool (default: shared): JSON {"access": "...", "expires": <epoch ms>} on stdin. The pool never refreshes it; it is served until it expires. Importing again for the same account replaces the token in place. Providers: ${POOL_OAUTH_PROVIDERS.join(', ')}.`,
    )
    .option('--provider <provider>', `OAuth provider of the token (${POOL_OAUTH_PROVIDERS.join(', ')})`)
    .option('--label <label>', 'Optional label; for anthropic and xai, a re-import with the same label replaces the token')
    .option('--pool <id>', 'Pool to add the account to (default: shared)')
    .action(async (options) => {
      await guard()
      const poolId = resolvePoolId(options.pool)
      const provider = options.provider?.trim()
      if (!isPoolOAuthProvider(provider)) {
        exitWithError(`--provider must be one of ${POOL_OAUTH_PROVIDERS.join(', ')}`)
      }
      if (process.env['ROADIE_POOL_URL']?.trim()) {
        exitWithError('add-access-token writes this host\'s own pool; run it on the pool host (ROADIE_POOL_URL is set).')
      }
      const text = readStdin('Pipe the token JSON on stdin: echo \'{"access":"...","expires":<ms>}\' | roadie credentials add-access-token --provider <provider>')
      const record = (() => {
        try {
          const parsed = JSON.parse(text) as unknown
          return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
        } catch {
          return undefined
        }
      })()
      if (!record) exitWithError('Stdin must be a JSON object: {"access": "...", "expires": <epoch ms>}')
      const access = typeof record.access === 'string' ? record.access.trim() : ''
      if (!access) exitWithError('Token JSON needs a non-empty "access"')
      if (typeof record.expires !== 'number') exitWithError('Token JSON needs "expires" as epoch milliseconds')
      const result = await importPoolAccessToken({
        dataDir: getDataDir(),
        poolId,
        provider,
        access,
        expires: record.expires,
        ...(options.label && { label: options.label }),
      })
      if (result instanceof Error) exitWithError(result.message)
      cliLogger.log(
        `${result.replaced ? 'Replaced the access token of' : 'Added'} externally refreshed ${result.account.provider} account ${result.account.id} (access expires ${result.account.expiresAt}) ${result.replaced ? 'in' : 'to'} pool ${poolId}`,
      )
      if (result.note) cliLogger.warn(result.note)
      process.exit(0)
    })

  cli
    .command(
      'credentials rotation set <name> [...models]',
      'Set (or replace) a named rotation in a credential pool (default: shared) as ordered provider/model entries. Empty list removes the rotation.',
    )
    .option('--pool <id>', 'Pool to set the rotation in (default: shared)')
    .option('--description <text>', 'When to use this rotation (empty string clears; omitted preserves)')
    .option('--hidden', 'Hide the rotation from the /model picker; it stays routable (roadie/<name>, ROADIE_PI_MODEL, cooks) (#343)')
    .option('--shown', 'Show the rotation in the /model picker again (undoes --hidden)')
    .action(async (name: string, models: string[] | undefined, options) => {
      await guard()
      const poolId = resolvePoolId(options.pool)
      const entries = models ?? []
      if (options.hidden === true && options.shown === true) {
        exitWithError('Pass --hidden or --shown, not both')
      }
      // Neither flag preserves the current value, matching --description.
      const hidden = options.hidden === true ? true : options.shown === true ? false : undefined
      const accounts = poolAccounts()
      const result = await accounts.setRotation({ poolId, name, entries, description: options.description, hidden })
      if (result instanceof Error) exitWithError(result.message)
      const where = accounts.location === 'local' ? '' : ` on ${accounts.location}`
      if (entries.length === 0) {
        cliLogger.log(`Removed rotation ${name} from pool ${poolId}${where}`)
      } else {
        cliLogger.log(`Set rotation ${name} in pool ${poolId}${where}: ${entries.join(' ')}${hidden === true ? ' (hidden)' : ''}`)
      }
      process.exit(0)
    })

  cli
    .command(
      'credentials client add <name>',
      'Register an external pool client (e.g. a Homeboy Pi runner). Prints its key once; Roadie stores only a hash. The client sends it as x-roadie-key to the pool proxy (ROADIE_POOL_PROXY_PORT).',
    )
    .option('--pools <ids>', 'Comma-separated pools the client bills to (default: shared)')
    .option('--admin', "Also let the client manage its pools' accounts through the pool host admin API (a remote bot's ROADIE_POOL_ADMIN_KEY_FILE)")
    .action(async (name: string, options) => {
      await guard()
      const added = addPoolClient({ dataDir: getDataDir(), name, pools: resolvePoolIds(options.pools), admin: options.admin === true })
      if (added instanceof Error) exitWithError(added.message)
      cliLogger.log(`Registered ${added.client.admin ? 'admin ' : ''}pool client ${added.client.name} (pools: ${added.client.pools.join(', ')})`)
      cliLogger.log('Key (shown once; store it with the client, e.g. as ROADIE_PI_KEY):')
      process.stdout.write(`${added.key}\n`)
      cliLogger.log('Restart Roadie so the pool proxy starts for registered clients.')
      process.exit(0)
    })

  cli
    .command(
      'credentials client pi-agent-dir <dir>',
      'Write a Pi agent dir (models.json) whose roadie provider points at the pool proxy, one model per rotation. Copy it to the client and set PI_CODING_AGENT_DIR and ROADIE_PI_KEY there.',
    )
    .option('--base-url <url>', 'Pool proxy URL as the client reaches it (e.g. http://127.0.0.1:47120)')
    .option('--pools <ids>', 'Pools whose rotations to offer (default: shared)')
    .action(async (dir: string, options) => {
      await guard()
      const baseUrl = String(options.baseUrl ?? '').trim()
      if (!/^https?:\/\/[^\s]+$/.test(baseUrl)) exitWithError('--base-url must be an http(s) URL')
      const dataDir = getDataDir()
      const poolIds = resolvePoolIds(options.pools)
      const metadata = poolModelCache({ dataDir })
      await metadata.warm(poolIds, { waitForRefresh: true })
      const catalog = poolCatalog({ dataDir, poolIds, catalog: metadata.fallback() })
      if (Object.keys(catalog.rotations).length === 0) exitWithError(`Pools ${poolIds.join(', ')} have no rotation`)
      writePiPoolAgentDir({ agentDir: dir, baseUrl: baseUrl.replace(/\/+$/, ''), ...catalog })
      cliLogger.log(`Wrote Pi agent dir ${dir} (rotations: ${Object.keys(catalog.rotations).join(', ')})`)
      process.exit(0)
    })

  cli
    .command(
      'credentials serve',
      'Run this host as a headless credential pool: the pool proxy for registered clients, with no chat platform and no agent backend. Clients reach it with their key (x-roadie-key). Binds 127.0.0.1 unless --host or ROADIE_POOL_PROXY_HOST names another address.',
    )
    .option('--host <addr>', 'Listen address (default: ROADIE_POOL_PROXY_HOST, else 127.0.0.1)')
    .option('--port <n>', 'Listen port (default: ROADIE_POOL_PROXY_PORT; required)')
    .action(async (options) => {
      await guard()
      const address = resolvePoolServeAddress({ host: options.host, port: options.port })
      if (address instanceof Error) exitWithError(address.message)
      const proxy = await servePool({ dataDir: getDataDir(), ...address })
      if (proxy instanceof Error) exitWithError(proxy.message)
      const clients = readPoolClients(getDataDir())
      cliLogger.log(`Credential pool serving ${proxy.baseUrl} for ${clients instanceof Error ? 0 : clients.length} registered client(s)`)
      const stop = async (signal: string) => {
        cliLogger.log(`${signal}: closing the credential pool`)
        await proxy.close().catch(() => {})
        process.exit(0)
      }
      process.once('SIGTERM', () => void stop('SIGTERM'))
      process.once('SIGINT', () => void stop('SIGINT'))
      await new Promise<never>(() => {})
    })

  return cli
}
