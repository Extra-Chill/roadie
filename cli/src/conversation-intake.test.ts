import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { Collection, MessageMentions, MessageReferenceType, type Message } from 'discord.js'
import { discordMessageDirection } from './discord-mentions.js'
import { requestPolicy, setPolicyProviderCommand } from './policy-provider.js'
import {
  decideConversationIntake,
  readConversationAdmission,
  recordConversationAdmission,
  setConversationPaused,
  resolveConversationIntake,
  withProvidedResponse,
  type ConversationIntakeRequest,
} from './conversation-intake.js'
import { addFilter } from './hooks.js'
import { setChannelsConfigPath } from './channel-policy.js'
import { closeDatabase } from './database.js'
import { setDataDir } from './config.js'

const request: ConversationIntakeRequest = {
  actor: { platform: 'slack', id: 'alice' },
  spaceId: 'team',
  channelId: 'channel',
  threadId: 'thread',
  text: '',
  eligible: true,
  isNewConversation: false,
  createsThread: false,
  hasSession: true,
  mentionsBot: false,
  isCommand: false,
  legacyOutcome: 'respond',
}
const admission = { starterActorId: 'alice', participants: ['alice', 'bob'] }
const policy = {
  intake: {
    start: 'mention' as const,
    continue: 'participants' as const,
    join: 'mention' as const,
    other: 'context' as const,
  },
}
afterEach(async () => {
  setChannelsConfigPath(null)
  setPolicyProviderCommand(undefined)
  await closeDatabase()
})

test.each([
  { name: 'leading human', text: ' \t<@!1> hello', reason: 'opens with a mention of someone else' },
  { name: 'leading role', text: '<@&3> hello', reason: 'opens with a mention of someone else' },
  { name: 'mid-sentence human', text: 'hey <@1>, what’s up?' },
  { name: 'mid-sentence role', text: 'hey <@&3>' },
  { name: 'leading bot', text: '<@5> hello', reason: 'opens with a mention of someone else' },
  { name: 'mid-sentence bot', text: 'hey <@5>', reason: 'mentions another bot' },
  { name: 'mid-sentence managed bot role', text: 'hey <@&6>', reason: 'mentions another bot' },
  { name: 'self role wins', text: '<@5> and <@&4>', directedAtBot: true },
  { name: 'leading ordinary role including Roadie', text: '<@&7> hello', directedAtBot: true, selfMembership: true },
  { name: 'mid-sentence ordinary role including Roadie', text: 'hey <@&7>', directedAtBot: true, selfMembership: true },
  { name: 'silent reply to another bot', text: 'what’s up?', reply: '5', reason: 'replies to another bot' },
  { name: 'reply to human', text: 'what’s up?', reply: '1' },
  { name: 'self mention wins', text: '<@!1> and <@5> and <@2>', reply: '5', directedAtBot: true },
  { name: 'self reply with human mention', text: 'me and <@1> discussed this', reply: '2', directedAtBot: true },
  { name: 'self reply with other bot mention', text: 'me and <@5> discussed this', reply: '2', reason: 'mentions another bot' },
  { name: 'unaddressed', text: 'what’s up?' },
])('Discord always intake: $name', async ({ text, reply, reason, directedAtBot, selfMembership }) => {
  const users = [...text.matchAll(/<@!?(\d+)>/g)].map(([, id]) => [id!, { id, bot: id !== '1' }] as const)
  const message = {
    content: text,
    mentions: {
      parsedUsers: new Collection(users),
      roles: new Collection([...text.matchAll(/<@&(\d+)>/g)].map(([, id]) => [id!, {
        id, tags: id === '4' ? { botId: '2' } : id === '6' ? { botId: '5' } : null,
      }])),
      has: MessageMentions.prototype.has,
      client: { users: { resolve: () => undefined }, channels: { resolve: () => undefined } },
      guild: {
        roles: { resolve: () => undefined },
        members: { resolve: (id: string) => id === '2' ? { roles: { cache: new Set(['4', '7']) } } : undefined },
      },
    },
    reference: reply && { type: MessageReferenceType.Default, messageId: '100' },
    fetchReference: async () => ({ author: { id: reply, bot: reply !== '1' } }),
  } as unknown as Message
  const direction = await discordMessageDirection(message, '2')
  expect(direction.directionReason).toBe(reason)
  expect(direction.directedElsewhere).toBe(Boolean(reason))
  expect(direction.mentionsBot).toBe(Boolean(directedAtBot))
  expect(decideConversationIntake({
    policy: { respond: 'always' }, admission: null,
    request: { ...request, text, ...direction, threadId: undefined, hasSession: false, isNewConversation: true, createsThread: true },
  }).outcome).toBe(reason ? 'ignore' : 'respond')
  expect(decideConversationIntake({
    policy: { respond: 'always' }, admission,
    request: { ...request, text, ...direction },
  }).outcome).toBe(reason ? 'context' : 'respond')
  if (selfMembership) {
    expect(direction.explicitlyMentionsBot).toBe(true)
    const policy = { respond: 'mention', intake: { continue: 'mention' } } as const
    expect(decideConversationIntake({
      policy, admission: null,
      request: { ...request, text, ...direction, threadId: undefined, hasSession: false, isNewConversation: true, createsThread: true },
    }).outcome).toBe('respond')
    expect(decideConversationIntake({ policy, admission, request: { ...request, text, ...direction } }).outcome).toBe('respond')
  }
})

