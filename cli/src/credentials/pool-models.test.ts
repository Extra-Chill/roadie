import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { streamSimple } from '@earendil-works/pi-ai/compat'
import type { Model } from '@earendil-works/pi-ai'
import { writePiPoolAgentDir } from '../agent-backend/pi/pool.js'
import { addPoolClient } from './pool-clients.js'
import { catalogCachePath } from './provider-catalog.js'
import { fetchRemotePoolCatalog } from './remote-pool.js'
import { servePool } from './serve.js'
import type { MessagesProxy } from './messages-proxy.js'
import { addPoolOAuthAccount, getPoolDir, setPoolRotation, SHARED_POOL_ID } from './store.js'

let dataDir: string
let upstream: http.Server
let host: MessagesProxy | undefined
let key: string
let outage: boolean
let calls: Array<{ url: string; headers: http.IncomingHttpHeaders }>
let codexEfforts: unknown[]
let codexListDelay: number
let refreshSeen: () => void
let registryReply: (res: http.ServerResponse) => void
const publishedUa = 'claude-cli/2.10.1 (external, cli)'
const registryPath = '/@anthropic-ai%2fclaude-code/latest'
const poolId = SHARED_POOL_ID
const opus = 'claude-opus-5-6'
const codex = 'codex-example'
const opusFields = { contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true }

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-pool-models-'))
  calls = []
  codexEfforts = []
  codexListDelay = 0
  outage = false
  refreshSeen = () => {}
