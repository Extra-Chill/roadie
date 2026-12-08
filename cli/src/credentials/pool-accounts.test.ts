// PoolAccounts seam (#238): which implementation an environment resolves to,
// and the remote client round-tripping against a real pool host.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { startMessagesProxy, type MessagesProxy } from './messages-proxy.js'
import { addPoolClient } from './pool-clients.js'
import { importPoolAccessToken, localPoolAccounts, resolvePoolAccounts, toPoolAccountView } from './pool-accounts.js'
import { createPoolAdminHandler } from './pool-admin.js'
import { readPoolAccounts, readPoolRotations, SHARED_POOL_ID } from './store.js'

const CATALOG = { openai: { id: 'openai', npm: '@ai-sdk/openai' } }
const TEST_KEY = 'sk-test-not-a-real-key-YY88'

const tempDir = () => fs.mkdtempSync(path.join(process.env['TMPDIR'] || os.tmpdir(), 'pool-accounts-'))

let proxy: MessagesProxy | undefined
afterEach(async () => {
  await proxy?.close()
  proxy = undefined
})

describe('resolvePoolAccounts', () => {
  test('no ROADIE_POOL_URL resolves to the local pool', () => {
    const accounts = resolvePoolAccounts({ env: {}, dataDir: tempDir() })
    expect(accounts).not.toBeInstanceOf(Error)
    expect((accounts as { location: string }).location).toBe('local')
  })

  test('a remote pool without an admin key is an Error naming the host and the fix', () => {
    const accounts = resolvePoolAccounts({ env: { ROADIE_POOL_URL: 'http://100.64.0.9:47120' }, dataDir: tempDir() })
    expect(accounts).toBeInstanceOf(Error)
    expect((accounts as Error).message).toContain('http://100.64.0.9:47120')
    expect((accounts as Error).message).toContain('client add <name> --admin')
    expect((accounts as Error).message).toContain('ROADIE_POOL_ADMIN_KEY_FILE')
  })

  test('a remote pool with an admin key file resolves to the pool host', () => {
    const keyFile = path.join(tempDir(), 'admin.key')
    fs.writeFileSync(keyFile, 'rpc_admin\n')
    const accounts = resolvePoolAccounts({
      env: { ROADIE_POOL_URL: 'http://100.64.0.9:47120/', ROADIE_POOL_ADMIN_KEY_FILE: keyFile },
      dataDir: tempDir(),
    })
    expect(accounts).not.toBeInstanceOf(Error)
    expect((accounts as { location: string }).location).toBe('http://100.64.0.9:47120')
  })

  test('an unreadable admin key file is an Error', () => {
    const accounts = resolvePoolAccounts({
      env: { ROADIE_POOL_URL: 'http://100.64.0.9:47120', ROADIE_POOL_ADMIN_KEY_FILE: '/nonexistent/admin.key' },
      dataDir: tempDir(),
    })
    expect(accounts).toBeInstanceOf(Error)
    expect((accounts as Error).message).toContain('ROADIE_POOL_ADMIN_KEY_FILE')
  })
})

describe('toPoolAccountView', () => {
  test('is an allowlist: keys and tokens never appear', () => {
    const api = toPoolAccountView({
      account: { id: 'a', provider: 'openai', type: 'api', key: TEST_KEY, baseURL: 'https://x.test/v1', addedAt: 't', lastUsed: null },
      position: 1,
    })
    const oauth = toPoolAccountView({
      account: { id: 'b', provider: 'anthropic', type: 'oauth', refresh: 'refresh-secret', access: 'access-secret', expires: 0, addedAt: 't', lastUsed: null },
      position: 2,
    })
    const text = JSON.stringify([api, oauth])
    expect(text).not.toContain(TEST_KEY)
    expect(text).not.toContain('secret')
    expect(api.baseURL).toBe('https://x.test/v1')
    expect(oauth.expiresAt).toBe(new Date(0).toISOString())
  })
})

describe('account names', () => {
  test('label, then stored email, then Codex token email, then #id; tokens never in the view', () => {
    const base = { provider: 'anthropic', type: 'oauth' as const, refresh: 'refresh-secret', access: 'access-secret', expires: 0, addedAt: 't', lastUsed: null }
    const codexAccess = `h.${Buffer.from(JSON.stringify({ 'https://api.openai.com/profile': { email: 'jwt@example.com' } })).toString('base64url')}.s`
    const name = (account: Parameters<typeof toPoolAccountView>[0]['account']) => toPoolAccountView({ account, position: 1 }).name
    expect(name({ ...base, id: 'aaaaaaaa-1', label: 'Work', email: 'max@example.com' })).toBe('Work')
    expect(name({ ...base, id: 'aaaaaaaa-2', email: 'max@example.com' })).toBe('max@example.com')
    expect(name({ ...base, id: 'aaaaaaaa-3', provider: 'openai-codex', access: codexAccess, email: 'stored@example.com' })).toBe('stored@example.com')
    expect(name({ ...base, id: 'aaaaaaaa-4', provider: 'openai-codex', access: codexAccess })).toBe('jwt@example.com')
    expect(name({ ...base, id: 'bbbbbbbb-5' })).toBe('#bbbbbbbb')
    const view = toPoolAccountView({ account: { ...base, id: 'c', email: 'max@example.com' }, position: 1 })
    expect(view).not.toHaveProperty('email')
    expect(JSON.stringify(view)).not.toContain('secret')
  })
})

