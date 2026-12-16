import { describe, expect, test, vi } from 'vitest'
import { ThreadSessionRuntime } from './thread-session-runtime.js'
import { isHostNotice, type IngressInput } from './ingress-input.js'

vi.mock('../agent-backend/registry.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent-backend/registry.js')>(),
  getAgentBackendProvider: () => ({ id: 'pi' }),
}))

// Stops submitToSession right after the speaker policy step.
vi.mock('../commands/model.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../commands/model.js')>(),
  ensureSessionPreferencesSnapshot: async () => { throw new Error('past speaker policy') },
}))
vi.mock('../session-title.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../session-title.js')>(),
  schedulePendingSessionTitle: () => {},
}))

describe('Pi ingress turn isolation (#340)', () => {
  test('mid-turn ingress queues its speaker policy without touching the running session', async () => {
    const runtime = Object.create(ThreadSessionRuntime.prototype)
    const queued = vi.fn(async () => ({ queued: true, queueId: 'next' }))
    Object.assign(runtime, {
      supersedePendingSleep: async () => {},
      dispatchAction: async (action: () => Promise<void>) => action(),
      isBusy: () => true,
      permissionOwner: 'admin-person',
      enqueueViaLocalQueue: queued,
      ensureSession: () => { throw new Error('Must not mutate the active session') },
    })
    const input: IngressInput = {
      prompt: 'team seat message', username: 'seat', userId: 'seat-user', personId: 'seat-person',
      permissions: ['bash:deny', 'edit:deny', 'rpm_*:deny'],
    }
    expect(await runtime.submitToSession(input)).toEqual({ queued: true, queueId: 'next' })
    expect(queued).toHaveBeenCalledWith(input)
  })

  test('the running turn\'s own speaker steers it instead of queueing', async () => {
    const runtime = Object.create(ThreadSessionRuntime.prototype)
    const queued = vi.fn()
    const ensureSession = vi.fn(async () => new Error('steered into the running session'))
    Object.assign(runtime, {
      supersedePendingSleep: async () => {},
      dispatchAction: async (action: () => Promise<void>) => action(),
      isBusy: () => true,
      permissionOwner: 'admin-person',
      enqueueViaLocalQueue: queued,
      ensureSession,
      typing: { stopTyping: () => {} },
      chat: { sendMessage: async () => {} },
      messageQueue: { tryDrainQueue: async () => {} },
    })
    const input: IngressInput = { prompt: 'follow-up', username: 'admin', userId: 'admin-user', personId: 'admin-person' }
    expect(await runtime.submitToSession(input)).toEqual({ queued: false })
    expect(queued).not.toHaveBeenCalled()
    expect(ensureSession).toHaveBeenCalledOnce()
  })

  test('context-only ingress never replaces the running permission rules', async () => {
    const runtime = Object.create(ThreadSessionRuntime.prototype)
    const setPermissions = vi.fn()
    expect(await runtime.updateExistingSessionPermissions({
      client: { sessions: { setPermissions } }, sessionId: 'admin-turn',
      noReply: true, permissions: ['bash:deny'], owner: 'seat',
    })).toBeNull()
    expect(setPermissions).not.toHaveBeenCalled()
  })

  test('a new session still applies the speaker policy and records its owner', async () => {
    const runtime = Object.create(ThreadSessionRuntime.prototype)
    runtime.sdkDirectory = '/tmp'
    const setPermissions = vi.fn(async () => {})
    expect(await runtime.updateExistingSessionPermissions({
      client: { sessions: { setPermissions } }, sessionId: 'new-session',
      permissions: ['bash:deny'], owner: 'seat',
    })).toBeNull()
    expect(setPermissions).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'new-session', owner: 'seat',
      permission: expect.arrayContaining([{ permission: 'bash', pattern: '*', action: 'deny' }]),
    }))
    expect(runtime.permissionOwner).toBe('seat')
  })

  test('an unrestricted turn resets the previous speaker restrictions', async () => {
    const runtime = Object.create(ThreadSessionRuntime.prototype)
    runtime.sdkDirectory = '/tmp'
    const setPermissions = vi.fn(async () => {})
    await runtime.updateExistingSessionPermissions({
      client: { sessions: { setPermissions } }, sessionId: 'shared',
      permissions: [], owner: 'admin',
    })
    expect(setPermissions).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'shared', owner: 'admin' }))
    expect(setPermissions).not.toHaveBeenCalledWith(expect.objectContaining({
      permission: expect.arrayContaining([{ permission: 'bash', pattern: '*', action: 'deny' }]),
    }))
  })
})

describe('host notices during a running turn', () => {
  test('a bot-posted notice with no speaker of its own is a host notice', () => {
    const notice: IngressInput = { prompt: 'Cook finished', username: 'roadie-cli', userId: 'bot' }
    expect(isHostNotice(notice, 'bot')).toBe(true)
    expect(isHostNotice({ ...notice, userId: '' }, 'bot')).toBe(true)
    expect(isHostNotice({ ...notice, userId: 'human' }, 'bot')).toBe(false)
    expect(isHostNotice({ ...notice, personId: 'seat-person' }, 'bot')).toBe(false)
    expect(isHostNotice({ ...notice, permissions: ['bash:deny'] }, 'bot')).toBe(false)
    expect(isHostNotice({ ...notice, agent: 'plan' }, 'bot')).toBe(false)
    expect(isHostNotice({ ...notice, model: 'p/m' }, 'bot')).toBe(false)
  })

  test('steers the running turn instead of waiting for it to end, under the turn owner rules', async () => {
    const runtime = Object.create(ThreadSessionRuntime.prototype)
    const queued = vi.fn()
    const registerSpeakerMcp = vi.fn()
    const updateExistingSessionPermissions = vi.fn()
    const ensureSession = vi.fn(async () => ({
      session: { id: 'admin-turn', title: '' }, getClient: () => ({}), createdNewSession: false,
    }))
    Object.assign(runtime, {
      threadId: 'thread', sdkDirectory: '/tmp',
      supersedePendingSleep: async () => {},
      dispatchAction: async (action: () => Promise<void>) => action(),
      isBusy: () => true,
      permissionOwner: 'admin-person',
      enqueueViaLocalQueue: queued,
      ensureSession, registerSpeakerMcp, updateExistingSessionPermissions,
    })
    const input: IngressInput = {
      prompt: '✅ Cook finished', username: 'roadie-cli', userId: 'bot', hostNotice: true,
      permissions: ['channel-rule:allow'],
    }
    await expect(runtime.submitToSession(input)).rejects.toThrow('past speaker policy')
    expect(queued).not.toHaveBeenCalled()
    expect(ensureSession).toHaveBeenCalledOnce()
    expect(registerSpeakerMcp).not.toHaveBeenCalled()
    expect(updateExistingSessionPermissions).not.toHaveBeenCalled()
    expect(runtime.permissionOwner).toBe('admin-person')
  })

  test('still waits for a judged turn to settle', async () => {
    const runtime = Object.create(ThreadSessionRuntime.prototype)
    const queued = vi.fn(async () => ({ queued: true }))
    Object.assign(runtime, {
      supersedePendingSleep: async () => {},
      dispatchAction: async (action: () => Promise<void>) => action(),
      isBusy: () => true, judgedTurn: true,
      permissionOwner: 'admin-person',
      enqueueViaLocalQueue: queued,
      ensureSession: () => { throw new Error('Must not steer a judged turn') },
    })
    const input: IngressInput = { prompt: 'notice', username: 'roadie-cli', userId: 'bot', hostNotice: true }
    expect(await runtime.submitToSession(input)).toEqual({ queued: true })
  })
})
