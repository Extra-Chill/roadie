// The pool's OpenAI-compatible endpoints, driven by pi-ai's own chat
// completions client: the one Studio and other OpenAI-only apps bring.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { stream as piStream } from '@earendil-works/pi-ai/compat'
import type { AssistantMessage, Context, Model } from '@earendil-works/pi-ai'
import { startMessagesProxy, type MessagesProxy } from './messages-proxy.js'
import { addPoolClient } from './pool-clients.js'
import { addPoolAccount, setPoolRotation, SHARED_POOL_ID } from './store.js'

let proxy: MessagesProxy | undefined
const dirs: string[] = []
afterEach(async () => {
  await proxy?.close()
  proxy = undefined
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

async function pool(responses: Array<() => Response>) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-chat-'))
  dirs.push(dataDir)
  await addPoolAccount({ dataDir, poolId: SHARED_POOL_ID, provider: 'anthropic', key: 'anthropic-key' })
  await setPoolRotation({ dataDir, poolId: SHARED_POOL_ID, name: 'claude-best', entries: ['anthropic/claude-opus-4-8'] })
  await setPoolRotation({ dataDir, poolId: SHARED_POOL_ID, name: 'internal', entries: ['anthropic/claude-haiku-4-5'], hidden: true })
  const client = addPoolClient({ dataDir, name: 'studio' })
  if (client instanceof Error) throw client
  const sent: Array<Record<string, any>> = []
  proxy = await startMessagesProxy({
    dataDir,
    resolvePools: async () => new Error('no sessions'),
    fetchImpl: async (input, init) => {
      if (String(input).includes('/models?')) return Response.json({ data: [{ id: 'claude-opus-4-8', max_input_tokens: 900_000, max_tokens: 96_000, capabilities: { image_input: { supported: true }, thinking: { supported: true, types: { adaptive: { supported: true } } } } }] })
      if (String(input) === 'https://models.dev/api.json') return Response.json({})
      sent.push(JSON.parse(String(init?.body)))
      return responses.shift()!()
    },
  })
  return { baseUrl: `${proxy.baseUrl}/v1`, key: client.key, sent }
}

/** An Anthropic stream of these finished blocks. */
const anthropic = (blocks: Array<Record<string, any>>, stopReason: string) => () => {
  const events: Array<Record<string, unknown>> = [{ type: 'message_start', message: { usage: { input_tokens: 5, cache_read_input_tokens: 90, cache_creation_input_tokens: 7, output_tokens: 1 } } }]
  blocks.forEach((block, index) => {
    const delta = (value: Record<string, unknown>) => events.push({ type: 'content_block_delta', index, delta: value })
    const start = { text: { text: '' }, thinking: { thinking: '', signature: '' }, tool_use: { input: {} } }[block.type as string]
    events.push({ type: 'content_block_start', index, content_block: { ...block, ...start } })
    if (block.type === 'text') delta({ type: 'text_delta', text: block.text })
    if (block.type === 'thinking') {
      if (block.thinking) delta({ type: 'thinking_delta', thinking: block.thinking })
      delta({ type: 'signature_delta', signature: block.signature })
    }
    if (block.type === 'tool_use') delta({ type: 'input_json_delta', partial_json: JSON.stringify(block.input) })
    events.push({ type: 'content_block_stop', index })
  })
  events.push({ type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 20 } }, { type: 'message_stop' })
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
}

function ask({ baseUrl, key }: { baseUrl: string; key: string }, context: Context): Promise<AssistantMessage> {
  const model: Model<'openai-completions'> = {
    id: 'claude-best',
    name: 'claude-best',
    api: 'openai-completions',
    provider: 'local-llm',
    baseUrl,
    reasoning: true,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 32_000,
    compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: false, maxTokensField: 'max_tokens' },
  }
  return piStream(model, context, { apiKey: key, reasoningEffort: 'high', maxRetries: 0 } as never).result()
}

const tools = [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }] as unknown as Context['tools']
const user = (content: string) => ({ role: 'user' as const, content, timestamp: 1 })

