// /new-session command - Start a new agent session.
// Works in both text channels and threads. When used in a thread, the new
// session inherits the same working directory (thread working directory) so the
// user stays in the same folder context.
// Also owns the fresh-thread creation flow used by voice routing.

import { emitThreadCreated } from '../conversation-actions.js'
import { backendChannelId, getAgentBackendProvider } from '../agent-backend/registry.js'
import { ChannelType, type TextChannel, type ThreadChannel } from 'discord.js'
import fs from 'node:fs'
import path from 'node:path'
import type { CommandContext, AutocompleteContext } from './types.js'
import {
  getChannelDirectory,
  getThreadWorkingDirectory,
  setThreadWorkingDirectory,
  type ThreadWorkingDirectory,
} from '../database.js'
import {
  sendThreadMessage,
  splitMarkdownForDiscord,
  SILENT_MESSAGE_FLAGS,
  resolveProjectDirectoryFromAutocomplete,
  resolveWorkingDirectory,
  resolveTextChannel,
} from '../discord-utils.js'
import { createDiscordChatThread } from '../chat-platform/discord.js'
import { getOrCreateRuntime } from '../session-handler/runtime-registry.js'
import { createLogger, LogPrefix } from '../logger.js'
import { DiscordOperationError } from '../errors.js'
import { resolveConversationIntake, recordConversationAdmission } from '../conversation-intake.js'
import { searchProjectFiles } from '../file-search.js'

const logger = createLogger(LogPrefix.SESSION)

// Create only: callers confirm the destination before dispatching the full prompt.
export async function createNewSessionThread({
  textChannel,
  projectDirectory,
  sourceWorkspace,
  prompt,
  files = [],
  userId,
}: {
  textChannel: TextChannel
  projectDirectory: string
  sourceWorkspace?: ThreadWorkingDirectory
  prompt: string
  files?: string[]
  userId: string
}): Promise<ThreadChannel | Error> {
  const getBackend = await getAgentBackendProvider().initializeForDirectory(projectDirectory, {
    channelId: backendChannelId(textChannel),
  })
  if (getBackend instanceof Error) return getBackend

  const [starter, ...remaining] = splitMarkdownForDiscord({
    content: `**Starting session**\n${prompt}${files.length > 0 ? `\nFiles: ${files.join(', ')}` : ''}`,
    maxLength: 2000,
  })
  if (!starter) return new Error('No session request to send. Retry with /new-session and a prompt.')
  const starterMessage = await textChannel.send({ content: starter, flags: SILENT_MESSAGE_FLAGS })
  const thread = await starterMessage.startThread({
    name: prompt.slice(0, 100),
    autoArchiveDuration: 1440,
    reason: 'agent session',
  })
  emitThreadCreated({
    platform: 'discord',
    channelId: textChannel.id,
    channelName: textChannel.name,
    channelKind: 'channel',
    server: { id: thread.guild.id, name: thread.guild.name },
    threadId: thread.id,
    title: thread.name,
    createdBy: { id: userId },
    createdAt: thread.createdTimestamp,
  })
  for (const chunk of remaining) {
    await sendThreadMessage(thread, chunk)
  }

  // Persist the directory association for later commands and bot restarts.
  if (sourceWorkspace) {
    await setThreadWorkingDirectory({ ...sourceWorkspace, threadId: thread.id, projectDirectory })
  }
  await thread.members.add(userId).catch((error) => {
    logger.warn('Could not add session member:', error)
  })
  return thread
}

