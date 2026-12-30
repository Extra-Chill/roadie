// Pi sessions billed through Roadie's credential pools (#51).
//
// Roadie owns the Pi agent directory and writes one provider into its
// models.json, `roadie` (api `anthropic-messages`), against the pool proxy
// (../../credentials/messages-proxy.ts), with one model per pool rotation,
// through `roadie/<rotation>` model aliases. The proxy serves every rotation entry
// behind that one wire format (#276): Anthropic natively, API-key providers
// and ChatGPT subscriptions translated, so a rotation falls through its
// entries in order whatever their provider.
//
// Each Pi process gets its own key in ROADIE_PI_KEY; Pi sends it as a header
// (models.json resolves the env var) and the proxy maps it to the session.
// Pi never sees a credential.

import fs from 'node:fs'
import path from 'node:path'
import type { PoolCatalog } from '../../credentials/messages-proxy.js'
import type { ModelFields } from '../../credentials/model-fields.js'
import type { PoolRotations } from '../../credentials/store.js'

export const PI_POOL_PROVIDER = 'roadie'
export const PI_KEY_ENV = 'ROADIE_PI_KEY'

type PiPoolConfig = { baseUrl: string } & Pick<PoolCatalog, 'rotations' | 'models'> & Partial<Pick<PoolCatalog, 'adaptiveRotations'>>

function poolModel(rotation: string, description?: string, fields: ModelFields = {}, legacyAdaptive = false) {
  const { adaptiveThinking = legacyAdaptive, ...metadata } = fields
  return {
    id: rotation,
    name: description ? `${rotation} — ${description}` : rotation,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // An older host only sends adaptiveRotations, which also implies reasoning.
    ...(legacyAdaptive && fields.adaptiveThinking === undefined && { reasoning: true }),
    ...metadata,
    ...(adaptiveThinking && { compat: { forceAdaptiveThinking: true } }),
  }
}

export function piPoolModelsJson({ baseUrl, rotations, models, adaptiveRotations = [] }: PiPoolConfig) {
  return {
    providers: {
      [PI_POOL_PROVIDER]: {
        baseUrl,
        api: 'anthropic-messages',
        apiKey: 'roadie-pool-managed',
        headers: { 'x-roadie-key': `\${${PI_KEY_ENV}}` },
        models: Object.keys(rotations).sort().map((rotation) => poolModel(rotation, rotations[rotation]?.description, models?.[rotation], adaptiveRotations.includes(rotation))),
      },
    },
  }
}

// Rotations hidden from the /model picker (#343), recorded from the catalog
// the Pi agent dir was written from at pool startup. Like the rotation list
// itself, a change takes effect on the next bot restart.
let pickerHidden: string[] = []

export function setPickerHiddenRotations(rotations: PoolRotations) {
  pickerHidden = Object.keys(rotations).filter((name) => rotations[name]?.hidden === true)
}

export function setPickerHiddenRotationNames(names: string[]) { pickerHidden = names }

export function pickerHiddenRotations(): string[] {
  return pickerHidden
}

/**
 * The pool's default rotation: the first shown one in menu order (the
 * picker's and the model-rotations prompt's order), else the first when every
 * rotation is hidden, as the picker then shows them all.
 */
export function defaultPoolRotation(rotations: PoolRotations): string | undefined {
  const names = Object.keys(rotations).sort()
  return names.find((name) => rotations[name]?.hidden !== true) ?? names[0]
}

/**
 * Write the pool provider into a Roadie-owned Pi agent dir. Providers named
 * `roadie` or `roadie-*` are the pool's and are replaced; any other provider
 * there is kept. `adaptiveRotations` comes from whoever holds the rotation
 * entries: the local pool, or a remote pool host's catalog.
 */
export function writePiPoolAgentDir({ agentDir, ...config }: { agentDir: string } & PiPoolConfig) {
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  const file = path.join(agentDir, 'models.json')
  let existing: { providers?: Record<string, unknown> } = {}
  try {
    existing = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {}
  const kept = Object.fromEntries(Object.entries(existing.providers ?? {}).filter(([id]) => id !== PI_POOL_PROVIDER && !id.startsWith(`${PI_POOL_PROVIDER}-`)))
  const pool = piPoolModelsJson(config)
  fs.writeFileSync(file, JSON.stringify({ ...existing, providers: { ...kept, ...pool.providers } }, null, 2), { mode: 0o600 })
}
