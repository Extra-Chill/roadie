// Plugin tools from the `agent_tools` filter: which definitions are accepted,
// how calls are validated and run, and the trusted context they get.

import { afterEach, describe, expect, test, vi } from 'vitest'
import { AGENT_TOOL_TIMEOUT_MS, agentToolSchemas, isAgentToolSandboxSafe, resolveAgentTools, runAgentTool, type AgentTool } from './agent-tools.js'
import { addFilter } from './hooks.js'
import { PLUGIN_API_VERSION } from './plugins.js'

const request = { sessionId: 'ses', directory: '/srv', actor: { platform: 'discord', id: '42' }, personId: 'host:42' }
const tool = (patch: Record<string, unknown> = {}) => ({
  name: 'remember',
  description: 'Save a note',
  inputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
  execute: async () => 'saved',
  ...patch,
}) as AgentTool

const cleanups: Array<() => void> = []
function offer(...tools: unknown[]) {
  cleanups.push(addFilter('agent_tools', async (value) => [...value, ...tools as AgentTool[]]))
}
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.useRealTimers()
})

test('plugins can detect support', () => {
  expect(PLUGIN_API_VERSION).toBe(2)
})

describe('definitions', () => {
  test('bad ones are skipped, good ones stay, and the first of two equal names wins', async () => {
    offer(
      null,
      ...['Remember', '1st', 'a-b', 'a'.repeat(41), 'bash', 'task', 'question', 'codemode', 'external_directory', 'roadie_x', 'mcp__a__b'].map((name) => tool({ name })),
      tool({ name: 'no_description', description: '' }),
      tool({ name: 'no_execute', execute: undefined }),
      tool({ name: 'no_schema', inputSchema: undefined }),
      tool({ name: 'not_object', inputSchema: { type: 'string' } }),
      tool({ name: 'bad_schema', inputSchema: { type: 'object', properties: { a: { type: 'nope' } } } }),
      tool({ name: 'async_schema', inputSchema: { $async: true, type: 'object' } }),
      { get name() { throw new Error('getter') } },
      tool(),
      tool({ description: 'Duplicate' }),
      tool({ name: 'a'.repeat(40) }),
    )
    expect(agentToolSchemas(await resolveAgentTools(request)).map((entry) => [entry.name, entry.description])).toEqual([
      ['remember', 'Save a note'],
      ['a'.repeat(40), 'Save a note'],
    ])
  })

  test('a filter that throws, returns no list or hangs costs no turn', async () => {
    offer(tool())
    cleanups.push(addFilter('agent_tools', async () => { throw new Error('down') }))
    expect((await resolveAgentTools(request)).tools.size).toBe(1)
    cleanups.push(addFilter('agent_tools', () => 'nonsense' as never))
    expect((await resolveAgentTools(request)).tools.size).toBe(0)
    vi.useFakeTimers()
    cleanups.push(addFilter('agent_tools', () => new Promise<never>(() => {})))
    const hanging = resolveAgentTools(request)
    await vi.advanceTimersByTimeAsync(15_000)
    expect((await hanging).tools.size).toBe(0)
  })

  test('only an explicit sandboxSafe: true is sandbox-safe', async () => {
    offer(tool({ name: 'safe', sandboxSafe: true }), tool({ name: 'unset' }), tool({ name: 'truthy', sandboxSafe: 'yes' }))
    const turn = await resolveAgentTools(request)
    expect(['safe', 'unset', 'truthy', 'missing'].map((name) => isAgentToolSandboxSafe(turn, name))).toEqual([true, false, false, false])
    expect(isAgentToolSandboxSafe(undefined, 'safe')).toBe(false)
  })
})

describe('calls', () => {
  test('execute gets valid arguments and the bot\'s context, whatever the arguments or an earlier call say', async () => {
    const execute = vi.fn(async (_args: unknown, context: { personId?: string }) => {
      const seen = context.personId
      context.personId = 'tampered'
      return `saved for ${seen}`
    })
    offer(tool({ execute }))
    const turn = await resolveAgentTools(request)
    const args = { note: 'hi', personId: 'host:1' }
    expect(await runAgentTool({ turn, name: 'remember', args })).toBe('saved for host:42')
    expect(await runAgentTool({ turn, name: 'remember', args })).toBe('saved for host:42')
    expect(execute.mock.calls[0]![0]).toEqual(args)
  })

  test.each(['http://json-schema.org/draft-07/schema#', 'https://json-schema.org/draft/2020-12/schema'])('arguments are checked before execute (%s)', async ($schema) => {
    const execute = vi.fn(async () => 'saved')
    offer(tool({ execute, inputSchema: { ...tool().inputSchema, $schema } }))
    const turn = await resolveAgentTools(request)
    for (const args of [{}, { note: 1 }, undefined]) {
      const result = await runAgentTool({ turn, name: 'remember', args })
      expect(result).toBeInstanceOf(Error)
      expect((result as Error).message).toMatch(/^Invalid arguments for remember: /)
    }
    expect(execute).not.toHaveBeenCalled()
    expect(await runAgentTool({ turn, name: 'remember', args: { note: 'x' } })).toBe('saved')
  })

  test('errors, wrong results and timeouts are tool errors without a stack trace', async () => {
    offer(
      tool({ name: 'throws', execute: () => { throw new Error('disk full\n    at secret (/srv/plugin.js:1:1)') } }),
      tool({ name: 'no_text', execute: async () => ({ ok: true }) }),
      tool({ name: 'hangs', execute: () => new Promise(() => {}) }),
    )
    const turn = await resolveAgentTools(request)
    const run = async (name: string) => (await runAgentTool({ turn, name, args: { note: 'x' } }) as Error).message
    expect(await run('throws')).toBe('throws failed: disk full')
    expect(await run('no_text')).toBe('no_text failed: it did not return text')
    vi.useFakeTimers()
    const hanging = run('hangs')
    await vi.advanceTimersByTimeAsync(AGENT_TOOL_TIMEOUT_MS)
    expect(await hanging).toBe('hangs failed: timed out after 60 seconds')
  })
})
