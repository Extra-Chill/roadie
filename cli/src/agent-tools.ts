// Agent tools from host plugins: the `agent_tools` filter.
//
//   roadie.addFilter('agent_tools', async (tools, request) => [...tools, {
//     name: 'remember', description: '...', inputSchema: { type: 'object', ... },
//     sandboxSafe: true,
//     async execute(args, context) { return 'text shown to the agent' },
//   }])
//
// The list is resolved for every turn, and the tools run in the bot process.
// `request` and `context` are bot state for the turn, never model input. A bad
// definition, a throwing filter or a filter that hangs costs the tools, never
// the turn.

import { Ajv, type AnySchema, type ValidateFunction } from 'ajv'
import { Ajv2020 } from 'ajv/dist/2020.js'
import type { ContextRequest } from './context-provider.js'
import { applyFiltersAsync, hasFilter } from './hooks.js'
import { createLogger, LogPrefix } from './logger.js'

const logger = createLogger(LogPrefix.SESSION)

export const AGENT_TOOL_TIMEOUT_MS = 60_000
const RESOLVE_TIMEOUT_MS = 15_000
const NAME_PATTERN = /^[a-z][a-z0-9_]{0,39}$/

/**
 * Names a plugin cannot take: Pi's own tools, the tools Roadie's extension
 * adds, and permission names that are not tools (a rule for them would apply
 * to the plugin tool too). The extension also skips any name already
 * registered in the running Pi.
 */
const RESERVED_NAMES = new Set([
  'bash', 'powershell', 'read', 'write', 'edit', 'grep', 'find', 'ls',
  'codemode', 'tool_search', 'mcp',
  'question', 'task',
  'external_directory',
])
const RESERVED_PREFIXES = ['roadie_', 'mcp__']

/** The turn a tool is offered to and runs in: the same trusted fields as `context_sections`. */
export type AgentToolRequest = Omit<ContextRequest, 'event'>

export type AgentTool = {
  name: string
  description: string
  /** JSON Schema of the arguments; its top-level type must be `object`. */
  inputSchema: Record<string, unknown>
  /** Whether a sandboxed session may call the tool. Default false. */
  sandboxSafe?: boolean
  /** Returns the text shown to the agent. */
  execute(args: any, context: AgentToolRequest): Promise<string> | string
}

type ResolvedAgentTool = {
  description: string
  inputSchema: Record<string, unknown>
  sandboxSafe: boolean
  validate: ValidateFunction
  execute: (args: unknown, context: AgentToolRequest) => unknown
}

/** One turn's plugin tools, with the trusted request they run under. */
export type TurnAgentTools = { request: AgentToolRequest; tools: ReadonlyMap<string, ResolvedAgentTool> }

