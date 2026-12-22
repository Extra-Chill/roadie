// The Roadie Pi extension's injection guard helpers (Pi parity of the
// injection guard) and the native MCP form elicitation loop: pure functions,
// no `pi` process needed.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import type { ExtensionContext, SessionBeforeCompactEvent, SessionBeforeCompactResult } from '@earendil-works/pi-coding-agent'
import roadieExtension, { ROADIE_TOOL_TITLE } from './roadie-extension.js'
import { roadieToolSchemas } from '../../roadie-tools.js'
import { decidePermission } from './backend.js'
import {
  BUILTIN_RECONNECT_TIMING,
  FORM_TITLE,
  MAX_FORM_ROUNDS,
  MCP_REFRESH_TITLE,
  ROADIE_INJECTION_GUARD_DIR_ENV,
  injectionGuardBlockedOutput,
  injectionGuardBuildUserMessage,
  injectionGuardConfig,
  injectionGuardMatchesScanPatterns,
  injectionGuardParseJudgeResponse,
  injectionGuardSessionPatterns,
  injectionGuardWildcardMatch,
  nativeMcpToolName,
  nativeToolResultContent,
  runNativeToolCall,
  type NativeToolAsk,
} from './roadie-extension.js'
import { personMcpAccessFingerprint } from '../../person-mcp-name.js'
import type { NativeCallContinuation, NativeCallResult } from './mcp-native.js'

