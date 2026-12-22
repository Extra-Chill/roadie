import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { personMcpAccessFingerprint } from '../person-mcp-name.js'
import { getPersonMcpAccessToken, isPersonMcpReconnectRequired, readPersonMcpToken, setPersonMcpToken } from './person-mcp-store.js'

const issuedAt = new Date('2026-01-01T19:52:33Z')
const lifetime = 15 * 60_000
const access = 'old-access'
const rejectedAccessFingerprint = personMcpAccessFingerprint(access)
let dataDir: string

beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-mcp-store-')) })
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }))

async function seed() {
  const ref = { dataDir, personKey: 'wp:1', credential: 'extrachill' }
  await setPersonMcpToken({ ...ref, now: issuedAt, token: {
    access, expires: +issuedAt + lifetime, refresh: 'refresh-1', tokenEndpoint: 'https://example.com/token',
  } })
  return ref
}

const success = async () => new Response(JSON.stringify({ access_token: 'new-access', refresh_token: 'refresh-2', expires_in: 900 }))

test('keeps a mostly fresh 15-minute token, then refreshes with several minutes left', async () => {
  const ref = await seed()
  const fetchImpl = vi.fn(success)
  expect(await getPersonMcpAccessToken({ ...ref, now: +issuedAt + 6 * 60_000, fetchImpl })).toBe(access)
  expect(fetchImpl).not.toHaveBeenCalled()
  expect(await getPersonMcpAccessToken({ ...ref, now: +issuedAt + 11 * 60_000, fetchImpl })).toBe('new-access')
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

test('concurrent 401 refreshes bypass freshness but rotate the rejected token only once', async () => {
  const ref = await seed()
  const fetchImpl = vi.fn(success)
  const refresh = () => getPersonMcpAccessToken({ ...ref, now: +issuedAt, fetchImpl, rejectedAccessFingerprint })
  expect(await Promise.all([refresh(), refresh()])).toEqual(['new-access', 'new-access'])
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('https://example.com/token', expect.objectContaining({
    body: 'grant_type=refresh_token&refresh_token=refresh-1',
  }))
  expect(readPersonMcpToken(ref)).toMatchObject({ access: 'new-access', refresh: 'refresh-2' })
})

test('invalid_grant on forced refresh marks reconnect and stops future refreshes', async () => {
  const ref = await seed()
  const fetchImpl = vi.fn(async () => new Response('{"error":"invalid_grant"}', { status: 400 }))
  const refresh = () => getPersonMcpAccessToken({ ...ref, now: +issuedAt, fetchImpl, rejectedAccessFingerprint })
  expect(isPersonMcpReconnectRequired(await refresh())).toBe(true)
  expect(readPersonMcpToken(ref)?.reconnectRequired?.reason).toContain('invalid_grant')
  expect(isPersonMcpReconnectRequired(await refresh())).toBe(true)
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

test('an unexpired token without refresh credentials is not marked for reconnect on 401', async () => {
  const ref = await seed()
  await setPersonMcpToken({ ...ref, token: { access } })
  const result = await getPersonMcpAccessToken({ ...ref, rejectedAccessFingerprint })
  expect(result).toBeInstanceOf(Error)
  expect(isPersonMcpReconnectRequired(result)).toBe(false)
  expect(readPersonMcpToken(ref)?.reconnectRequired).toBeUndefined()
})
