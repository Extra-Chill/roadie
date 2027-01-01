// Chat platform service orchestration (#297).
//
// One process, one data dir, one or more chat platforms. The shared services
// every platform depends on — the in-process Hrana server (which also holds
// the single-instance lock port) and the database — start once here; then
// each requested platform connects its own ingress through the registry.
// Sessions, the queue, the scheduler, credential pools, identity and
// `roadie send` are shared across all of them.

import path from 'node:path'
import { startAttachmentRetention } from '../attachment-retention.js'
import { getDataDir } from '../config.js'
import { startHranaServer, stopHranaServer } from '../hrana-server.js'
import { closeDatabase, initDatabase } from '../database.js'
import { startIpcPolling } from '../ipc-polling.js'
import { createLogger, LogPrefix } from '../logger.js'
import { startSharedTaskRunner, stopSharedTaskRunner } from '../task-runner.js'
import {
  getFailedChatPlatforms,
  notifyChatRecoveryComplete,
  startChatPlatforms,
  stopActiveChatPlatforms,
  type ChatPlatformStartContext,
} from './registry.js'

const logger = createLogger(LogPrefix.CLI)

/**
 * Start shared services, then every requested platform. On success returns
 * the local Hrana URL and a stop handle; on failure shared services are torn
 * down again and the Error is returned. A single platform failing to start
 * is not a failure here: startChatPlatforms (#304) records it for /health
 * and returns an Error only when nothing started or a required platform
 * failed.
 *
 * Shutdown: when Discord is among the platforms, its lifecycle handlers
 * (registerBotLifecycleHandlers) own process signals and stop the other
 * platforms through stopActiveChatPlatforms(). Otherwise a generic SIGTERM /
 * SIGINT handler is installed here, mirroring what the native Slack entry
 * point used to do on its own.
 */
export async function runChatPlatforms(
  context: ChatPlatformStartContext,
): Promise<Error | { url: string; stop(): Promise<void> }> {
  const hrana = await startHranaServer({
    dbPath: path.join(getDataDir(), 'discord-sessions.db'),
  })
  if (hrana instanceof Error) return hrana
  await initDatabase()

  const { resumeInterruptedSessions, restorePersistedLocalQueues } = await import('../session-handler/runtime-registry.js')
  const { holdAgentEvents } = await import('../session-handler/global-event-listener.js')
  const { promise: sessionRecovery, resolve: finishRecovery } = Promise.withResolvers<void>()
  // A runtime built during platform startup can start the replay stream.
  const releaseStartupEvents = holdAgentEvents()
  const started = await startChatPlatforms({ ...context, sessionRecovery })
  if (started instanceof Error) {
    releaseStartupEvents()
    finishRecovery()
    await closeDatabase()
    await stopHranaServer()
    return started
  }

  const discord = context.platformIds.includes('discord') && !getFailedChatPlatforms().some(({ id }) => id === 'discord')
  const discordClient = discord ? (await import('../discord-bot.js')).getActiveDiscordClient() : null
  // A platform that hangs while recovering must not keep the others from taking messages.
  const recoveryDeadline = setTimeout(() => {
    logger.warn('[RUNTIME] Startup recovery is slow; accepting messages while it continues')
    finishRecovery()
  }, 30_000)
  try {
    const recoveryOptions = {
      discordClient: discordClient ?? undefined,
      appId: discordClient?.application?.id ?? discordClient?.user?.id,
    }
    // The reattachment pass installs its own event hold before yielding.
    const recovery = resumeInterruptedSessions(recoveryOptions)
    releaseStartupEvents()
    const recovered = await recovery.catch((error) => {
      logger.warn('[RUNTIME] Startup session recovery failed:', error)
      return undefined
    })
    await restorePersistedLocalQueues(recoveryOptions)
    if (recovered) await notifyChatRecoveryComplete(recovered)
  } catch (error) {
    logger.warn('[RUNTIME] Startup queue recovery failed:', error)
  } finally {
    clearTimeout(recoveryDeadline)
    finishRecovery()
  }
  startSharedTaskRunner({ token: discordClient?.token ?? undefined })
  // Agent tool requests (buttons, uploads) resolve through the live runtime,
  // so plugin platforms need no resolver of their own.
  const stopIpcRequests = await startIpcPolling({})

  // An isolated dev bot can be launched from an agent shell on another lock
  // port, but it may still share the parent bot's data directory.
  const stopAttachmentRetention = process.env.ROADIE_AGENT_SHELL
    ? undefined
    : startAttachmentRetention(path.join(getDataDir(), 'attachments'))

  if (!discord) {
    const [{ recordInterruptedSessions }, { snapshotBusyRuntimes }, { disconnectAgentBackend }, { flushDebouncedProcessCallbacks }] =
      await Promise.all([
        import('../service-lifecycle.js'),
        import('../session-handler/runtime-registry.js'),
        import('../agent-backend/registry.js'),
        import('../debounced-process-flush.js'),
      ])
    let stopping = false
    const stop = () => {
      if (stopping) return
      stopping = true
      stopAttachmentRetention?.()
      stopIpcRequests()
      recordInterruptedSessions(snapshotBusyRuntimes())
      const deadline = setTimeout(() => process.exit(1), 15_000)
      void (async () => {
        await stopSharedTaskRunner()
        await disconnectAgentBackend()
        await flushDebouncedProcessCallbacks()
        await stopActiveChatPlatforms()
        await closeDatabase()
        await stopHranaServer()
        clearTimeout(deadline)
      })().catch((error) => logger.error('Chat platform shutdown failed', error))
    }
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
  }

  return {
    url: hrana,
    async stop() {
      stopAttachmentRetention?.()
      stopIpcRequests()
      await stopSharedTaskRunner()
      await started.stop()
    },
  }
}
