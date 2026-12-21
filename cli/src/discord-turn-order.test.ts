import { expect, test, vi } from 'vitest'
import { Collection, type Message, type TextBasedChannel } from 'discord.js'
import { appendEarlierReplies, discordTurnOrder, postDiscordTurnMarker, readDiscordTurns, waitForEarlierTurns } from './discord-turn-order.js'

test('two always bots start in order and the later turn sees the earlier reply', async () => {
  vi.useFakeTimers()
  try {
    const members = [
      { id: 'B', policy: 'always', order: 2 },
      { id: 'A', policy: 'always', order: 1 },
    ] as const
    const order = discordTurnOrder(undefined, { members: [...members] }, 'B')
    expect(order).toEqual(['A', 'B'])
    const author = { id: 'A', bot: true, displayName: 'Agent A' }
    const messages = new Collection<string, Message>()
    const addMessage = (id: string, data: object) => messages.set(id, { id, author, embeds: [], ...data } as unknown as Message)
    const channel = {
      isSendable: () => true,
      send: async ({ embeds }: { embeds: Array<{ toJSON(): object }> }) => {
        addMessage(String(200 + messages.size), { embeds: embeds.map((embed) => embed.toJSON()) })
      },
      messages: { fetch: async () => messages },
    } as unknown as TextBasedChannel
    addMessage('101', { content: 'Unrelated answer' })
    await postDiscordTurnMarker(channel, { triggerId: '99', replyIds: ['101'] })
    const observe = () => readDiscordTurns(channel, '100')
    const start = vi.fn()
    const turn = async (id: string) => {
      const replies = await waitForEarlierTurns({ earlier: order.slice(0, order.indexOf(id)), triggerId: '100', observe })
      start(id, appendEarlierReplies('What’s up?', replies))
    }
    const b = turn('B')
    await turn('A')
    expect(start.mock.calls).toEqual([['A', 'What’s up?']])
    addMessage('202', { content: 'The soundcheck is done.' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(start).toHaveBeenCalledTimes(1)
    await postDiscordTurnMarker(channel, { triggerId: '100', replyIds: ['202'] })
    await vi.advanceTimersByTimeAsync(1000)
    await b
    expect(start).toHaveBeenCalledWith('B', expect.stringContaining('Agent A (A): The soundcheck is done.'))
    expect(start.mock.calls[1]?.[1]).not.toContain('Unrelated answer')
  } finally {
    vi.useRealTimers()
  }
})

test('a missing predecessor cannot block intake past the deadline', async () => {
  const result = await waitForEarlierTurns({
    earlier: ['A'], triggerId: 'question', timeoutMs: 10,
    observe: () => new Promise(() => {}),
  })
  expect(result).toEqual([])
})
