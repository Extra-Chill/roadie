import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { claimSocket, listenPrivateSocket } from '../local-socket.js'
import { AGENT_PROTOCOL, operations, type AgentStatusSnapshot, type BotCall, type Envelope, type EventBatch } from './agent-wire.js'
import type { PiBackendProvider } from './pi/backend.js'
import { agentEventSessionId } from './events.js'

export async function serveAgents({ socket, provider, protocol = AGENT_PROTOCOL, version, hidden, stop }: {
  socket: string
  provider: PiBackendProvider
  protocol?: number
  version: string
  hidden: string[]
  stop: () => Promise<void>
}) {
  let draining = false
  const generation = path.basename(socket)
  let closing = false
  let inFlight = 0
  let seq = 0
  let callId = 0
  const events: EventBatch['events'] = []
  const calls = new Map<number, { call: BotCall; resolve: (value: unknown) => void }>()
  const asks = new Map<string, EventBatch['events'][number]>()
  // Track the most recent start so acknowledging an earlier idle cannot
  // erase a newer turn's interruption record.
  const turns = new Map<string, number>()
  const activeFile = `${socket}.turns`
  const backend = provider.getBackend()
  const controller = new AbortController()
  // Installed before accepting any RPC, so even a very fast turn is journaled.
  provider.connectBot = call => new Promise(resolve => {
    if (closing) return resolve(new Error('Agent process is stopping'))
    calls.set(++callId, { call, resolve })
  })
  const recordTurns = () => {
    const temp = `${activeFile}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify([...turns.keys()]), { mode: 0o600 })
    fs.renameSync(temp, activeFile)
  }
  const status = (): AgentStatusSnapshot => ({
    protocol, version, generation, pid: process.pid, draining: draining || closing, ...provider.liveState(), hidden,
    turns: [...turns.keys()], pending: [...new Set([...events, ...asks.values()].flatMap(({ event }) => event.sessionId ? [event.sessionId] : event.events.flatMap(entry => agentEventSessionId(entry) ?? [])))],
  })
  const maybeStop = () => {
    if (draining && !closing && !inFlight && !events.length && !calls.size && !provider.liveState().busy.length) void stop()
  }
  const stream = await provider.subscribeEvents({ signal: controller.signal })
  void (async () => {
    for await (const event of stream) {
      const item = { seq: ++seq, event }
      events.push(item)
      for (const entry of event.events) {
        if (entry.type === 'permission.asked' || entry.type === 'question.asked' || entry.type === 'form.asked') asks.set(entry.request.id, item)
        if (entry.type === 'permission.replied' || entry.type === 'question.replied' || entry.type === 'question.rejected' || entry.type === 'form.replied') asks.delete(entry.requestId)
        if (entry.type === 'status' && entry.status.state === 'busy' && entry.sessionId === event.sessionId) {
          turns.set(entry.sessionId, item.seq)
          recordTurns()
        }
      }
    }
  })().catch(() => { void stop() })

  async function handle({ op, input, context, protocol: client }: Envelope): Promise<unknown> {
    if (op === 'status') return status()
    if (op === 'stop') { setImmediate(() => { void stop() }); return }
    if (closing) throw new Error('Roadie agent process is stopping')
    if (op === 'drain') { draining = true; return status() }
    if (op === 'calls') return [...calls].map(([id, { call }]) => ({ id, call }))
    if (op === 'poll') {
      const replay = input?.replay ? [...asks.values()].filter(item => !events.includes(item)) : []
      return { events: [...replay.sort((a, b) => a.seq - b.seq), ...events.slice(0, 128)] } satisfies EventBatch
    }
    if (op === 'ack') {
      let changed = false
      while (events.length && events[0]!.seq <= input.seq) {
        const item = events.shift()!
        for (const event of item.event.events) {
          if (event.type === 'idle' && (turns.get(event.sessionId) ?? Infinity) < item.seq) {
            changed = turns.delete(event.sessionId) || changed
          }
        }
      }
      if (changed) recordTurns()
      return
    }
    if (op === 'answer') {
      const pending = calls.get(input.id)
      if (pending) {
        calls.delete(input.id)
        pending.resolve(input.error ? new Error(input.error) : input.value)
      }
      return
    }
    const [group, method] = op.split('.')
    const methods = operations[group as keyof typeof operations] as readonly string[] | undefined
    if (!methods?.includes(method ?? '')) throw new Error('Unknown agent operation')
    const drainSafe = ['get', 'messages', 'list', 'questions', 'status', 'abort', 'replyPermission', 'replyQuestion', 'replyForm'].includes(method!) || group === 'mcp'
    // A turn that outlives an upgrade is still served here: messages,
    // permission updates and titles for it all reach this process.
    const runsTurn = client === protocol && provider.liveState().busy.includes(input?.sessionId)
    if ((draining || client !== protocol) && !drainSafe && !runsTurn) throw new Error('This agent process is draining; try again when the running turn finishes')
    if (context && input?.sessionId) provider.setContext(input.sessionId, context)
    const fn = (backend[group as keyof typeof backend] as Record<string, (arg: unknown) => Promise<unknown>>)[method!]!
    inFlight++
    try {
      const value = op === 'sessions.create' && context?.sandbox !== undefined
        ? await provider.createSession(input, context.sandbox)
        : await fn(input)
      if (value instanceof Error) throw value
      return value
    } finally { inFlight-- }
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      let body = ''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        body += chunk
        if (body.length > 64 * 1024 * 1024) throw new Error('Agent request is too large')
      }
      const envelope = JSON.parse(body) as Envelope
      try {
        res.end(JSON.stringify({ value: await handle(envelope) }))
      } catch (error) {
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Agent operation failed' }))
      }
      maybeStop()
    })().catch(() => { res.writeHead(400).end() })
  })
  const claimed = await claimSocket(socket)
  if (claimed instanceof Error) throw claimed
  await listenPrivateSocket(server, socket)
  return {
    stopAcceptingWork() {
      // Freeze the interruption record before killing Pi. An idle event from
      // a killed child must not be acknowledged as a successfully finished turn
      // (notably when systemd sends SIGTERM to both bot and worker).
      closing = true
      controller.abort()
      for (const pending of calls.values()) pending.resolve(new Error('Agent process is stopping'))
      calls.clear()
    },
    async close() {
      const closed = new Promise<void>(resolve => server.close(() => resolve()))
      server.closeAllConnections()
      await closed
      fs.rmSync(socket, { force: true })
      if (!turns.size && fs.existsSync(activeFile)) fs.rmSync(activeFile, { force: true })
    },
  }
}
