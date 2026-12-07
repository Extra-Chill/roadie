// Credential pools phase 2b: /credentials command behavior.
//
// Modal key handling (stored in the right pool, never echoed), the OAuth
// paste flow's parsing and pending-PKCE TTL, rotation seeding for new person
// pools, and the registration gating (/credentials only when credential
// pools are on, /credentials add untouched). Uses minimal interaction doubles; the
// only key ever used here is an obviously fake test string.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { ChatInputCommandInteraction, ModalSubmitInteraction } from 'discord.js'
import {
  CREDENTIALS_APIKEY_MODAL_PREFIX,
  CREDENTIALS_CONTEXT_TTL_MS,
  CREDENTIALS_OAUTH_MODAL_PREFIX,
  createCredentialsContext,
  getCredentialsContext,
  handleCredentialsApiKeyModalSubmit,
  handleCredentialsCommand,
  handleCredentialsOAuthCodeModalSubmit,
} from '../commands/credentials.js'
import {
  buildCredentialsSlashCommand,
  buildRegistrableStaticCommands,
  buildStaticSlashCommands,
} from '../discord-command-registration.js'
import { parseManualInput } from './adapters/anthropic-oauth.js'
import {
  SHARED_POOL_ID,
  addPoolAccount,
  readPoolAccounts,
  readPoolRotations,
  markCooldown,
  seedPoolRotations,
  setPoolRotation,
} from './store.js'
import { formatPoolUsage } from './pool-usage-format.js'
import { resetCatalogCacheForTests } from './provider-catalog.js'
import { setDataDir } from '../config.js'
import { store } from '../store.js'
import { clearIdentityCache } from '../identity.js'

let dataDir: string

// Fixture models.dev catalog preset in the catalog memo
// so the add-key modal's provider validation stays hermetic (no network).
const TEST_CATALOG = {
  anthropic: { id: 'anthropic' },
  openai: { id: 'openai' },
  'zai-coding-plan': {
    id: 'zai-coding-plan',
    api: 'https://api.z.ai/api/coding/paas/v4',
  },
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-credentials-command-'))
  setDataDir(dataDir)
  clearIdentityCache()
  store.setState({ credentialsMode: 'per-person' })
  resetCatalogCacheForTests(TEST_CATALOG)
})

afterEach(() => {
  store.setState({ credentialsMode: 'global' })
  clearIdentityCache()
  resetCatalogCacheForTests()
})

// Obviously fake key: the masked suffix (ZZ22) can never appear in a
// lowercase hex account id, so "not in the reply" is assertable.
const TEST_KEY = 'sk-ant-TESTKEYQQ11ZZ22'
const USER_ID = '777000111222333444'
const OWN_POOL = 'discord:777000111222333444'

type EditReplyOptions = { content?: string }

function makeApiKeyModalInteraction({
  hash,
  key,
  baseURL = '',
  userId = USER_ID,
  admin = false,
}: {
  hash: string
  key: string
  baseURL?: string
  userId?: string
  admin?: boolean
}): { interaction: ModalSubmitInteraction; replies: string[] } {
  const replies: string[] = []
  const fields: Record<string, string> = { apikey: key, baseurl: baseURL }
  const interaction = {
    customId: `${CREDENTIALS_APIKEY_MODAL_PREFIX}${hash}`,
    fields: { getTextInputValue: (name: string) => fields[name] ?? '' },
    deferReply: async () => {},
    editReply: async (options: EditReplyOptions) => {
      replies.push(options.content ?? '')
      return {}
    },
    guild: { id: 'guild-1' },
    channelId: 'channel-1',
    user: { id: userId, displayName: 'Tester' },
    member: {
      user: { id: userId },
      roles: [],
      permissions: admin ? '8' : '0',
    },
  }
  return { interaction: interaction as unknown as ModalSubmitInteraction, replies }
}