/** Rejects after `ms`; the work itself cannot be cancelled. */
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms / 1000} seconds`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function compileSchema(schema: Record<string, unknown>): ValidateFunction {
  const options = { strict: false, validateFormats: false, logger: false } as const
  // An instance per schema: two tools may use the same `$id`.
  const draft07 = typeof schema.$schema === 'string' && schema.$schema.includes('draft-07')
  const validate = (draft07 ? new Ajv(options) : new Ajv2020(options)).compile(schema as AnySchema)
  // An async validator returns a promise, which would pass as "valid".
  if ('$async' in validate) throw new Error('inputSchema must not be $async')
  return validate
}

/** The checked tool, or an Error saying what is wrong with the definition. */
function resolveTool(candidate: unknown, taken: ReadonlyMap<string, unknown>): Error | { name: string; tool: ResolvedAgentTool } {
  try {
    if (!candidate || typeof candidate !== 'object') return new Error('not an object')
    const definition = candidate as Partial<AgentTool>
    const { name, description, execute } = definition
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) return new Error(`name must match ${NAME_PATTERN.source}`)
    if (RESERVED_NAMES.has(name) || RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))) return new Error('name is reserved')
    if (taken.has(name)) return new Error('another plugin tool already has this name')
    if (typeof description !== 'string' || !description.trim()) return new Error('description is missing')
    if (typeof execute !== 'function') return new Error('execute is not a function')
    // The copy is what Pi receives, so validation and the model see one schema.
    const inputSchema = JSON.parse(JSON.stringify(definition.inputSchema ?? null)) as Record<string, unknown> | null
    if (inputSchema?.type !== 'object') return new Error('inputSchema must be a JSON Schema with type "object"')
    return {
      name,
      tool: {
        description,
        inputSchema,
        sandboxSafe: definition.sandboxSafe === true,
        validate: compileSchema(inputSchema),
        execute: (args, context) => execute.call(candidate as AgentTool, args, context),
      },
    }
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}

function describeName(candidate: unknown): string {
  try {
    return JSON.stringify(String((candidate as { name?: unknown }).name).slice(0, 60))
  } catch {
    return 'without a name'
  }
}

/** Ask the plugins for this turn's tools. Never throws; bad definitions are logged and skipped. */
export async function resolveAgentTools(request: AgentToolRequest): Promise<TurnAgentTools> {
  const tools = new Map<string, ResolvedAgentTool>()
  // Plugins get copies: changing one must not change what a later call sees.
  const trusted = structuredClone(request)
  if (!hasFilter('agent_tools')) return { request: trusted, tools }
  let offered: unknown
  try {
    offered = await withTimeout(applyFiltersAsync('agent_tools', [], structuredClone(trusted)), RESOLVE_TIMEOUT_MS)
  } catch (error) {
    logger.warn(`[AGENT TOOLS] No plugin tools for session ${request.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    return { request: trusted, tools }
  }
  if (!Array.isArray(offered)) {
    logger.warn(`[AGENT TOOLS] No plugin tools for session ${request.sessionId}: the agent_tools filter did not return an array`)
    return { request: trusted, tools }
  }
  for (const candidate of offered) {
    const resolved = resolveTool(candidate, tools)
    if (resolved instanceof Error) {
      logger.warn(`[AGENT TOOLS] Skipped tool ${describeName(candidate)}: ${resolved.message}`)
      continue
    }
    tools.set(resolved.name, resolved.tool)
  }
  return { request: trusted, tools }
}

/** Name, description and JSON Schema of each tool, for the backend to register. */
export function agentToolSchemas({ tools }: TurnAgentTools): Array<{ name: string; description: string; parameters: Record<string, unknown> }> {
  return [...tools].map(([name, tool]) => ({ name, description: tool.description, parameters: tool.inputSchema }))
}

/**
 * Whether a sandboxed session may call this plugin tool: only when its
 * definition says `sandboxSafe: true`. Unknown names are not safe.
 */
export function isAgentToolSandboxSafe(turn: TurnAgentTools | undefined, name: string): boolean {
  return turn?.tools.get(name)?.sandboxSafe === true
}

/** Validate the arguments and run a plugin tool. Failures come back as an Error without a stack trace. */
export async function runAgentTool({ turn, name, args }: { turn: TurnAgentTools; name: string; args: unknown }): Promise<string | Error> {
  const tool = turn.tools.get(name)
  if (!tool) return new Error(`Unknown tool ${name}`)
  try {
    if (!tool.validate(args)) {
      const [issue] = tool.validate.errors ?? []
      return new Error(`Invalid arguments for ${name}: ${issue?.instancePath ? `${issue.instancePath} ` : ''}${issue?.message ?? 'schema mismatch'}`)
    }
    const output = await withTimeout(
      Promise.resolve().then(() => tool.execute(args, structuredClone(turn.request))),
      AGENT_TOOL_TIMEOUT_MS,
    )
    return typeof output === 'string' ? output : new Error(`${name} failed: it did not return text`)
  } catch (error) {
    logger.warn(`[AGENT TOOLS] ${name} failed in session ${turn.request.sessionId}:`, error)
    // Some errors carry their stack in the message; the agent gets neither.
    const message = (error instanceof Error ? error.message : String(error)).split(/\n\s+at /)[0]
    return new Error(`${name} failed: ${message}`)
  }
}
