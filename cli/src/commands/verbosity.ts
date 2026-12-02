// /verbosity command.
// Shows the effective verbosity for this channel and where it comes from, and
// sets it at two scopes: this channel, or the global default.
// Resolution: channel policy > channel override > global default >
// --verbosity flag > built-in default (`collapsed`).
// 'tools_and_text': shows all output including tool executions
// 'collapsed' (built-in default): text replies stay; each run of tool/thinking
//   parts between replies becomes one expandable activity card
// 'text_and_essential_tools': shows text and essential tools (edits, custom MCP tools)
// 'text_only': only shows text responses

import {
  ChatInputCommandInteraction,
  StringSelectMenuInteraction,
  StringSelectMenuBuilder,
  ActionRowBuilder,
  MessageFlags,
  ChannelType,
  type ThreadChannel,
} from 'discord.js'
import {
  clearChannelVerbosity,
  getGlobalVerbosity,
  resolveChannelVerbosity,
  setChannelVerbosity,
  setGlobalVerbosity,
  type VerbositySource,
  type VerbosityLevel,
} from '../database.js'
import { store } from '../store.js'
import { createLogger, LogPrefix } from '../logger.js'

const verbosityLogger = createLogger(LogPrefix.VERBOSITY)

const VERBOSITY_OPTIONS: Array<{
  value: VerbosityLevel
  label: string
  description: string
}> = [
  {
    value: 'tools_and_text',
    label: 'Tools and text',
    description: 'All output including tool executions and status messages',
  },
  {
    value: 'collapsed',
    label: 'Collapsed',
    description: 'Text + one expandable activity card per run of tools.',
  },
  {
    value: 'text_and_essential_tools',
    label: 'Text and essential tools',
    description: 'Text + essential tools (edits, custom MCP). Hides read/search.',
  },
  {
    value: 'text_only',
    label: 'Text only',
    description: 'Only text responses. Hides all tools and status messages.',
  },
]

function resolveChannelId(channel: ChatInputCommandInteraction['channel']): string | null {
  if (!channel) {
    return null
  }
  if (channel.type === ChannelType.GuildText) {
    return channel.id
  }
  if (
    channel.type === ChannelType.PublicThread ||
    channel.type === ChannelType.PrivateThread ||
    channel.type === ChannelType.AnnouncementThread
  ) {
    return (channel as ThreadChannel).parentId || channel.id
  }
  return channel.id
}

const CHANNEL_SELECT_PREFIX = 'verbosity_select:channel:'
const GLOBAL_SELECT_ID = 'verbosity_select:global'
/** Channel menu value that removes the channel override. */
const INHERIT_VALUE = 'inherit'

const SOURCE_LABELS: Record<VerbositySource, string> = {
  policy: 'channel policy',
  channel: 'channel override',
  global: 'global default',
  default: 'built-in default',
}

function describeLevel(level: VerbosityLevel): string {
  return VERBOSITY_OPTIONS.find((o) => o.value === level)?.description || ''
}

async function verbosityPanel(channelId: string) {
  const { level, source } = await resolveChannelVerbosity(channelId)
  const global = await getGlobalVerbosity()
  const globalLevel = global ?? store.getState().defaultVerbosity

  const channelMenu = new StringSelectMenuBuilder()
    .setCustomId(`${CHANNEL_SELECT_PREFIX}${channelId}`)
    .setPlaceholder('This channel')
    .addOptions([
      ...VERBOSITY_OPTIONS.map((opt) => ({
        label: `This channel: ${opt.label}`,
        value: opt.value,
        description: opt.description,
        default: source === 'channel' && opt.value === level,
      })),
      {
        label: 'This channel: follow global default',
        value: INHERIT_VALUE,
        description: 'Remove this channel\'s override.',
        default: source === 'global' || source === 'default',
      },
    ])
  const globalMenu = new StringSelectMenuBuilder()
    .setCustomId(GLOBAL_SELECT_ID)
    .setPlaceholder('Global default')
    .addOptions(VERBOSITY_OPTIONS.map((opt) => ({
      label: `Global default: ${opt.label}`,
      value: opt.value,
      description: opt.description,
      default: opt.value === globalLevel,
    })))

  const lines = [
    '**Verbosity**',
    `Current here: \`${level}\` (${SOURCE_LABELS[source]})`,
    `Global default: \`${globalLevel}\`${global ? '' : ' (built-in)'}`,
  ]
  if (source === 'policy') {
    lines.push('-# Channel policy (channels.yaml) sets this channel and wins over /verbosity.')
  }
  return {
    content: lines.join('\n'),
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(channelMenu),
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(globalMenu),
    ],
  }
}

/**
 * Handle the /verbosity slash command: show the effective level and its
 * source, with one menu for this channel and one for the global default.
 */
export async function handleVerbosityCommand({
  command,
}: {
  command: ChatInputCommandInteraction
  appId: string
}): Promise<void> {
  verbosityLogger.log('[VERBOSITY] Command called')

  const channelId = resolveChannelId(command.channel)
  if (!channelId) {
    await command.reply({
      content: 'Could not determine channel.',
      flags: MessageFlags.Ephemeral,
    })
    return
  }

  await command.reply(await verbosityPanel(channelId))
}

/**
 * Handle a /verbosity menu selection: set or clear the channel override, or
 * set the global default.
 */
export async function handleVerbositySelectMenu(
  interaction: StringSelectMenuInteraction,
): Promise<void> {
  // The interaction listener already acknowledged the selection (deferUpdate).
  const customId = interaction.customId
  const value = interaction.values[0]
  if (!value) {
    await interaction.editReply({ content: 'No level selected.', components: [] })
    return
  }

  if (customId === GLOBAL_SELECT_ID) {
    const level = VERBOSITY_OPTIONS.find((o) => o.value === value)?.value
    if (!level) return
    await setGlobalVerbosity(level)
    verbosityLogger.log(`[VERBOSITY] Set global default to ${level}`)
    await interaction.editReply({
      content: `Global default verbosity set to \`${level}\`.\n${describeLevel(level)}\nApplies immediately to every channel without its own override or policy.`,
      components: [],
    })
    return
  }

  if (!customId.startsWith(CHANNEL_SELECT_PREFIX)) {
    await interaction.editReply({ content: 'This menu is out of date. Run /verbosity again.', components: [] })
    return
  }
  const channelId = customId.slice(CHANNEL_SELECT_PREFIX.length)

  if (value === INHERIT_VALUE) {
    await clearChannelVerbosity(channelId)
    const { level, source } = await resolveChannelVerbosity(channelId)
    verbosityLogger.log(`[VERBOSITY] Cleared channel ${channelId} override`)
    await interaction.editReply({
      content: `This channel now follows the ${SOURCE_LABELS[source]}: \`${level}\`.`,
      components: [],
    })
    return
  }

  const level = VERBOSITY_OPTIONS.find((o) => o.value === value)?.value
  if (!level) return
  await setChannelVerbosity(channelId, level)
  verbosityLogger.log(`[VERBOSITY] Set channel ${channelId} to ${level}`)
  const { source } = await resolveChannelVerbosity(channelId)
  const policyNote = source === 'policy'
    ? '\n-# Channel policy (channels.yaml) still sets this channel, so the policy level applies.'
    : ''
  await interaction.editReply({
    content: `Verbosity set to \`${level}\` for this channel.\n${describeLevel(level)}\nApplies immediately, including active sessions.${policyNote}`,
    components: [],
  })
}
