// Expiring a pending operator request marks its approval prompt expired and
// removes its buttons, through the same finish path as approved outcomes.

import { describe, expect, test, vi } from 'vitest'
import type { Client } from 'discord.js'
import * as database from './database.js'
import {
  attachOperatorRequestPrompt,
  createOperatorRequest,
  expireOperatorRequest,
  waitForOperatorDecision,
} from './operator-requests.js'
import { subscribeToOperatorRequests } from './commands/operator-request.js'

type Edit = { id: string; content: string; components: unknown[] }

function fakeClient() {
  const edits: Edit[] = []
  const channel = {
    isSendable: () => true,
    isTextBased: () => true,
    send: vi.fn(async () => ({ id: 'prompt-msg' })),
    messages: {
      edit: vi.fn(async (id: string, payload: { content: string; components: unknown[] }) => {
        edits.push({ id, content: payload.content, components: payload.components })
      }),
    },
  }
  const client = { channels: { fetch: vi.fn(async () => channel) } } as unknown as Client
  return { client, channel, edits }
}

describe('expired operator requests', () => {
  test('expiring a request with an attached prompt marks the prompt expired without buttons', async () => {
    const lookup = vi.spyOn(database, 'getThreadIdBySessionId').mockResolvedValue('thread')
    const { client, channel, edits } = fakeClient()
    const unsubscribe = subscribeToOperatorRequests(client)
    try {
      const request = createOperatorRequest({ sessionId: 'test', argv: ['upgrade', '--skip-restart'] })
      const decision = waitForOperatorDecision(request.id, { timeoutMs: 1000 })
      await vi.waitFor(() => expect(channel.send).toHaveBeenCalledOnce())
      expireOperatorRequest(request.id)
      expect((await decision).state).toBe('expired')
      await vi.waitFor(() => expect(edits).toHaveLength(1))
      expect(edits[0]).toEqual({
        id: 'prompt-msg',
        content: expect.stringContaining('Status: expired without a decision; the command did not run.'),
        components: [],
      })
      expect(edits[0]!.content).toContain('["upgrade","--skip-restart"]')
    } finally {
      unsubscribe()
      lookup.mockRestore()
    }
  })

  test('a prompt attached after its request expired is still marked expired', async () => {
    const { client, edits } = fakeClient()
    const unsubscribe = subscribeToOperatorRequests(client)
    // No thread lookup listener posts this one; the test attaches it late.
    const lookup = vi.spyOn(database, 'getThreadIdBySessionId').mockReturnValue(new Promise(() => {}))
    try {
      const request = createOperatorRequest({ sessionId: 'test', argv: ['credentials', 'list'] })
      expireOperatorRequest(request.id)
      attachOperatorRequestPrompt(request.id, { threadId: 'thread', messageId: 'late-msg' })
      await vi.waitFor(() => expect(edits).toHaveLength(1))
      expect(edits[0]).toMatchObject({ id: 'late-msg', components: [] })
      expect(edits[0]!.content).toContain('Status: expired without a decision')
    } finally {
      unsubscribe()
      lookup.mockRestore()
    }
  })
})
