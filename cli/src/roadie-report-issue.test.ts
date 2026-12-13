import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import YAML from 'yaml'
import { setChannelsConfigPath } from './channel-policy.js'
import { botReportIssueDeps, createReportRateLimiter, reportIssue, type ReportIssueDeps } from './roadie-report-issue.js'
import { roadieToolSchemas, runRoadieTool } from './roadie-tools.js'

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), getTurn: vi.fn(), resolvePerson: vi.fn() }))
vi.mock('./identity.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./identity.js')>(),
  resolvePerson: mocks.resolvePerson,
}))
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

let policyDirectory: string | undefined

afterEach(() => {
  setChannelsConfigPath(undefined)
  if (policyDirectory) rmSync(policyDirectory, { recursive: true, force: true })
  policyDirectory = undefined
  vi.unstubAllEnvs()
  vi.resetAllMocks()
})

const report = { title: 'Upload failed', body: 'The picker closed without uploading @everyone.' }
const context = { sessionId: 'session-1', directory: '/not-the-intake-directory' }

function run(args: unknown = report) {
  return runRoadieTool({ name: 'roadie_report_issue', args, context })
}

describe('roadie_report_issue', () => {
  test('posts an attributed auto-start thread with default deny only in the configured channel', async () => {
    vi.stubEnv('ROADIE_REPORT_PERMISSIONS', undefined)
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

  test.each([
    { configured: '   ', permissions: ['*:deny'] },
    { configured: ' *:deny , read:docs/*:allow , grep:ask ', permissions: ['*:deny', 'read:docs/*:allow', 'grep:ask'] },
  ])('passes through permissions for $configured', async ({ configured, permissions }) => {
    vi.stubEnv('ROADIE_REPORT_CHANNEL_ID', '100')
    vi.stubEnv('ROADIE_REPORT_PERMISSIONS', configured)
    vi.stubEnv('ROADIE_BOT_TOKEN', 'test-token')
    mocks.get.mockResolvedValueOnce({ type: 11, parent_id: '150' }).mockResolvedValueOnce({ type: 0, guild_id: '300' })
    mocks.getTurn.mockResolvedValue({ actor: { platform: 'discord', id: '402', name: 'Sam', via: 'chat' } })
    mocks.post.mockResolvedValue({ id: '500', name: report.title })
    const deps = botReportIssueDeps()
    deps.reserveReport = vi.fn(() => true)
    const startReport = vi.spyOn(deps, 'startReport')
    const checkAdmission = vi.spyOn(deps, 'reporterAdmittedToIntake')

    expect(await reportIssue({ ...report, sessionId: context.sessionId, deps })).toContain('created')
    expect(checkAdmission).not.toHaveBeenCalled()
    expect(startReport).toHaveBeenCalledWith(expect.objectContaining({ permissions }))
    const [, payload] = mocks.post.mock.calls[0]!
    expect(YAML.parse(payload.body.embeds[0].footer.text)).toEqual({ start: true, permissions })
  })

  test.each([
    { scenario: 'admitted by person principal', who: ['person:wordpress:42'], admitted: true },
    { scenario: 'admitted by owner', who: ['owner'], ownerId: '402', admitted: true },
    { scenario: 'admitted by role name', who: ['role:triage'], admitted: true },
    { scenario: 'admitted by role ID', who: ['role:600'], admitted: true },
    { scenario: 'outside the intake audience', who: ['person:wordpress:99'] },
    { scenario: 'unknown reporter', who: 'everyone', unknown: true },
    { scenario: 'not an intake guild member', who: 'everyone', missingMember: true },
    { scenario: 'identity lookup failed', who: 'everyone', lookupFailed: true },
  ])('checks inheritance when the reporter is $scenario', async ({ who, ownerId, admitted, unknown, missingMember, lookupFailed }) => {
    vi.stubEnv('ROADIE_REPORT_CHANNEL_ID', '100')
    vi.stubEnv('ROADIE_REPORT_PERMISSIONS', '  InHeRiT  ')
    vi.stubEnv('ROADIE_BOT_TOKEN', 'test-token')
    policyDirectory = mkdtempSync(join(tmpdir(), 'roadie-report-policy-'))
    const path = join(policyDirectory, 'channels.yaml')
    writeFileSync(path, YAML.stringify({ channels: { '100': { who }, '150': { who: 'everyone' } } }))
    setChannelsConfigPath(path)

    const actor = { platform: 'discord', id: '402', name: 'Sam', via: 'chat' }
    mocks.getTurn.mockResolvedValue(unknown ? { personId: 'wordpress:42' } : { actor })
    mocks.resolvePerson.mockResolvedValue({ personId: 'wordpress:42', lookupFailed })
    const intake = { type: 0, guild_id: '300' }
    mocks.get.mockImplementation(async (route: string) => {
      switch (route) {
        case '/channels/200': return { type: 11, parent_id: '150' }
        case '/channels/100': return intake
        case '/guilds/300/members/402': {
          if (missingMember) throw new Error('Unknown Member')
          return { user: { id: '402', username: 'Sam' }, roles: ['600'] }
        }
        case '/guilds/300': return { owner_id: ownerId ?? '999', roles: [{ id: '600', name: 'Triage' }] }
        default: throw new Error(`Unexpected route: ${route}`)
      }
    })
    mocks.post.mockResolvedValue({ id: '500', name: report.title })
    const deps = botReportIssueDeps()
    deps.reserveReport = vi.fn(() => true)
    const startReport = vi.spyOn(deps, 'startReport')
    const checkAdmission = vi.spyOn(deps, 'reporterAdmittedToIntake')

    expect(await reportIssue({ ...report, sessionId: context.sessionId, deps })).toContain('created')
    if (unknown) expect(checkAdmission).not.toHaveBeenCalled()
    else expect(checkAdmission).toHaveBeenCalledWith('100', actor)
    if (unknown || missingMember) expect(mocks.resolvePerson).not.toHaveBeenCalled()
    else expect(mocks.resolvePerson).toHaveBeenCalledWith({
      actor: { platform: 'discord', id: '402', name: 'Sam' },
      context: { guildId: '300', channelId: '100' },
    })
    const permissions = admitted ? null : ['*:deny']
    expect(startReport).toHaveBeenCalledWith(expect.objectContaining({ permissions }))
    const [, payload] = mocks.post.mock.calls[0]!
    expect(YAML.parse(payload.body.embeds[0].footer.text)).toEqual(admitted ? { start: true } : { start: true, permissions })
  })

  test.each(['*:deny,read:invalid', '*:deny,'])('rejects invalid permissions %j before reserving or posting', async (configured) => {
    vi.stubEnv('ROADIE_REPORT_CHANNEL_ID', '100')
    vi.stubEnv('ROADIE_REPORT_PERMISSIONS', configured)
    const deps = botReportIssueDeps()
    deps.reserveReport = vi.fn(() => true)
    const startReport = vi.spyOn(deps, 'startReport')

    expect(await reportIssue({ ...report, sessionId: context.sessionId, deps })).toContain('ROADIE_REPORT_PERMISSIONS must be')
    expect(deps.reserveReport).not.toHaveBeenCalled()
    expect(startReport).not.toHaveBeenCalled()
    expect(mocks.get).not.toHaveBeenCalled()
    expect(mocks.post).not.toHaveBeenCalled()
  })

  test('keeps the backlink visible for attached reports and honors the configured quota', async () => {
    vi.stubEnv('ROADIE_REPORT_PERMISSIONS', undefined)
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
      channelId: '100', permissions: ['*:deny'], hourlyLimit: 1,
      reporterAdmittedToIntake: vi.fn(),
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
      channelId: '100', permissions: ['*:deny'], hourlyLimit: 1,
      reporterAdmittedToIntake: vi.fn(),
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
