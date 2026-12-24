// Per-turn speaker context: fetched when the speaker changes, and again after
// a compaction summarizes the turn that carried it away (#563).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { setContextProviderCommand } from '../context-provider.js'
import { compactionDroppedSpeakerContext, resolveTurnContext, turnToolRequest } from './turn-context.js'

let dir: string
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-turn-context-'))
  const provider = path.join(dir, 'provider.sh')
  fs.writeFileSync(
    provider,
    `#!/bin/sh\ncat >/dev/null\necho '{"sections":[{"id":"user-memory","title":"About Dee","content":"Dee works on jam bands."}]}'\n`,
    { mode: 0o755 },
  )
  setContextProviderCommand(provider)
})
afterAll(() => {
  setContextProviderCommand(undefined)
})

// A minimal runtime: it remembers the last speaker key the way
// ThreadSessionRuntime does and forgets it after a successful compaction.
function runtime() {
  let lastSpeakerKey: string | undefined
  return {
    turn: () =>
      resolveTurnContext({
        sessionId: 'ses_1',
        input: { userId: '42', username: 'Dee', personId: 'host:42' },
        isFirstTurn: false,
        chat: { platform: 'discord', spaceId: 'g1' } as Parameters<typeof resolveTurnContext>[0]['chat'],
        threadId: 't1',
        runtimeThreadId: 't1',
        channelId: 'c1',
        directory: '/srv/site',
        lastSpeakerKey,
        setLastSpeakerKey: (key: string) => {
          lastSpeakerKey = key
        },
      }),
    backendEvent: (record: unknown) => {
      if (compactionDroppedSpeakerContext(record)) lastSpeakerKey = undefined
    },
  }
}

describe('compactionDroppedSpeakerContext', () => {
  test('a successful compaction drops speaker context', () => {
    expect(compactionDroppedSpeakerContext({ type: 'compaction_end', reason: 'threshold' })).toBe(true)
    expect(compactionDroppedSpeakerContext({ type: 'compaction_end', aborted: false })).toBe(true)
  })

  test('aborted compactions and other events keep it', () => {
    expect(compactionDroppedSpeakerContext({ type: 'compaction_end', aborted: true })).toBe(false)
    expect(compactionDroppedSpeakerContext({ type: 'agent_start' })).toBe(false)
    expect(compactionDroppedSpeakerContext(undefined)).toBe(false)
  })
})

describe('resolveTurnContext', () => {
  test('the same speaker gets their context once, and again after a compaction', async () => {
    const session = runtime()
    expect(await session.turn()).toContain('Dee works on jam bands.')
    expect(await session.turn()).toBe('')

    session.backendEvent({ type: 'compaction_end', aborted: true })
    expect(await session.turn()).toBe('')

    session.backendEvent({ type: 'compaction_end', reason: 'threshold' })
    expect(await session.turn()).toContain('Dee works on jam bands.')
    expect(await session.turn()).toBe('')
  })
})

describe('turnToolRequest', () => {
  const request = (input: Parameters<typeof turnToolRequest>[0]['input']) => turnToolRequest({
    sessionId: 'ses_1', input, chat: { platform: 'discord', spaceId: 'g1' }, threadId: 't1', runtimeThreadId: 't1', channelId: 'c1', directory: '/srv/site',
  })
  const conversation = { sessionId: 'ses_1', spaceId: 'g1', threadId: 't1', channelId: 'c1', directory: '/srv/site' }

  test('names an authenticated chat speaker', () => {
    expect(request({ userId: '42', username: 'Dee', personId: 'host:42' })).toEqual({
      ...conversation, actor: { platform: 'discord', id: '42', name: 'Dee' }, personId: 'host:42',
    })
  })

  test('has no actor or person without one', () => {
    expect(request({})).toEqual(conversation)
    expect(request({ personId: 'host:42' })).toEqual(conversation)
    expect(request({ userId: '42', personId: 'host:42', actorVia: 'cli' })).toEqual(conversation)
  })
})
