import fs from 'node:fs'
import path from 'node:path'
import { record } from './model-fields.js'
import { METADATA_LOOKUP_TIMEOUT_MS, MODEL_CATALOG_REFRESH_MS } from './provider-catalog.js'
import { atomicWriteFileSync } from './store.js'
import type { PoolFetch } from './pool-routing.js'

const FALLBACK_VERSION = '2.1.290'
const LATEST_URL = 'https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest'
const versions = new Map<string, string>()
const refreshing = new Set<string>()

function cachePath(dataDir: string): string {
  return path.join(dataDir, 'credentials', 'claude-code-version.json')
}

function supportedVersion(value: unknown): value is string {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) return false
  const parts = value.split('.').map(Number)
  if (!parts.every(Number.isSafeInteger)) return false
  for (const [i, minimum] of FALLBACK_VERSION.split('.').map(Number).entries()) {
    if (parts[i] !== minimum) return parts[i]! > minimum
  }
  return true
}

function readVersion(file: string): string | undefined {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (supportedVersion(value)) return value
  } catch { /* A missing or damaged cache is a cold start. */ }
}

export function claudeCodeUserAgent(dataDir?: string): string {
  // Standalone OAuth commands can reuse the persisted answer without starting
  // a registry lookup. A running pool reads its current version from memory.
  let version = dataDir === undefined ? undefined : versions.get(dataDir)
  if (dataDir !== undefined && version === undefined) {
    version = readVersion(cachePath(dataDir)) ?? FALLBACK_VERSION
    versions.set(dataDir, version)
  }
  return `claude-cli/${version ?? FALLBACK_VERSION} (external, cli)`
}

/** Called by the metadata refresh, never awaited by startup or requests. */
export async function refreshClaudeCodeVersion({ dataDir, fetchImpl }: { dataDir: string; fetchImpl: PoolFetch }): Promise<void> {
  if (refreshing.has(dataDir)) return
  refreshing.add(dataDir)
  const file = cachePath(dataDir)
  try {
    const cached = readVersion(file)
    if (cached && Date.now() - fs.statSync(file).mtimeMs < MODEL_CATALOG_REFRESH_MS) {
      versions.set(dataDir, cached)
      return
    }
    if (!versions.has(dataDir)) versions.set(dataDir, cached ?? FALLBACK_VERSION)
    const response = await fetchImpl(LATEST_URL, { signal: AbortSignal.timeout(METADATA_LOOKUP_TIMEOUT_MS) })
    if (!response.ok) {
      await response.body?.cancel()
      return
    }
    const version = record(await response.json()).version
    if (!supportedVersion(version)) return
    versions.set(dataDir, version)
    atomicWriteFileSync({ filePath: file, data: JSON.stringify(version) })
  } catch { /* Keep the last good version on network, parsing or storage errors. */ }
  finally { refreshing.delete(dataDir) }
}
