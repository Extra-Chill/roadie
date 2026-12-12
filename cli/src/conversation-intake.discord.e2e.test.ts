import fs from 'node:fs'
import path from 'node:path'
import { ChannelType } from 'discord.js'
import { getMessageVisibleText } from 'discord-digital-twin/src'
import { expect, test } from 'vitest'
import { findPi } from './agent-backend/pi/find-pi.js'
import { getChannelsConfigPath, setChannelsConfigPath } from './channel-policy.js'
import { setupConversationIntakeSuite } from './conversation-intake-e2e-setup.js'
import { getThreadSession } from './database.js'
import { initLogFile } from './logger.js'
import { disposeRuntime } from './session-handler/runtime-registry.js'

const { scenario, discordFixture } = setupConversationIntakeSuite('discord')
const testWithPi = test.skipIf(!findPi())
testWithPi(
  'Discord: mention, starter follow-up, context-only, second-person admission, context switch, restart and judge skip',
  scenario,
  40_000,
)

testWithPi.each([
  { respond: 'always', userThreadId: '200000000000001110' },
  { respond: 'mention', userThreadId: '200000000000001111' },
  { respond: 'builtin', userThreadId: '200000000000001112' },
])(
  'Discord: first unmentioned message in a user-created thread with $respond policy',
  async ({ respond, userThreadId }) => {
    const { root, project, discord, client, botId, spaceId, channelId, actors, intakeRequests } =
      discordFixture()
    const priorConfig = getChannelsConfigPath()
    const config = path.join(root, 'user-thread-channels.json')
    try {
      if (respond === 'builtin') {
        setChannelsConfigPath(null)
      } else {
        fs.writeFileSync(
          config,
          JSON.stringify({
            channels: {
              [channelId]: {
                project: 'shared',
                respond,
                threads: 'per-message',
                who: [`user:${actors.alice}`],
                intake: { continue: 'judge' },
              },
            },
            projects: { shared: { directory: project, context: 'shared-brain' } },
          }),
        )
        setChannelsConfigPath(config)
      }
      initLogFile(root)

      // The twin's thread creation REST routes always assign the bot as owner.
      // Seed the result of a human using Discord's Create Thread action instead.
      await discord.prisma.channel.create({
        data: {
          id: userThreadId,
          guildId: spaceId,
          parentId: channelId,
          ownerId: actors.alice,
          type: ChannelType.PublicThread,
          name: `User thread (${respond})`,
        },
      })
      const channel = await client.channels.fetch(userThreadId)
      expect(channel?.isThread() && channel.ownerId).toBe(actors.alice)
      expect(await getThreadSession(userThreadId)).toBeUndefined()
      const thread = discord.thread(userThreadId)
      const message = await thread.user(actors.alice).sendMessage({ content: 'INTAKE_ANSWER hello' })
      if (respond === 'always') {
        await thread.waitForMessage({
          predicate: (reply) =>
            reply.author.id === botId && getMessageVisibleText(reply).includes('intake-answer'),
        })
        expect(await getThreadSession(userThreadId)).toBeTruthy()
        expect(intakeRequests.find((request) => request.messageId === message.id)).toMatchObject({
          threadId: userThreadId,
          isNewConversation: true,
          hasSession: false,
          mentionsBot: false,
        })
      } else {
        // Wait until Roadie actually reaches the #84 guard before checking absence.
        await expect.poll(() => fs.readFileSync(path.join(root, 'roadie.log'), 'utf8')).toContain(
          `Ignoring thread ${userThreadId}: no existing session and bot not mentioned`,
        )
        expect(await getThreadSession(userThreadId)).toBeUndefined()
        expect((await thread.getMessages()).map(({ id }) => id)).toEqual([message.id])
      }
    } finally {
      disposeRuntime(userThreadId)
      setChannelsConfigPath(priorConfig ?? null)
    }
  },
  20_000,
)
