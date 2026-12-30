import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import type { AgentBackendEvent } from './types.js'
import type { AgentToolRequest } from '../agent-tools.js'
import type { SessionTurnAttribution } from '../database.js'

// The envelope/management operations stay readable by the next generation.
// Bump this when the backend contract changes; keep the old event/reply shapes
// readable for as long as that generation can drain.
export const AGENT_PROTOCOL = 1
export const AGENT_SOCKET = /^agent-[\da-f]{16}\.sock$/
export const agentSockets = (dir: string) => fs.readdirSync(dir).filter(name => AGENT_SOCKET.test(name)).map(name => path.join(dir, name))

export const operations = {
  sessions: ['create', 'get', 'setPermissions', 'messages', 'prompt', 'command', 'abort', 'list', 'delete', 'fork', 'status', 'replyPermission', 'questions', 'replyQuestion', 'replyForm', 'setTitle', 'generateTitle', 'summarize'],
  catalog: ['providers', 'config', 'agents', 'commands'],
  mcp: ['addRemote', 'status', 'connect', 'disconnect'],
} as const

export type AgentContext = { attribution?: SessionTurnAttribution; pool?: string; sandbox?: import('../session-sandbox.js').SessionSandbox | null }
export type BotCall =
  | { kind: 'schemas'; request: AgentToolRequest }
  | { kind: 'tool'; request?: AgentToolRequest; name: string; args: unknown; context: { sessionId: string; directory: string } }
  | { kind: 'files'; sessionId: string; files: Array<{ name: string; data: string }> }
export type ToolSchema = { name: string; description: string; parameters: Record<string, unknown>; sandboxSafe?: boolean }
export type AgentStatusSnapshot = {
  protocol: number
  version: string
  generation: string
  pid: number
  draining: boolean
  sessions: string[]
  busy: string[]
  /** Whose permissions each running turn has, so a restarted bot knows who may steer it. */
  owners: Record<string, string>
  turns: string[]
  pending: string[]
  requests: string[]
  hidden: string[]
}
export type EventBatch = { events: Array<{ seq: number; event: AgentBackendEvent }> }
export type BotCalls = Array<{ id: number; call: BotCall }>
export type Envelope = { op: string; protocol?: number; input?: any; context?: AgentContext }

export function agentRequest<T>(socketPath: string, body: Envelope, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: '/', method: 'POST', agent: false, signal }, (res) => {
      res.setEncoding('utf8')
      let body = ''
      res.on('data', (chunk: string) => { body += chunk })
      res.on('error', reject)
      res.on('end', () => {
        try {
          const result = JSON.parse(body) as { value: T; error?: string }
          if (result.error) reject(new Error(result.error))
          else resolve(result.value)
        } catch (error) { reject(error) }
      })
    })
    req.once('error', reject)
    req.end(JSON.stringify({ protocol: AGENT_PROTOCOL, ...body }))
  })
}