describe('importPoolAccessToken', () => {
  test('re-importing the same ChatGPT account replaces its token in place; another account is added', async () => {
    const dataDir = tempDir()
    const codexToken = (accountId: string, nonce: string) =>
      `h.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId }, nonce })).toString('base64url')}.s`
    const expires = Date.now() + 8 * 86_400_000
    const first = await importPoolAccessToken({ dataDir, poolId: SHARED_POOL_ID, provider: 'openai-codex', access: codexToken('acct-a', '1'), expires })
    if (first instanceof Error) throw first
    expect(first.replaced).toBe(false)
    const again = await importPoolAccessToken({ dataDir, poolId: SHARED_POOL_ID, provider: 'openai-codex', access: codexToken('acct-a', '2'), expires: expires + 1_000 })
    if (again instanceof Error) throw again
    expect(again).toMatchObject({ replaced: true, account: { id: first.account.id, position: 1, externallyRefreshed: true } })
    const other = await importPoolAccessToken({ dataDir, poolId: SHARED_POOL_ID, provider: 'openai-codex', access: codexToken('acct-b', '1'), expires })
    if (other instanceof Error) throw other
    expect(other.replaced).toBe(false)
    const accounts = readPoolAccounts({ dataDir, poolId: SHARED_POOL_ID })
    if (accounts instanceof Error) throw accounts
    expect(accounts.map((account) => account.type === 'oauth' && { id: account.id, refresh: account.refresh, access: account.access, expires: account.expires })).toEqual([
      { id: first.account.id, refresh: null, access: codexToken('acct-a', '2'), expires: expires + 1_000 },
      { id: other.account.id, refresh: null, access: codexToken('acct-b', '1'), expires },
    ])
  })
})

