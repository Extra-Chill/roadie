import { expect, test, vi } from 'vitest'
import { logDirectedElsewhere } from './message-direction.js'
import { slackMessageDirection, stripSlackSelfMentions } from './slack-mentions.js'

test.each([
  { text: 'hello', lookups: [] },
  { text: ' \t<@U123|teammate> hello', reason: 'opens with a mention of someone else', lookups: [] },
  { text: '<@UBOT> hello', reason: 'opens with a mention of someone else', lookups: [] },
  { text: '<!subteam^S123> hello', reason: 'opens with a mention of someone else', lookups: [] },
  { text: 'hey <!subteam^S123|team>', lookups: [] },
  { text: 'hey <@U123|teammate> and <@U123>', lookups: ['U123'] },
  { text: 'hey <@UMISSING>', lookups: ['UMISSING'] },
  { text: 'hey <@UBOT|worker> and <@U123>', reason: 'mentions another bot', lookups: ['UBOT'] },
  { text: '<@U123> and <@UBOT> and <@UROADIE|roadie>', parent: 'UBOT', directedAtBot: true, lookups: [] },
  { text: 'hey <@U123>', parent: 'UROADIE', directedAtBot: true, lookups: ['U123'] },
  { text: 'hello', parent: 'UBOT', reason: 'replies to another bot', lookups: ['UBOT'] },
  { text: 'hello', parent: 'U123', lookups: ['U123'] },
  { text: 'hey <@U123>', parent: 'U123', lookups: ['U123'] },
  { text: 'hey <@U123>', parent: 'B123', reason: 'replies to another bot', lookups: [] },
])('Slack direction: $text (parent: $parent)', async ({ text, parent, reason, lookups, directedAtBot }) => {
  const isBotUser = vi.fn(async (id: string) => id === 'UBOT')
  const direction = await slackMessageDirection(text, 'UROADIE', parent, isBotUser)
  expect(direction.directionReason).toBe(reason)
  expect(direction.directedElsewhere).toBe(Boolean(reason))
  expect(direction.mentionsBot).toBe(Boolean(directedAtBot))
  expect(isBotUser.mock.calls.flat()).toEqual(lookups)
})

test('labelled self mentions are removed from the prompt without removing other mentions', () => {
  expect(stripSlackSelfMentions('<@UROADIE|roadie> ask <@U123|teammate>', 'UROADIE').trim()).toBe('ask <@U123|teammate>')
})

test('direction log emits only identifiers and a reason, with a context marker when applicable', () => {
  const logger = { log: vi.fn() }
  const ids = { channelId: 'C123', messageId: '1234.5678' }
  logDirectedElsewhere(logger, 'mentions another bot', 'ignore', ids)
  logDirectedElsewhere(logger, 'replies to another bot', 'context', { ...ids, threadId: 'thread-1' })
  logDirectedElsewhere(logger, undefined, 'ignore', ids)
  logDirectedElsewhere(logger, 'mentions another bot', 'respond', ids)
  expect(logger.log.mock.calls).toEqual([
    ['[IGNORED] channel=C123 message=1234.5678: mentions another bot'],
    ['[IGNORED] channel=C123 thread=thread-1 message=1234.5678: replies to another bot (saved as context)'],
  ])
})
