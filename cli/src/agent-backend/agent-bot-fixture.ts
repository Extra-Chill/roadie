// E2E entry point: the production Discord runtime and lifecycle, with a twin's REST URL.
import { Client, GatewayIntentBits, Partials } from 'discord.js'
import { setDataDir } from '../config.js'
import { initDatabase, setChannelDirectory, setChannelVerbosity } from '../database.js'
import { startDiscordBot } from '../discord-bot.js'
import { addAction } from '../hooks.js'
import { resolveAgentBackendProvider } from './registry.js'
import { startAgentClient } from './agent-client.js'

setDataDir(process.env.ROADIE_DATA_DIR!)
await initDatabase()
const channelId = process.env.TEST_CHANNEL!
await setChannelDirectory({ channelId, directory: process.env.TEST_PROJECT!, channelType: 'text' })
await setChannelVerbosity(channelId, 'tools_and_text')
const agent = await startAgentClient({ protocol: Number(process.env.TEST_PROTOCOL), spawnEnv: { ROADIE_CREDENTIAL_POOLS: '0' } })
resolveAgentBackendProvider(agent)
addAction('ready', () => { process.send?.({ ready: true }) })
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  partials: [Partials.Channel, Partials.Message, Partials.ThreadMember],
  rest: { api: process.env.TEST_REST! },
})
await startDiscordBot({ token: process.env.TEST_TOKEN!, appId: process.env.TEST_APP!, discordClient: client })