<<<<<<< HEAD
  registryReply = (res) => res.end(JSON.stringify({ version: '2.10.1' }))
  upstream = http.createServer((req, res) => {
=======
  upstream = http.createServer(async (req, res) => {
>>>>>>> fix/issue-595-roadie
    calls.push({ url: req.url!, headers: req.headers })
    res.setHeader('content-type', 'application/json')
    if (req.url === registryPath) {
      registryReply(res)
    } else if (req.url === '/v1/messages') {
      res.setHeader('content-type', 'text/event-stream')
      res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n')
    } else if (req.url === '/v1/models?limit=1000') {
      if (outage || req.headers.authorization === 'Bearer refused') {
        res.writeHead(outage ? 503 : 429).end('{}', () => refreshSeen())
        return
      }
      res.end(JSON.stringify({ data: [{ id: opus, max_input_tokens: 1_000_000, max_tokens: 128_000, capabilities: { image_input: { supported: true }, thinking: { supported: true, types: { adaptive: { supported: true } } } } }] }))
    } else if (req.url?.startsWith('/backend-api/codex/models?client_version=')) {
      if (codexListDelay) await new Promise((resolve) => setTimeout(resolve, codexListDelay))
      // Like the real endpoint, hide models that need a newer Codex CLI than the caller claims.
      if (Number.parseInt(req.url.split('=')[1]!) < 1) {
        res.end(JSON.stringify({ models: [{ slug: 'older', context_window: 272_000 }] }))
        return
      }
      res.end(JSON.stringify({ models: [{ slug: codex, context_window: 272_000, max_context_window: 2_000_000, input_modalities: ['text'], supported_reasoning_levels: [{ effort: 'high' }, { effort: 'low' }, { effort: 'medium' }] }] }))
    } else if (req.url === '/backend-api/codex/responses') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const effort = JSON.parse(Buffer.concat(chunks).toString()).reasoning?.effort
      codexEfforts.push(effort)
      if (!['low', 'medium', 'high'].includes(effort)) {
        res.writeHead(400).end(JSON.stringify({ error: { message: `Unsupported effort: ${effort}` } }))
        return
      }
      const event = { type: 'response.completed', response: { status: 'completed' } }
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(event)}\n\n`)
    } else if (req.url === '/api.json') {
      res.end(JSON.stringify({ openai: { models: { [codex]: { limit: { context: 999_000, output: 48_000 }, reasoning: false, modalities: { input: ['text', 'image'] } } } } }))
    } else res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  for (const access of ['refused', 'working']) {
    const added = await addPoolOAuthAccount({ dataDir, poolId, provider: 'anthropic', label: access, access, refresh: `refresh-${access}`, expires: Date.now() + 3_600_000 })
    if (added instanceof Error) throw added
  }
  expect(await setPoolRotation({ dataDir, poolId, name: 'opus', entries: [`anthropic/${opus}`] })).toBe(true)
  const client = addPoolClient({ dataDir, name: 'bot' })
  if (client instanceof Error) throw client
  key = client.key
})

afterEach(async () => {
  await host?.close()
  host = undefined
  upstream.closeAllConnections()
  await new Promise<void>((resolve) => upstream.close(() => resolve()))
  fs.rmSync(dataDir, { recursive: true, force: true })
})

async function startHost() {
  const local = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
  const started = await servePool({ dataDir, port: 0, fetchImpl: (input, init) => {
    const url = new URL(String(input))
    return fetch(`${local}${url.pathname}${url.search}`, init)
  } })
  if (started instanceof Error) throw started
  host = started
  return started.baseUrl
}

async function askOpus(url: string) {
  const response = await fetch(`${url}/v1/messages`, {
    method: 'POST',
    headers: { 'x-roadie-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'opus', max_tokens: 100, messages: [{ role: 'user', content: 'Hello' }] }),
  })
  expect(response.status).toBe(200)
  expect(await response.text()).toContain('message_stop')
  return calls.findLast((call) => call.url === '/v1/messages')?.headers['user-agent']
}

async function remoteModels(url: string) {
  const catalog = await fetchRemotePoolCatalog({ config: { url, key } })
  if (catalog instanceof Error) throw catalog
  const agentDir = path.join(dataDir, 'bot-agent')
  writePiPoolAgentDir({ agentDir, baseUrl: url, ...catalog })
  return { catalog, models: JSON.parse(fs.readFileSync(path.join(agentDir, 'models.json'), 'utf8')).providers.roadie.models }
}

test('a host uses provider values in the remote Pi directory and OpenAI model list', async () => {
  const url = await startHost()
  const { catalog, models } = await remoteModels(url)
  expect(catalog.adaptiveRotations).toEqual(['opus'])
  expect(models).toMatchObject([{ id: 'opus', ...opusFields, compat: { forceAdaptiveThinking: true } }])
  const anthro = calls.filter((call) => call.url === '/v1/models?limit=1000')
  expect(anthro.map((call) => call.headers.authorization)).toEqual(['Bearer refused', 'Bearer working'])
  expect(anthro[1]?.headers).toMatchObject({ 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20' })
  const response = await fetch(`${url}/v1/models`, { headers: { authorization: `Bearer ${key}` } })
  expect(await response.json()).toMatchObject({ data: [{ id: 'opus', max_model_len: 1_000_000, max_completion_tokens: 128_000, architecture: { input_modalities: ['text', 'image'] }, reasoning: true, adaptive_thinking: true }] })

  // Pi's real Anthropic adapter lowers the requested output near compaction.
  const model: Model<'anthropic-messages'> = { ...models[0], provider: 'roadie', api: 'anthropic-messages', baseUrl: `${url}/v1` }
  let budget: number | undefined
  const used = 980_000
  const now = Date.now()
  await streamSimple(model, { messages: [
    { role: 'user', content: 'Hello', timestamp: now },
    { role: 'assistant', content: [{ type: 'text', text: 'Hi' }], model: 'opus', provider: 'roadie', api: 'anthropic-messages', stopReason: 'stop', timestamp: now, usage: { input: used - 10, output: 10, totalTokens: used, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
    { role: 'user', content: 'Continue', timestamp: now },
  ] }, { apiKey: key, reasoning: 'high', fetch: async (_input, init) => {
    budget = JSON.parse(String(init?.body)).max_tokens
    return new Response('test ends at request construction', { status: 400 })
  } } as Parameters<typeof streamSimple>[2]).result()
  expect(budget).toBeGreaterThan(0)
  expect(used + budget!).toBeLessThan(model.contextWindow)
})

async function addCodexAccount() {
  const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-test' } })).toString('base64url')
  const access = `e30.${claims}.sig`
  const added = await addPoolOAuthAccount({ dataDir, poolId, provider: 'openai-codex', access, refresh: 'codex-refresh', expires: Date.now() + 3_600_000 })
  if (added instanceof Error) throw added
  return access
}

test('a mixed rotation takes the smallest limits and refetches an old-format models.dev cache', async () => {
  fs.writeFileSync(catalogCachePath({ dataDir }), JSON.stringify({ openai: { id: 'openai' } }))
  const access = await addCodexAccount()
  expect(await setPoolRotation({ dataDir, poolId, name: 'mixed', entries: [`anthropic/${opus}`, `openai/${codex}`] })).toBe(true)
  const { models } = await remoteModels(await startHost())
  expect(models.find((model: { id: string }) => model.id === 'mixed')).toMatchObject({ contextWindow: 272_000, maxTokens: 48_000, input: ['text'], reasoning: true, compat: { forceAdaptiveThinking: true } })
  expect(calls.find((call) => call.url.startsWith('/backend-api/codex/models?client_version='))?.headers).toMatchObject({ 'chatgpt-account-id': 'acct-test', authorization: `Bearer ${access}` })
  expect(calls.some((call) => call.url === '/api.json')).toBe(true)
  expect(JSON.parse(fs.readFileSync(catalogCachePath({ dataDir }), 'utf8')).openai.models[codex].maxTokens).toBe(48_000)
})

test('the pool sends the lowest advertised Codex effort only when thinking is off', async () => {
  await addCodexAccount()
  expect(await setPoolRotation({ dataDir, poolId, name: 'chatgpt', entries: [`openai/${codex}`] })).toBe(true)
  const url = await startHost()
  const send = async (thinking?: { type: string; budget_tokens?: number }) => {
    const response = await fetch(`${url}/v1/messages`, {
      method: 'POST',
      headers: { 'x-roadie-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'chatgpt', max_tokens: 8192, messages: [{ role: 'user', content: 'Hello' }], thinking }),
    })
    await response.text()
    return response.status
  }
  const statuses = [await send(), await send({ type: 'disabled' }), await send({ type: 'enabled', budget_tokens: 4096 })]
  expect(codexEfforts).toEqual(['low', 'low', 'medium'])
  expect(statuses).toEqual([200, 200, 200])
})

test('a slow model list does not hold up startup and is used once it arrives', async () => {
  await addCodexAccount()
  expect(await setPoolRotation({ dataDir, poolId, name: 'chatgpt', entries: [`openai/${codex}`] })).toBe(true)
  codexListDelay = 2_500
  const url = await startHost()
  const contextWindow = async () => (await remoteModels(url)).catalog.models?.chatgpt?.contextWindow
  expect(await contextWindow()).toBe(999_000) // models.dev, until ChatGPT answers
  await expect.poll(contextWindow, { timeout: 5_000 }).toBe(272_000)
}, 15_000)

test('when a provider refresh fails, a restarted host still serves the last good answer', async () => {
  await startHost()
  await host!.close()
  host = undefined
  const cache = path.join(getPoolDir({ dataDir, poolId }), 'models-anthropic.json')
  fs.utimesSync(cache, new Date(0), new Date(0))
  outage = true
  const attempted = new Promise<void>((resolve) => { refreshSeen = resolve })
  const { models } = await remoteModels(await startHost())
  expect(models).toMatchObject([opusFields])
  await attempted
  expect(fs.statSync(cache).mtimeMs).toBe(0)
})

test('a pool answers before npm replies, then sends the published Claude Code version', async () => {
  let reply: http.ServerResponse | undefined
  registryReply = (res) => { reply = res }
  const url = await startHost()
  expect(await askOpus(url)).toBe('claude-cli/2.1.290 (external, cli)')
  await expect.poll(() => reply !== undefined).toBe(true)
  reply!.end(JSON.stringify({ version: '2.10.1' }))
  await expect.poll(() => askOpus(url)).toBe(publishedUa)
})

test('a failed npm refresh leaves the persisted Claude Code version in use', async () => {
  const url = await startHost()
  await expect.poll(() => askOpus(url)).toBe(publishedUa)
  await host!.close()
  host = undefined
  const cache = path.join('credentials', 'claude-code-version.json')
  fs.utimesSync(path.join(dataDir, cache), new Date(0), new Date(0))
  // Use a fresh cache key so the restarted host has to load the persisted value.
  const movedDir = `${dataDir}-restart`
  fs.renameSync(dataDir, movedDir)
  dataDir = movedDir
  let failedRefresh = false
  registryReply = (res) => res.writeHead(503).end('{}', () => { failedRefresh = true })
  const restarted = await startHost()
  await expect.poll(() => failedRefresh).toBe(true)
  expect(await askOpus(restarted)).toBe(publishedUa)
  expect(fs.statSync(path.join(dataDir, cache)).mtimeMs).toBe(0)
})
