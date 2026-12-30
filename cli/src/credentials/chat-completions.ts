// OpenAI Chat Completions <-> Anthropic Messages, for pool clients that only
// speak the OpenAI wire (Studio's Local LLM connector, and most other apps).
//
// The pool proxy's own wire is Anthropic Messages, so a chat completions
// request becomes one, takes the same route as any other, and its Anthropic
// stream is written back as chat completion chunks.
//
// Claude's signed thinking has no place in the OpenAI format, yet Anthropic
// wants it back unchanged within a tool loop. It travels as
// `reasoning_details` (OpenRouter's convention), which clients replay as they
// got it: one `reasoning.encrypted` entry per block, the kind clients never
// merge, holding the block and where it stood among the text and tool calls,
// since an OpenAI message keeps those apart.

import crypto from 'node:crypto'
import type http from 'node:http'
import type { ModelFields } from './model-fields.js'
import type { PoolRotations } from './store.js'
import { anthropicToolId } from './messages-translate.js'

type Json = Record<string, unknown>
type Block = Json & { type: string }

// Request budget for clients that omit max_tokens and models with no published cap.
const DEFAULT_REQUEST_BUDGET = 32_000
const REASONING_FORMAT = 'roadie-anthropic-v1'
const EPHEMERAL = { type: 'ephemeral' }
const THINKING_BUDGETS: Record<string, number> = { minimal: 1_024, low: 2_048, medium: 8_192, high: 16_384, xhigh: 24_576, max: 24_576 }
const FINISH_REASONS: Record<string, string> = { max_tokens: 'length', model_context_window_exceeded: 'length', tool_use: 'tool_calls', refusal: 'content_filter' }

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter((item): item is Json => !!item && typeof item === 'object') : [])

// ── Models ───────────────────────────────────────────────────────

/**
 * The rotations as an OpenAI model list, without those hidden from pickers.
 * `architecture` and `max_model_len` are where llama-server and vLLM say what a
 * model reads and its context. A rotation can answer from any entry, so it
 * offers only what all of them do.
 */
export function openAiModelList(rotations: PoolRotations, models: Record<string, ModelFields> = {}): Json {
  const names = Object.keys(rotations).sort()
  const shown = names.filter((name) => !rotations[name]?.hidden)
  return {
    object: 'list',
    data: (shown.length ? shown : names).map((name) => {
      const { input, contextWindow, maxTokens, reasoning, adaptiveThinking } = models[name] ?? {}
      return {
        id: name,
        object: 'model',
        created: 0,
        owned_by: 'roadie',
        ...(input && { architecture: { input_modalities: input } }),
        ...(contextWindow !== undefined && { max_model_len: contextWindow }),
        ...(maxTokens !== undefined && { max_completion_tokens: maxTokens }),
        ...(reasoning !== undefined && { reasoning }),
        ...(adaptiveThinking !== undefined && { adaptive_thinking: adaptiveThinking }),
      }
    }),
  }
}

// ── Request ──────────────────────────────────────────────────────

function contentBlocks(content: unknown): Block[] {
  if (typeof content === 'string') return content.trim() ? [{ type: 'text', text: content }] : []
  return list(content).flatMap((part): Block[] => {
    if (part['type'] === 'text') return text(part['text']).trim() ? [{ type: 'text', text: part['text'] }] : []
    if (part['type'] !== 'image_url') return []
    const url = text((part['image_url'] as Json | undefined)?.['url'])
    const data = /^data:([^;,]+);base64,(.+)$/s.exec(url)
    if (data) return [{ type: 'image', source: { type: 'base64', media_type: data[1], data: data[2] } }]
    return url ? [{ type: 'image', source: { type: 'url', url } }] : []
  })
}

function toolInput(args: unknown): Json {
  try {
    const parsed: unknown = JSON.parse(text(args) || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Json) : {}
  } catch {
    return {}
  }
}

/** A finished thinking block, and how much text and how many tool calls came before it. */
type PlacedThinking = { block: Block; after: { text: number; tools: number } }

