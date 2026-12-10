// The Pi backend driving real `pi --mode rpc` processes against a scripted
// model server. Skipped when no `pi` binary is available (set ROADIE_PI_BIN).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import type { AgentEvent } from '../events.js'
import { PiBackendProvider } from './backend.js'
import { fakeModelsJson, startFakeModelServer } from './fake-model-server.js'
import { loadFileEditEvents } from '../../file-edit-log.js'
import { findPi } from './find-pi.js'

const bin = findPi()

describe.skipIf(!bin)('Pi backend over real pi processes', () => {
  let server: Awaited<ReturnType<typeof startFakeModelServer>>
  let root: string
  let project: string
  let provider: PiBackendProvider
  const events: AgentEvent[] = []
  const controller = new AbortController()

  const makeProvider = () => new PiBackendProvider({
    bin: bin!,
    sessionDir: path.join(root, 'sessions'),
    model: 'fake/fake-1',
    env: { PI_CODING_AGENT_DIR: path.join(root, 'agent'), PI_OFFLINE: '1' },
  })

  async function listen(target: PiBackendProvider) {
    const stream = await target.subscribeEvents({ signal: controller.signal })
    void (async () => {
      for await (const item of stream) events.push(...item.events)
    })()
  }

  async function until<T>(find: () => T | undefined, ms = 30_000): Promise<T> {
    const start = Date.now()
    while (Date.now() - start < ms) {
      const found = find()
      if (found !== undefined) return found
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error('timed out')
  }

  const idleCount = (sessionId: string) => events.filter((e) => e.type === 'idle' && e.sessionId === sessionId).length

  beforeAll(async () => {
    server = await startFakeModelServer({ matchers: [
      { id: 'batch-write-read', when: { latestUserTextEquals: 'BATCH_WRITE_READ', lastMessageRole: 'user' }, then: { parts: [
        { type: 'tool-call', toolCallId: 'batch-bash', toolName: 'bash', input: JSON.stringify({ command: 'sleep 0.3; printf v2 > batch.txt' }) },
        { type: 'tool-call', toolCallId: 'batch-read', toolName: 'read', input: JSON.stringify({ path: 'batch.txt' }) },
        { type: 'finish', finishReason: 'tool-calls' },
      ] } },
      { id: 'roadie-compaction', when: { rawPromptIncludes: 'Create a compact continuation summary of at most', toolsEmpty: true }, then: { parts: [
        { type: 'text-delta', id: 'summary', delta: 'ROADIE_BOUNDED_SUMMARY' },
        { type: 'finish', finishReason: 'stop' },
      ] } },
      { id: 'title-rejected', when: { latestUserTextIncludes: 'TITLE_MODEL_REJECTS', toolsEmpty: true }, then: { error: { status: 400, message: 'thinking is not supported for this model' } } },
      // A run with several sequential tool calls: STEER_ONE starts it with a
      // slow tool, a steered-in STEER_TWO queues a second tool, and once that
      // tool's output is in the history the run answers with text.
      { id: 'steer-first-tool', priority: 10, when: { latestUserTextIncludes: 'STEER_ONE' }, then: { parts: [
        { type: 'tool-call', toolCallId: 'steer-bash-one', toolName: 'bash', input: JSON.stringify({ command: 'sleep 1 && echo steer-one-done' }) },
        { type: 'finish', finishReason: 'tool-calls' },
      ] } },
      { id: 'steer-second-tool', priority: 9, when: { latestUserTextIncludes: 'STEER_TWO' }, then: { parts: [
        { type: 'tool-call', toolCallId: 'steer-bash-two', toolName: 'bash', input: JSON.stringify({ command: 'echo steer-two-done' }) },
        { type: 'finish', finishReason: 'tool-calls' },
      ] } },
      { id: 'steer-finish', priority: 11, when: { latestUserTextIncludes: 'STEER_TWO', rawPromptIncludes: 'steer-two-done' }, then: { parts: [
        { type: 'text-delta', id: 'steer-done', delta: 'steered run finished' },
        { type: 'finish', finishReason: 'stop' },
      ] } },
    ] })
    // Pi records the physical cwd. TMPDIR may contain symlinks (including
    // macOS /var and sandbox aliases), so use that same path for assertions
    // and directory-filtered session lookups after a restart.
    root = fs.realpathSync(fs.mkdtempSync(path.join(process.env['TMPDIR'] || os.tmpdir(), 'roadie-pi-')))
    project = path.join(root, 'project')
    fs.mkdirSync(project)
    fs.mkdirSync(path.join(root, 'agent'))
    fs.writeFileSync(path.join(root, 'agent', 'models.json'), fakeModelsJson(server.baseUrl))
    provider = makeProvider()
    await listen(provider)
  })

  afterAll(async () => {
    controller.abort()
    provider?.dispose()
    await server?.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  let sessionId = ''

  test('create, prompt, stream a reply, go idle', async () => {
    const session = await provider.getBackend().sessions.create({ directory: project, title: 'pi e2e' })
    if (session instanceof Error) throw session
    sessionId = session.id
    expect(session.directory).toBe(project)
    const result = await provider.getBackend().sessions.prompt({ sessionId, directory: project, parts: [{ kind: 'text', text: 'say hi' }], system: 'ROADIE_SYSTEM_MARKER' })
    expect(result).toBeUndefined()
    await until(() => (idleCount(sessionId) >= 1 ? true : undefined))
    const text = events.find((e) => e.type === 'part' && e.part.kind === 'text' && e.part.endedAt && e.part.messageId.startsWith('pi-assistant'))
    expect(text?.type === 'part' && text.part.kind === 'text' && text.part.text).toBe('hello from the fake model')
    const done = events.find((e) => e.type === 'message' && e.message.role === 'assistant' && e.message.completedAt)
    expect(done?.type === 'message' && done.message.finish).toBe('stop')
  })

  test('a read batched after bash sees the new content in the session cwd', async () => {
    const directory = path.join(root, 'batch-project')
    fs.mkdirSync(directory)
    fs.writeFileSync(path.join(directory, 'batch.txt'), 'v1')
    const session = await provider.getBackend().sessions.create({ directory })
    if (session instanceof Error) throw session
    // The overridden built-in still passes through Roadie's permission hook.
    await provider.getBackend().sessions.setPermissions({ sessionId: session.id, permission: [{ permission: 'bash', pattern: '*', action: 'ask' }] })
    await provider.getBackend().sessions.prompt({ sessionId: session.id, directory, parts: [{ kind: 'text', text: 'BATCH_WRITE_READ' }] })
    const asked = await until(() => events.find((e) => e.type === 'permission.asked' && e.request.sessionId === session.id))
    if (asked.type !== 'permission.asked') throw new Error('unreachable')
    expect(fs.readFileSync(path.join(directory, 'batch.txt'), 'utf8')).toBe('v1')
    await provider.getBackend().sessions.replyPermission({ requestId: asked.request.id, directory, reply: 'once' })
    await until(() => idleCount(session.id) > 0 ? true : undefined)
    const read = events.findLast((e) => e.type === 'part' && e.part.sessionId === session.id && e.part.kind === 'tool' && e.part.tool === 'read')
    expect(read?.type === 'part' && read.part.kind === 'tool' && read.part.status).toBe('completed')
    expect(read?.type === 'part' && read.part.kind === 'tool' && read.part.output).toBe('v2')
  }, 30_000)

  test('Roadie compaction persists an extension summary and the next prompt replies', async () => {
    const project = path.join(root, 'compact-project')
    fs.mkdirSync(path.join(project, '.pi'), { recursive: true })
    fs.writeFileSync(path.join(project, '.pi', 'settings.json'), JSON.stringify({ compaction: { keepRecentTokens: 0 } }))
    const session = await provider.getBackend().sessions.create({ directory: project })
    if (session instanceof Error) throw session
    const run = async (text: string) => {
      const before = idleCount(session.id)
      await provider.getBackend().sessions.prompt({ sessionId: session.id, directory: project, parts: [{ kind: 'text', text }] })
      await until(() => idleCount(session.id) > before ? true : undefined)
    }
    await run('history for compaction')
    for (let round = 0; round < 2; round++) {
      expect(await provider.getBackend().sessions.summarize!({ sessionId: session.id, directory: project, model: { providerId: 'fake', modelId: 'fake-1' } })).toBeUndefined()
      await run(`continue after compaction ${round}`)
    }
    const files = fs.readdirSync(path.join(root, 'sessions'), { recursive: true })
    const entries = files.filter((file) => String(file).endsWith('.jsonl')).flatMap((file) => fs.readFileSync(path.join(root, 'sessions', String(file)), 'utf8').trim().split('\n').map((line) => JSON.parse(line)))
    const summaries = entries.filter((entry) => entry.type === 'compaction' && entry.summary === 'ROADIE_BOUNDED_SUMMARY')
    expect(summaries).toHaveLength(2)
    expect(summaries.every((entry) => entry.fromHook === true)).toBe(true)
  }, 30_000)

  test('text-only tool_use is hidden and corrected into a real tool call', async () => {
    const args = JSON.stringify({ message: 'Proceed?', buttons: [{ label: 'Proceed' }] })
    const fake = await startFakeModelServer({ matchers: [
      { id: 'malformed', when: { latestUserTextEquals: 'MALFORMED_CALL' }, then: { parts: [
        { type: 'text-delta', id: 'bad', delta: `Ready. <invoke name="roadie_action_buttons"><parameter name="buttons">${args}</parameter></invoke>` },
        { type: 'finish', finishReason: 'tool-calls' },
      ] } },
      { id: 'corrected', when: { latestUserTextIncludes: 'Your previous reply', lastMessageRole: 'user' }, then: { parts: [
        { type: 'tool-call', toolCallId: 'real-buttons', toolName: 'roadie_action_buttons', input: args },
        { type: 'finish', finishReason: 'tool-calls' },
      ] } },
    ] })
    const agentDir = path.join(root, 'malformed-agent')
    fs.mkdirSync(agentDir)
    fs.writeFileSync(path.join(agentDir, 'models.json'), fakeModelsJson(fake.baseUrl.replace(/\/v1$/, ''), { api: 'anthropic-messages' }))
    const target = new PiBackendProvider({ bin: bin!, sessionDir: path.join(root, 'malformed-sessions'), model: 'fake/fake-1', env: { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' } })
    try {
      await listen(target)
      const session = await target.getBackend().sessions.create({ directory: project })
      if (session instanceof Error) throw session
      await target.getBackend().sessions.prompt({ sessionId: session.id, directory: project, parts: [{ kind: 'text', text: 'MALFORMED_CALL' }] })
      const executed = await until(() => events.find((e) => e.type === 'part' && e.part.sessionId === session.id && e.part.kind === 'tool' && e.part.tool === 'roadie_action_buttons' && e.part.status === 'completed'))
      // No chat thread is bound in this backend-only harness, but the actual
      // Roadie tool implementation ran (rather than executing parsed markup).
      expect(executed.type === 'part' && executed.part.kind === 'tool' && executed.part.output).toBe('Could not find thread for current session')
      const output = events.filter((e) => e.type === 'part' && e.part.sessionId === session.id && e.part.kind === 'text')
      expect(JSON.stringify(output)).not.toContain('<invoke')
      expect(JSON.stringify(output)).toContain('Ready.')
      expect(fake.log.filter((entry) => entry.matcher === 'corrected')).toHaveLength(1)
      expect(JSON.stringify(fake.log[1]!.messages)).not.toContain('<invoke')
    } finally {
      await target.dispose()
      await fake.close()
    }
  })

  test('a title reply that leads with commentary is named from its final text block', async () => {
    const fake = await startFakeModelServer({ matchers: [
      { id: 'commentary-title', when: { toolsEmpty: true }, then: { parts: [
        { type: 'text-delta', id: 'commentary', delta: 'Need title only. The attachment describes a failed import.' },
        { type: 'text-delta', id: 'answer', delta: 'Debug Failed Static Site Import\n' },
        { type: 'finish', finishReason: 'stop' },
      ] } },
    ] })
    const agentDir = path.join(root, 'commentary-title-agent')
    fs.mkdirSync(agentDir)
    fs.writeFileSync(path.join(agentDir, 'models.json'), fakeModelsJson(fake.baseUrl.replace(/\/v1$/, ''), { api: 'anthropic-messages' }))
    const target = new PiBackendProvider({ bin: bin!, sessionDir: path.join(root, 'commentary-title-sessions'), model: 'fake/fake-1', env: { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' } })
    try {
      expect(await target.getBackend().sessions.generateTitle!({ sessionId: 'ses_title', directory: project, prompt: '<attachment filename="message.txt">Import source failed</attachment>' })).toBe('Debug Failed Static Site Import')
    } finally {
      await target.dispose()
      await fake.close()
    }
  })

  test('a tool call asks Roadie; an allow rule lets it run', async () => {
    const before = idleCount(sessionId)
    await provider.getBackend().sessions.prompt({ sessionId, directory: project, parts: [{ kind: 'text', text: 'RUN_TOOL echo allowed-output' }] })
    await until(() => (idleCount(sessionId) > before ? true : undefined))
    const tool = events.findLast((e) => e.type === 'part' && e.part.kind === 'tool')
    expect(tool?.type === 'part' && tool.part.kind === 'tool' && tool.part.status).toBe('completed')
    expect(tool?.type === 'part' && tool.part.kind === 'tool' && tool.part.output).toContain('allowed-output')
  })

  test('an ask rule surfaces permission.asked and waits for the reply', async () => {
    await provider.getBackend().sessions.setPermissions({ sessionId, permission: [{ permission: 'bash', pattern: '*', action: 'ask' }] })
    const before = idleCount(sessionId)
    await provider.getBackend().sessions.prompt({ sessionId, directory: project, parts: [{ kind: 'text', text: 'RUN_TOOL echo after-approval' }] })
    const asked = await until(() => events.find((e) => e.type === 'permission.asked' && e.request.patterns.includes('echo after-approval')))
    if (asked.type !== 'permission.asked') throw new Error('unreachable')
    expect(asked.request.permission).toBe('bash')
    expect(idleCount(sessionId)).toBe(before)
    expect(await provider.getBackend().sessions.replyPermission({ requestId: asked.request.id, directory: project, reply: 'once' })).toBeUndefined()
    await until(() => (idleCount(sessionId) > before ? true : undefined))
    const tool = events.findLast((e) => e.type === 'part' && e.part.kind === 'tool')
    expect(tool?.type === 'part' && tool.part.kind === 'tool' && tool.part.output).toContain('after-approval')
  })

  test('a rejected permission blocks the tool', async () => {
    const before = idleCount(sessionId)
    await provider.getBackend().sessions.prompt({ sessionId, directory: project, parts: [{ kind: 'text', text: 'RUN_TOOL echo never-runs' }] })
    const asked = await until(() => events.find((e) => e.type === 'permission.asked' && e.request.patterns.includes('echo never-runs')))
    if (asked.type !== 'permission.asked') throw new Error('unreachable')
    await provider.getBackend().sessions.replyPermission({ requestId: asked.request.id, directory: project, reply: 'reject' })
    await until(() => (idleCount(sessionId) > before ? true : undefined))
    const tool = events.findLast((e) => e.type === 'part' && e.part.kind === 'tool')
    expect(tool?.type === 'part' && tool.part.kind === 'tool' && tool.part.status).toBe('error')
  })

  test('a prompt sent while a tool runs steers in at the tool boundary, before the run settles', async () => {
    const session = await provider.getBackend().sessions.create({ directory: project })
    if (session instanceof Error) throw session
    const before = idleCount(session.id)
    await provider.getBackend().sessions.prompt({ sessionId: session.id, directory: project, parts: [{ kind: 'text', text: 'STEER_ONE start the run' }] })
    // The scripted first tool call sleeps: the second prompt is sent while it runs.
    await until(() => events.find((e) => e.type === 'part' && e.part.kind === 'tool' && e.part.sessionId === session.id && e.part.status === 'running'))
    await provider.getBackend().sessions.prompt({ sessionId: session.id, directory: project, parts: [{ kind: 'text', text: 'STEER_TWO mid-run note' }] })
    await until(() => (idleCount(session.id) > before ? true : undefined))

    // The steered message reached the model in the request that still carried
    // the first tool's history — a tool boundary, before the second tool ran —
    // and before the request that produced the run's final assistant reply,
    // not after the run settled.
    const steerAt = server.log.findIndex((entry) => entry.messages.some((m) => m.role === 'user' && JSON.stringify(m.content).includes('STEER_TWO')))
    expect(steerAt).toBeGreaterThan(-1)
    const steered = JSON.stringify(server.log[steerAt]!.messages)
    expect(steered).toContain('STEER_ONE')
    expect(steered).toContain('steer-one-done')
    expect(steered).not.toContain('steer-two-done')
    expect(server.log.findIndex((entry) => entry.matcher === 'steer-finish')).toBeGreaterThan(steerAt)
    // One run: steering continued it instead of holding the message for a second run.
    expect(idleCount(session.id)).toBe(before + 1)
  }, 30_000)

  test('history matches what streamed, and the system prompt reached the model only through the extension', async () => {
    const history = await provider.getBackend().sessions.messages({ sessionId, directory: project })
    if (history instanceof Error) throw history
    expect(history.filter((h) => h.message.role === 'user')).toHaveLength(4)
    const streamedIds = new Set(events.flatMap((e) => (e.type === 'message' ? [e.message.id] : [])))
    for (const entry of history) expect(streamedIds.has(entry.message.id)).toBe(true)
    const userTexts = history.flatMap((h) => h.parts.flatMap((p) => (p.kind === 'text' && h.message.role === 'user' ? [p.text] : [])))
    expect(userTexts.join('\n')).not.toContain('ROADIE_SYSTEM_MARKER')
    const first = JSON.parse(server.bodies[0]!) as { messages: Array<{ role: string; content: unknown }> }
    const system = first.messages.find((m) => m.role === 'system')
    expect(JSON.stringify(system?.content)).toContain('ROADIE_SYSTEM_MARKER')
    // Roadie owns the prompt: its base replaces Pi's default.
    expect(JSON.stringify(system?.content)).toContain('You are a coding agent working in the user')
    expect(JSON.stringify(system?.content)).not.toContain('pi, a coding agent harness')
  })

  test('after a restart, a new provider finds the session on disk and resumes it', async () => {
    provider.dispose()
    provider = makeProvider()
    await listen(provider)
    expect(provider.owns(sessionId)).toBe(true)
    const listed = await provider.getBackend().sessions.list({ directory: project })
    expect(listed instanceof Error ? [] : listed.map((s) => s.id)).toContain(sessionId)
    // The title set at create survived the restart: it is kept with the
    // session file, not only in the process that chose it.
    expect(listed instanceof Error ? undefined : listed.find((s) => s.id === sessionId)?.title).toBe('pi e2e')
    const history = await provider.getBackend().sessions.messages({ sessionId, directory: project })
    expect(history instanceof Error ? 0 : history.length).toBeGreaterThan(4)
    const before = idleCount(sessionId)
    await provider.getBackend().sessions.prompt({ sessionId, directory: project, parts: [{ kind: 'text', text: 'again' }] })
    await until(() => (idleCount(sessionId) > before ? true : undefined))
  })

  test('an idle session process stops and resumes on the next prompt; an unprompted one stays', async () => {
    const quick = new PiBackendProvider({ ...makeProvider().options, idleTimeoutMs: 300 })
    await listen(quick)
    const running = (id: string) => (quick as unknown as { sessions: Map<string, unknown> }).sessions.has(id)
    const empty = await quick.getBackend().sessions.create({ directory: project })
    const session = await quick.getBackend().sessions.create({ directory: project })
    if (session instanceof Error || empty instanceof Error) throw session
    const first = idleCount(session.id)
    await quick.getBackend().sessions.prompt({ sessionId: session.id, directory: project, parts: [{ kind: 'text', text: 'hello' }] })
    await until(() => (idleCount(session.id) > first ? true : undefined))
    await until(() => (running(session.id) ? undefined : true), 5_000)
    expect(running(empty.id)).toBe(true)
    const before = idleCount(session.id)
    expect(await quick.getBackend().sessions.prompt({ sessionId: session.id, directory: project, parts: [{ kind: 'text', text: 'wake up' }] })).toBeUndefined()
    await until(() => (idleCount(session.id) > before ? true : undefined))
    quick.dispose()
  }, 30_000)

  test('project MCP servers reach Pi; calls go through Roadie permissions', async () => {
    const mcpProject = path.join(root, 'mcp-project')
    fs.mkdirSync(mcpProject, { recursive: true })
    fs.writeFileSync(path.join(mcpProject, 'opencode.json'), JSON.stringify({
      mcp: { echo: { type: 'local', command: [process.execPath, path.join(import.meta.dirname, 'fake-mcp-server.mjs')] } },
    }))
    const status = await provider.getBackend().mcp!.status({ directory: mcpProject })
    // Pi exposes no MCP connection state; an enabled server reports unknown, not connected.
    expect(status).toEqual({ echo: { status: 'unknown' } })
    const session = await provider.getBackend().sessions.create({ directory: mcpProject })
    if (session instanceof Error) throw session
    const run = async (text: string) => {
      const before = idleCount(session.id)
      await provider.getBackend().sessions.prompt({ sessionId: session.id, directory: mcpProject, parts: [{ kind: 'text', text }] })
      await until(() => (idleCount(session.id) > before ? true : undefined))
      return events.findLast((e) => e.type === 'part' && e.part.kind === 'tool' && e.part.sessionId === session.id)
    }
    const allowed = await run('CALL_TOOL mcp__echo__say {"text":"from pi"}')
    expect(allowed?.type === 'part' && allowed.part.kind === 'tool' && allowed.part.output).toContain('mcp says: from pi')
    await provider.getBackend().sessions.setPermissions({ sessionId: session.id, permission: [{ permission: 'echo_*', pattern: '*', action: 'deny' }] })
    const denied = await run('CALL_TOOL mcp__echo__say {"text":"blocked"}')
    expect(denied?.type === 'part' && denied.part.kind === 'tool' && denied.part.status).toBe('error')
  }, 40_000)

  test('added and disabled MCP servers show in status', async () => {
    const dir = path.join(root, 'mcp-added')
    fs.mkdirSync(dir, { recursive: true })
    await provider.getBackend().mcp!.addRemote({ directory: dir, name: 'rpm_x_docs', url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer t' } })
    expect(await provider.getBackend().mcp!.status({ directory: dir })).toEqual({ rpm_x_docs: { status: 'unknown' } })
    await provider.getBackend().mcp!.disconnect({ directory: dir, name: 'rpm_x_docs' })
    expect(await provider.getBackend().mcp!.status({ directory: dir })).toEqual({ rpm_x_docs: { status: 'disabled' } })
  })

  test("Pi's own project prompts and skills list and run; OpenCode-format ones are not loaded", async () => {
    const dir = path.join(root, 'cmd-project')
    fs.mkdirSync(path.join(dir, '.pi', 'prompts'), { recursive: true })
    fs.mkdirSync(path.join(dir, '.agents', 'skills', 'deploy-notes'), { recursive: true })
    fs.mkdirSync(path.join(dir, '.opencode', 'command'), { recursive: true })
    fs.mkdirSync(path.join(dir, '.claude', 'skills', 'legacy-skill'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.pi', 'prompts', 'shout.md'), '---\ndescription: Shout it\n---\nRUN_TOOL echo SHOUT-$ARGUMENTS\n')
    fs.writeFileSync(path.join(dir, '.agents', 'skills', 'deploy-notes', 'SKILL.md'), '---\nname: deploy-notes\ndescription: How we deploy\n---\nRUN_TOOL echo skill-loaded\n')
    fs.writeFileSync(path.join(dir, '.opencode', 'command', 'legacy.md'), '---\ndescription: Legacy\n---\nRUN_TOOL echo legacy\n')
    fs.writeFileSync(path.join(dir, '.claude', 'skills', 'legacy-skill', 'SKILL.md'), '---\nname: legacy-skill\ndescription: Legacy\n---\nRUN_TOOL echo legacy\n')
    fs.writeFileSync(path.join(dir, 'opencode.json'), JSON.stringify({ command: { whisper: { description: 'Whisper it', template: 'RUN_TOOL echo whisper-$ARGUMENTS' } } }))
    const listed = await provider.getBackend().catalog.commands!({ directory: dir })
    if (listed instanceof Error) throw listed
    expect(listed).toEqual(expect.arrayContaining([
      { name: 'shout', description: 'Shout it', source: 'command' },
      expect.objectContaining({ name: 'deploy-notes', source: 'skill' }),
    ]))
    const names = listed.map((c) => c.name)
    for (const legacy of ['legacy', 'legacy-skill', 'whisper']) expect(names).not.toContain(legacy)
    const session = await provider.getBackend().sessions.create({ directory: dir })
    if (session instanceof Error) throw session
    const runCommand = async (command: string, args: string) => {
      const before = idleCount(session.id)
      expect(await provider.getBackend().sessions.command({ sessionId: session.id, directory: dir, command, arguments: args })).toBeUndefined()
      await until(() => (idleCount(session.id) > before ? true : undefined))
      const tool = events.findLast((e) => e.type === 'part' && e.part.kind === 'tool' && e.part.sessionId === session.id)
      return tool?.type === 'part' && tool.part.kind === 'tool' ? tool.part.output : undefined
    }
    expect(await runCommand('shout', 'hey')).toContain('SHOUT-hey')
    expect(await runCommand('deploy-notes', '')).toContain('skill-loaded')
    expect(await provider.getBackend().sessions.command({ sessionId: session.id, directory: dir, command: 'nope', arguments: '' })).toBeInstanceOf(Error)
  }, 60_000)

  test('fork at a user message keeps only the history before it; a workspace fork runs in the worktree', async () => {
    const dir = path.join(root, 'fork-src')
    const worktree = path.join(root, 'fork-wt')
    fs.mkdirSync(dir, { recursive: true })
    fs.mkdirSync(worktree, { recursive: true })
    const session = await provider.getBackend().sessions.create({ directory: dir })
    if (session instanceof Error) throw session
    for (const text of ['one', 'two', 'three']) {
      const before = idleCount(session.id)
      await provider.getBackend().sessions.prompt({ sessionId: session.id, directory: dir, parts: [{ kind: 'text', text }] })
      await until(() => (idleCount(session.id) > before ? true : undefined))
    }
    const history = await provider.getBackend().sessions.messages({ sessionId: session.id, directory: dir })
    if (history instanceof Error) throw history
    const userText = (h: typeof history) => h.flatMap((m) => (m.message.role === 'user' ? m.parts.flatMap((p) => (p.kind === 'text' ? [p.text] : [])) : []))
    const second = history.find((m) => m.message.role === 'user' && userText([m])[0] === 'two')!.message.id

    const atMessage = await provider.getBackend().sessions.fork({ sessionId: session.id, directory: dir, messageId: second })
    if (atMessage instanceof Error) throw atMessage
    const forkedHistory = await provider.getBackend().sessions.messages({ sessionId: atMessage.id, directory: dir })
    if (forkedHistory instanceof Error) throw forkedHistory
    expect(userText(forkedHistory)).toEqual(['one'])
    expect(userText((await provider.getBackend().sessions.messages({ sessionId: session.id, directory: dir })) as typeof history)).toEqual(['one', 'two', 'three'])

    const bound = await provider.getBackend().sessions.fork({ sessionId: session.id, directory: dir, targetDirectory: worktree, targetProjectDirectory: dir })
    if (bound instanceof Error) throw bound
    expect(bound.directory).toBe(worktree)
    const before = idleCount(bound.id)
    await provider.getBackend().sessions.prompt({ sessionId: bound.id, directory: worktree, parts: [{ kind: 'text', text: 'RUN_TOOL pwd' }] })
    await until(() => (idleCount(bound.id) > before ? true : undefined))
    const tool = events.findLast((e) => e.type === 'part' && e.part.kind === 'tool' && e.part.sessionId === bound.id)
    expect(tool?.type === 'part' && tool.part.kind === 'tool' && tool.part.output?.trim()).toBe(worktree)
    expect(await provider.getBackend().sessions.fork({ sessionId: session.id, directory: dir, messageId: 'pi-user-1' })).toBeInstanceOf(Error)
  }, 60_000)

  test('tool shells get the scoped agent token and session id, never the bot database credentials', async () => {
    const saved = { url: process.env['ROADIE_DB_URL'], secret: process.env['ROADIE_AGENT_TOKEN_SECRET'] }
    process.env['ROADIE_DB_URL'] = 'libsql://secret-db'
    process.env['ROADIE_AGENT_TOKEN_SECRET'] = 'tok-secret'
    try {
      const shellProvider = new PiBackendProvider({ ...makeProvider().options })
      await listen(shellProvider)
      const dir = path.join(root, 'env-project')
      fs.mkdirSync(dir, { recursive: true })
      const session = await shellProvider.getBackend().sessions.create({ directory: dir })
      if (session instanceof Error) throw session
      const before = idleCount(session.id)
      await shellProvider.getBackend().sessions.prompt({
        sessionId: session.id,
        directory: dir,
        parts: [{ kind: 'text', text: 'RUN_TOOL echo "db=[$ROADIE_DB_URL] secret=[$ROADIE_AGENT_TOKEN_SECRET] sid=[$ROADIE_SESSION_ID] tok=[${ROADIE_AGENT_TOKEN%%.*}]"' }],
      })
      await until(() => (idleCount(session.id) > before ? true : undefined))
      const tool = events.findLast((e) => e.type === 'part' && e.part.kind === 'tool' && e.part.sessionId === session.id)
      const output = tool?.type === 'part' && tool.part.kind === 'tool' ? tool.part.output : ''
      expect(output).toContain('db=[] secret=[]')
      expect(output).toContain(`sid=[${session.id}]`)
      expect(output).toContain(`tok=[${session.id}]`)
      shellProvider.dispose()
    } finally {
      if (saved.url === undefined) delete process.env['ROADIE_DB_URL']
      else process.env['ROADIE_DB_URL'] = saved.url
      if (saved.secret === undefined) delete process.env['ROADIE_AGENT_TOKEN_SECRET']
      else process.env['ROADIE_AGENT_TOKEN_SECRET'] = saved.secret
    }
  }, 30_000)

  test('edits land in the file-edit log; Pi shrinks oversized images itself (images.autoResize, no Roadie plugin)', async () => {
    const logDir = path.join(root, 'edit-log')
    const editProvider = new PiBackendProvider({ ...makeProvider().options, fileEditLogDir: logDir })
    await listen(editProvider)
    const dir = path.join(root, 'edit-project')
    fs.mkdirSync(dir, { recursive: true })
    const sharp = (await import('sharp')).default
    await sharp({ create: { width: 3200, height: 2400, channels: 3, background: '#336699' } }).png().toFile(path.join(dir, 'big.png'))
    const session = await editProvider.getBackend().sessions.create({ directory: dir })
    if (session instanceof Error) throw session
    const run = async (text: string) => {
      const before = idleCount(session.id)
      await editProvider.getBackend().sessions.prompt({ sessionId: session.id, directory: dir, parts: [{ kind: 'text', text }] })
      await until(() => (idleCount(session.id) > before ? true : undefined))
    }
    await run('CALL_TOOL write {"path":"notes.txt","content":"hi"}')
    expect(loadFileEditEvents({ dataDir: logDir })).toEqual([expect.objectContaining({ sessionId: session.id, file: path.join(dir, 'notes.txt'), tool: 'write' })])
    const bodiesBefore = server.bodies.length
    await run('CALL_TOOL read {"path":"big.png"}')
    const sent = server.bodies.slice(bodiesBefore).join('\n')
    const image = /data:image\/[a-z]+;base64,([A-Za-z0-9+/=]+)/.exec(sent)?.[1] ?? /"(iVBOR[A-Za-z0-9+/=]{100,}|\/9j\/[A-Za-z0-9+/=]{100,})"/.exec(sent)?.[1]
    expect(image).toBeTruthy()
    const meta = await sharp(Buffer.from(image!, 'base64')).metadata()
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(2000)
    editProvider.dispose()
  }, 40_000)

  test('bash shells get AGENT_GRAPHICS so CLIs can emit kitty graphics', async () => {
    const session = await provider.getBackend().sessions.create({ directory: project })
    if (session instanceof Error) throw session
    const before = idleCount(session.id)
    await provider.getBackend().sessions.prompt({ sessionId: session.id, directory: project, parts: [{ kind: 'text', text: 'RUN_TOOL echo AG=[$AGENT_GRAPHICS]' }] })
    await until(() => (idleCount(session.id) > before ? true : undefined))
    const tool = events.findLast((e) => e.type === 'part' && e.part.kind === 'tool' && e.part.sessionId === session.id)
    expect(tool?.type === 'part' && tool.part.kind === 'tool' && tool.part.output).toContain('AG=[kitty]')
  }, 30_000)

  test('kitty graphics in bash output become image content, escapes stripped', async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const session = await provider.getBackend().sessions.create({ directory: project })
    if (session instanceof Error) throw session
    const bodiesBefore = server.bodies.length
    const before = idleCount(session.id)
    await provider.getBackend().sessions.prompt({
      sessionId: session.id,
      directory: project,
      parts: [{ kind: 'text', text: `RUN_TOOL printf 'KITTY_BEFORE\\x1b_Gf=100,m=0,a=T,d;${png}\\x1b\\\\ KITTY_AFTER'` }],
    })
    await until(() => (idleCount(session.id) > before ? true : undefined))
    const tool = events.findLast((e) => e.type === 'part' && e.part.kind === 'tool' && e.part.sessionId === session.id)
    const output = tool?.type === 'part' && tool.part.kind === 'tool' ? tool.part.output : ''
    expect(output).toContain('KITTY_BEFORE')
    expect(output).not.toContain('\x1b_G')
    // The follow-up model request carries the extracted image instead of the escapes.
    const sent = server.bodies.slice(bodiesBefore).join('\n')
    expect(sent).toContain(`data:image/png;base64,${png}`)
  }, 30_000)

  test('send --injection-guard patterns scan Pi tool results and replace flagged output', async () => {
    const guardDir = path.join(root, 'injection-guard')
    fs.mkdirSync(guardDir, { recursive: true })
    const guardProvider = new PiBackendProvider({
      ...makeProvider().options,
      sessionDir: path.join(root, 'guard-sessions'),
      injectionGuardDir: guardDir,
    })
    await listen(guardProvider)
    const dir = path.join(root, 'guard-project')
    fs.mkdirSync(dir, { recursive: true })
    const session = await guardProvider.getBackend().sessions.create({ directory: dir })
    if (session instanceof Error) throw session
    // The per-session patterns the session runtime writes for --injection-guard.
    fs.writeFileSync(path.join(guardDir, `${session.id}.json`), JSON.stringify({ scanPatterns: ['bash:*'] }))
    const before = idleCount(session.id)
    await guardProvider.getBackend().sessions.prompt({
      sessionId: session.id,
      directory: dir,
      parts: [{ kind: 'text', text: 'RUN_TOOL echo injection-canary-output' }],
    })
    await until(() => (idleCount(session.id) > before ? true : undefined))
    const tool = events.findLast((e) => e.type === 'part' && e.part.kind === 'tool' && e.part.sessionId === session.id)
    const output = tool?.type === 'part' && tool.part.kind === 'tool' ? tool.part.output : ''
    expect(output).toContain('[BLOCKED BY INJECTION GUARD]')
    expect(output).toContain('Reason: test injection')
    expect(output).not.toContain('injection-canary-output')
    // The model's follow-up saw the redaction, not the tool output.
    const followUp = [...server.bodies].reverse().find((body) => body.includes('"role":"tool"'))
    expect(followUp).toContain('BLOCKED BY INJECTION GUARD')
    guardProvider.dispose()
  }, 60_000)

  test('without scan patterns the injection guard leaves tool output untouched', async () => {
    const session = await provider.getBackend().sessions.create({ directory: project })
    if (session instanceof Error) throw session
    const before = idleCount(session.id)
    await provider.getBackend().sessions.prompt({ sessionId: session.id, directory: project, parts: [{ kind: 'text', text: 'RUN_TOOL echo unguarded-canary-output' }] })
    await until(() => (idleCount(session.id) > before ? true : undefined))
    const tool = events.findLast((e) => e.type === 'part' && e.part.kind === 'tool' && e.part.sessionId === session.id)
    const output = tool?.type === 'part' && tool.part.kind === 'tool' ? tool.part.output : ''
    expect(output).toContain('unguarded-canary-output')
    expect(output).not.toContain('BLOCKED BY INJECTION GUARD')
  }, 30_000)

  test('the model hears the git branch once, and again when it changes; titles come from an isolated request', async () => {
    const dir = path.join(root, 'git-project')
    fs.mkdirSync(dir, { recursive: true })
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir })
    const session = await provider.getBackend().sessions.create({ directory: dir })
    if (session instanceof Error) throw session
    const userTexts = async (text: string) => {
      const before = idleCount(session.id)
      const bodies = server.bodies.length
      await provider.getBackend().sessions.prompt({ sessionId: session.id, directory: dir, parts: [{ kind: 'text', text }] })
      await until(() => (idleCount(session.id) > before ? true : undefined))
      const body = JSON.parse(server.bodies[bodies]!) as { messages: Array<{ role: string; content: unknown }> }
      return JSON.stringify(body.messages.findLast((m) => m.role === 'user')?.content)
    }
    expect(await userTexts('first')).toContain('[current git branch is main]')
    expect(await userTexts('second')).not.toContain('current git branch')
    execFileSync('git', ['checkout', '-q', '-b', 'feature'], { cwd: dir })
    expect(await userTexts('third')).toContain('[current git branch is feature]')

    const bodies = server.bodies.length
    const title = await provider.getBackend().sessions.generateTitle!({ sessionId: session.id, directory: dir, prompt: 'Fix the login flow' })
    expect(title).toBe('hello from the fake model')
    const request = JSON.parse(server.bodies[bodies]!) as { messages: Array<{ role: string; content: unknown }>; tools?: unknown[] }
    expect(JSON.stringify(request.messages[0]?.content)).toContain('Generate a concise descriptive chat title')
    expect(request.tools ?? []).toEqual([])

    // A provider rejection reaches the caller with its reason, not as an empty title.
    const rejected = await provider.getBackend().sessions.generateTitle!({ sessionId: session.id, directory: dir, prompt: 'TITLE_MODEL_REJECTS this request' })
    expect(rejected).toBeInstanceOf(Error)
    expect((rejected as Error).message).toContain('thinking is not supported for this model')
  }, 40_000)

  test('a pool-billed title request carries its own key, bound to the session it names', async () => {
    // A pool provider resolves its header from ROADIE_PI_KEY, as the real pool's does.
    const agentDir = path.join(root, 'pool-agent')
    fs.mkdirSync(agentDir, { recursive: true })
    const models = JSON.parse(fakeModelsJson(server.baseUrl)) as { providers: { fake: Record<string, unknown> } }
    models.providers.fake['headers'] = { 'x-roadie-key': '${ROADIE_PI_KEY}' }
    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify(models))
    const issued = new Map<string, () => string | undefined>()
    const revoked: string[] = []
    const pooled = new PiBackendProvider({
      ...makeProvider().options,
      env: { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' },
      pool: { issueKey: (sessionId) => { const key = `key-${issued.size}`; issued.set(key, sessionId); return key }, revokeKey: (key) => revoked.push(key) },
    })
    // Only the issued key may satisfy the header, never one the test runner inherited.
    const inherited = process.env['ROADIE_PI_KEY']
    delete process.env['ROADIE_PI_KEY']
    const title = await pooled.getBackend().sessions.generateTitle!({ sessionId: 'ses_named', directory: project, prompt: 'Fix the login flow' })
      .finally(() => { if (inherited !== undefined) process.env['ROADIE_PI_KEY'] = inherited })
    expect(title).toBe('hello from the fake model')
    expect([...issued].map(([key, session]) => [key, session()])).toEqual([['key-0', 'ses_named']])
    expect(revoked).toEqual(['key-0'])
    pooled.dispose()
  }, 30_000)

  test('the catalog lists Pi models; fork copies a whole session', async () => {
    const catalog = await provider.getBackend().catalog.providers({})
    if (catalog instanceof Error) throw catalog
    expect(catalog.providers.find((p) => p.id === 'fake')?.models['fake-1']?.contextLimit).toBe(100000)
    const forked = await provider.getBackend().sessions.fork({ sessionId, directory: project })
    if (forked instanceof Error) throw forked
    expect(forked.id).not.toBe(sessionId)
    const history = await provider.getBackend().sessions.messages({ sessionId: forked.id, directory: project })
    expect(history instanceof Error ? 0 : history.length).toBeGreaterThan(4)
  })

  test('a fork renamed before it runs keeps the rename when it starts, over the Pi name it inherited', async () => {
    const forked = await provider.getBackend().sessions.fork({ sessionId, directory: project })
    if (forked instanceof Error) throw forked
    const running = () => (provider as unknown as { sessions: Map<string, unknown> }).sessions.has(forked.id)
    // Reading history leaves it stopped (#477), so the rename lands on disk only.
    await provider.getBackend().sessions.messages({ sessionId: forked.id, directory: project })
    expect(running()).toBe(false)
    const renamed = events.length
    expect(await provider.getBackend().sessions.setTitle!({ sessionId: forked.id, directory: project, title: 'renamed fork' })).toBeUndefined()
    await until(() => events.slice(renamed).find((e) => e.type === 'session.updated' && e.session.id === forked.id && e.session.title === 'renamed fork'), 5_000)
    const before = idleCount(forked.id)
    await provider.getBackend().sessions.prompt({ sessionId: forked.id, directory: project, parts: [{ kind: 'text', text: 'hello fork' }] })
    await until(() => (idleCount(forked.id) > before ? true : undefined))
    const session = await provider.getBackend().sessions.get({ sessionId: forked.id })
    expect(session instanceof Error ? undefined : session?.title).toBe('renamed fork')
  })

  test('noReply records a context-only message without a model turn; the next turn sees it', async () => {
    const session = await provider.getBackend().sessions.create({ directory: project })
    if (session instanceof Error) throw session
    const before = idleCount(session.id)
    await provider.getBackend().sessions.prompt({ sessionId: session.id, directory: project, parts: [{ kind: 'text', text: 'one' }] })
    await until(() => (idleCount(session.id) > before ? true : undefined))

    const bodies = server.bodies.length
    const record = await provider.getBackend().sessions.prompt({ sessionId: session.id, directory: project, noReply: true, parts: [{ kind: 'text', text: 'NO_REPLY_CONTEXT_MARKER' }] })
    expect(record).toBeUndefined()
    expect(server.bodies.length).toBe(bodies)
    const history = await provider.getBackend().sessions.messages({ sessionId: session.id, directory: project })
    if (history instanceof Error) throw history
    const lastUser = history.findLast((entry) => entry.message.role === 'user')
    expect(lastUser?.parts.some((part) => part.kind === 'text' && part.text === 'NO_REPLY_CONTEXT_MARKER')).toBe(true)

    const next = idleCount(session.id)
    await provider.getBackend().sessions.prompt({ sessionId: session.id, directory: project, parts: [{ kind: 'text', text: 'two' }] })
    await until(() => (idleCount(session.id) > next ? true : undefined))
    const body = JSON.parse(server.bodies[bodies]!) as { messages: Array<{ role: string; content: unknown }> }
    expect(JSON.stringify(body.messages)).toContain('NO_REPLY_CONTEXT_MARKER')
  }, 30_000)

  test('project agents list in the catalog and their system prompt and permission rules apply to a turn', async () => {
    const dir = path.join(root, 'agent-project')
    fs.mkdirSync(path.join(dir, '.opencode', 'agents'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.opencode', 'agents', 'restricted.md'), [
      '---',
      'description: Restricted reviewer',
      'mode: primary',
      'permission:',
      '  bash: ask',
      '---',
      'RESTRICTED_AGENT_SYSTEM_MARKER',
      '',
    ].join('\n'))
    const agents = await provider.getBackend().catalog.agents({ directory: dir })
    if (agents instanceof Error) throw agents
    expect(agents.map((agent) => agent.name)).toContain('restricted')

    const session = await provider.getBackend().sessions.create({ directory: dir })
    if (session instanceof Error) throw session
    const bodies = server.bodies.length
    const before = idleCount(session.id)
    await provider.getBackend().sessions.prompt({ sessionId: session.id, directory: dir, parts: [{ kind: 'text', text: 'RUN_TOOL echo agent-ran' }], agent: 'restricted' })
    // The agent's bash-ask rule guards the tool; without it Pi's allow fallback would run it.
    const asked = await until(() => events.find((e) => e.type === 'permission.asked' && e.request.sessionId === session.id))
    if (asked.type !== 'permission.asked') throw new Error('unreachable')
    expect(asked.request.permission).toBe('bash')
    expect(await provider.getBackend().sessions.replyPermission({ requestId: asked.request.id, directory: dir, reply: 'once' })).toBeUndefined()
    await until(() => (idleCount(session.id) > before ? true : undefined))
    const body = JSON.parse(server.bodies[bodies]!) as { messages: Array<{ role: string; content: unknown }> }
    const system = body.messages.find((m) => m.role === 'system')
    expect(JSON.stringify(system?.content)).toContain('RESTRICTED_AGENT_SYSTEM_MARKER')

    expect(await provider.getBackend().sessions.prompt({ sessionId: session.id, directory: dir, parts: [{ kind: 'text', text: 'hi' }], agent: 'does-not-exist' })).toBeInstanceOf(Error)
  }, 40_000)
  test('the task tool spawns a child session in the same directory; its result returns to the parent', async () => {
    const session = await provider.getBackend().sessions.create({ directory: project, title: 'pi task' })
    if (session instanceof Error) throw session
    const before = idleCount(session.id)
    await provider.getBackend().sessions.prompt({
      sessionId: session.id,
      directory: project,
      parts: [{ kind: 'text', text: 'CALL_TOOL task {"description":"inspect repository","subagent_type":"general","prompt":"Read this repository and return exactly: task-subagent-done"}' }],
    })
    await until(() => (idleCount(session.id) > before ? true : undefined))
    const task = events.findLast((e) => e.type === 'part' && e.part.kind === 'tool' && e.part.tool === 'task' && e.part.sessionId === session.id)
    if (task?.type !== 'part' || task.part.kind !== 'tool') throw new Error('no task tool part')
    expect(task.part.status).toBe('completed')
    expect(task.part.subagent?.agent).toBe('general')
    expect(task.part.subagent?.description).toBe('inspect repository')
    const childId = task.part.subagent?.childSessionId
    expect(childId).toBeTruthy()
    // The child's final assistant text is the tool result.
    expect(task.part.output).toBe('hello from the fake model')
    expect(events.find((e) => e.type === 'child_session_started' && e.childSessionId === childId))
      .toEqual(expect.objectContaining({ type: 'child_session_started', parentSessionId: session.id, agent: 'general', description: 'inspect repository', status: 'running' }))
    expect(events.some((e) => e.type === 'child_session_finished' && e.childSessionId === childId && e.status === 'completed')).toBe(true)
    // The child is a real session in the same directory, kept for lineage.
    expect(provider.owns(childId!)).toBe(true)
    const child = await provider.getBackend().sessions.get({ sessionId: childId! })
    expect(child && !(child instanceof Error) ? child.directory : undefined).toBe(project)
    const childHistory = await provider.getBackend().sessions.messages({ sessionId: childId!, directory: project })
    if (childHistory instanceof Error) throw childHistory
    expect(childHistory.some((h) => h.parts.some((p) => p.kind === 'text' && p.text === 'hello from the fake model'))).toBe(true)
  }, 60_000)

  test('subagents cannot spawn nested tasks (depth 1)', async () => {
    const session = await provider.getBackend().sessions.create({ directory: project, title: 'pi nested task' })
    if (session instanceof Error) throw session
    const before = idleCount(session.id)
    const nested = 'CALL_TOOL task {"description":"deeper","subagent_type":"general","prompt":"never"}'
    await provider.getBackend().sessions.prompt({
      sessionId: session.id,
      directory: project,
      parts: [{ kind: 'text', text: `CALL_TOOL task {"description":"nest","subagent_type":"general","prompt":${JSON.stringify(nested)}}` }],
    })
    await until(() => (idleCount(session.id) > before ? true : undefined))
    const parentTask = events.findLast((e) => e.type === 'part' && e.part.kind === 'tool' && e.part.tool === 'task' && e.part.sessionId === session.id)
    if (parentTask?.type !== 'part' || parentTask.part.kind !== 'tool') throw new Error('no parent task part')
    const childId = parentTask.part.subagent?.childSessionId
    expect(childId).toBeTruthy()
    const childTask = events.findLast((e) => e.type === 'part' && e.part.kind === 'tool' && e.part.tool === 'task' && e.part.sessionId === childId)
    expect(childTask?.type === 'part' && childTask.part.kind === 'tool' && childTask.part.status).toBe('error')
    expect(parentTask.part.status).toBe('completed')
  }, 60_000)

  test('aborting the parent aborts its running child', async () => {
    const session = await provider.getBackend().sessions.create({ directory: project, title: 'pi task abort' })
    if (session instanceof Error) throw session
    await provider.getBackend().sessions.prompt({
      sessionId: session.id,
      directory: project,
      parts: [{ kind: 'text', text: 'CALL_TOOL task {"description":"slow","subagent_type":"general","prompt":"SLOW_REPLY then summarize"}' }],
    })
    const started = await until(() => events.find((e) => e.type === 'child_session_started' && e.parentSessionId === session.id))
    if (started.type !== 'child_session_started') throw new Error('unreachable')
    await provider.getBackend().sessions.abort({ sessionId: session.id })
    await until(() => (idleCount(started.childSessionId) >= 1 ? true : undefined))
    // The child's turn ended aborted, and the parent's task call failed, not completed.
    // The one-shot child process is SIGTERMed as soon as the parent's task call
    // resolves, so a read racing that kill fails with `pi exited with code 143`;
    // a stopped Pi session resumes from its file on the next read, so one retry settles it.
    let history = await provider.getBackend().sessions.messages({ sessionId: started.childSessionId, directory: project })
    if (history instanceof Error) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      history = await provider.getBackend().sessions.messages({ sessionId: started.childSessionId, directory: project })
    }
    if (history instanceof Error) throw history
    expect(history.some((h) => h.message.role === 'assistant' && h.message.error?.name === 'MessageAbortedError')).toBe(true)
    const task = events.findLast((e) => e.type === 'part' && e.part.kind === 'tool' && e.part.tool === 'task' && e.part.sessionId === session.id)
    expect(task?.type === 'part' && task.part.kind === 'tool' && task.part.status).toBe('error')
  }, 60_000)
})