describe('localPoolAccounts.completeOAuth', () => {
  const tokens = () => Response.json({ access_token: 'at-login', refresh_token: 'rt-login', expires_in: 3600 })

  test('anthropic login stores the profile email; a failed profile lookup still adds the account', async () => {
    const dataDir = tempDir()
    const calls: string[] = []
    const accounts = localPoolAccounts({
      dataDir,
      tokenFetch: async (input, init) => {
        calls.push(input)
        if (!input.endsWith('/api/oauth/profile')) return tokens()
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer at-login')
        return Response.json({ account: { email_address: 'max@example.com' } })
      },
    })
    const flow = await accounts.startOAuth({ poolId: SHARED_POOL_ID, provider: 'anthropic' })
    if (flow instanceof Error) throw flow
    const added = await accounts.completeOAuth({ poolId: SHARED_POOL_ID, flowId: flow.flowId, input: 'the-code' })
    if (added instanceof Error) throw added
    expect(added.account.name).toBe('max@example.com')
    expect(calls.some((url) => url.endsWith('/api/oauth/profile'))).toBe(true)
    expect(readPoolAccounts({ dataDir, poolId: SHARED_POOL_ID })).toMatchObject([{ provider: 'anthropic', email: 'max@example.com' }])

    const second = localPoolAccounts({ dataDir, tokenFetch: async (input) => {
      if (input.endsWith('/api/oauth/profile')) throw new Error('network down')
      return Response.json({ access_token: 'at-two', refresh_token: 'rt-two', expires_in: 3600 })
    } })
    const flow2 = await second.startOAuth({ poolId: SHARED_POOL_ID, provider: 'anthropic' })
    if (flow2 instanceof Error) throw flow2
    const added2 = await second.completeOAuth({ poolId: SHARED_POOL_ID, flowId: flow2.flowId, input: 'the-code' })
    if (added2 instanceof Error) throw added2
    expect(added2.account.name).toMatch(/^#/)
    const stored = readPoolAccounts({ dataDir, poolId: SHARED_POOL_ID })
    if (stored instanceof Error) throw stored
    expect(stored).toHaveLength(2)
    expect(stored[1]).not.toHaveProperty('email')
  })
})

describe('localPoolAccounts.setRotation', () => {
  test('sets, replaces and removes a rotation; store validation applies', async () => {
    const dataDir = tempDir()
    const accounts = localPoolAccounts({ dataDir, catalog: CATALOG })
    expect(await accounts.setRotation({ poolId: SHARED_POOL_ID, name: 'default', entries: ['openai/gpt-5'] })).toBe(true)
    expect(await accounts.setRotation({ poolId: SHARED_POOL_ID, name: 'default', entries: ['anthropic/claude-sonnet-4', 'openai/gpt-5'] })).toBe(true)
    expect(readPoolRotations({ dataDir, poolId: SHARED_POOL_ID })).toEqual({ default: ['anthropic/claude-sonnet-4', 'openai/gpt-5'] })
    expect(await accounts.setRotation({ poolId: SHARED_POOL_ID, name: 'default', entries: [] })).toBe(true)
    expect(readPoolRotations({ dataDir, poolId: SHARED_POOL_ID })).toEqual({})

    const badName = await accounts.setRotation({ poolId: SHARED_POOL_ID, name: 'bad name!', entries: ['a/m'] })
    expect(badName).toBeInstanceOf(Error)
    const badEntry = await accounts.setRotation({ poolId: SHARED_POOL_ID, name: 'default', entries: ['no-slash'] })
    expect(badEntry).toBeInstanceOf(Error)
    const badPool = await accounts.setRotation({ poolId: 'not valid!', name: 'default', entries: ['a/m'] })
    expect(badPool).toBeInstanceOf(Error)
  })
})

describe('remote PoolAccounts against a real pool host', () => {
  test('round-trips list, add and remove; the host holds the key', async () => {
    const hostDir = tempDir()
    const admin = addPoolClient({ dataDir: hostDir, name: 'bot-admin', admin: true })
    if (admin instanceof Error) throw admin
    proxy = await startMessagesProxy({
      dataDir: hostDir,
      resolvePools: async () => new Error('no sessions'),
      admin: createPoolAdminHandler({ dataDir: hostDir, accounts: localPoolAccounts({ dataDir: hostDir, catalog: CATALOG }) }),
    })
    const keyFile = path.join(tempDir(), 'admin.key')
    fs.writeFileSync(keyFile, admin.key)
    const botDir = tempDir()
    const accounts = resolvePoolAccounts({ env: { ROADIE_POOL_URL: proxy.baseUrl, ROADIE_POOL_ADMIN_KEY_FILE: keyFile }, dataDir: botDir })
    if (accounts instanceof Error) throw accounts

    const added = await accounts.addApiKey({ poolId: SHARED_POOL_ID, provider: 'openai', key: TEST_KEY })
    if (added instanceof Error) throw added
    expect(added.account).toMatchObject({ provider: 'openai', type: 'api', position: 1 })

    const listing = await accounts.list({ poolId: SHARED_POOL_ID })
    if (listing instanceof Error) throw listing
    expect(listing.accounts.map((account) => account.id)).toEqual([added.account.id])
    expect(JSON.stringify(listing)).not.toContain(TEST_KEY)

    // The host holds the key; the bot's data dir has no pool.
    expect(readPoolAccounts({ dataDir: hostDir, poolId: SHARED_POOL_ID })).toMatchObject([{ key: TEST_KEY }])
    expect(readPoolAccounts({ dataDir: botDir, poolId: SHARED_POOL_ID })).toEqual([])

    // Host errors surface as Errors with the host's message.
    const foreign = await accounts.list({ poolId: 'alice' })
    expect(foreign).toBeInstanceOf(Error)
    expect((foreign as Error).message).toContain('cannot manage pool alice')

    // Rotations are set on the host, never in the bot's local pool (#275).
    expect(await accounts.setRotation({ poolId: SHARED_POOL_ID, name: 'default', entries: ['openai/gpt-5'] })).toBe(true)
    expect(readPoolRotations({ dataDir: hostDir, poolId: SHARED_POOL_ID })).toEqual({ default: ['openai/gpt-5'] })
    expect(fs.existsSync(path.join(botDir, 'credentials'))).toBe(false)
    const badEntry = await accounts.setRotation({ poolId: SHARED_POOL_ID, name: 'default', entries: ['no-slash'] })
    expect(badEntry).toBeInstanceOf(Error)
    expect((badEntry as Error).message).toContain('provider/model')
    expect(await accounts.setRotation({ poolId: SHARED_POOL_ID, name: 'default', entries: [] })).toBe(true)
    expect(readPoolRotations({ dataDir: hostDir, poolId: SHARED_POOL_ID })).toEqual({})

    expect(await accounts.remove({ poolId: SHARED_POOL_ID, accountId: added.account.id })).toBe(true)
    expect(readPoolAccounts({ dataDir: hostDir, poolId: SHARED_POOL_ID })).toEqual([])
  })
})