function decodeThinking(data: unknown): PlacedThinking | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(text(data), 'base64').toString('utf8')) as Partial<PlacedThinking>
    return parsed.block && parsed.after ? (parsed as PlacedThinking) : undefined
  } catch {
    return undefined
  }
}

/** An assistant message's blocks in their original order, signed thinking included. */
function assistantBlocks(message: Json): Block[] {
  const content = typeof message['content'] === 'string' ? message['content'] : list(message['content']).map((part) => text(part['text'])).join('')
  const tools = list(message['tool_calls']).map((call): Block => {
    const fn = (call['function'] ?? {}) as Json
    return { type: 'tool_use', id: anthropicToolId(text(call['id'])), name: text(fn['name']), input: toolInput(fn['arguments']) }
  })
  const blocks: Block[] = []
  let textAt = 0
  let toolAt = 0
  const upTo = (textEnd: number, toolEnd: number) => {
    const part = content.slice(textAt, textEnd)
    // Anthropic refuses a blank text block.
    if (part.trim()) blocks.push({ type: 'text', text: part })
    blocks.push(...tools.slice(toolAt, toolEnd))
    textAt = Math.max(textAt, textEnd)
    toolAt = Math.max(toolAt, toolEnd)
  }
  for (const detail of list(message['reasoning_details'])) {
    const thinking = detail['format'] === REASONING_FORMAT ? decodeThinking(detail['data']) : undefined
    if (!thinking) continue
    upTo(thinking.after.text, thinking.after.tools)
    blocks.push(thinking.block)
  }
  upTo(content.length, tools.length)
  return blocks
}

/** A Chat Completions request body as an Anthropic Messages one, always streamed. */
export function chatRequestToAnthropic(payload: Json, { adaptive, maxTokens: limit, reasoning }: ModelFields & { adaptive: boolean }): Json {
  const system: Block[] = []
  const messages: { role: 'user' | 'assistant'; content: Block[] }[] = []
  const add = (role: 'user' | 'assistant', content: Block[]) => {
    if (!content.length) return
    const last = messages.at(-1)
    // Anthropic takes a turn's tool results, and what follows them, as one user message.
    if (last?.role === role) last.content.push(...content)
    else messages.push({ role, content })
  }
  for (const message of list(payload['messages'])) {
    if (message['role'] === 'system' || message['role'] === 'developer') system.push(...contentBlocks(message['content']))
    else if (message['role'] === 'assistant') add('assistant', assistantBlocks(message))
    else if (message['role'] === 'tool') add('user', [{ type: 'tool_result', tool_use_id: anthropicToolId(text(message['tool_call_id'])), content: contentBlocks(message['content']) }])
    else add('user', contentBlocks(message['content']))
  }
  const tools = list(payload['tools']).flatMap((tool): Json[] => {
    const fn = tool['function'] as Json | undefined
    if (!fn) return []
    return [{ name: fn['name'], ...(fn['description'] ? { description: fn['description'] } : {}), input_schema: fn['parameters'] ?? { type: 'object', properties: {} }, eager_input_streaming: true }]
  })
  // The prompt cache breakpoints Pi's own Anthropic client sets.
  const lastMessage = messages.at(-1)
  for (const block of [system.at(-1), tools.at(-1), lastMessage?.role === 'user' ? lastMessage.content.at(-1) : undefined]) {
    if (block) block['cache_control'] = EPHEMERAL
  }

  const requested = Number(payload['max_completion_tokens'] ?? payload['max_tokens']) || limit || DEFAULT_REQUEST_BUDGET
  const maxTokens = limit === undefined ? requested : Math.min(requested, limit)
  const choice = payload['tool_choice']
  const forced = choice === 'required' ? { type: 'any' } : choice && typeof choice === 'object' ? { type: 'tool', name: ((choice as Json)['function'] as Json | undefined)?.['name'] } : undefined
  const effort = text(payload['reasoning_effort'])
  // Anthropic refuses thinking with a forced tool, and a budget that fills the answer.
  const thinks = effort !== 'none' && !forced && (adaptive || (reasoning !== false && maxTokens > 2_048))
  const stop = typeof payload['stop'] === 'string' ? [payload['stop']] : payload['stop']
  return {
    model: payload['model'],
    stream: true,
    max_tokens: maxTokens,
    ...(system.length && { system }),
    messages,
    ...(tools.length && { tools }),
    ...(tools.length && (forced || choice === 'none') && { tool_choice: forced ?? { type: 'none' } }),
    ...(Array.isArray(stop) && { stop_sequences: stop }),
    ...(thinks && adaptive && { thinking: { type: 'adaptive', display: 'summarized' } }),
    ...(thinks && adaptive && effort && { output_config: { effort: effort === 'minimal' ? 'low' : effort === 'xhigh' ? 'high' : effort } }),
    ...(thinks && !adaptive && { thinking: { type: 'enabled', budget_tokens: Math.min(THINKING_BUDGETS[effort] ?? THINKING_BUDGETS['medium']!, Math.floor(maxTokens / 2)) } }),
    // Thinking, and every adaptive model, takes only the default temperature.
    ...(!thinks && !adaptive && typeof payload['temperature'] === 'number' && { temperature: payload['temperature'] }),
  }
}