function makeOAuthModalInteraction({
  hash,
  pasted,
  admin = false,
}: {
  hash: string
  pasted: string
  admin?: boolean
}): { interaction: ModalSubmitInteraction; replies: string[] } {
  const replies: string[] = []
  const interaction = {
    customId: `${CREDENTIALS_OAUTH_MODAL_PREFIX}${hash}`,
    fields: { getTextInputValue: (_name: string) => pasted },
    deferUpdate: async () => {},
    editReply: async (options: EditReplyOptions) => {
      replies.push(options.content ?? '')
      return {}
    },
    guild: { id: 'guild-1' },
    channelId: 'channel-1',
    user: { id: USER_ID, displayName: 'Tester' },
    member: {
      user: { id: USER_ID },
      roles: [],
      permissions: admin ? '8' : '0',
    },
  }
  return { interaction: interaction as unknown as ModalSubmitInteraction, replies }
}

describe('/credentials add modal', () => {
  test('stores the key in the caller own pool and never echoes it', async () => {
    const hash = createCredentialsContext({
      kind: 'apikey',
      provider: 'anthropic',
      shared: false,
    })
    const { interaction, replies } = makeApiKeyModalInteraction({ hash, key: TEST_KEY })
    await handleCredentialsApiKeyModalSubmit(interaction)
    expect(replies).toHaveLength(1)
    const accounts = readPoolAccounts({ dataDir, poolId: OWN_POOL })
    expect(accounts).not.toBeInstanceOf(Error)
    if (accounts instanceof Error) return
    expect(accounts).toHaveLength(1)
    expect(accounts[0]).toMatchObject({ provider: 'anthropic', type: 'api', key: TEST_KEY })
    const replyText = replies.join('\n')
    expect(replyText).not.toContain(TEST_KEY)
    expect(replyText).not.toContain('ZZ22')
    expect(replyText).toContain(OWN_POOL)
  })

  test('an admin can target the shared pool', async () => {
    const hash = createCredentialsContext({
      kind: 'apikey',
      provider: 'openai',
      shared: true,
    })
    const { interaction, replies } = makeApiKeyModalInteraction({
      hash,
      key: TEST_KEY,
      admin: true,
    })
    await handleCredentialsApiKeyModalSubmit(interaction)
    expect(replies.join('\n')).toContain(`pool ${SHARED_POOL_ID}`)
    const accounts = readPoolAccounts({ dataDir, poolId: SHARED_POOL_ID })
    expect(accounts).not.toBeInstanceOf(Error)
    if (accounts instanceof Error) return
    expect(accounts).toHaveLength(1)
    expect(accounts[0]).toMatchObject({ provider: 'openai', key: TEST_KEY })
  })

  test('re-checks shared-pool admin at submit time and refuses a non-admin', async () => {
    // The click context says "shared" (it was created for an admin click);
    // the submit re-checks permissions and must not trust it.
    const hash = createCredentialsContext({
      kind: 'apikey',
      provider: 'anthropic',
      shared: true,
    })
    const { interaction, replies } = makeApiKeyModalInteraction({ hash, key: TEST_KEY })
    await handleCredentialsApiKeyModalSubmit(interaction)
    expect(replies.join('\n')).toContain('Only server admins')
    expect(readPoolAccounts({ dataDir, poolId: SHARED_POOL_ID })).toEqual([])
    expect(readPoolAccounts({ dataDir, poolId: OWN_POOL })).toEqual([])
  })

  test('seeds the shared rotations into a new person pool once', async () => {
    await setPoolRotation({
      dataDir,
      poolId: SHARED_POOL_ID,
      name: 'default',
      entries: ['anthropic/claude-sonnet-4', 'openai/gpt-5'],
    })
    const hash = createCredentialsContext({
      kind: 'apikey',
      provider: 'anthropic',
      shared: false,
    })
    const { interaction, replies } = makeApiKeyModalInteraction({ hash, key: TEST_KEY })
    await handleCredentialsApiKeyModalSubmit(interaction)
    expect(replies.join('\n')).not.toContain('Could not copy')
    expect(readPoolRotations({ dataDir, poolId: OWN_POOL })).toEqual({
      default: ['anthropic/claude-sonnet-4', 'openai/gpt-5'],
    })
  })

  test('an unknown provider is refused with close catalog matches and nothing is stored', async () => {
    const hash = createCredentialsContext({
      kind: 'apikey',
      provider: 'zai-coding',
      shared: false,
    })
    const { interaction, replies } = makeApiKeyModalInteraction({ hash, key: TEST_KEY })
    await handleCredentialsApiKeyModalSubmit(interaction)
    const replyText = replies.join('\n')
    expect(replyText).toContain("Unknown provider 'zai-coding'")
    expect(replyText).toContain('zai-coding-plan')
    expect(readPoolAccounts({ dataDir, poolId: OWN_POOL })).toEqual([])
  })

  test('a catalog-resolvable provider is accepted', async () => {
    const hash = createCredentialsContext({
      kind: 'apikey',
      provider: 'zai-coding-plan',
      shared: false,
    })
    const { interaction } = makeApiKeyModalInteraction({ hash, key: TEST_KEY })
    await handleCredentialsApiKeyModalSubmit(interaction)
    const accounts = readPoolAccounts({ dataDir, poolId: OWN_POOL })
    expect(accounts).not.toBeInstanceOf(Error)
    if (accounts instanceof Error) return
    expect(accounts).toHaveLength(1)
    expect(accounts[0]).toMatchObject({ provider: 'zai-coding-plan', type: 'api' })
  })

  test('an optional base URL is stored on the account and skips provider validation', async () => {
    const hash = createCredentialsContext({
      kind: 'apikey',
      provider: 'my-opencode-provider',
      shared: false,
    })
    const { interaction, replies } = makeApiKeyModalInteraction({
      hash,
      key: TEST_KEY,
      baseURL: 'https://self-hosted.example.com/v1',
    })
    await handleCredentialsApiKeyModalSubmit(interaction)
    expect(replies.join('\n')).not.toContain('Unknown provider')
    const accounts = readPoolAccounts({ dataDir, poolId: OWN_POOL })
    expect(accounts).not.toBeInstanceOf(Error)
    if (accounts instanceof Error) return
    expect(accounts).toHaveLength(1)
    expect(accounts[0]).toMatchObject({
      provider: 'my-opencode-provider',
      type: 'api',
      baseURL: 'https://self-hosted.example.com/v1',
    })
  })

  test('an expired or unknown modal context is refused', async () => {
    const { interaction, replies } = makeApiKeyModalInteraction({
      hash: 'deadbeefdeadbeef',
      key: TEST_KEY,
    })
    await handleCredentialsApiKeyModalSubmit(interaction)
    expect(replies.join('\n')).toContain('expired')
    expect(readPoolAccounts({ dataDir, poolId: OWN_POOL })).toEqual([])
  })

  test('an empty key is refused', async () => {
    const hash = createCredentialsContext({
      kind: 'apikey',
      provider: 'anthropic',
      shared: false,
    })
    const { interaction, replies } = makeApiKeyModalInteraction({ hash, key: '   ' })
    await handleCredentialsApiKeyModalSubmit(interaction)
    expect(replies.join('\n')).toContain('API key is required')
    expect(readPoolAccounts({ dataDir, poolId: OWN_POOL })).toEqual([])
  })
})

