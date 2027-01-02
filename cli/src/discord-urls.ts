// Configurable Discord API endpoint URLs.
// Base URL for REST calls lives in the centralized zustand store (store.ts),
// replacing the old process.env['DISCORD_REST_BASE_URL'] mutation.
//
// DISCORD_GATEWAY_URL: WebSocket gateway URL (default: undefined, auto-discovered via /gateway/bot)
//   discord.js has no direct ws.gateway option — the gateway URL comes from the
//   GET /gateway/bot REST response. If using a proxy, the proxy's /gateway/bot
//   endpoint should return the desired gateway URL. This constant is provided
//   for non-discord.js consumers (e.g. the Rust gateway-proxy config).

import { REST } from 'discord.js'
import { store } from './store.js'
import { discordRestRetryOptions, installDiscordMessageNonces } from './chat-platform/discord/rest-retry.js'

// Named exports survive the bundle's lazy boundary; importing discord.js
// itself dynamically gives esbuild a CommonJS namespace with only default.
export { ChannelType, RESTJSONErrorCodes, Routes } from 'discord.js'

/**
 * Base URL for Discord (default: https://discord.com).
 * All REST API and raw fetch calls derive their URLs from this.
 * Reads from the centralized store so tests can point it at a mock Discord
 * via store.setState({ discordBaseUrl }).
 */
export function getDiscordRestBaseUrl(): string {
  return store.getState().discordBaseUrl
}

/**
 * The REST api path that discord.js expects (base + /api).
 * discord.js appends /v10/... to this internally.
 */
export function getDiscordRestApiUrl(): string {
  return new URL('/api', getDiscordRestBaseUrl()).toString()
}

/**
 * WebSocket gateway URL override (default: undefined = auto-discover).
 * When undefined, discord.js fetches it from GET /gateway/bot via REST.
 * Provided as a constant for external consumers like the Rust gateway-proxy.
 */
export const DISCORD_GATEWAY_URL =
  process.env['DISCORD_GATEWAY_URL'] || undefined

/**
 * Build a full Discord REST API URL for raw fetch() calls.
 * Uses new URL() for safe path concatenation.
 *
 * Example: discordApiUrl(`/channels/${id}/messages`) →
 *   "https://discord.com/api/v10/channels/123/messages"
 */
export function discordApiUrl(path: string): string {
  return new URL(`/api/v10${path}`, getDiscordRestBaseUrl()).toString()
}

export function getDiscordRestOptions() {
  return { api: getDiscordRestApiUrl(), ...discordRestRetryOptions() }
}

/** Create a discord.js REST client with the bot's endpoint and retry policy. */
export function createDiscordRest(token: string): REST {
  const rest = new REST(getDiscordRestOptions()).setToken(token)
  installDiscordMessageNonces(rest)
  return rest
}