// ── Response ─────────────────────────────────────────────────────

export function openAiError(res: http.ServerResponse, status: number, message: string, { type = 'api_error', retryAfter }: { type?: string; retryAfter?: string | null } = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...(retryAfter && { 'retry-after': retryAfter }) })
  res.end(JSON.stringify({ error: { message, type, param: null, code: null } }))
}

async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<Json> {
  const decoder = new TextDecoder()
  let buffered = ''
  for await (const chunk of body) {
    buffered += decoder.decode(chunk, { stream: true })
    const lines = buffered.split('\n')
    buffered = lines.pop()!
    for (const line of lines) {
      if (line.startsWith('data:')) yield JSON.parse(line.slice(5)) as Json
    }
  }
}

function openAiUsage(usage: Record<string, number>): Json {
  const cached = usage['cache_read_input_tokens'] ?? 0
  const written = usage['cache_creation_input_tokens'] ?? 0
  const prompt = (usage['input_tokens'] ?? 0) + cached + written
  const completion = usage['output_tokens'] ?? 0
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: written } }
}

/** An Anthropic stream as chat completion deltas; returns how it ended, and throws when it broke. */
async function* chatDeltas(body: ReadableStream<Uint8Array>): AsyncGenerator<Json, { finish: string; usage: Json }> {
  const usage: Record<string, number> = {}
  const count = (value: unknown) => {
    for (const [name, tokens] of Object.entries((value ?? {}) as Json)) if (typeof tokens === 'number') usage[name] = tokens
  }
  const open = new Map<unknown, { block: Block; tool: number; after: PlacedThinking['after'] }>()
  let textLength = 0
  let toolCount = 0
  let stopReason = ''
  for await (const event of sseEvents(body)) {
    if (event['type'] === 'message_start') count((event['message'] as Json)['usage'])
    else if (event['type'] === 'content_block_start') {
      const block = { ...(event['content_block'] as Block) }
      open.set(event['index'], { block, tool: toolCount, after: { text: textLength, tools: toolCount } })
      if (block.type === 'tool_use') {
        yield { tool_calls: [{ index: toolCount++, id: block['id'], type: 'function', function: { name: block['name'], arguments: '' } }] }
      }
    } else if (event['type'] === 'content_block_delta') {
      const current = open.get(event['index'])
      const delta = event['delta'] as Json
      if (!current) continue
      if (delta['type'] === 'text_delta') {
        textLength += text(delta['text']).length
        yield { content: delta['text'] }
      } else if (delta['type'] === 'thinking_delta') {
        current.block['thinking'] = text(current.block['thinking']) + text(delta['thinking'])
        yield { reasoning_content: delta['thinking'] }
      } else if (delta['type'] === 'signature_delta') {
        current.block['signature'] = text(current.block['signature']) + text(delta['signature'])
      } else if (delta['type'] === 'input_json_delta') {
        yield { tool_calls: [{ index: current.tool, function: { arguments: delta['partial_json'] } }] }
      }
    } else if (event['type'] === 'content_block_stop') {
      const current = open.get(event['index'])
      if (!current) continue
      const { block, after } = current
      // Unsigned thinking came from another provider; Anthropic would refuse it back.
      if ((block.type === 'thinking' && block['signature']) || block.type === 'redacted_thinking') {
        const data = Buffer.from(JSON.stringify({ block, after } satisfies PlacedThinking)).toString('base64')
        yield { reasoning_details: [{ type: 'reasoning.encrypted', format: REASONING_FORMAT, index: event['index'], data }] }
      }
    } else if (event['type'] === 'message_delta') {
      stopReason = text((event['delta'] as Json)['stop_reason'])
      count(event['usage'])
    } else if (event['type'] === 'message_stop') {
      return { finish: FINISH_REASONS[stopReason] ?? 'stop', usage: openAiUsage(usage) }
    } else if (event['type'] === 'error') {
      throw new Error(text((event['error'] as Json | undefined)?.['message']) || 'upstream error')
    }
  }
  throw new Error('upstream stream ended without a response')
}

