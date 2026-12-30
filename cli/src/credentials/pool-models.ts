import fs from 'node:fs'
import path from 'node:path'
import { createLogger, LogPrefix } from '../logger.js'
import { CODEX_RESPONSES_BASE_URL } from './adapters/openai-codex-oauth.js'
import { latestCapacity, planResetAt } from './capacity.js'
import { refreshClaudeCodeVersion } from './claude-code-version.js'
import { inputModalities, parseModelFields, record, supported, type ModelFields } from './model-fields.js'
import { providerGetAuth } from './provider-get.js'
import { catalogCachePath, hasCatalogModels, METADATA_LOOKUP_TIMEOUT_MS, MODEL_CATALOG_REFRESH_MS, readCatalogFile, resolveCatalog, type ModelsDevCatalog } from './provider-catalog.js'
import { accountServesProvider, CODEX_POOL_PROVIDER, isCoolingDown, parseRotationEntry } from './router.js'
import { atomicWriteFileSync, getPoolDir, isValidPoolId, needsRelogin, readPoolAccounts, readPoolRotationRecords, readPoolState, type PoolRotations } from './store.js'
import type { PoolFetch } from './pool-routing.js'

const logger = createLogger(LogPrefix.CREDENTIALS)
const warned = new Set<string>()
/** How long a cold start waits for the first answers; the lookups carry on after it. */
const WARMUP_MS = 1500
const PROVIDERS = ['anthropic', CODEX_POOL_PROVIDER] as const
type Provider = typeof PROVIDERS[number]
type ModelMap = Record<string, ModelFields>

function endpoint(provider: Provider): string {
  if (provider === 'anthropic') return 'https://api.anthropic.com/v1/models?limit=1000'
  // A Codex CLI version, not Roadie's: the endpoint leaves out every model
  // that needs a newer CLI. Ask above any real release to get the full list.
  return `${CODEX_RESPONSES_BASE_URL}/models?client_version=99.0.0`
}

function providerModels(provider: Provider, value: unknown): ModelMap | undefined {
  const rows = record(value)[provider === 'anthropic' ? 'data' : 'models']
  if (!Array.isArray(rows)) return undefined
  const models: Array<[string, ModelFields]> = []
  for (const row of rows) {
    const model = record(row)
    if (provider === 'anthropic' && typeof model.id === 'string' && model.id) {
      const capabilities = record(model.capabilities)
      const image = supported(record(capabilities.image_input).supported)
      const thinking = record(capabilities.thinking)
      models.push([model.id, parseModelFields({
        contextWindow: model.max_input_tokens,
        maxTokens: model.max_tokens,
        input: image === undefined ? undefined : image ? ['text', 'image'] : ['text'],
        reasoning: thinking.supported,
        adaptiveThinking: record(record(thinking.types).adaptive).supported,
      })])
    } else if (provider === CODEX_POOL_PROVIDER && typeof model.slug === 'string' && model.slug) {
      const levels = Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels : undefined
      models.push([model.slug, parseModelFields({
        contextWindow: model.context_window,
        input: inputModalities(model.input_modalities),
        reasoning: levels && levels.length > 0,
        reasoningEfforts: levels?.map((level) => record(level).effort),
      })])
    }
  }
  return models.length ? Object.fromEntries(models) : undefined
}

function cacheFile(dataDir: string, poolId: string, provider: Provider): string {
  return path.join(getPoolDir({ dataDir, poolId }), `models-${provider}.json`)
}

function readModels(file: string): ModelMap | undefined {
  try {
    const rows = Object.entries(record(JSON.parse(fs.readFileSync(file, 'utf8'))))
    return rows.length ? Object.fromEntries(rows.map(([id, model]) => [id, parseModelFields(model)])) : undefined
  } catch { return undefined }
}

function modifiedAt(file: string): number | undefined {
  try { return fs.statSync(file).mtimeMs } catch { return undefined }
}

