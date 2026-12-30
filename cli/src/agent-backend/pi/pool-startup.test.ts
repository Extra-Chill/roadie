// ROADIE_PI_MODEL naming a rotation the pool does not serve falls back to the
// pool's default rotation at startup (#537), through the real startup path:
// startPiPool -> setPiPool -> resolveAgentBackendProvider.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { getDataDir, setDataDir } from '../../config.js'
import { catalogCachePath } from '../../credentials/provider-catalog.js'
import { setPoolRotation, SHARED_POOL_ID } from '../../credentials/store.js'
import { clearResolvedDefaultProvider, resolveAgentBackendProvider, setPiPool } from '../registry.js'
import { startPiPool } from './pool-startup.js'

const credentialsWarn = vi.hoisted(() => vi.fn())
vi.mock('../../logger.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../logger.js')>()
  return { ...original, createLogger: (prefix: string) => ({ ...original.createLogger(prefix), ...(prefix === original.LogPrefix.CREDENTIALS ? { warn: credentialsWarn } : {}) }) }
})

describe('Pi pool startup model fallback (#537)', () => {
  const savedEnv: Record<string, string | undefined> = {}
  const env = (name: string, value: string) => {
    if (!(name in savedEnv)) savedEnv[name] = process.env[name]
    process.env[name] = value
  }
  let previousDataDir: string

  beforeEach(async () => {
    previousDataDir = getDataDir()
    const tmp = fs.mkdtempSync(path.join(process.env['TMPDIR'] || os.tmpdir(), 'pi-pool-startup-'))
    setDataDir(tmp)
    const shim = path.join(tmp, 'fake-pi')
    fs.writeFileSync(shim, '#!/bin/sh\necho "1.2.3"\n', { mode: 0o755 })
    env('ROADIE_PI_BIN', shim)
    env('ROADIE_PI_SESSION_DIR', path.join(tmp, 'pi-sessions'))
    env('ROADIE_PI_AGENT_DIR', path.join(tmp, 'pi-agent'))
    // `alpha` sorts first but is hidden, so the default rotation is `sonnet`.
    for (const [name, hidden] of [['alpha', true], ['sonnet', false], ['zeta', false]] as const) {
      expect(await setPoolRotation({ dataDir: tmp, poolId: SHARED_POOL_ID, name, entries: ['anthropic/claude-sonnet-4'], hidden })).toBe(true)
    }
    fs.writeFileSync(catalogCachePath({ dataDir: tmp }), JSON.stringify({ anthropic: { models: { 'claude-sonnet-4': { contextWindow: 190_000, maxTokens: 10_000, input: ['text'], reasoning: true, adaptiveThinking: false } } } }))
    credentialsWarn.mockClear()
    clearResolvedDefaultProvider()
  })

  afterEach(() => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
      delete savedEnv[name]
    }
    clearResolvedDefaultProvider()
    setDataDir(previousDataDir)
  })

  async function startedModel(): Promise<string | undefined> {
    const pool = await startPiPool()
    if (pool instanceof Error) throw pool
    setPiPool(pool)
    const config = await resolveAgentBackendProvider().getBackend(getDataDir())!.catalog.config({})
    return config instanceof Error ? undefined : config.model
  }

  test('a rotation the pool does not serve falls back to its default rotation with one warning', async () => {
    env('ROADIE_PI_MODEL', 'roadie/opus')
    expect(await startedModel()).toBe('roadie/sonnet')
    expect(credentialsWarn).toHaveBeenCalledTimes(1)
    expect(credentialsWarn.mock.calls[0]![0]).toBe(
      'ROADIE_PI_MODEL roadie/opus is not served by the pool; using roadie/sonnet instead (served: roadie/alpha, roadie/sonnet, roadie/zeta)',
    )
  })

  test('a served rotation is used as configured', async () => {
    env('ROADIE_PI_MODEL', 'roadie/zeta')
    expect(await startedModel()).toBe('roadie/zeta')
    expect(credentialsWarn).not.toHaveBeenCalled()
  })
})
