// Shared by `roadie send --channel` and the bot's issue intake tool.
import { Routes } from 'discord.js'
import { sendDiscordMessageWithOptionalAttachment } from './cli-runner.js'
import { buildThreadStartEmbeds, stripMentions } from './discord-utils.js'
import { buildStartMarker, type SessionRun, type ThreadStartMarker } from './system-message.js'

type StarterMessage = Omit<Parameters<typeof sendDiscordMessageWithOptionalAttachment>[0], 'embeds'>

export async function sendDiscordChannelStarter({
  name,
  createThread = true,
  run,
  markerOptions,
  ...message
}: StarterMessage & {
  name?: string
  createThread?: boolean
  run?: SessionRun
  markerOptions?: Omit<ThreadStartMarker, keyof SessionRun>
}): Promise<{ messageId: string; thread?: { id: string; name: string } }> {
  const embeds = run ? await buildThreadStartEmbeds(buildStartMarker(run, markerOptions)) : undefined
  const starter = await sendDiscordMessageWithOptionalAttachment({ ...message, embeds })
  if (!createThread) return { messageId: starter.id }

  const cleanPrompt = stripMentions(message.prompt)
  const threadName = name || (cleanPrompt.length > 80 ? cleanPrompt.slice(0, 77) + '...' : cleanPrompt)
  const thread = (await message.rest.post(Routes.threads(message.channelId, starter.id), {
    body: { name: threadName.slice(0, 100), auto_archive_duration: 1440 },
  })) as { id: string; name: string }
  return { messageId: starter.id, thread }
}