export function storedPoolIds(dataDir: string): string[] {
  try {
    return fs.readdirSync(path.join(dataDir, 'credentials'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isValidPoolId(entry.name)).map((entry) => entry.name)
  } catch { return [] }
}

async function refreshProvider({ dataDir, poolId, provider, fetchImpl, now }: { dataDir: string; poolId: string; provider: Provider; fetchImpl: PoolFetch; now: number }) {
  const accounts = readPoolAccounts({ dataDir, poolId })
  if (accounts instanceof Error) return
  const state = readPoolState({ dataDir, poolId })
  const usage = latestCapacity({ dataDir, poolId })
  // Bound each attempt, including OAuth and response body reads. The caller
  // never waits for all accounts during startup.
  for (const account of accounts) {
    if (account.provider !== provider || (provider === CODEX_POOL_PROVIDER && account.type !== 'oauth')) continue
    if (!(state instanceof Error) && (needsRelogin({ account, state }) || isCoolingDown({ cooldowns: state.cooldowns, accountId: account.id, now }))) continue
    if (planResetAt({ capacity: usage.get(account.id), now })) continue
    try {
      const signal = AbortSignal.timeout(METADATA_LOOKUP_TIMEOUT_MS)
      const auth = await providerGetAuth({ dataDir, poolId, account, now, fetchImpl: (input, init) => fetchImpl(input, { ...init, signal }) })
      if (auth instanceof Error || signal.aborted) continue
      if (provider === 'anthropic') auth.headers['anthropic-version'] = '2023-06-01'
      if (provider === CODEX_POOL_PROVIDER && !auth.headers['chatgpt-account-id']) continue
      const response = await fetchImpl(endpoint(provider), { method: 'GET', headers: auth.headers, signal })
      if (!response.ok) {
        await response.body?.cancel()
        continue
      }
      const models = providerModels(provider, await response.json())
      if (!models) continue
      atomicWriteFileSync({ filePath: cacheFile(dataDir, poolId, provider), data: JSON.stringify(models) })
      return
    } catch { /* Try another account; keep the previous answer if all fail. */ }
  }
}

/** A pool process refreshes in the background; reads never wait on a provider. */
export function poolModelCache({ dataDir, fetchImpl = fetch, catalog, now = Date.now }: { dataDir: string; fetchImpl?: PoolFetch; catalog?: ModelsDevCatalog; now?: () => number }) {
  let fallback = catalog ?? readCatalogFile(catalogCachePath({ dataDir }))
  const pending = new Map<string, Promise<void>>()
  function refresh(poolIds: string[], waitForCold: boolean): Promise<void>[] {
    const cold: Promise<void>[] = []
    const tasks = (key: string, load: () => Promise<void>, missing: boolean) => {
      let work = pending.get(key)
      if (!work) {
        work = load().catch(() => {}).finally(() => pending.delete(key))
        pending.set(key, work)
      }
      if (waitForCold && missing) cold.push(work)
    }
    let hasRotations = false
    let hasAnthropicOAuth = false
    for (const poolId of poolIds) {
      const rotations = readPoolRotationRecords({ dataDir, poolId })
      if (rotations instanceof Error || !Object.keys(rotations).length) continue
      hasRotations = true
      const accounts = readPoolAccounts({ dataDir, poolId })
      if (accounts instanceof Error) continue
      const providers = new Set(Object.values(rotations).flatMap(({ entries }) => entries.flatMap((entry) => {
        const parsed = parseRotationEntry(entry)
        return parsed ? accounts.map((account) => accountServesProvider({ account, provider: parsed.provider })) : []
      })))
      hasAnthropicOAuth ||= providers.has('anthropic') && accounts.some((account) => account.provider === 'anthropic' && account.type === 'oauth')
      for (const provider of PROVIDERS) {
        if (!providers.has(provider)) continue
        const file = cacheFile(dataDir, poolId, provider)
        const modified = modifiedAt(file)
        const cached = readModels(file)
        if (cached && modified !== undefined && Date.now() - modified < MODEL_CATALOG_REFRESH_MS) continue
        tasks(file, () => refreshProvider({ dataDir, poolId, provider, fetchImpl, now: now() }), !cached)
      }
    }
    if (hasAnthropicOAuth) void refreshClaudeCodeVersion({ dataDir, fetchImpl })
    if (hasRotations && !catalog) tasks('models.dev', async () => {
      const result = await resolveCatalog({ dataDir, fetchImpl })
      if (!(result instanceof Error)) fallback = result
    }, !hasCatalogModels(fallback))
    return cold
  }
  return {
    async warm(poolIds: string[], { waitForRefresh = false } = {}) {
      const cold = refresh(poolIds, true)
      const work = waitForRefresh ? [...pending.values()] : cold
      if (!work.length) return
      // A cold start gives fast endpoints a chance to fill models.json, but
      // a slow endpoint or locked account cannot hold up the listener.
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([Promise.all(work), new Promise<void>((resolve) => { timer = setTimeout(resolve, WARMUP_MS) })])
      } finally { clearTimeout(timer) }
    },
    refresh(poolIds: string[]) { refresh(poolIds, false) },
    fallback: () => fallback instanceof Error ? undefined : fallback,
  }
}

