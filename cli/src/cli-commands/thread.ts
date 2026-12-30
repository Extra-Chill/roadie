import { goke } from 'goke'
import { z } from 'zod'
import { createLogger, LogPrefix } from '../logger.js'
import { initDatabase } from '../discord-bot.js'
import { createDiscordRest } from '../discord-urls.js'
import { EXIT_NO_RESTART, resolveBotCredentials } from '../cli-runner.js'
import { listDiscordChannelThreads } from '../list-channel-threads.js'
import {
  AGENT_THREAD_MESSAGES_PATH,
  AGENT_THREADS_PATH,
  resolveAgentCredentials,
  runAgentCommand,
} from '../agent-remote.js'
import { DiscordApiError } from '../errors.js'
import { getThreadSession } from '../database.js'
import {
  CHANNEL_READ_DEFAULT_LIMIT,
  formatMessageLine,
  readChannelMessages,
} from '../discord-channel-reads.js'
import { downloadMessageAttachments, threadAttachmentDirectory } from '../thread-messages.js'

const cliLogger = createLogger(LogPrefix.CLI)
const cli = goke()

cli
  .command(
    'thread list',
    'List Discord threads in a channel. Use this to find a thread on another computer, then send with --thread.',
  )
  .option('-c, --channel <channelId>', 'Discord channel ID')
  .option('--json', 'Output as JSON')
  .option(
    '--limit <n>',
    z.number().default(50).describe('Maximum threads to show'),
  )
  .example('roadie thread list --channel 123456789012345678')
  .example('roadie thread list --channel 123456789012345678 --json')
  .action(async (options, { console, process }) => {
    try {
      if (!options.channel) {
        cliLogger.error(
          'Channel ID is required. Use --channel <channelId>. Find remote channels with `roadie project list --all --json`.',
        )
        process.exit(EXIT_NO_RESTART)
        return
      }

      // Agent tool shells hold a per-session token, not database credentials;
      // the running bot lists the threads and streams the same output back.
      const agent = resolveAgentCredentials()
      if (!(agent instanceof Error)) {
        const exitCode = await runAgentCommand({
          agent,
          request: {
            method: 'GET',
            path: AGENT_THREADS_PATH,
            query: { channel: options.channel, json: options.json, limit: options.limit },
          },
        })
        process.exit(exitCode)
      }

      await initDatabase()
      const { token: botToken } = await resolveBotCredentials({})
      const rest = createDiscordRest(botToken)
      const listed = await listDiscordChannelThreads({
        rest,
        channelId: options.channel,
      })
      if (!listed.ok) {
        cliLogger.error(listed.error.message)
        process.exit(EXIT_NO_RESTART)
        return
      }

      const limited = listed.threads.slice(0, options.limit)
      if (options.json) {
        console.log(
          JSON.stringify(
            limited.map((thread) => ({
              thread_id: thread.id,
              name: thread.name,
              channel_id: thread.parentId,
              guild_id: thread.guildId,
              archived: thread.archived,
              archive_state: thread.archiveState,
              last_message_id: thread.lastMessageId,
            })),
            null,
            2,
          ),
        )
        process.exit(0)
      }

      if (limited.length === 0) {
        console.log(`No threads found in channel ${options.channel}`)
        process.exit(0)
      }

      for (const thread of limited) {
        const archivedTag = thread.archived ? ' [archived]' : ''
        console.log(`${thread.id} | ${thread.name}${archivedTag}`)
      }
      process.exit(0)
    } catch (error) {
      cliLogger.error(
        'Error:',
        error instanceof Error ? error.stack : String(error),
      )
      process.exit(EXIT_NO_RESTART)
    }
  })

cli
  .command(
    'thread messages',
    'Read recent messages in a session thread (oldest first), e.g. to recover a message sent while Roadie was down. In an agent shell it reads only the current thread.',
  )
  .option('-t, --thread <threadId>', 'Discord thread ID. Defaults to $ROADIE_THREAD_ID')
  .option(
    '--limit <n>',
    z.number().default(CHANNEL_READ_DEFAULT_LIMIT).describe('Messages to read (1-100)'),
  )
  .option('--before <messageId>', 'Only read messages older than this message ID')
  .option('--json', 'Output as JSON')
  .option(
    '--download-attachments',
    "Save the messages' attachments under the session's attachments directory and print the local paths",
  )
  .example('roadie thread messages --limit 10')
  .example('roadie thread messages --download-attachments --json')
  .action(async (options, { console, process }) => {
    try {
      const explicitThread: string | undefined = options.thread || undefined
      const agent = resolveAgentCredentials()
      if (!(agent instanceof Error)) {
        // The bot scopes the read to the token's own thread; naming another
        // thread is rejected there.
        const exitCode = await runAgentCommand({
          agent,
          request: {
            method: 'GET',
            path: AGENT_THREAD_MESSAGES_PATH,
            query: {
              thread: explicitThread,
              limit: options.limit,
              before: options.before,
              json: options.json,
              downloadAttachments: options.downloadAttachments,
            },
          },
        })
        process.exit(exitCode)
      }

      const threadId = explicitThread ?? process.env.ROADIE_THREAD_ID?.trim()
      if (!threadId) {
        cliLogger.error('Thread ID is required. Use --thread <threadId> (or set ROADIE_THREAD_ID).')
        process.exit(EXIT_NO_RESTART)
        return
      }

      await initDatabase()
      const { token: botToken } = await resolveBotCredentials({})
      const messages = await readChannelMessages({
        rest: createDiscordRest(botToken),
        channelId: threadId,
        limit: options.limit,
        before: options.before,
      })
      if (messages instanceof DiscordApiError) {
        cliLogger.error(messages.message)
        process.exit(EXIT_NO_RESTART)
        return
      }

      const downloads = options.downloadAttachments
        ? await downloadMessageAttachments({
            messages,
            directory: threadAttachmentDirectory({
              sessionId: (await getThreadSession(threadId)) || undefined,
              threadId,
            }),
          })
        : undefined
      const localPaths = (messageId: string) =>
        downloads?.downloaded.filter((file) => file.messageId === messageId).map((file) => file.path) ?? []

      if (options.json) {
        console.log(
          JSON.stringify(
            messages.map((message) => ({
              message_id: message.id,
              timestamp: message.timestamp,
              author: message.author,
              author_id: message.authorId,
              bot: message.bot,
              webhook_id: message.webhookId,
              content: message.content,
              embeds: message.embeds,
              attachments: message.files.map((file) => ({
                filename: file.filename,
                url: file.url,
                content_type: file.contentType,
                size: file.size,
              })),
              ...(downloads ? { local_paths: localPaths(message.id) } : {}),
            })),
            null,
            2,
          ),
        )
      } else if (messages.length === 0) {
        console.log(`No messages found in thread ${threadId}`)
      } else {
        for (const message of messages) {
          console.log(formatMessageLine(message))
          for (const file of localPaths(message.id)) console.log(`  [saved] ${file}`)
        }
      }
      for (const failure of downloads?.failed ?? []) {
        cliLogger.error(`Could not download ${failure.filename} from message ${failure.messageId}: ${failure.error}`)
      }
      process.exit(downloads?.failed.length ? 1 : 0)
    } catch (error) {
      cliLogger.error(
        'Error:',
        error instanceof Error ? error.stack : String(error),
      )
      process.exit(EXIT_NO_RESTART)
    }
  })

export default cli
