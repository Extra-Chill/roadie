import { afterEach, describe, expect, test, vi } from 'vitest'
import YAML from 'yaml'
import { createReportRateLimiter, reportIssue, type ReportIssueDeps } from './roadie-report-issue.js'
import { roadieToolSchemas, runRoadieTool } from './roadie-tools.js'

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), getTurn: vi.fn() }))
vi.mock('./discord-urls.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./discord-urls.js')>(),
  createDiscordRest: () => ({ get: mocks.get, post: mocks.post }),
}))
vi.mock('./database.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./database.js')>(),
  getThreadIdBySessionId: async () => '200',
  getSessionTurnAttribution: mocks.getTurn,
  getChannelDirectory: async () => ({ directory: process.cwd() }),
}))
vi.mock('./channel-policy.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./channel-policy.js')>(),
  resolveSendChannel: (id: string) => id,
}))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetAllMocks()
})

const report = { title: 'Upload failed', body: 'The picker closed without uploading @everyone.' }
const context = { sessionId: 'session-1', directory: '/not-the-intake-directory' }

function run(args: unknown = report) {
  return runRoadieTool({ name: 'roadie_report_issue', args, context })
}

describe('roadie_report_issue', () => {
  test('posts an attributed auto-start thread only in the configured channel', async () => {
    vi.stubEnv('ROADIE_REPORT_CHANNEL_ID', '100')
    vi.stubEnv('ROADIE_BOT_TOKEN', 'test-token')
    mocks.get.mockResolvedValueOnce({ type: 11, parent_id: '150' }).mockResolvedValueOnce({ type: 0, guild_id: '300' })
    mocks.getTurn.mockResolvedValue({ actor: { platform: 'discord', id: '400', name: 'Alex', via: 'chat' } })
    mocks.post.mockResolvedValueOnce({ id: '500' }).mockResolvedValueOnce({ id: '500', name: report.title })
    const schema = roadieToolSchemas().find((tool) => tool.name === 'roadie_report_issue')
    expect(Object.keys(schema?.parameters.properties ?? {})).toEqual(['title', 'body'])

    expect(await run({ ...report, channelId: '900', threadId: '901', cwd: '/override', model: 'override', agent: 'override' }))
      .toBe('Issue report created: https://discord.com/channels/300/500')
    expect(mocks.getTurn).toHaveBeenCalledWith(context.sessionId)
    expect(mocks.get.mock.calls).toEqual([['/channels/200'], ['/channels/100']])
    expect(mocks.post).toHaveBeenCalledTimes(2)
    const [route, payload] = mocks.post.mock.calls[0]!
    expect(route).toBe('/channels/100/messages')
    expect(payload.body.content).toContain('Reported by: Alex (Discord user ID: 400)\nSource thread: <#200>')
    expect(payload.body.content).toContain(report.body)
    expect(payload.body.allowed_mentions).toEqual({ parse: [] })
    expect(YAML.parse(payload.body.embeds[0].footer.text)).toEqual({ start: true, permissions: ['*:deny'] })
    expect(mocks.post).toHaveBeenNthCalledWith(2, '/channels/100/messages/500/threads', {
      body: { name: report.title, auto_archive_duration: 1440 },
    })
  })

  test('keeps the backlink visible for attached reports and honors the configured quota', async () => {
    vi.stubEnv('ROADIE_REPORT_CHANNEL_ID', '100')
    vi.stubEnv('ROADIE_REPORT_HOURLY_LIMIT', '1')
    vi.stubEnv('ROADIE_BOT_TOKEN', 'test-token')
    mocks.get.mockResolvedValueOnce({ type: 11, parent_id: '150' })
      .mockResolvedValueOnce({ type: 0, guild_id: '300' })
      .mockResolvedValueOnce({ type: 11, parent_id: '150' })
    mocks.getTurn.mockResolvedValue({ actor: { platform: 'discord', id: '401', name: 'Lee', via: 'chat' } })
    mocks.post.mockResolvedValue({ id: '500', name: report.title })
    const body = 'Long report. '.repeat(250)

    expect(await run({ ...report, body })).toContain('created')
    expect(await run()).toContain('rate limit exceeded (1 per rolling hour)')
    expect(mocks.post).toHaveBeenCalledTimes(2)
    const [, payload] = mocks.post.mock.calls[0]!
    expect(payload.body.content).toContain('Reported by: Lee (Discord user ID: 401)\nSource thread: <#200>')
    expect(payload.files[0].data.toString('utf8')).toContain(body.trim())
  })

  test('returns a clear response without touching Discord when not configured', async () => {
    vi.stubEnv('ROADIE_REPORT_CHANNEL_ID', '')
    expect(await run()).toContain('not configured')
    expect(mocks.get).not.toHaveBeenCalled()
    expect(mocks.post).not.toHaveBeenCalled()
  })

  test('shares a rolling quota across sessions for the same Discord user and reserves before posting', async () => {
    let now = 0
    const startReport = vi.fn(async () => ({ url: 'https://example.test/report' }))
    const deps: ReportIssueDeps = {
      channelId: '100', hourlyLimit: 1,
      reserveReport: createReportRateLimiter(() => now),
      getSource: async () => ({ threadId: '200', parentId: '150', reporter: { id: '400' } }),
      startReport,
    }
    const send = (sessionId: string) => reportIssue({ ...report, sessionId, deps })
    const [first, second] = await Promise.all([send('session-1'), send('session-2')])
    expect(first).toContain('created')
    expect(second).toContain('rate limit exceeded')
    now = 3_599_999
    expect(await send('session-2')).toContain('rate limit exceeded')
    expect(startReport).toHaveBeenCalledTimes(1)
    now += 1
    expect(await send('session-2')).toContain('created')
  })

  test('uses the session quota when the reporter is unknown and prevents intake recursion', async () => {
    const deps: ReportIssueDeps = {
      channelId: '100', hourlyLimit: 1,
      reserveReport: createReportRateLimiter(),
      getSource: async (sessionId) => ({ threadId: '200', parentId: sessionId === 'intake' ? '100' : '150' }),
      startReport: vi.fn(async () => ({ url: 'https://example.test/report' })),
    }
    const send = (sessionId: string) => reportIssue({ ...report, sessionId, deps })
    expect(await send('first')).toContain('created')
    expect(await send('first')).toContain('rate limit exceeded')
    expect(await send('second')).toContain('created')
    expect(await send('intake')).toContain('cannot be created')
    expect(deps.startReport).toHaveBeenCalledTimes(2)
  })
})