/** Answer a Chat Completions request with the Anthropic response to its translation. */
export async function writeChatCompletion({ res, upstream, payload }: { res: http.ServerResponse; upstream: Response; payload: Json }): Promise<void> {
  if (!upstream.ok || !upstream.body) {
    const body = await upstream.text()
    let error: Json = {}
    try {
      error = ((JSON.parse(body) as Json)['error'] ?? {}) as Json
    } catch {}
    openAiError(res, upstream.ok ? 502 : upstream.status, text(error['message']) || body.slice(0, 500) || `HTTP ${upstream.status}`, { type: text(error['type']) || 'api_error', retryAfter: upstream.headers.get('retry-after') })
    return
  }
  const base = { id: `chatcmpl-${crypto.randomBytes(12).toString('hex')}`, created: Math.floor(Date.now() / 1000), model: payload['model'] }
  const deltas = chatDeltas(upstream.body)

  if (payload['stream'] !== true) {
    const message = { role: 'assistant', content: '', reasoning_content: '', reasoning_details: [] as unknown[], tool_calls: [] as { function: { arguments: string } }[] }
    try {
      for (;;) {
        const next = await deltas.next()
        if (next.done) {
          const { finish, usage } = next.value
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            ...base,
            object: 'chat.completion',
            choices: [{
              index: 0,
              message: {
                role: message.role,
                content: message.content || null,
                ...(message.reasoning_content && { reasoning_content: message.reasoning_content }),
                ...(message.reasoning_details.length && { reasoning_details: message.reasoning_details }),
                ...(message.tool_calls.length && { tool_calls: message.tool_calls }),
              },
              finish_reason: finish,
            }],
            usage,
          }))
          return
        }
        const delta = next.value
        message.content += text(delta['content'])
        message.reasoning_content += text(delta['reasoning_content'])
        message.reasoning_details.push(...list(delta['reasoning_details']))
        for (const { index, ...call } of list(delta['tool_calls'])) {
          const known = message.tool_calls[index as number]
          if (known) known.function.arguments += text((call['function'] as Json)['arguments'])
          else message.tool_calls[index as number] = call as never
        }
      }
    } catch (error) {
      openAiError(res, 502, error instanceof Error ? error.message : String(error))
    }
    return
  }

  const send = (data: Json) => res.write(`data: ${JSON.stringify(data)}\n\n`)
  const chunk = (delta: Json, finish: string | null = null) => send({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  chunk({ role: 'assistant' })
  try {
    for (;;) {
      const next = await deltas.next()
      if (next.done) {
        chunk({}, next.value.finish)
        if ((payload['stream_options'] as Json | undefined)?.['include_usage']) send({ ...base, object: 'chat.completion.chunk', choices: [], usage: next.value.usage })
        res.end('data: [DONE]\n\n')
        return
      }
      chunk(next.value)
    }
  } catch (error) {
    // The status is already sent; OpenAI clients raise on an `error` event.
    send({ error: { message: error instanceof Error ? error.message : String(error), type: 'api_error' } })
    res.end()
  }
}