describe('chat completions on the pool', () => {
  test('a Claude tool loop gets its signed thinking back in place, cached', async () => {
    const turn = [
      { type: 'thinking', thinking: 'Look first.', signature: 'sig-1' },
      { type: 'text', text: 'Reading.' },
      { type: 'redacted_thinking', data: 'opaque' },
      { type: 'thinking', thinking: '', signature: 'sig-2' },
      { type: 'text', text: ' Now.' },
      { type: 'tool_use', id: 'toolu_1', name: 'read', input: { path: 'a' } },
      { type: 'thinking', thinking: 'And b.', signature: 'sig-3' },
      { type: 'tool_use', id: 'toolu_2', name: 'read', input: { path: 'b' } },
    ]
    const ctx = await pool([anthropic(turn, 'tool_use'), anthropic([{ type: 'text', text: 'Done' }], 'end_turn')])
    const first = await ask(ctx, { systemPrompt: 'Be brief.', messages: [user('go')], tools })

    expect(first).toMatchObject({ stopReason: 'toolUse', usage: { input: 5, cacheRead: 90, cacheWrite: 7, output: 20 } })
    expect(first.content.flatMap((block) => (block.type === 'toolCall' ? [block.arguments] : []))).toEqual([{ path: 'a' }, { path: 'b' }])
    const cached = { cache_control: { type: 'ephemeral' } }
    expect(ctx.sent[0]).toMatchObject({
      model: 'claude-opus-4-8',
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
      system: [{ text: 'Be brief.', ...cached }],
      tools: [{ name: 'read', ...cached }],
      messages: [{ role: 'user', content: [{ text: 'go', ...cached }] }],
    })

    const results = ['toolu_1', 'toolu_2'].map((toolCallId) => ({ role: 'toolResult' as const, toolCallId, toolName: 'read', content: [{ type: 'text' as const, text: toolCallId }], isError: false, timestamp: 2 }))
    const second = await ask(ctx, { systemPrompt: 'Be brief.', messages: [user('go'), first, ...results], tools })

    expect(second.content).toMatchObject([{ type: 'text', text: 'Done' }])
    expect(ctx.sent[1]!.messages[1]).toEqual({ role: 'assistant', content: turn })
    expect(ctx.sent[1]!.messages.slice(2)).toMatchObject([{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1' }, { type: 'tool_result', tool_use_id: 'toolu_2', ...cached }] }])
  })

  test('failures reach the client as errors, before and during the answer', async () => {
    const overflow = () => Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 9 tokens > 8 maximum' } }, { status: 400 })
    const broken = () => new Response('data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n', { headers: { 'content-type': 'text/event-stream' } })
    const ctx = await pool([overflow, broken])
    expect(await ask(ctx, { messages: [user('hi')] })).toMatchObject({ stopReason: 'error', errorMessage: expect.stringContaining('prompt is too long') })
    expect(await ask(ctx, { messages: [user('hi')] })).toMatchObject({ stopReason: 'error', errorMessage: expect.stringContaining('Overloaded') })
    expect(await ask({ ...ctx, key: 'wrong' }, { messages: [user('hi')] })).toMatchObject({ stopReason: 'error', errorMessage: expect.stringContaining('401') })
  })

  test('answers in one body without streaming', async () => {
    const { baseUrl, key } = await pool([anthropic([{ type: 'text', text: 'Hi' }, { type: 'tool_use', id: 't', name: 'read', input: { path: 'a' } }], 'tool_use')])
    const response = await fetch(`${baseUrl}/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ model: 'claude-best', messages: [user('hi')] }) })
    expect(await response.json()).toMatchObject({
      choices: [{ finish_reason: 'tool_calls', message: { content: 'Hi', tool_calls: [{ id: 't', function: { name: 'read', arguments: '{"path":"a"}' } }] } }],
      usage: { prompt_tokens: 102, prompt_tokens_details: { cached_tokens: 90 } },
    })
  })

  test('lists the rotations shown in pickers, for a known key', async () => {
    const { baseUrl, key } = await pool([])
    const models = (bearer: string) => fetch(`${baseUrl}/models`, { headers: { authorization: `Bearer ${bearer}` } })
    expect(((await (await models(key)).json()) as { data: unknown }).data).toMatchObject([{ id: 'claude-best', architecture: { input_modalities: ['text', 'image'] }, max_model_len: 900_000, max_completion_tokens: 96_000, adaptive_thinking: true, reasoning: true }])
    expect((await models('wrong')).status).toBe(401)
  })
})