describe('/credentials add paste modal', () => {
  test('parses code#state and a full redirect URL', () => {
    expect(parseManualInput('abc123#state-1')).toEqual({ code: 'abc123', state: 'state-1' })
    expect(
      parseManualInput('http://localhost:53692/callback?code=abc123&state=state-2'),
    ).toEqual({ code: 'abc123', state: 'state-2' })
  })

  test('expired login context is dropped after the TTL', () => {
    const hash = createCredentialsContext({
      kind: 'oauth',
      provider: 'anthropic',
      flowId: 'flow-1',
      shared: false,
    })
    const now = Date.now()
    expect(getCredentialsContext(hash, now + CREDENTIALS_CONTEXT_TTL_MS - 1000)).toBeDefined()
    expect(getCredentialsContext(hash, now + CREDENTIALS_CONTEXT_TTL_MS + 1000)).toBeUndefined()
  })

  test('an unknown or expired paste modal hash is refused', async () => {
    const { interaction, replies } = makeOAuthModalInteraction({
      hash: 'deadbeefdeadbeef',
      pasted: 'abc123#state-1',
    })
    await handleCredentialsOAuthCodeModalSubmit(interaction)
    expect(replies.join('\n')).toContain('expired')
  })

  test('an empty paste is refused without touching the network', async () => {
    const hash = createCredentialsContext({
      kind: 'oauth',
      provider: 'anthropic',
      flowId: 'flow-1',
      shared: false,
    })
    const { interaction, replies } = makeOAuthModalInteraction({ hash, pasted: '   ' })
    await handleCredentialsOAuthCodeModalSubmit(interaction)
    expect(replies.join('\n')).toContain('Authorization code is required')
  })
})