test('provider mentioned policy overrides always; a failing command falls back', async () => {
  const input = {
    platform: 'discord', guild_id: 'guild', channel_id: 'channel', thread_id: null,
    message_id: 'first', bot_user_id: 'bot', agent: 'build',
  }
  const intake = async () => {
    const provided = await requestPolicy(input)
    return resolveConversationIntake({ ...request, threadId: undefined, isNewConversation: true, hasSession: false },
      withProvidedResponse({ respond: 'always' }, provided?.policy))
  }
  setPolicyProviderCommand(`node -e 'const r=JSON.parse(require("node:fs").readFileSync(0)); if(r.bot_user_id === "bot" && r.thread_id === null && r.message_id === "first") console.log(JSON.stringify({policy:"mentioned"})); else process.exit(1)'`)
  expect((await intake()).outcome).toBe('ignore')
  expect(await requestPolicy({ ...input, message_id: 'second' })).toEqual({ policy: 'mentioned' })
  setPolicyProviderCommand('exit 1')
  expect((await intake()).outcome).toBe('respond')
})

test.each(['discord', 'slack'])(
  '%s uses the same explicit initiation/continuation/admission decisions',
  (platform) => {
    const decide = (input: Partial<ConversationIntakeRequest>) =>
      decideConversationIntake({
        policy,
        admission,
        request: { ...request, actor: { platform, id: 'alice' }, ...input },
      })
    expect(decide({ isNewConversation: true, createsThread: true, hasSession: false })).toEqual({
      outcome: 'ignore',
      admit: false,
    })
    expect(
      decide({
        isNewConversation: true,
        createsThread: true,
        hasSession: false,
        mentionsBot: true,
      }),
    ).toEqual({ outcome: 'respond', admit: true })
    expect(decide({})).toEqual({ outcome: 'respond', admit: true })
    expect(decide({ actor: { platform, id: 'bob' } })).toEqual({ outcome: 'respond', admit: true })
    expect(decide({ actor: { platform, id: 'charlie' } })).toEqual({
      outcome: 'context',
      admit: false,
    })
    expect(decide({ actor: { platform, id: 'charlie' }, mentionsBot: true })).toEqual({
      outcome: 'respond',
      admit: true,
    })
    expect(decide({ eligible: false, mentionsBot: true })).toEqual({
      outcome: 'ignore',
      admit: false,
    })
    expect(decide({ directedElsewhere: true })).toEqual({ outcome: 'context', admit: false })
  },
)

test.each([
  ['explicit policy, mention', policy, { mentionsBot: true }, 'context'],
  ['built-in policy', undefined, {}, 'context'],
  ['no session yet', policy, { hasSession: false, mentionsBot: true }, 'ignore'],
] as const)('a paused conversation records context and never replies (%s)', (_name, p, input, outcome) => {
  expect(
    decideConversationIntake({
      policy: p,
      admission: { ...admission, pausedAt: '2026-10-29T00:00:00.000Z' },
      request: { ...request, ...input },
    }),
  ).toEqual({ outcome, admit: false })
})

test('judge only applies to unaddressed human speech in an existing multi-human session', () => {
  const judge = (input: Partial<ConversationIntakeRequest>, humanSpeakers = ['alice', 'bob']) =>
    decideConversationIntake({
      policy: { intake: { continue: 'judge' } },
      admission: { ...admission, humanSpeakers },
      request: { ...request, ...input },
    })
  expect(judge({})).toEqual({ outcome: 'respond', admit: true, judge: true })
  for (const input of [
    { mentionsBot: true }, { isCommand: true }, { repliesToBot: true }, { isBot: true },
    { hasSession: false }, { isNewConversation: true }, { isShellCommand: true },
  ]) {
    expect(judge(input)).toEqual({ outcome: 'respond', admit: true })
  }
  expect(judge({ eligible: false })).toEqual({ outcome: 'ignore', admit: false })
  expect(judge({}, ['alice'])).toEqual({ outcome: 'respond', admit: true })
  expect(judge({ actor: { platform: 'slack', id: 'bob' } }, ['alice']).judge).toBe(true)
})

