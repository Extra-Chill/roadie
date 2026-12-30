// Fields shared by provider discovery, the pool wire catalog, and Pi's models.json.
export type ModelFields = {
  contextWindow?: number
  maxTokens?: number
  input?: ('text' | 'image')[]
  reasoning?: boolean
  reasoningEfforts?: string[]
  adaptiveThinking?: boolean
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function tokenLimit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

export function supported(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

export function inputModalities(value: unknown): ModelFields['input'] {
  if (!Array.isArray(value) || !value.length || !value.every((entry) => typeof entry === 'string')) return undefined
  return value.includes('image') ? ['text', 'image'] : ['text']
}

export function parseModelFields(value: unknown): ModelFields {
  const fields = record(value)
  const contextWindow = tokenLimit(fields.contextWindow)
  const maxTokens = tokenLimit(fields.maxTokens)
  const input = Array.isArray(fields.input) && fields.input.every((entry) => entry === 'text' || entry === 'image') ? inputModalities(fields.input) : undefined
  const reasoning = supported(fields.reasoning)
  const reasoningEfforts = Array.isArray(fields.reasoningEfforts)
    ? fields.reasoningEfforts.filter((effort): effort is string => typeof effort === 'string' && effort.length > 0)
    : undefined
  const adaptiveThinking = supported(fields.adaptiveThinking)
  return {
    ...(contextWindow !== undefined && { contextWindow }),
    ...(maxTokens !== undefined && { maxTokens }),
    ...(input && { input }),
    ...(reasoning !== undefined && { reasoning }),
    ...(reasoningEfforts?.length && { reasoningEfforts }),
    ...(adaptiveThinking !== undefined && { adaptiveThinking }),
  }
}