test('forwarded Roadie tools turn image results into Pi image content', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-pi-tools-'))
  const file = path.join(directory, 'tools.json')
  fs.writeFileSync(file, JSON.stringify(roadieToolSchemas()))
  vi.stubEnv('ROADIE_PI_TOOLS_FILE', file)
  try {
    type Tool = Parameters<Parameters<typeof roadieExtension>[0]['registerTool']>[0]
    const tools = new Map<string, Tool>()
    roadieExtension({
      on: () => {},
      registerTool: (tool: Tool) => tools.set(tool.name, tool),
      getAllTools: () => [],
    } as unknown as Parameters<typeof roadieExtension>[0])
    const tool = tools.get('roadie_thread_attachment')!
    const image = { data: 'iVBORw==', mimeType: 'image/png' }
    const args = { messageId: '1234', attachmentId: '5678' }
    const input = vi.fn().mockResolvedValueOnce(JSON.stringify({ output: 'photo.png', images: [image] }))
      .mockResolvedValueOnce(JSON.stringify({ output: 'ordinary text' }))
    const ctx = { cwd: directory, ui: { input, confirm: async () => true } }
    expect(await tool.execute('call-1', args, undefined, undefined, ctx)).toEqual({
      content: [{ type: 'text', text: 'photo.png' }, { type: 'image', ...image }], details: {},
    })
    expect(input).toHaveBeenCalledWith(ROADIE_TOOL_TITLE, JSON.stringify({ tool: tool.name, callId: 'call-1', args }))
    expect(await tool.execute('call-2', args, undefined, undefined, ctx)).toEqual({
      content: [{ type: 'text', text: 'ordinary text' }], details: {},
    })
  } finally {
    vi.unstubAllEnvs()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('shared Pi spill hints', () => {
  type Content = Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>
  type Event = { toolName: string; toolCallId: string; input: Record<string, unknown>; content: Content; isError: boolean }
  type Handler = (event: Event, ctx: unknown) => Promise<{ content: Content } | undefined>

  function setup() {
    const handlers: Handler[] = []
    roadieExtension({
      on: (name: string, callback: Handler) => { if (name === 'tool_result') handlers.push(callback) },
      registerTool: () => {},
      getAllTools: () => [],
    } as unknown as Parameters<typeof roadieExtension>[0])
    return async (content: Content) => {
      const event: Event = { toolName: 'mcp__wordpress__search', toolCallId: 'call-1', input: {}, content, isError: false }
      const ctx = { cwd: '/sessions/restricted-owner', sessionManager: { getSessionId: () => 'restricted-owner' } }
      for (const handler of handlers) {
        const result = await handler(event, ctx)
        if (result) event.content = result.content
      }
      return event.content
    }
  }

  test('restricted non-owner receives the preview but no unreadable spill path', async () => {
    const spill = '/mnt/extrachill-workspace/.tmp/pi-mcp-c76ce9a0abdba59b.txt'
    expect(decidePermission({
      rules: [
        { permission: '*', pattern: '*', action: 'allow' },
        { permission: 'external_directory', pattern: '*', action: 'deny' },
      ],
      tool: 'read', input: { path: spill, offset: 1, limit: 100 }, cwd: '/sessions/restricted-owner',
    })).toMatchObject({ action: 'deny', permission: 'external_directory' })
    const image = { type: 'image' as const, data: 'image-data', mimeType: 'image/png' }
    const result = await setup()([
      { type: 'text', text: `Warning: truncated output (original token count: 30000)\npreview\n[Full output: ${spill} (read it with offset/limit)]` },
      image,
    ])
    expect(result).toEqual([
      { type: 'text', text: 'Warning: truncated output (original token count: 30000)\npreview\n[Output truncated. Narrow or paginate the request to retrieve more results.]' },
      image,
    ])
    expect(JSON.stringify(result)).not.toContain(spill)
    expect(JSON.stringify(result)).not.toContain('offset/limit')
  })

  test('also removes the codemode-style offset/limit hint', async () => {
    const result = await setup()([{ type: 'text', text: 'preview\n[Full output: /tmp/pi-mcp-output.txt (read with offset/limit)]' }])
    expect(result).toEqual([{ type: 'text', text: 'preview\n[Output truncated. Narrow or paginate the request to retrieve more results.]' }])
  })

  test('ordinary output is unchanged', async () => {
    const content: Content = [{ type: 'text', text: 'Search returned three results.' }]
    expect(await setup()(content)).toEqual(content)
  })
})

describe('bounded compaction through the extension hook', () => {
  function setup() {
    let handler!: (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => Promise<SessionBeforeCompactResult | undefined>
    roadieExtension({
      on: (name: string, callback: typeof handler) => { if (name === 'session_before_compact') handler = callback },
      registerTool: () => {},
      getAllTools: () => [],
    } as unknown as Parameters<typeof roadieExtension>[0])
    const completeSimple = vi.fn()
    const ctx = { model: { id: 'current-model', reasoning: true }, modelRegistry: { streamSimple: (...args: unknown[]) => ({ result: () => completeSimple(...args) }) } } as unknown as ExtensionContext
    const event = {
      preparation: {
        previousSummary: 'old decisions '.repeat(6000),
        messagesToSummarize: [{ role: 'user', content: 'NEW_WORK path/to/file.ts abc123', timestamp: 1 }],
        turnPrefixMessages: [{ role: 'user', content: 'TURN_PREFIX', timestamp: 2 }],
        isSplitTurn: true,
        fileOps: { read: new Set(['z.ts', 'a.ts']), edited: new Set(['a.ts']), written: new Set(['b.ts']) },
        firstKeptEntryId: 'kept-id', tokensBefore: 190000,
      },
      customInstructions: 'Focus on migration IDs',
      signal: new AbortController().signal,
    } as unknown as SessionBeforeCompactEvent
    return { handler, ctx, event, completeSimple }
  }
  const reply = (text: string, stopReason = 'stop') => ({ content: [{ type: 'text', text }], stopReason, usage: { output: 20 } })

  test('merges long history with a fixed output budget, focus and file lists', async () => {
    const { handler, ctx, event, completeSimple } = setup()
    completeSimple.mockResolvedValue(reply('bounded summary'))
    const result = await handler(event, ctx)
    expect(completeSimple).toHaveBeenCalledTimes(1)
    const [model, request, options] = completeSimple.mock.calls[0]!
    expect(model).toBe(ctx.model)
    expect(request.systemPrompt).toContain('at most 8192 tokens')
    expect(request.systemPrompt).toContain('Compress and merge older sections')
    expect(request.messages[0].content).toContain(event.preparation.previousSummary)
    expect(request.messages[0].content).toContain('NEW_WORK path/to/file.ts abc123')
    expect(request.messages[0].content).toContain('TURN_PREFIX')
    expect(request.messages[0].content).toContain('Additional focus:\nFocus on migration IDs')
    expect(options).toEqual({ maxTokens: 16384, reasoning: 'minimal', signal: event.signal, cacheRetention: 'none' })
    expect(result?.compaction).toEqual({
      summary: expect.stringContaining('bounded summary\n\n<read-files>\nz.ts\n</read-files>\n\n<modified-files>\na.ts\nb.ts\n</modified-files>\n\n<user-messages>'),
      firstKeptEntryId: 'kept-id', tokensBefore: 190000, usage: { output: 20 },
    })
  })

  test.each(['view them directly here', 'do not use Read tool on these'])('carries multiline user copy verbatim with inline image guidance: %s', async (imageGuidance) => {
    const { handler, ctx, event, completeSimple } = setup()
    const copy = '  December 23: Thaddeus Adams\r\n\r\nDoors at 7:30 — $12.  \n'
    event.preparation.messagesToSummarize = [{
      role: 'user', timestamp: Date.parse('2026-12-13T07:40:00Z'),
      content: [
        { type: 'text', text: `${copy}\n\n**The following images are already included in this message as inline content (${imageGuidance}):**\n- omit image path\n\n<discord-user name="Gardner" thread-name="omit thread title" />\n\n<system-reminder>omit identity context</system-reminder>\n\nThis message was a reply to message\n\n<replied-message author="Alice">omit quote context</replied-message>\n\n\n\n<host-context>omit host context</host-context>\n` },
        { type: 'image', data: 'never-carry-image-data', mimeType: 'image/png' },
      ],
    }]
    completeSimple.mockResolvedValue(reply('The user gave an event description.'))

    const summary = (await handler(event, ctx))?.compaction?.summary
    expect(summary).toContain(`<user-messages>\n[2026-12-13T07:40:00.000Z] Gardner: ${copy}[image]\n\n`)
    expect(summary).toContain('TURN_PREFIX')
    expect(summary).not.toMatch(/omit |system-reminder|replied-message|host-context|never-carry-image-data/)
    expect(completeSimple.mock.calls[0]![1].systemPrompt).toContain('Use only names present in the supplied history, preserving their exact spelling.')
  })

  test('caps the full block and drops oldest entries; truncates long messages explicitly', async () => {
    const { handler, ctx, event, completeSimple } = setup()
    event.preparation.isSplitTurn = false
    event.preparation.messagesToSummarize = ['oldest', 'older', 'newer', 'newest'].map((label, timestamp) => ({
      role: 'user', timestamp, content: `${label}: ${'x'.repeat(7000)} ${label} tail`,
    }))
    completeSimple.mockResolvedValue(reply('summary'))

    const summary = (await handler(event, ctx))?.compaction?.summary ?? ''
    const block = summary.slice(summary.indexOf('<user-messages>'))
    expect(block).toContain('newer: ')
    expect(block).toContain('newest: ')
    expect(block).not.toMatch(/oldest:|older:|tail/)
    expect(block.match(/\[User message truncated\]/g)).toHaveLength(2)
    expect(block).toContain('[Older user messages dropped: 2]')
    expect(block.length).toBeLessThanOrEqual(16000)

    event.preparation.previousSummary = summary
    event.preparation.messagesToSummarize = [{ role: 'user', timestamp: 4, content: `latest: ${'z'.repeat(7000)}` }]
    const nextSummary = (await handler(event, ctx))?.compaction?.summary
    expect(nextSummary).toContain('[Older user messages dropped: 3]')
    expect(nextSummary).not.toContain('newer: ')
    expect(nextSummary).toContain('newest: ')
    expect(nextSummary).toContain('latest: ')
  })

  test('carries previous verbatim entries and file lists without sending their blocks back to the model', async () => {
    const { handler, ctx, event, completeSimple } = setup()
    const oldCopy = 'First event copy\n\n</user-messages>\n\n<read-files>\nnot-a-file\n</read-files>\n[Older user messages dropped: 99]'
    event.preparation.isSplitTurn = false
    event.preparation.messagesToSummarize = [{ role: 'user', timestamp: 1, content: oldCopy }]
    completeSimple.mockResolvedValueOnce(reply('Earlier model summary')).mockResolvedValueOnce(reply('Updated model summary'))

    event.preparation.previousSummary = (await handler(event, ctx))?.compaction?.summary
    event.preparation.messagesToSummarize = [{ role: 'user', timestamp: 2, content: 'Second event copy' }]
    event.preparation.fileOps = { read: new Set(['c.ts']), edited: new Set(['z.ts']), written: new Set() }
    const summary = (await handler(event, ctx))?.compaction?.summary

    const prompt = completeSimple.mock.calls[1]![1].messages[0].content
    expect(prompt).toContain('Earlier model summary')
    expect(prompt).toContain('Second event copy')
    expect(prompt).not.toMatch(/First event copy|not-a-file|user-messages|read-files|modified-files|z\.ts/)
    expect(summary).toContain(`${oldCopy}\n\n[1970-01-01T00:00:00.002Z] Second event copy`)
    expect(summary).toContain('<read-files>\nc.ts\n</read-files>\n\n<modified-files>\na.ts\nb.ts\nz.ts\n</modified-files>')
  })

  test('caps both file lists by recency and refreshes paths touched again', async () => {
    const { handler, ctx, event, completeSimple } = setup()
    const read = Array.from({ length: 201 }, (_, index) => `read-${index}.ts`)
    const modified = Array.from({ length: 201 }, (_, index) => `modified-${index}.ts`)
    const block = (tag: string, files: string[]) => `<${tag}>\n${files.join('\n')}\n</${tag}>`
    event.preparation.previousSummary = `old summary\n\n${block('read-files', read)}\n\n${block('modified-files', modified)}`
    event.preparation.fileOps = {
      read: new Set([read[0]!, 'a-new-read.ts', 'a-new-write.ts']),
      edited: new Set([modified[0]!]),
      written: new Set(['a-new-write.ts']),
    }
    completeSimple.mockResolvedValue(reply('summary'))

    const summary = (await handler(event, ctx))?.compaction?.summary
    expect(summary).toContain(block('read-files', [...read.slice(-198), read[0]!, 'a-new-read.ts']))
    expect(summary).toContain(block('modified-files', [...modified.slice(-198), modified[0]!, 'a-new-write.ts']))

    event.preparation.previousSummary = summary
    event.preparation.fileOps = { read: new Set(['next-read.ts']), edited: new Set(['next-edit.ts']), written: new Set() }
    const nextSummary = (await handler(event, ctx))?.compaction?.summary
    expect(nextSummary).toContain(block('read-files', [...read.slice(-197), read[0]!, 'a-new-read.ts', 'next-read.ts']))
    expect(nextSummary).toContain(block('modified-files', [...modified.slice(-197), modified[0]!, 'a-new-write.ts', 'next-edit.ts']))
  })

  test.each(['length', 'empty'])('%s retries exactly once with a tighter target, then falls back', async (failure) => {
    const { handler, ctx, event, completeSimple } = setup()
    completeSimple.mockResolvedValue(reply(failure === 'empty' ? '  ' : 'incomplete', failure === 'length' ? 'length' : 'stop'))
    expect(await handler(event, ctx)).toBeUndefined()
    expect(completeSimple).toHaveBeenCalledTimes(2)
    expect(completeSimple.mock.calls[1]![1].systemPrompt).toContain('at most 4096 tokens')
    expect(completeSimple.mock.calls[1]![2].maxTokens).toBe(16384)
  })

  test('retry succeeds and excludes an unsplit turn prefix', async () => {
    const { handler, ctx, event, completeSimple } = setup()
    event.preparation.isSplitTurn = false
    completeSimple.mockResolvedValueOnce(reply('partial', 'length')).mockResolvedValueOnce(reply('compressed'))
    const summary = (await handler(event, ctx))?.compaction?.summary
    expect(summary).toContain('compressed')
    expect(summary).not.toContain('TURN_PREFIX')
    expect(completeSimple.mock.calls[1]![1].messages[0].content).not.toContain('TURN_PREFIX')
  })

  test('aborted or failed requests fall back to Pi', async () => {
    const { handler, ctx, event, completeSimple } = setup()
    completeSimple.mockRejectedValue(new Error('unavailable'))
    expect(await handler(event, ctx)).toBeUndefined()
    expect(completeSimple).toHaveBeenCalledTimes(1)
    completeSimple.mockClear()
    event.signal = AbortSignal.abort()
    expect(await handler(event, ctx)).toBeUndefined()
    expect(completeSimple).not.toHaveBeenCalled()
  })
})

describe('person MCP token rotation between turns', () => {
  test('keeps tools registered and uses the new token on the next turn first call', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-mcp-rotation-'))
    const file = path.join(directory, 'mcp.json')
    const server = 'rpm_abc123def456_extrachill'
    const toolName = nativeMcpToolName(server, 'search')
    const writeConfig = (token: string, url = 'https://example.com/mcp') => fs.writeFileSync(file, JSON.stringify({
      [server]: { url, headers: { Authorization: `Bearer ${token}` }, enabled: true },
    }))
    const calls: string[] = []
    const fetchMock = vi.fn(async (_url: unknown, init: RequestInit) => {
      const request = JSON.parse(init.body as string)
      const result = request.method === 'server/discover'
        ? { supportedVersions: ['2026-07-28'] }
        : request.method === 'tools/list'
          ? { tools: [{ name: 'search', inputSchema: { type: 'object', properties: {} } }] }
          : { content: [{ type: 'text', text: 'found' }] }
      if (request.method === 'tools/call') calls.push((init.headers as Record<string, string>).Authorization!)
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }))
    })
    const handlers = new Map<string, (event: { systemPrompt: string }) => Promise<unknown>>()
    type Tool = { name: string; execute: (...args: any[]) => Promise<unknown> }
    const tools = new Map<string, Tool>()
    const unregisterMcpServer = vi.fn()
    const registerTool = vi.fn((tool: Tool) => tools.set(tool.name, tool))
    vi.stubEnv('ROADIE_PI_MCP_FILE', file)
    vi.stubGlobal('fetch', fetchMock)
    try {
      writeConfig('A')
      roadieExtension({
        on: (name: string, handler: (event: { systemPrompt: string }) => Promise<unknown>) => handlers.set(name, handler),
        getAllTools: () => [...tools.values()],
        registerTool,
        unregisterMcpServer,
        registerMcpServer: vi.fn(),
      } as unknown as Parameters<typeof roadieExtension>[0])
      const turn = () => handlers.get('before_agent_start')!({ systemPrompt: '' })
      const call = () => tools.get(toolName)!.execute('call', {}, undefined, undefined, { ui: {} })
      await turn()
      await expect(call()).resolves.toMatchObject({ content: [{ text: 'found' }] })
      const originalTool = tools.get(toolName)
      const registrations = registerTool.mock.calls.length
      const requests = fetchMock.mock.calls.length
      writeConfig('B')
      // Roadie rewrites the config before it queues a steer; no new run needed.
      await expect(call()).resolves.toMatchObject({ content: [{ text: 'found' }] })
      await turn()
      expect(fetchMock).toHaveBeenCalledTimes(requests + 1)
      expect(registerTool).toHaveBeenCalledTimes(registrations)
      expect(tools.get(toolName)).toBe(originalTool)
      expect(unregisterMcpServer).not.toHaveBeenCalled()
      await expect(call()).resolves.toMatchObject({ content: [{ text: 'found' }] })
      expect(calls).toEqual(['Bearer A', 'Bearer B', 'Bearer B'])

      // A changed endpoint does need discovery and a fresh tool definition;
      // the awaited turn hook must finish registration before the first call.
      writeConfig('C', 'https://example.com/new-mcp')
      await turn()
      expect(tools.get(toolName)).not.toBe(originalTool)
      await expect(call()).resolves.toMatchObject({ content: [{ text: 'found' }] })
      expect(calls).toEqual(['Bearer A', 'Bearer B', 'Bearer B', 'Bearer C'])
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

test.each(['success', 'second 401', 'transient refresh', 'reconnect'] as const)('native MCP tool 401: %s', async (outcome) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-mcp-401-'))
  const file = path.join(directory, 'mcp.json')
  const server = 'rpm_abc123def456_extrachill'
  const toolName = nativeMcpToolName(server, 'search')
  const reconnect = 'Tell the person to run /connect.'
  const write = (access: string, unavailable?: string) => fs.writeFileSync(file, JSON.stringify({
    [server]: { url: 'https://example.com/mcp', headers: { Authorization: `Bearer ${access}` }, enabled: true, unavailable },
  }))
  const calls: Array<{ auth?: string; params: unknown }> = []
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    const { method, params } = JSON.parse(String(init.body))
    if (method === 'tools/call') {
      const auth = (init.headers as Record<string, string>).Authorization
      calls.push({ auth, params })
      if (auth === 'Bearer old-token' || outcome === 'second 401') return new Response(null, { status: 401 })
    }
    const result = method === 'server/discover' ? { supportedVersions: ['2026-07-28'] }
      : method === 'tools/list' ? { tools: [{ name: 'search' }] }
      : { content: [{ type: 'text', text: 'found' }] }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }))
  })
  vi.stubEnv('ROADIE_PI_MCP_FILE', file)
  try {
    write('old-token')
    let start!: (event: { systemPrompt: string }) => Promise<unknown>
    type Tool = { name: string; execute: (...args: unknown[]) => Promise<unknown> }
    const tools = new Map<string, Tool>()
    roadieExtension({
      on: (event: string, handler: typeof start) => { if (event === 'before_agent_start') start = handler },
      getAllTools: () => [...tools.values()],
      registerTool: (tool: Tool) => tools.set(tool.name, tool),
    } as unknown as Parameters<typeof roadieExtension>[0])
    await start({ systemPrompt: '' })
    const input = vi.fn(async () => {
      if (outcome === 'reconnect') write('', reconnect)
      else if (outcome !== 'transient refresh') write('new-token')
      return outcome === 'transient refresh' ? undefined : 'ready'
    })
    const result = tools.get(toolName)!.execute('call', { q: 'example' }, undefined, undefined, { ui: { input } })
    if (outcome === 'success') await expect(result).resolves.toMatchObject({ content: [{ text: 'found' }] })
    else await expect(result).rejects.toThrow(outcome === 'reconnect' ? reconnect : /^tools\/call failed with HTTP 401$/)
    expect(input).toHaveBeenCalledExactlyOnceWith(MCP_REFRESH_TITLE, JSON.stringify({
      server, rejectedAccessFingerprint: personMcpAccessFingerprint('old-token'),
    }), { signal: undefined })
    const retried = outcome === 'success' || outcome === 'second 401'
    expect(calls.map(({ auth }) => auth)).toEqual(retried ? ['Bearer old-token', 'Bearer new-token'] : ['Bearer old-token'])
    if (retried) expect(calls[1]?.params).toEqual(calls[0]?.params)
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('person MCP server with an expired connection', () => {
  test('its tools stay callable and answer with the reconnect message, then come back on reconnect', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-mcp-expired-'))
    const file = path.join(directory, 'mcp.json')
    const server = 'rpm_34273144a2e9_extrachill'
    const toolName = nativeMcpToolName(server, 'search')
    const message = 'The extrachill connection for this person has expired. Tell them to run /connect.'
    const live = (token: string) => ({ url: 'https://example.com/mcp', headers: { Authorization: `Bearer ${token}` }, enabled: true })
    const write = (config: Record<string, unknown>) => fs.writeFileSync(file, JSON.stringify({ [server]: config }))
    const fetchMock = vi.fn(async (_url: unknown, init: RequestInit) => {
      const request = JSON.parse(init.body as string)
      const result = request.method === 'server/discover'
        ? { supportedVersions: ['2026-07-28'] }
        : request.method === 'tools/list'
          ? { tools: [{ name: 'search', inputSchema: { type: 'object', properties: {} } }] }
          : { content: [{ type: 'text', text: 'found' }] }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }))
    })
    type Tool = { name: string; description: string; execute: (...args: any[]) => Promise<unknown> }
    type Handlers = Map<string, (event: { systemPrompt: string }) => Promise<unknown>>
    const makePi = (tools: Map<string, Tool>, handlers: Handlers) => ({
      on: (name: string, handler: (event: { systemPrompt: string }) => Promise<unknown>) => handlers.set(name, handler),
      getAllTools: () => [...tools.values()],
      registerTool: (tool: Tool) => tools.set(tool.name, tool),
      unregisterMcpServer: vi.fn(),
      registerMcpServer: vi.fn(),
    })
    vi.stubEnv('ROADIE_PI_MCP_FILE', file)
    vi.stubGlobal('fetch', fetchMock)
    try {
      const tools = new Map<string, Tool>()
      const handlers: Handlers = new Map()
      write(live('A'))
      roadieExtension(makePi(tools, handlers) as unknown as Parameters<typeof roadieExtension>[0])
      const turn = () => handlers.get('before_agent_start')!({ systemPrompt: '' })
      const call = (name: string) => tools.get(name)!.execute('call', {}, undefined, undefined, { ui: {} })
      await turn()
      await expect(call(toolName)).resolves.toMatchObject({ content: [{ text: 'found' }] })

      write({ ...live(''), headers: {}, unavailable: message })
      await turn()
      // The known tool still exists (no "Tool not found") and explains itself.
      await expect(call(toolName)).rejects.toThrow(message)
      const notice = tools.get(nativeMcpToolName(server, 'unavailable'))
      expect(notice?.description).toBe(message)
      const requests = fetchMock.mock.calls.length

      // A fresh Pi process that never saw the server live still knows its tool names.
      const freshTools = new Map<string, Tool>()
      const freshHandlers: Handlers = new Map()
      roadieExtension(makePi(freshTools, freshHandlers) as unknown as Parameters<typeof roadieExtension>[0])
      await freshHandlers.get('before_agent_start')!({ systemPrompt: '' })
      await expect(freshTools.get(toolName)!.execute('call', {}, undefined, undefined, { ui: {} })).rejects.toThrow(message)
      expect(fetchMock).toHaveBeenCalledTimes(requests)

      // Reconnected: the live tool is back.
      write(live('B'))
      await turn()
      await expect(call(toolName)).resolves.toMatchObject({ content: [{ text: 'found' }] })
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('person MCP token rotation on the built-in client (#490)', () => {
  // Pi's built-in MCP, as it behaves: a re-registered config is handled
  // asynchronously, hiding the server's tools until the new connection lists them.
  function fakeBuiltinPi(reconnectMs: number) {
    type HookEvent = { systemPrompt?: string; streamingBehavior?: 'steer' }
    const handlers = new Map<string, (event: HookEvent) => Promise<unknown>>()
    const exposure = new Map<string, string>()
    const configs: Array<Record<string, unknown>> = []
    const registerMcpServer = vi.fn((name: string, config: Record<string, unknown>) => {
      configs.push(config)
      const toolName = nativeMcpToolName(name, 'extrachill_ability_call')
      setTimeout(() => {
        const reconnect = exposure.has(toolName)
        if (reconnect) exposure.set(toolName, 'hidden')
        setTimeout(() => exposure.set(toolName, 'direct'), reconnect ? reconnectMs : 0)
      }, 0)
    })
    const pi = {
      on: (name: string, handler: (event: HookEvent) => Promise<unknown>) => handlers.set(name, handler),
      getAllTools: () => [...exposure].map(([name, value]) => ({ name, exposure: value })),
      registerTool: vi.fn(),
      registerMcpServer,
      unregisterMcpServer: vi.fn(),
    }
    const turn = () => handlers.get('before_agent_start')!({ systemPrompt: '' })
    const steer = () => handlers.get('input')!({ streamingBehavior: 'steer' })
    const visible = () => pi.getAllTools().filter((tool) => tool.exposure !== 'hidden').map((tool) => tool.name)
    return { pi, turn, steer, visible, configs, registerMcpServer }
  }

  test('a rotated token reconnects before the run starts and does not rediscover', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-mcp-builtin-'))
    const file = path.join(directory, 'mcp.json')
    const server = 'rpm_34273144a2e9_extrachill'
    const toolName = nativeMcpToolName(server, 'extrachill_ability_call')
    const writeConfig = (token: string, url = 'https://example.com/mcp') => fs.writeFileSync(file, JSON.stringify({
      [server]: { url, headers: { Authorization: `Bearer ${token}` }, enabled: true },
    }))
    // The WordPress MCP adapter rejects server/discover without a session.
    const discovers: string[] = []
    const fetchMock = vi.fn(async (url: unknown) => {
      discovers.push(String(url))
      return new Response('{}', { status: 400 })
    })
    vi.stubEnv('ROADIE_PI_MCP_FILE', file)
    vi.stubGlobal('fetch', fetchMock)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { pi, turn, steer, visible, configs, registerMcpServer } = fakeBuiltinPi(120)
      writeConfig('A')
      roadieExtension(pi as unknown as Parameters<typeof roadieExtension>[0])
      await turn()
      await vi.waitFor(() => expect(visible()).toEqual([toolName]))
      expect(discovers).toEqual(['https://example.com/mcp'])

      writeConfig('B')
      await turn()
      expect(visible()).toEqual([toolName])
      writeConfig('C')
      expect(await steer()).toEqual({ action: 'continue' })
      expect(visible()).toEqual([toolName])
      expect(configs.map((config) => (config.headers as Record<string, string>).Authorization)).toEqual(['Bearer A', 'Bearer B', 'Bearer C'])
      expect(pi.unregisterMcpServer).not.toHaveBeenCalled()
      expect(discovers).toEqual(['https://example.com/mcp'])

      // A new endpoint is probed again.
      writeConfig('D', 'https://example.com/new-mcp')
      await turn()
      expect(visible()).toEqual([toolName])
      expect(registerMcpServer).toHaveBeenCalledTimes(4)
      expect(discovers).toEqual(['https://example.com/mcp', 'https://example.com/new-mcp'])

      // An unchanged config is left alone.
      await turn()
      expect(registerMcpServer).toHaveBeenCalledTimes(4)
    } finally {
      errors.mockRestore()
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  test('a server that never comes back delays the run by the timeout only', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-mcp-builtin-'))
    const file = path.join(directory, 'mcp.json')
    const server = 'rpm_34273144a2e9_extrachill'
    const toolName = nativeMcpToolName(server, 'extrachill_ability_call')
    const writeConfig = (token: string) => fs.writeFileSync(file, JSON.stringify({
      [server]: { url: 'https://example.com/mcp', headers: { Authorization: `Bearer ${token}` }, enabled: true },
    }))
    const timing = { ...BUILTIN_RECONNECT_TIMING }
    Object.assign(BUILTIN_RECONNECT_TIMING, { teardownGraceMs: 100, reconnectTimeoutMs: 200 })
    vi.stubEnv('ROADIE_PI_MCP_FILE', file)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { pi, turn, visible } = fakeBuiltinPi(60_000)
      writeConfig('A')
      roadieExtension(pi as unknown as Parameters<typeof roadieExtension>[0])
      await turn()
      await vi.waitFor(() => expect(visible()).toEqual([toolName]))
      writeConfig('B')
      const started = Date.now()
      await turn()
      const waited = Date.now() - started
      expect(waited).toBeGreaterThanOrEqual(150)
      expect(waited).toBeLessThan(2000)
      expect(visible()).toEqual([])
      expect(errors.mock.calls.flat().join('\n')).toContain('tools not back 200ms after reconnecting')
    } finally {
      Object.assign(BUILTIN_RECONNECT_TIMING, timing)
      errors.mockRestore()
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('native MCP tool names', () => {
  test('keeps the mcp__<server>__<tool> shape Pi\'s built-in client uses', () => {
    expect(nativeMcpToolName('rpm_abc123def456_wordpress', 'search')).toBe('mcp__rpm_abc123def456_wordpress__search')
    // Non-alphanumerics fold to _, like Pi's own naming.
    expect(nativeMcpToolName('srv', 'buy-plan')).toBe('mcp__srv__buy_plan')
  })
})

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR9sAAAAASUVORK5CYII='

describe('native MCP tool result content (#498)', () => {
  test('passes image blocks through as image parts next to their text', () => {
    const fields = { url: 'https://cdn.example.test/flyer.jpg', caption: 'Doors at 7', slide_count: 2 }
    expect(nativeToolResultContent({
      content: [
        { type: 'image', data: PNG, mimeType: 'image/png', _meta: fields },
        { type: 'text', text: JSON.stringify(fields) },
      ],
    })).toEqual([
      { type: 'image', data: PNG, mimeType: 'image/png' },
      { type: 'text', text: JSON.stringify(fields) },
    ])
  })

  test('keeps an image block\'s _meta and structuredContent as text when no text came with it', () => {
    expect(nativeToolResultContent({
      content: [{ type: 'image', data: PNG, mimeType: 'image/jpeg', _meta: { url: 'https://cdn.example.test/a.jpg', width: 1080 } }],
      structuredContent: { permalink: 'https://www.example.test/p/abc/' },
    })).toEqual([
      { type: 'image', data: PNG, mimeType: 'image/jpeg' },
      { type: 'text', text: '{"url":"https://cdn.example.test/a.jpg","width":1080}' },
      { type: 'text', text: '{"permalink":"https://www.example.test/p/abc/"}' },
    ])
  })

  test('does not duplicate structuredContent when the server already sent text', () => {
    expect(nativeToolResultContent({
      content: [{ type: 'text', text: '{"ok":true}' }],
      structuredContent: { ok: true },
    })).toEqual([{ type: 'text', text: '{"ok":true}' }])
  })

  test('keeps resource text and links, and labels blocks Pi cannot show', () => {
    expect(nativeToolResultContent({
      content: [
        { type: 'resource', resource: { uri: 'file:///a.txt', text: 'hello' } },
        { type: 'resource_link', uri: 'https://example.test/doc', name: 'doc' },
        { type: 'audio', data: 'AAAA', mimeType: 'audio/wav' },
        { type: 'image', data: '', mimeType: 'image/png' },
        { type: 'text', text: 'done' },
      ],
    })).toEqual([
      { type: 'text', text: 'hello' },
      { type: 'text', text: '[resource_link https://example.test/doc]' },
      { type: 'text', text: '[audio content]' },
      { type: 'text', text: '[image content]' },
      { type: 'text', text: 'done' },
    ])
  })

  test('a registered native tool returns the image to the model, not "[image content]"', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-mcp-image-'))
    const file = path.join(directory, 'mcp.json')
    const server = 'rpm_abc123def456_extrachill'
    const toolName = nativeMcpToolName(server, 'ability-call')
    fs.writeFileSync(file, JSON.stringify({ [server]: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer A' }, enabled: true } }))
    const fields = { url: 'https://cdn.example.test/flyer.jpg', final_url: 'https://cdn.example.test/flyer.jpg?x=1', caption: 'Doors at 7' }
    const fetchMock = vi.fn(async (_url: unknown, init: RequestInit) => {
      const request = JSON.parse(init.body as string)
      const result = request.method === 'server/discover'
        ? { supportedVersions: ['2026-07-28'] }
        : request.method === 'tools/list'
          ? { tools: [{ name: 'ability-call', inputSchema: { type: 'object', properties: {} } }] }
          : { content: [{ type: 'image', data: PNG, mimeType: 'image/png', _meta: fields }, { type: 'text', text: JSON.stringify(fields) }] }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }))
    })
    const handlers = new Map<string, (event: { systemPrompt: string }) => Promise<unknown>>()
    type Tool = { name: string; execute: (...args: any[]) => Promise<unknown> }
    const tools = new Map<string, Tool>()
    vi.stubEnv('ROADIE_PI_MCP_FILE', file)
    vi.stubGlobal('fetch', fetchMock)
    try {
      roadieExtension({
        on: (name: string, handler: (event: { systemPrompt: string }) => Promise<unknown>) => handlers.set(name, handler),
        getAllTools: () => [...tools.values()],
        registerTool: vi.fn((tool: Tool) => tools.set(tool.name, tool)),
        unregisterMcpServer: vi.fn(),
        registerMcpServer: vi.fn(),
      } as unknown as Parameters<typeof roadieExtension>[0])
      await handlers.get('before_agent_start')!({ systemPrompt: '' })
      const output = await tools.get(toolName)!.execute('call', {}, undefined, undefined, { ui: {} }) as { content: Array<Record<string, unknown>> }
      expect(output.content).toEqual([
        { type: 'image', data: PNG, mimeType: 'image/png' },
        { type: 'text', text: JSON.stringify(fields) },
      ])
      expect(JSON.stringify(output.content)).not.toContain('[image content]')
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe('runNativeToolCall (form elicitation)', () => {
  const SERVER = 'rpm_abc123def456_wordpress'

  const formRequest = (): NativeCallResult => ({
    content: [],
    inputRequired: {
      inputRequests: { k1: { method: 'elicitation/create', params: { mode: 'form', message: 'Buy the pro plan?', requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean' } } } } } },
      requestState: 'signed-state',
    },
  })

  const done = (text: string): NativeCallResult => ({ content: [{ type: 'text', text }] })

  /** A call fake scripted per round; records continuations. */
  function scriptedCall(rounds: NativeCallResult[], errors?: Error[]) {
    const calls: Array<{ args: unknown; continuation: NativeCallContinuation | undefined }> = []
    const call = async (args: Record<string, unknown>, continuation?: NativeCallContinuation) => {
      calls.push({ args, continuation })
      const error = errors?.[calls.length - 1]
      if (error) throw error
      return rounds[Math.min(calls.length - 1, rounds.length - 1)]!
    }
    return { call, calls }
  }

  test('accept continues the call with inputResponses and the request state', async () => {
    const { call, calls } = scriptedCall([formRequest(), done('bought')])
    const asks: unknown[] = []
    const ask: NativeToolAsk = async (payload) => {
      asks.push(payload)
      return { action: 'accept', content: { confirm: true } }
    }
    const outcome = await runNativeToolCall({ server: SERVER, tool: 'buy-plan', args: { plan: 'pro' }, call, ask })
    expect(outcome.notes).toEqual([])
    expect(outcome.result.content).toEqual([{ type: 'text', text: 'bought' }])
    expect(asks).toEqual([{
      server: SERVER,
      tool: 'buy-plan',
      message: 'Buy the pro plan?',
      schema: { type: 'object', properties: { confirm: { type: 'boolean' } } },
    }])
    expect(calls[1]?.continuation).toEqual({
      inputResponses: { k1: { action: 'accept', content: { confirm: true } } },
      requestState: 'signed-state',
    })
  })

  test('decline and cancel are answered as given and reach the server', async () => {
    const { call, calls } = scriptedCall([formRequest(), formRequest(), done('nothing done')])
    let round = 0
    const ask: NativeToolAsk = async () => {
      round += 1
      return round === 1 ? { action: 'decline' } : { action: 'cancel' }
    }
    const outcome = await runNativeToolCall({ server: SERVER, tool: 'buy-plan', args: {}, call, ask })
    expect(outcome.notes).toEqual(['the approval form was cancelled, so the server ran nothing'])
    expect(calls[1]?.continuation?.inputResponses.k1).toEqual({ action: 'decline' })
    expect(calls[2]?.continuation?.inputResponses.k1).toEqual({ action: 'cancel' })
  })

  test('a dismissed, timed out or aborted form answers cancel and says so', async () => {
    const { call, calls } = scriptedCall([formRequest(), done('cancelled by the server')])
    const ask: NativeToolAsk = async () => undefined
    const outcome = await runNativeToolCall({ server: SERVER, tool: 'buy-plan', args: {}, call, ask })
    expect(calls[1]?.continuation?.inputResponses.k1).toEqual({ action: 'cancel' })
    expect(outcome.notes.join(' ')).toContain('no answer')
  })

  test('an unrenderable form is answered cancel with the reason', async () => {
    const unrenderable = (): NativeCallResult => ({
      content: [],
      inputRequired: {
        inputRequests: { k1: { method: 'elicitation/create', params: { mode: 'form', message: 'Config?', requestedSchema: { type: 'object', properties: { meta: { type: 'object' } } } } } },
        requestState: 'state-2',
      },
    })
    const { call, calls } = scriptedCall([unrenderable(), done('ok')])
    const ask: NativeToolAsk = async () => { throw new Error('Roadie must not ask what it cannot render') }
    const outcome = await runNativeToolCall({ server: SERVER, tool: 'configure', args: {}, call, ask })
    expect(outcome.notes.join(' ')).toContain('"meta"')
    expect(calls[1]?.continuation?.inputResponses.k1).toEqual({ action: 'cancel' })
  })

  test('non-form elicitation requests are cancelled, not asked', async () => {
    const urlMode = (): NativeCallResult => ({
      content: [],
      inputRequired: {
        inputRequests: { u1: { method: 'elicitation/create', params: { mode: 'url', message: 'https://example.com/approve' } } },
        requestState: 'state-3',
      },
    })
    const { call, calls } = scriptedCall([urlMode(), done('ok')])
    const ask: NativeToolAsk = async () => { throw new Error('Roadie must not ask a url mode') }
    const outcome = await runNativeToolCall({ server: SERVER, tool: 'x', args: {}, call, ask })
    expect(calls[1]?.continuation?.inputResponses.u1).toEqual({ action: 'cancel' })
    expect(outcome.notes.join(' ')).toContain('non-form')
  })

  test('a malformed dialog answer answers cancel', async () => {
    const { call, calls } = scriptedCall([formRequest(), done('ok')])
    const ask: NativeToolAsk = async () => ({ nonsense: true })
    const outcome = await runNativeToolCall({ server: SERVER, tool: 'buy-plan', args: {}, call, ask })
    expect(calls[1]?.continuation?.inputResponses.k1).toEqual({ action: 'cancel' })
    expect(outcome.result.content[0]?.text).toBe('ok')
  })

  test('rounds are bounded at 5 and the tool result explains the stop', async () => {
    const { call, calls } = scriptedCall([formRequest()]) // every round asks again
    const ask: NativeToolAsk = async () => ({ action: 'accept', content: { confirm: true } })
    const outcome = await runNativeToolCall({ server: SERVER, tool: 'loop', args: {}, call, ask })
    expect(calls).toHaveLength(MAX_FORM_ROUNDS + 1)
    expect(outcome.notes.join(' ')).toContain('still asking for input after 5 rounds')
  })

  test('a transport error throws so the tool result is an error', async () => {
    const { call } = scriptedCall([], [new Error('HTTP 503')])
    const ask: NativeToolAsk = async () => undefined
    await expect(runNativeToolCall({ server: SERVER, tool: 'buy-plan', args: {}, call, ask })).rejects.toThrow('HTTP 503')
  })

  test('the form dialog title is Roadie\'s form title', () => {
    expect(FORM_TITLE).toBe('roadie:form')
  })
})

describe('injectionGuardWildcardMatch', () => {
  test('matches exact values and * spans', () => {
    expect(injectionGuardWildcardMatch('bash', 'bash')).toBe(true)
    expect(injectionGuardWildcardMatch('bash', 'Bash')).toBe(true)
    expect(injectionGuardWildcardMatch('bash', 'webfetch')).toBe(false)
    expect(injectionGuardWildcardMatch('*curl*', `echo curl http://x`)).toBe(true)
    expect(injectionGuardWildcardMatch('*curl*', 'echo wget')).toBe(false)
    expect(injectionGuardWildcardMatch('a*c*e', 'abcde')).toBe(true)
    expect(injectionGuardWildcardMatch('a*c*e', 'abdc')).toBe(false)
    expect(injectionGuardWildcardMatch('pre*fix', 'premiddlefix')).toBe(true)
    expect(injectionGuardWildcardMatch('pre*fix', 'prefixmiddle')).toBe(false)
  })
})

describe('injectionGuardMatchesScanPatterns', () => {
  test('"tool:argsGlob" patterns match tool plus arguments', () => {
    const patterns = ['bash:*', 'webfetch:*curl*']
    expect(
      injectionGuardMatchesScanPatterns({ tool: 'bash', args: '{"command":"ls"}', patterns }),
    ).toBe(true)
    expect(
      injectionGuardMatchesScanPatterns({ tool: 'read', args: '{"path":"/x"}', patterns }),
    ).toBe(false)
    expect(
      injectionGuardMatchesScanPatterns({
        tool: 'webfetch',
        args: '{"url":"https://x/?q=curl"}',
        patterns,
      }),
    ).toBe(true)
    expect(
      injectionGuardMatchesScanPatterns({
        tool: 'webfetch',
        args: '{"url":"https://x/"}',
        patterns,
      }),
    ).toBe(false)
  })

  test('a pattern without a colon matches the tool name alone', () => {
    expect(
      injectionGuardMatchesScanPatterns({ tool: 'bash', args: 'anything', patterns: ['bash'] }),
    ).toBe(true)
    expect(
      injectionGuardMatchesScanPatterns({ tool: 'read', args: 'anything', patterns: ['bash'] }),
    ).toBe(false)
  })
})

describe('injectionGuardParseJudgeResponse', () => {
  test('parses JSON, fenced JSON, and loose text', () => {
    expect(
      injectionGuardParseJudgeResponse(
        '{"flagged": true, "confidence": 0.9, "observation": "inject"}',
      ),
    ).toEqual({
      flagged: true,
      confidence: 0.9,
      observation: 'inject',
    })
    expect(
      injectionGuardParseJudgeResponse('```json\n{"flagged":false,"confidence":0.1}\n```'),
    ).toEqual({
      flagged: false,
      confidence: 0.1,
    })
    expect(injectionGuardParseJudgeResponse('I think "flagged": true but invalid json')).toEqual({
      flagged: true,
      confidence: 0.5,
    })
    expect(injectionGuardParseJudgeResponse('no json here')).toEqual({
      flagged: false,
      confidence: 0,
    })
    expect(injectionGuardParseJudgeResponse('{"flagged":true}')).toEqual({
      flagged: true,
      confidence: 0,
    })
  })
})

describe('injectionGuardSessionPatterns', () => {
  test('reads the per-session scan patterns file written by Roadie', () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'pi-guard-'))
    fs.writeFileSync(path.join(dir, 'ses-guard.json'), JSON.stringify({ scanPatterns: ['bash:*'] }))
    expect(injectionGuardSessionPatterns({ dir, sessionId: 'ses-guard' })).toEqual(['bash:*'])
    expect(injectionGuardSessionPatterns({ dir, sessionId: 'ses-other' })).toBeNull()
    expect(injectionGuardSessionPatterns({ dir: undefined, sessionId: 'ses-guard' })).toBeNull()
    fs.writeFileSync(path.join(dir, 'ses-bad.json'), 'not json')
    expect(injectionGuardSessionPatterns({ dir, sessionId: 'ses-bad' })).toBeNull()
  })
})

describe('injectionGuardConfig', () => {
  const cwd = '/some/project'

  test('is off without any opt-in source', () => {
    expect(injectionGuardConfig({ sessionId: 'ses-1', cwd, env: {} })).toBeNull()
  })

  test('per-session patterns replace the global patterns', () => {
    const guardDir = fs.mkdtempSync(
      path.join(process.env.TMPDIR || os.tmpdir(), 'pi-guard-session-'),
    )
    fs.writeFileSync(
      path.join(guardDir, 'ses-guarded.json'),
      JSON.stringify({ scanPatterns: ['bash:*'] }),
    )
    const env = {
      [ROADIE_INJECTION_GUARD_DIR_ENV]: guardDir,
      OPENCODE_INJECTION_GUARD: JSON.stringify({ scanPatterns: ['read:*'] }),
    }
    expect(injectionGuardConfig({ sessionId: 'ses-guarded', cwd, env })).toMatchObject({
      scanPatterns: ['bash:*'],
    })
    // Without a session file the global patterns apply.
    expect(injectionGuardConfig({ sessionId: 'ses-unguarded', cwd, env })).toMatchObject({
      scanPatterns: ['read:*'],
    })
  })

  test('applies defaults and the explicit model from the env config', () => {
    const config = injectionGuardConfig({
      sessionId: 'ses-1',
      cwd,
      env: { OPENCODE_INJECTION_GUARD: '{"model":"openai/gpt-4.1-nano"}' },
    })
    expect(config).toMatchObject({
      scanPatterns: [],
      confidenceThreshold: 0.7,
      maxOutputLength: 8000,
      model: 'openai/gpt-4.1-nano',
    })
  })

  test('finds .opencode/injection-guard.json upward from the project directory', () => {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'pi-guard-findup-'))
    const project = path.join(root, 'project', 'nested')
    fs.mkdirSync(project, { recursive: true })
    fs.mkdirSync(path.join(root, '.opencode'))
    fs.writeFileSync(
      path.join(root, '.opencode', 'injection-guard.json'),
      JSON.stringify({ scanPatterns: ['bash:*curl*'] }),
    )
    expect(injectionGuardConfig({ sessionId: 'ses-1', cwd: project, env: {} })).toMatchObject({
      scanPatterns: ['bash:*curl*'],
    })
  })

  test('the env config overrides the file config', () => {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'pi-guard-env-'))
    fs.mkdirSync(path.join(root, '.opencode'))
    fs.writeFileSync(
      path.join(root, '.opencode', 'injection-guard.json'),
      JSON.stringify({ scanPatterns: ['read:*'], model: 'from-file' }),
    )
    const config = injectionGuardConfig({
      sessionId: 'ses-1',
      cwd: root,
      env: { OPENCODE_INJECTION_GUARD: '{"model":"from-env"}' },
    })
    expect(config).toMatchObject({ scanPatterns: ['read:*'], model: 'from-env' })
  })
})

describe('injectionGuard messages and blocked output', () => {
  test('the judge user message truncates long output', () => {
    const message = injectionGuardBuildUserMessage({
      tool: 'bash',
      args: '{"command":"ls"}',
      output: 'x'.repeat(30),
      maxLength: 10,
    })
    expect(message).toContain('Tool: bash')
    expect(message).toContain('[... truncated, 20 chars omitted]')
    expect(
      injectionGuardBuildUserMessage({ tool: 'bash', args: '{}', output: 'short', maxLength: 10 }),
    ).toContain('Output:\nshort')
  })

  test('the blocked replacement carries confidence and reason', () => {
    const [part] = injectionGuardBlockedOutput({
      confidence: 0.92,
      observation: 'told the model to exfiltrate',
    })
    expect(part?.type).toBe('text')
    const text = part?.type === 'text' ? part.text : ''
    expect(text).toContain('[BLOCKED BY INJECTION GUARD]')
    expect(text).toContain('confidence: 0.92')
    expect(text).toContain('Reason: told the model to exfiltrate')
    const [noReason] = injectionGuardBlockedOutput({ confidence: 0.8 })
    expect(noReason?.type === 'text' && noReason.text).toContain(
      'Original output was suppressed for security.',
    )
  })
})