function catalogFields(catalog: ModelsDevCatalog | undefined, provider: string, modelId: string): ModelFields {
  const models = catalog?.[provider]?.models
  return models && Object.hasOwn(models, modelId) ? models[modelId]! : {}
}

export function candidateModelFields({ dataDir, poolId, provider, modelId, catalog, models }: {
  dataDir: string; poolId: string; provider: string; modelId: string; catalog?: ModelsDevCatalog; models?: ModelMap
}): ModelFields {
  const direct = provider === 'anthropic' || provider === CODEX_POOL_PROVIDER ? models ?? readModels(cacheFile(dataDir, poolId, provider)) : undefined
  return {
    ...catalogFields(catalog, provider === CODEX_POOL_PROVIDER ? 'openai' : provider, modelId),
    ...(provider === CODEX_POOL_PROVIDER && catalogFields(catalog, provider, modelId)),
    ...(direct && Object.hasOwn(direct, modelId) && direct[modelId]),
  }
}

function combine(entries: ModelFields[]): ModelFields {
  const minimum = (field: 'contextWindow' | 'maxTokens') => {
    const known = entries.flatMap((entry) => entry[field] ?? [])
    return known.length ? Math.min(...known) : undefined
  }
  const contextWindow = minimum('contextWindow')
  const maxTokens = minimum('maxTokens')
  const input = entries.some((entry) => entry.input) ? entries.every((entry) => entry.input?.includes('image')) ? ['text', 'image'] : ['text'] : undefined
  const reasoning = entries.some((entry) => entry.reasoning !== undefined) ? entries.every((entry) => entry.reasoning === true) : undefined
  const adaptiveThinking = entries.some((entry) => entry.adaptiveThinking === true) ? true : entries.some((entry) => entry.adaptiveThinking === false) ? false : undefined
  return parseModelFields({ contextWindow, maxTokens, input, reasoning, adaptiveThinking })
}

/** Combine all entries a rotation can fall through to, including later pools. */
export function rotationModelFields({ dataDir, poolIds, rotations, catalog }: { dataDir: string; poolIds: string[]; rotations: PoolRotations; catalog?: ModelsDevCatalog }): Record<string, ModelFields> {
  const fields = new Map<string, ModelFields[]>()
  for (const poolId of poolIds) {
    const records = readPoolRotationRecords({ dataDir, poolId })
    if (records instanceof Error) continue
    const accounts = readPoolAccounts({ dataDir, poolId })
    const direct = new Map(PROVIDERS.map((provider) => [provider, readModels(cacheFile(dataDir, poolId, provider)) ?? {}]))
    for (const [name, rotation] of Object.entries(records)) {
      if (!Object.hasOwn(rotations, name)) continue
      const entries = fields.get(name) ?? []
      for (const entry of rotation.entries) {
        const parsed = parseRotationEntry(entry)
        if (!parsed) continue
        const providers = new Set((accounts instanceof Error ? [] : accounts).flatMap((account) => accountServesProvider({ account, provider: parsed.provider }) ?? []))
        if (!providers.size) providers.add(parsed.provider)
        for (const provider of providers) {
          const model = candidateModelFields({ dataDir, poolId, provider, modelId: parsed.modelId, catalog, models: direct.get(provider as Provider) })
          const expected = ['contextWindow', 'maxTokens', 'input', 'reasoning', ...(provider === 'anthropic' ? ['adaptiveThinking'] : [])] as (keyof ModelFields)[]
          for (const field of expected) {
            const key = `${entry} ${field}`
            if (model[field] !== undefined || warned.has(key)) continue
            warned.add(key)
            logger.warn(`No published ${field} for ${entry}`)
          }
          entries.push(model)
        }
      }
      fields.set(name, entries)
    }
  }
  return Object.fromEntries([...fields].flatMap(([name, entries]) => {
    const model = combine(entries)
    return Object.keys(model).length ? [[name, model]] : []
  }))
}
