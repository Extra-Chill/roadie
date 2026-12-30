// models.dev provider catalog for credential pools (issue #136).
//
// Pi's pool proxy (./messages-proxy.ts) serves Anthropic accounts on the
// Messages wire and every other API-key account as OpenAI-compatible, against
// the account's own `baseURL` override or else the catalog's `api` base URL.
// The catalog also validates free-text provider names (`credentials add-key`).
//
// `https://models.dev/api.json` is refreshed periodically and cached under
// `<dataDir>/credentials/models-dev.json`. Nothing here is provider-specific:
// provider ids stay catalog data. Every function takes the data directory
// explicitly instead of importing cli/src/config.ts.

import fs from 'node:fs'
import path from 'node:path'
import * as errore from 'errore'
import type { PoolFetch } from './pool-routing.js'
import { atomicWriteFileSync } from './store.js'
import { inputModalities, parseModelFields, record, type ModelFields } from './model-fields.js'

export const MODELS_DEV_API_URL = 'https://models.dev/api.json'

/** Lookups run in the background, so a slow provider gets time to answer. */
export const METADATA_LOOKUP_TIMEOUT_MS = 15_000

export type CatalogFetch = PoolFetch

/** One models.dev provider entry, reduced to routing and model metadata. */
export type ModelsDevCatalogEntry = {
  id: string
  /** OpenAI-compatible base URL for providers without a dedicated SDK. */
  api?: string
  env?: string[]
  name?: string
  models?: Record<string, ModelFields>
}

export type ModelsDevCatalog = Record<string, ModelsDevCatalogEntry>

// ── Catalog loading ──────────────────────────────────────────────

/** Roadie's models.dev cache. */
export function catalogCachePath({ dataDir }: { dataDir: string }): string {
  return path.join(dataDir, 'credentials', 'models-dev.json')
}

/** Reduce a parsed models.dev payload to routing and model metadata. */
export function parseCatalog(json: unknown, cached = false): ModelsDevCatalog | Error {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return new Error('models.dev catalog is not a JSON object')
  }
  const catalog: ModelsDevCatalog = Object.create(null)
  for (const [id, value] of Object.entries(json as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const record = value as Record<string, unknown>
    catalog[id] = {
      id,
      ...(typeof record.api === 'string' && { api: record.api }),
      ...(Array.isArray(record.env) && {
        env: record.env.filter((name): name is string => typeof name === 'string'),
      }),
      ...(typeof record.name === 'string' && { name: record.name }),
      ...(!!record.models && typeof record.models === 'object' && !Array.isArray(record.models) && {
        models: Object.fromEntries(Object.entries(record.models).map(([modelId, model]) => [modelId, cached ? parseModelFields(model) : catalogModelFields(model)])),
      }),
    }
  }
  return catalog
}

function catalogModelFields(value: unknown): ModelFields {
  const model = record(value)
  const limit = record(model.limit)
  return parseModelFields({ contextWindow: limit.context, maxTokens: limit.output, reasoning: model.reasoning, input: inputModalities(record(model.modalities).input) })
}

/** Read a catalog JSON file; an Error means "no usable catalog here". */
export function readCatalogFile(filePath: string): ModelsDevCatalog | Error {
  const text = errore.try({
    try: () => fs.readFileSync(filePath, 'utf8'),
    catch: (cause: unknown) =>
      new Error(`no models.dev catalog at ${filePath}`, { cause }),
  })
  if (text instanceof Error) return text
  const parsed = errore.try({
    try: () => JSON.parse(text) as unknown,
    catch: (cause: unknown) =>
      new Error(`Failed to parse the models.dev catalog at ${filePath}`, { cause }),
  })
  if (parsed instanceof Error) return parsed
  const catalog = parseCatalog(parsed, true)
  if (catalog instanceof Error) {
    return new Error(`Failed to parse the models.dev catalog at ${filePath}: ${catalog.message}`)
  }
  return catalog
}

function writeCatalogCache({ filePath, catalog }: { filePath: string; catalog: ModelsDevCatalog }): void {
  // Best-effort: losing the cache write only means the next process fetches again.
  const write = errore.try({
    try: () => atomicWriteFileSync({ filePath, data: JSON.stringify(catalog) }),
    catch: () => null,
  })
  void write
}

async function fetchCatalog({
  dataDir,
  fetchImpl,
}: {
  dataDir: string
  fetchImpl: CatalogFetch
}): Promise<ModelsDevCatalog | Error> {
  const response = await fetchImpl(MODELS_DEV_API_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(METADATA_LOOKUP_TIMEOUT_MS) }).catch(
    (cause: unknown) =>
      new Error(`Failed to fetch ${MODELS_DEV_API_URL}`, { cause }),
  )
  if (response instanceof Error) return response
  if (!response.ok) {
    return new Error(`Failed to fetch ${MODELS_DEV_API_URL}: HTTP ${response.status}`)
  }
  const text = await response.text().catch((cause: unknown) =>
    new Error(`Failed to read the models.dev response`, { cause }),
  )
  if (text instanceof Error) return text
  const parsed = errore.try({
    try: () => JSON.parse(text) as unknown,
    catch: (cause: unknown) => new Error('models.dev returned invalid JSON', { cause }),
  })
  if (parsed instanceof Error) return parsed
  const catalog = parseCatalog(parsed)
  if (catalog instanceof Error) return catalog
  if (!Object.keys(catalog).length) return new Error('models.dev returned an empty catalog')
  writeCatalogCache({ filePath: catalogCachePath({ dataDir }), catalog })
  return catalog
}