export async function handleSessionCommand({
  command,
  appId,
}: CommandContext): Promise<void> {
  await command.deferReply()

  const prompt = command.options.getString('prompt', true)
  const filesString = command.options.getString('files') || ''
  const agent = command.options.getString('agent') || undefined
  const channel = command.channel

  if (!prompt.trim()) {
    await command.editReply('Write a prompt for the new session')
    return
  }

  const isThread = channel && [
    ChannelType.PublicThread,
    ChannelType.PrivateThread,
  ].includes(channel.type)

  if (!channel || (channel.type !== ChannelType.GuildText && !isThread)) {
    await command.editReply('This command can only be used in text channels or threads')
    return
  }

  // Resolve project and working directories.
  // In a thread: inherit the thread's working directory.
  // In a text channel: look up the channel's configured directory.
  let projectDirectory: string
  let sdkDirectory: string
  let textChannel: TextChannel
  let sourceWorkspace: ThreadWorkingDirectory | undefined

  if (isThread) {
    const threadChannel = channel as ThreadChannel
    const [resolved, parentChannel, workspace] = await Promise.all([
      resolveWorkingDirectory({ channel: threadChannel }),
      resolveTextChannel(threadChannel),
      getThreadWorkingDirectory(threadChannel.id),
    ])
    if (!resolved) {
      await command.editReply('Could not determine project directory for this thread')
      return
    }
    if (!parentChannel) {
      await command.editReply('Could not resolve parent text channel')
      return
    }
    projectDirectory = resolved.projectDirectory
    sdkDirectory = resolved.workingDirectory
    textChannel = parentChannel
    sourceWorkspace = workspace
  } else {
    const channelConfig = await getChannelDirectory(channel.id)
    if (!channelConfig?.directory) {
      await command.editReply('This channel is not configured with a project directory')
      return
    }
    projectDirectory = channelConfig.directory
    sdkDirectory = channelConfig.directory
    textChannel = channel as TextChannel
  }

  if (!fs.existsSync(projectDirectory)) {
    await command.editReply(`Directory does not exist: ${projectDirectory}`)
    return
  }

  const files = filesString
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f)

  const actor = { platform: 'discord', id: command.user.id, name: command.user.displayName }
  const intake = await resolveConversationIntake({ actor, spaceId: textChannel.guildId, channelId: textChannel.id,
    text: `/new-session ${prompt}`, messageId: command.id, eligible: true, isNewConversation: true, createsThread: true,
    hasSession: false, mentionsBot: false, isCommand: true, legacyOutcome: 'respond' })
  if (intake.outcome !== 'respond') {
    await command.editReply('Starting a new conversation is not enabled for this channel.')
    return
  }

  const thread = await createNewSessionThread({
    textChannel,
    projectDirectory,
    sourceWorkspace,
    prompt,
    files,
    userId: command.user.id,
  }).catch((cause) => new DiscordOperationError({ operation: 'createSessionThread', cause }))
  if (thread instanceof Error) {
    logger.error('New session creation failed:', thread)
    await command.editReply(`${thread.message}. Retry with /new-session.`)
    return
  }
  await command.editReply(`Created new session in ${thread.toString()}`)
  await recordConversationAdmission({ scope: { platform: 'discord', spaceId: textChannel.guildId, threadId: thread.id }, actor, starter: true, decision: intake })
  const runtime = getOrCreateRuntime({
    threadId: thread.id,
    chat: createDiscordChatThread(thread),
    projectDirectory,
    sdkDirectory,
    channelId: textChannel.id,
    appId,
  })
  await runtime.enqueueIncoming({
    prompt: files.length > 0 ? `${prompt}\n\n@${files.join(' @')}` : prompt,
    userId: command.user.id,
    username: command.user.displayName,
    agent,
    appId,
    mode: 'direct',
  }).catch(async (error) => {
    logger.error('New session dispatch failed:', error)
    await sendThreadMessage(thread, 'Could not send the request to Pi. Send your request again in this thread.')
  })
}

async function handleAgentAutocomplete({
  interaction,
}: {
  interaction: AutocompleteContext['interaction']
}): Promise<void> {
  const focusedValue = interaction.options.getFocused()

  // interaction.channel can be null when the channel isn't cached
  // (common with gateway-proxy). Use channelId which is always available
  // from the raw interaction payload.
  const projectDirectory = await resolveProjectDirectoryFromAutocomplete(interaction)

  if (!projectDirectory) {
    await interaction.respond([])
    return
  }

  try {
    const getBackend = await getAgentBackendProvider().initializeForDirectory(projectDirectory, { channelId: backendChannelId(interaction.channel as Parameters<typeof backendChannelId>[0]) ?? interaction.channelId })
    if (getBackend instanceof Error) {
      await interaction.respond([])
      return
    }

    const agentList = await getBackend().catalog.agents({
      directory: projectDirectory,
    })

    if (agentList instanceof Error || agentList.length === 0) {
      await interaction.respond([])
      return
    }

    const agents = agentList
      .filter((a) => {
        return (a.mode === 'primary' || a.mode === 'all') && !a.hidden
      })
      .filter((a) => a.name.toLowerCase().includes(focusedValue.toLowerCase()))
      .slice(0, 25)

    const choices = agents.map((agent) => ({
      name: agent.name.slice(0, 100),
      value: agent.name,
    }))

    await interaction.respond(choices)
  } catch (error) {
    logger.error('[AUTOCOMPLETE] Error fetching agents:', error)
    await interaction.respond([])
  }
}

export async function handleSessionAutocomplete({
  interaction,
}: AutocompleteContext): Promise<void> {
  const focusedOption = interaction.options.getFocused(true)

  if (focusedOption.name === 'agent') {
    await handleAgentAutocomplete({ interaction })
    return
  }

  if (focusedOption.name !== 'files') {
    return
  }

  const focusedValue = focusedOption.value

  const parts = focusedValue.split(',')
  const previousFiles = parts
    .slice(0, -1)
    .map((f) => f.trim())
    .filter((f) => f)
  const currentQuery = (parts[parts.length - 1] || '').trim()

  const projectDirectory = await resolveProjectDirectoryFromAutocomplete(interaction)

  if (!projectDirectory) {
    await interaction.respond([])
    return
  }

  try {
    const files = searchProjectFiles({
      directory: projectDirectory,
      query: currentQuery,
    })

    const prefix =
      previousFiles.length > 0 ? previousFiles.join(', ') + ', ' : ''

    const choices = files
      .map((file: string) => {
        const fullValue = prefix + file
        const allFiles = [...previousFiles, file]
        const allBasenames = allFiles.map((f) => f.split('/').pop() || f)
        let displayName = allBasenames.join(', ')
        if (displayName.length > 100) {
          displayName = '…' + displayName.slice(-97)
        }
        return {
          name: displayName,
          value: fullValue,
        }
      })
      .filter((choice) => choice.value.length <= 100)
      .slice(0, 25)

    await interaction.respond(choices)
  } catch (error) {
    logger.error('[AUTOCOMPLETE] Error fetching files:', error)
    await interaction.respond([])
  }
}
