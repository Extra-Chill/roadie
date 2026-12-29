// Execute native sends in the running process, where platform handles live.
import { applicationDirectory, resolveChannelPolicy, resolveSendChannel, validateApplicationDirectory, validateSandboxCwd } from '../channel-policy.js'
import { createScheduledTask, getChannelDirectory, getThreadIdBySessionId, getThreadWorkingDirectory } from '../database.js'
import { REMOTE_SEND_OPTIONS, type RemoteSendRunner } from '../remote-send.js'
import { getLocalTimeZone, getPromptPreview, parseSendAtValue, serializeScheduledTaskPayload, type ScheduledTaskPayload } from '../task-schedule.js'
import { getTaskDelivery, parseChatPlatformIds, threadPlatformId } from './registry.js'

export function defaultSendPlatform(platform: string | undefined): string {
  const ids = parseChatPlatformIds(platform ?? process.env.ROADIE_PLATFORM)
  return ids.length === 1 ? ids[0]! : 'discord'
}

/** Args come from buildRemoteSendArgs, plus the verified agent's source session. */
export function routePlatformSend(fallback: RemoteSendRunner): RemoteSendRunner {
  return async (args, emit, env) => {
    if (args[0] !== 'send') return fallback(args, emit, env)
    const options: Record<string, unknown> = {}
    const filePaths: string[] = []
    let sourceSessionId: string | undefined
    for (const arg of args.slice(1)) {
      const equals = arg.indexOf('=')
      const flag = equals < 0 ? arg : arg.slice(0, equals)
      const value = equals < 0 ? true : arg.slice(equals + 1)
      if (flag === '--file' && typeof value === 'string') filePaths.push(value)
      else if (flag === '--source-session' && typeof value === 'string') sourceSessionId = value
      else {
        const entry = Object.entries(REMOTE_SEND_OPTIONS).find(([, spec]) => spec.flag === flag)
        if (!entry) continue
        const [key, spec] = entry
        options[key] = spec.kind === 'strings' ? [...(options[key] as string[] ?? []), value] : value
      }
    }
    const fail = (error: unknown) => {
      emit({ stream: 'stderr', data: `${error instanceof Error ? error.message : String(error)}\n` })
      return 1
    }
    try {
      const sessionId = options.session as string | undefined
      const threadId = (options.thread as string | undefined) ?? (sessionId ? await getThreadIdBySessionId(sessionId) : undefined)
      const platform = threadId ? threadPlatformId(threadId) : defaultSendPlatform(options.platform as string | undefined)
      if (platform === 'discord') {
        // The child must not re-select a native default (e.g. ROADIE_PLATFORM=slack).
        return fallback([...args.filter((arg) => !arg.startsWith('--platform=')), '--platform=discord'], emit, env)
      }
      const delivery = getTaskDelivery(platform)
      if (delivery instanceof Error) return fail(delivery)
      if (options.thread && sessionId) return fail('Use either --thread or --session, not both')
      if (sessionId && !threadId) return fail(`No thread found for session: ${sessionId}`)
      if (threadId && (options.channel || options.cwd || options.name)) {
        return fail('Cannot combine --thread/--session with --channel, --cwd or --name')
      }
      const cwd = options.cwd as string | undefined
      const directoryError = validateApplicationDirectory(cwd)
      if (directoryError) return fail(directoryError)
      const prompt = options.prompt as string | undefined
      if (!prompt) return fail('Prompt is required. Use --prompt <prompt>')
      const common = {
        prompt,
        agent: options.agent as string | undefined ?? null,
        model: options.model as string | undefined ?? null,
        username: null,
        userId: options.user as string | undefined ?? null,
        permissions: options.permission as string[] | undefined ?? null,
        injectionGuardPatterns: options.injectionGuard as string[] | undefined ?? null,
        parentSessionId: options.parentSession as string | undefined ?? null,
        preRunCommand: null,
        allowConcurrency: options.allowConcurrency === true,
      }
      const channelId = threadId ? undefined : resolveSendChannel(options.channel as string | undefined)
      if (channelId instanceof Error) return fail(channelId)
      const sandboxError = validateSandboxCwd([channelId], cwd)
      if (sandboxError) return fail(sandboxError)
      const payload: ScheduledTaskPayload = threadId
        ? { ...common, kind: 'thread', threadId }
        : { ...common, kind: 'channel', platform, channelId: channelId!, name: options.name as string | undefined ?? null, notifyOnly: options.notifyOnly === true, cwd: options.cwd as string | undefined ?? null }
      if (typeof options.sendAt === 'string') {
        if (filePaths.length || options.wait || (threadId && options.notifyOnly)) return fail('Cannot schedule thread notifications, attachments, or sends with --wait')
        const schedule = parseSendAtValue({ value: options.sendAt, now: new Date(), timezone: getLocalTimeZone() })
        if (schedule instanceof Error) return fail(schedule)
        const targetId = threadId ?? channelId!
        const projectDirectory = (threadId ? (await getThreadWorkingDirectory(threadId))?.projectDirectory : undefined)
          ?? applicationDirectory() ?? resolveChannelPolicy(targetId)?.directory
          ?? (await getChannelDirectory(targetId))?.directory
        const taskId = await createScheduledTask({
          ...schedule, payloadJson: serializeScheduledTaskPayload(payload), promptPreview: getPromptPreview(prompt),
          threadId, channelId, sessionId, projectDirectory,
        })
        emit({ stream: 'stdout', data: `${JSON.stringify({ taskId })}\n` })
        return 0
      }
      if (options.allowConcurrency) return fail('--allow-concurrency requires --send-at')
      const notifyOnly = options.notifyOnly === true || Boolean(threadId && sourceSessionId && await getThreadIdBySessionId(sourceSessionId) === threadId)
      if (notifyOnly && options.wait) return fail('Cannot use --wait for a notification')
      const result = await delivery.execute({ payload, prompt, send: { filePaths, wait: options.wait === true, sourceSessionId, notifyOnly } })
      if (result instanceof Error) return fail(result)
      emit({ stream: 'stdout', data: `${typeof result === 'object' && result?.text !== undefined ? result.text : JSON.stringify(result)}\n` })
      return 0
    } catch (error) {
      return fail(error)
    }
  }
}