describe('rotation seeding for new person pools', () => {
  test('copies the shared rotations once under the same names', async () => {
    await setPoolRotation({
      dataDir,
      poolId: SHARED_POOL_ID,
      name: 'default',
      entries: ['anthropic/claude-sonnet-4'],
    })
    await setPoolRotation({
      dataDir,
      poolId: SHARED_POOL_ID,
      name: 'backup',
      entries: ['openai/gpt-5'],
    })
    expect(await seedPoolRotations({ dataDir, poolId: 'alice' })).toBe(2)
    expect(readPoolRotations({ dataDir, poolId: 'alice' })).toEqual({
      default: ['anthropic/claude-sonnet-4'],
      backup: ['openai/gpt-5'],
    })
    // Never overwrites: the second call (and any existing rotation) is a no-op.
    expect(await seedPoolRotations({ dataDir, poolId: 'alice' })).toBe(0)
  })

  test('never overwrites rotations the pool already has', async () => {
    await setPoolRotation({
      dataDir,
      poolId: SHARED_POOL_ID,
      name: 'default',
      entries: ['anthropic/claude-sonnet-4'],
    })
    await setPoolRotation({
      dataDir,
      poolId: 'alice',
      name: 'mine',
      entries: ['openai/gpt-5'],
    })
    expect(await seedPoolRotations({ dataDir, poolId: 'alice' })).toBe(0)
    expect(readPoolRotations({ dataDir, poolId: 'alice' })).toEqual({
      mine: ['openai/gpt-5'],
    })
  })

  test('is a no-op for the shared pool itself and when the source has none', async () => {
    expect(await seedPoolRotations({ dataDir, poolId: 'carol' })).toBe(0)
    expect(readPoolRotations({ dataDir, poolId: 'carol' })).toEqual({})
    await setPoolRotation({
      dataDir,
      poolId: SHARED_POOL_ID,
      name: 'default',
      entries: ['anthropic/claude-sonnet-4'],
    })
    expect(await seedPoolRotations({ dataDir, poolId: SHARED_POOL_ID })).toBe(0)
  })
})