export const MODEL_CATALOG_REFRESH_MS = 60 * 60 * 1000

export function hasCatalogModels(catalog: ModelsDevCatalog | Error): boolean {
  return !(catalog instanceof Error) && Object.values(catalog).some((provider) => Object.keys(provider.models ?? {}).length > 0)
}

function catalogModifiedAt(file: string): number {
  try { return fs.statSync(file).mtimeMs } catch { return 0 }
}
const catalogLoads = new Map<string, { until: number; load: Promise<ModelsDevCatalog | Error> }>()
let testCatalog: ModelsDevCatalog | undefined

/** Test hook: drop the memoized catalogs or preset the result. */
export function resetCatalogCacheForTests(catalog?: ModelsDevCatalog): void {
  catalogLoads.clear()
  testCatalog = catalog
}

export async function resolveCatalog({
  dataDir,
  fetchImpl = fetch,
}: {
  dataDir: string
  fetchImpl?: CatalogFetch
}): Promise<ModelsDevCatalog | Error> {
  if (testCatalog) return testCatalog
  const memo = catalogLoads.get(dataDir)
  if (memo && memo.until > Date.now()) return memo.load
  const entry = { until: Infinity, load: Promise.resolve().then(async () => {
    const file = catalogCachePath({ dataDir })
    const cached = readCatalogFile(file)
    const age = Date.now() - catalogModifiedAt(file)
    if (!(cached instanceof Error) && hasCatalogModels(cached) && age < MODEL_CATALOG_REFRESH_MS) {
      entry.until = Date.now() + MODEL_CATALOG_REFRESH_MS - age
      return cached
    }
    const fetched = await fetchCatalog({ dataDir, fetchImpl })
    if (!(fetched instanceof Error)) {
      entry.until = Date.now() + MODEL_CATALOG_REFRESH_MS
      return fetched
    }
    if (!(cached instanceof Error)) {
      entry.until = Date.now() + 60_000
      return cached
    }
    return fetched
  }) }
  catalogLoads.set(dataDir, entry)
  try {
    return await entry.load
  } finally {
    if (entry.until === Infinity && catalogLoads.get(dataDir) === entry) catalogLoads.delete(dataDir)
  }
}

// ── Validation (credentials add-key) ─────────────────────────────

/** Providers the pool serves on their own wire: Anthropic Messages, and ChatGPT (Codex) for OpenAI. */
const FIRST_PARTY_POOL_PROVIDERS: readonly string[] = ['anthropic', 'openai']

/**
 * True when the pool can serve an account for the provider without a
 * `baseURL` override: a first-party provider, or a catalog provider with an
 * OpenAI-compatible `api` URL.
 */
export function isCatalogProviderRoutable(catalog: ModelsDevCatalog, provider: string): boolean {
  if (FIRST_PARTY_POOL_PROVIDERS.includes(provider)) return true
  return Boolean(catalog[provider]?.api)
}

/** Bounded Levenshtein distance, cut off past `max` (used for close matches). */
function editDistanceWithin(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    let rowMinimum = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      const value = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost)
      current.push(value)
      if (value < rowMinimum) rowMinimum = value
    }
    if (rowMinimum > max) return false
    previous = current
  }
  return (previous[b.length] ?? Number.POSITIVE_INFINITY) <= max
}

/** Catalog ids close to the unknown provider name (typo suggestions). */
export function closestCatalogProviders({
  catalog,
  provider,
  limit = 5,
}: {
  catalog: ModelsDevCatalog
  provider: string
  limit?: number
}): string[] {
  const needle = provider.toLowerCase()
  const scored: Array<{ id: string; distance: number }> = []
  for (const id of Object.keys(catalog)) {
    const lowercase = id.toLowerCase()
    let distance = Number.POSITIVE_INFINITY
    if (lowercase === needle) distance = 0
    else if (lowercase.includes(needle) || needle.includes(lowercase)) distance = 1
    else if (editDistanceWithin(lowercase, needle, 2)) distance = 2
    if (distance !== Number.POSITIVE_INFINITY) scored.push({ id, distance })
  }
  scored.sort((a, b) => (a.distance - b.distance) || a.id.localeCompare(b.id))
  return scored.slice(0, limit).map((entry) => entry.id)
}

/**
 * Check a free-text provider name against the catalog. null when known; an
 * Error listing close matches when not. Callers let an explicit `baseURL`
 * bypass this: a custom endpoint is exactly the case the catalog cannot know.
 */
export function validateCatalogProvider({
  catalog,
  provider,
}: {
  catalog: ModelsDevCatalog
  provider: string
}): Error | null {
  if (catalog[provider]) return null
  const matches = closestCatalogProviders({ catalog, provider })
  if (matches.length > 0) {
    return new Error(
      `Unknown provider '${provider}'. Closest models.dev providers: ${matches.join(', ')}`,
    )
  }
  return new Error(
    `Unknown provider '${provider}': not in the models.dev catalog. ` +
      'Pass a --base-url to route it as a custom OpenAI-compatible endpoint.',
  )
}