test('starter-only continuation and never-join are independent from channel eligibility', () => {
  const strict = {
    intake: { continue: 'starter' as const, join: 'never' as const, other: 'ignore' as const },
  }
  expect(decideConversationIntake({ policy: strict, admission, request })).toEqual({
    outcome: 'respond',
    admit: true,
  })
  expect(
    decideConversationIntake({
      policy: strict,
      admission,
      request: { ...request, actor: { platform: 'slack', id: 'bob' }, mentionsBot: true },
    }),
  ).toEqual({ outcome: 'ignore', admit: false })
})

test('context cannot establish a backend session and existing-only refers to physical thread creation', () => {
  expect(
    decideConversationIntake({
      policy,
      admission,
      request: { ...request, actor: { platform: 'slack', id: 'charlie' }, hasSession: false },
    }),
  ).toEqual({ outcome: 'ignore', admit: false })
  const existingOnly = { ...policy, threads: 'existing-only' as const }
  expect(
    decideConversationIntake({
      policy: existingOnly,
      admission: null,
      request: { ...request, isNewConversation: true, createsThread: false, mentionsBot: true },
    }),
  ).toEqual({ outcome: 'respond', admit: true })
  expect(
    decideConversationIntake({
      policy: existingOnly,
      admission: null,
      request: { ...request, isNewConversation: true, createsThread: true, mentionsBot: true },
    }),
  ).toEqual({ outcome: 'ignore', admit: false })
})

test('mention-only continuation replies to explicit direction and records the rest as context', () => {
  const mentionOnly = {
    intake: { start: 'mention' as const, continue: 'mention' as const, other: 'context' as const },
  }
  const decide = (input: Partial<ConversationIntakeRequest>) =>
    decideConversationIntake({ policy: mentionOnly, admission, request: { ...request, ...input } })
  // An untagged follow-up from an eligible member becomes session context.
  expect(decide({})).toEqual({ outcome: 'context', admit: false })
  // Explicit direction to the agent responds: mention or command.
  expect(decide({ mentionsBot: true })).toEqual({ outcome: 'respond', admit: true })
  expect(decide({ isCommand: true })).toEqual({ outcome: 'respond', admit: true })
  // Context requires an existing session; without one the message is ignored.
  expect(decide({ hasSession: false })).toEqual({ outcome: 'ignore', admit: false })
})

test('command-only starts accept an explicit command rather than an ordinary mention', () => {
  const commands = { intake: { start: 'command' as const } }
  expect(
    decideConversationIntake({
      policy: commands,
      admission: null,
      request: { ...request, isNewConversation: true, mentionsBot: true },
    }).outcome,
  ).toBe('ignore')
  expect(
    decideConversationIntake({
      policy: commands,
      admission: null,
      request: { ...request, isNewConversation: true, isCommand: true },
    }).outcome,
  ).toBe('respond')
})

test('durable admission preserves the original starter, isolates spaces, and rejects CLI assertions', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'roadie-admission-'))
  setDataDir(temp)
  const scope = { platform: 'slack', spaceId: 'team', threadId: 'thread' }
  const decision = { outcome: 'respond' as const, admit: true }
  await recordConversationAdmission({
    scope,
    actor: { platform: 'slack', id: 'alice' },
    starter: true,
    decision,
  })
  await recordConversationAdmission({
    scope,
    actor: { platform: 'slack', id: 'bob' },
    starter: true,
    decision,
  })
  await recordConversationAdmission({
    scope,
    actor: { platform: 'slack', id: 'fake' },
    starter: true,
    decision,
    actorVia: 'cli',
  })
  await closeDatabase()
  expect(await readConversationAdmission(scope)).toEqual({
    starterActorId: 'alice',
    participants: ['alice', 'bob'],
    pausedAt: null,
  })
  expect(await readConversationAdmission({ ...scope, spaceId: 'other-team' })).toBeNull()
  // /off persists across restarts without touching the starter; /on clears it.
  await setConversationPaused(scope, true)
  await closeDatabase()
  expect(await readConversationAdmission(scope)).toMatchObject({ starterActorId: 'alice', pausedAt: expect.any(String) })
  await setConversationPaused(scope, false)
  expect((await readConversationAdmission(scope))?.pausedAt).toBeNull()
  await closeDatabase()
  fs.rmSync(temp, { recursive: true, force: true })
})

test('host filter can choose context-only output but cannot override eligibility or establish a session', async () => {
  const remove = addFilter('conversation_intake', () => ({
    outcome: 'context' as const,
    admit: true,
  }))
  try {
    expect(await resolveConversationIntake({ ...request, threadId: undefined })).toEqual({
      outcome: 'context',
      admit: false,
    })
    expect(
      await resolveConversationIntake({ ...request, threadId: undefined, eligible: false }),
    ).toEqual({ outcome: 'ignore', admit: false })
    expect(
      await resolveConversationIntake({ ...request, threadId: undefined, hasSession: false }),
    ).toEqual({ outcome: 'ignore', admit: false })
  } finally {
    remove()
  }
})