describe('/credentials registration gating', () => {
  test('buildStaticSlashCommands never contains credentials', () => {
    expect(buildStaticSlashCommands().some((c) => c.name === 'credentials')).toBe(false)
  })

  test('buildStaticSlashCommands never contains login', () => {
    expect(buildStaticSlashCommands().some((c) => c.name === 'login')).toBe(false)
  })

  test('/credentials and /credentials add are not registered when credential pools are off', () => {
    const names = buildRegistrableStaticCommands({ credentialPoolsEnabled: false }).map((c) => c.name)
    expect(names).not.toContain('credentials')
    expect(names).not.toContain('login')
  })

  test('login is retired even when credential pools are on', () => {
    const names = buildRegistrableStaticCommands({ credentialPoolsEnabled: true }).map((c) => c.name)
    expect(names).not.toContain('login')
  })

  test('registered once when credential pools are on, with the five subcommands', () => {
    const registered = buildRegistrableStaticCommands({ credentialPoolsEnabled: true })
    expect(registered.map((c) => c.name).filter((n) => n === 'credentials')).toHaveLength(1)
    const json = buildCredentialsSlashCommand().toJSON()
    expect((json.options ?? []).map((o) => o.name)).toEqual([
      'list',
      'usage',
      'add',
      'remove',
      'reorder',
    ])
  })

  test('add only takes the shared-pool choice, never a key or provider', () => {
    type RegisteredOption = {
      name: string
      required?: boolean
      choices?: Array<{ name: string; value: string }>
    }
    const json = buildCredentialsSlashCommand().toJSON()
    for (const sub of (json.options ?? []) as unknown as RegisteredOption[]) {
      for (const option of sub.choices ? [] : ((sub as unknown as { options?: RegisteredOption[] }).options ?? [])) {
        expect(option.name).not.toBe('key')
        expect(option.name).not.toBe('apikey')
      }
    }
    const addKey = (json.options ?? []).find((o) => o.name === 'add')
    const options = ((addKey as unknown as { options?: RegisteredOption[] }).options ?? [])
    expect(options.map((o) => o.name)).toEqual(['pool'])
    expect(options[0]?.choices).toEqual([{ name: 'shared', value: 'shared' }])
  })

  test('the reorder subcommand takes an account, a 1-based position and the pool choice', () => {
    type RegisteredOption = {
      name: string
      required?: boolean
      min_value?: number
    }
    const json = buildCredentialsSlashCommand().toJSON()
    const reorder = (json.options ?? []).find((o) => o.name === 'reorder')
    expect(reorder).toBeDefined()
    const options = ((reorder as unknown as { options?: RegisteredOption[] }).options ?? [])
    expect(options.map((o) => o.name)).toEqual(['account', 'position', 'pool'])
    expect(options.find((o) => o.name === 'account')?.required).toBe(true)
    expect(options.find((o) => o.name === 'position')?.required).toBe(true)
    expect(options.find((o) => o.name === 'position')?.min_value).toBe(1)
  })
})

test('/credentials list shows rotation purpose and ordered fallbacks', async () => {
  await setPoolRotation({ dataDir, poolId: OWN_POOL, name: 'routine', entries: ['openai/fast', 'anthropic/fallback'], description: 'Routine coding' })
  const replies: string[] = []
  const interaction = {
    options: { getSubcommand: () => 'list', getString: () => null },
    deferReply: async () => {},
    editReply: async (options: EditReplyOptions) => { replies.push(options.content ?? '') },
    guild: { id: 'guild-1' }, channelId: 'channel-1',
    user: { id: USER_ID, displayName: 'Tester' },
    member: { user: { id: USER_ID }, roles: [], permissions: '0' },
  } as unknown as ChatInputCommandInteraction
  await handleCredentialsCommand({ command: interaction })
  expect(replies.join('\n')).toContain('routine: openai/fast anthropic/fallback — Routine coding')
})

describe('/credentials usage', () => {
  test('a non-admin cannot read shared pool usage; an admin sees each account, cooling and fallback name', async () => {
    const account = await addPoolAccount({ dataDir, poolId: SHARED_POOL_ID, provider: 'groq', key: TEST_KEY })
    if (account instanceof Error) throw account
    const coolingUntil = Date.now() + 600_000
    await markCooldown({ dataDir, poolId: SHARED_POOL_ID, accountId: account.id, untilMs: coolingUntil })
    const run = async (admin: boolean) => {
      const replies: string[] = []
      const interaction = {
        options: { getSubcommand: () => 'usage', getString: (name: string) => (name === 'pool' ? 'shared' : null) },
        deferReply: async () => {},
        editReply: async (options: EditReplyOptions) => { replies.push(options.content ?? '') },
        guild: { id: 'guild-1' }, channelId: 'channel-1',
        user: { id: USER_ID, displayName: 'Tester' },
        member: { user: { id: USER_ID }, roles: [], permissions: admin ? '8' : '0' },
      } as unknown as ChatInputCommandInteraction
      await handleCredentialsCommand({ command: interaction })
      return replies.join('\n')
    }
    expect(await run(false)).toContain('Only server admins')
    const reply = await run(true)
    expect(reply).toContain(`Pool ${SHARED_POOL_ID}: unmeasured`)
    expect(reply).toContain(`${account.id} | groq | #${account.id.slice(0, 8)} | unmeasured | no usage windows | cooling until ${new Date(coolingUntil).toISOString()}`)
    expect(reply).not.toContain(TEST_KEY)
  })

  test('the shared formatter renders % used and reset per plan window', () => {
    const reset = '2030-01-01T00:00:00.000Z'
    const lines = formatPoolUsage({
      report: {
        state: 'exhausted', remaining: 0, limit: 100, unit: 'percent', reset_at: reset, scope: SHARED_POOL_ID,
        accounts: [{ id: 'acct-1', provider: 'anthropic', label: 'person@example.com', state: 'exhausted', windows: [{ name: 'five_hour', used_percent: 100, reset_at: reset }, { name: 'seven_day', used_percent: 40, reset_at: null }] }],
      },
      location: 'https://pool.test',
    })
    expect(lines).toEqual([
      `Pool shared on https://pool.test: exhausted, next reset ${reset}`,
      `acct-1 | anthropic | person@example.com | exhausted | five_hour 100% (resets ${reset}), seven_day 40% (resets unknown)`,
    ])
  })
})

