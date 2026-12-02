// E2e test for /verbosity scopes (#489) on the Discord digital twin: the
// global default applies to a channel without its own override, a channel
// override wins over it, and clearing the override falls back to global.

import { describe, test, expect } from 'vitest'
import type { APIMessage } from 'discord.js'
import { findPi } from './agent-backend/pi/find-pi.js'
import { setupQueueAdvancedSuite, TEST_USER_ID } from './queue-advanced-e2e-setup.js'
import { resolveChannelVerbosity } from './database.js'

const TEXT_CHANNEL_ID = '200000000000001092'

describe.skipIf(!findPi())('/verbosity scopes', () => {
  const ctx = setupQueueAdvancedSuite({
    channelId: TEXT_CHANNEL_ID,
    channelName: 'verbosity-scopes-e2e',
    dirName: 'verbosity-scopes-e2e',
    username: 'verbosity-scopes-tester',
    verbosity: 'tools_and_text',
  })

  test('global default, channel override, and clearing the override', async () => {
    const channel = ctx.discord.channel(TEXT_CHANNEL_ID)
    const user = channel.user(TEST_USER_ID)

    const openPanel = async (): Promise<APIMessage> => {
      const run = await user.runSlashCommand({ name: 'verbosity' })
      await channel.waitForInteractionAck({ interactionId: run.id, timeout: 4_000 })
      return channel.waitForMessage({
        timeout: 4_000,
        predicate: (message) => BigInt(message.id) > BigInt(run.id) && message.content.startsWith('**Verbosity**'),
      })
    }
    const select = async (customId: string, value: string, expected: string) => {
      const panel = await openPanel()
      const interaction = await user.selectMenu({ messageId: panel.id, customId, values: [value] })
      await channel.waitForInteractionAck({ interactionId: interaction.id, timeout: 4_000 })
      await channel.waitForMessage({
        timeout: 4_000,
        predicate: (message) => message.id === panel.id && message.content.includes(expected),
      })
    }
    const channelMenu = `verbosity_select:channel:${TEXT_CHANNEL_ID}`

    // The suite starts with a channel override; the panel reports it.
    expect((await openPanel()).content).toContain('Current here: `tools_and_text` (channel override)')

    // Clear it: with no global set, the channel falls back to the startup default.
    await select(channelMenu, 'inherit', 'follows the built-in default')
    expect(await resolveChannelVerbosity(TEXT_CHANNEL_ID)).toMatchObject({ source: 'default' })

    // Global default applies to the un-overridden channel.
    await select('verbosity_select:global', 'text_only', 'Global default verbosity set to `text_only`')
    expect(await resolveChannelVerbosity(TEXT_CHANNEL_ID)).toEqual({ level: 'text_only', source: 'global' })
    expect((await openPanel()).content).toContain('Current here: `text_only` (global default)')

    // A channel override wins over the global default.
    await select(channelMenu, 'collapsed', 'Verbosity set to `collapsed` for this channel')
    expect(await resolveChannelVerbosity(TEXT_CHANNEL_ID)).toEqual({ level: 'collapsed', source: 'channel' })

    // Clearing the override returns the channel to the global default.
    await select(channelMenu, 'inherit', 'follows the global default: `text_only`')
    expect(await resolveChannelVerbosity(TEXT_CHANNEL_ID)).toEqual({ level: 'text_only', source: 'global' })
  }, 30_000)
})