describe('/credentials reorder', () => {
  function makeReorderCommandInteraction({
    accountId,
    position,
    pool,
    admin = false,
  }: {
    accountId: string
    position: number
    pool?: 'shared'
    admin?: boolean
  }): { interaction: ChatInputCommandInteraction; replies: string[] } {
    const replies: string[] = []
    const interaction = {
      options: {
        getSubcommand: () => 'reorder',
        getString: (name: string) => (name === 'account' ? accountId : pool === 'shared' ? 'shared' : null),
        getInteger: (name: string) => (name === 'position' ? position : null),
      },
      deferReply: async () => {},
      editReply: async (options: EditReplyOptions) => {
        replies.push(options.content ?? '')
        return {}
      },
      guild: { id: 'guild-1' },
      channelId: 'channel-1',
      user: { id: USER_ID, displayName: 'Tester' },
      member: {
        user: { id: USER_ID },
        roles: [],
        permissions: admin ? '8' : '0',
      },
    }
    return { interaction: interaction as unknown as ChatInputCommandInteraction, replies }
  }

  test('moves an account within the own pool and replies with the new order, no secrets', async () => {
    const kept = await addPoolAccount({ dataDir, poolId: OWN_POOL, provider: 'openai', key: TEST_KEY })
    const target = await addPoolAccount({ dataDir, poolId: OWN_POOL, provider: 'anthropic', key: TEST_KEY })
    if (kept instanceof Error || target instanceof Error) throw new Error('seed failed')
    const { interaction, replies } = makeReorderCommandInteraction({
      accountId: target.id,
      position: 1,
    })
    await handleCredentialsCommand({ command: interaction })
    expect(replies).toHaveLength(1)
    expect(replies[0]).toContain(`Moved account ${target.id} to position 1 in pool ${OWN_POOL}`)
    expect(replies[0]).toContain(`Pool order: ${target.id} ${kept.id}`)
    expect(replies.join('\n')).not.toContain(TEST_KEY)
    const accounts = readPoolAccounts({ dataDir, poolId: OWN_POOL })
    if (accounts instanceof Error) throw accounts
    expect(accounts.map((account) => account.id)).toEqual([target.id, kept.id])
  })

  test('a non-admin cannot reorder the shared pool', async () => {
    const { interaction, replies } = makeReorderCommandInteraction({
      accountId: 'whatever',
      position: 1,
      pool: 'shared',
    })
    await handleCredentialsCommand({ command: interaction })
    expect(replies.join('\n')).toContain('Only server admins')
    expect(readPoolAccounts({ dataDir, poolId: SHARED_POOL_ID })).toEqual([])
  })

  test('an out-of-range position is refused without changing the order', async () => {
    const only = await addPoolAccount({ dataDir, poolId: OWN_POOL, provider: 'groq', key: TEST_KEY })
    if (only instanceof Error) throw only
    const { interaction, replies } = makeReorderCommandInteraction({
      accountId: only.id,
      position: 5,
    })
    await handleCredentialsCommand({ command: interaction })
    expect(replies.join('\n')).toContain('Invalid position 5')
    const accounts = readPoolAccounts({ dataDir, poolId: OWN_POOL })
    if (accounts instanceof Error) throw accounts
    expect(accounts.map((account) => account.id)).toEqual([only.id])
  })
})
