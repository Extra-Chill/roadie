// Pi session events mapped to the turn contract's records (wca-turn/1,
// docs/session-host.md): `say` for what the agent says before it uses tools,
// `step` for the tools it runs, its thinking, compaction and retries. The
// labels match the WordPress.com turn hook's progress lines.

import path from 'node:path'
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'

export type StepKind = 'tool' | 'thinking' | 'compaction' | 'retry'

export type SayRecord = { type: 'say'; text: string }
export type StepRecord = { type: 'step'; kind: StepKind; tool?: string; label: string }
export type TurnEventRecord = SayRecord | StepRecord

const LABEL_MAX = 50

function clip(text: string): string {
  const line = text.split('\n')[0]!.trim()
  return line.length > LABEL_MAX ? line.slice(0, LABEL_MAX) : line
}

function stringArg(args: unknown, key: string): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const value = (args as Record<string, unknown>)[key]
  return typeof value === 'string' && value.trim() ? value : undefined
}

/** The progress line for a tool call. */
export function toolLabel(tool: string, args: unknown): string {
  const file = stringArg(args, 'path')
  const pattern = stringArg(args, 'pattern')
  switch (tool) {
    case 'bash': {
      const command = stringArg(args, 'command')
      return command ? `Running ${clip(command)}` : 'Running a command'
    }
    case 'read':
      return `Reading ${file ? path.basename(file) : 'a file'}`
    case 'edit':
      return `Editing ${file ? path.basename(file) : 'a file'}`
    case 'write':
      return `Writing ${file ? path.basename(file) : 'a file'}`
    case 'ls':
      return `Listing ${file ? path.basename(file) || file : 'files'}`
    case 'grep':
      return `Searching for ${pattern ? clip(pattern) : 'text'}`
    case 'find':
      return `Finding ${pattern ? clip(pattern) : 'files'}`
    default:
      return `Using ${tool}`
  }
}

type AssistantContent = { type?: string; text?: string }

/**
 * A mapper for one turn's events. It returns the contract record an event
 * becomes, or undefined. A step identical to the previous step is dropped.
 */
export function createTurnEventMapper(): (event: AgentSessionEvent) => TurnEventRecord | undefined {
  let previousStep: string | undefined
  const step = (record: StepRecord): StepRecord | undefined => {
    const key = JSON.stringify(record)
    if (key === previousStep) return undefined
    previousStep = key
    return record
  }
  return (event) => {
    switch (event.type) {
      case 'tool_execution_start':
        return step({ type: 'step', kind: 'tool', tool: event.toolName, label: toolLabel(event.toolName, event.args) })
      case 'message_update':
        if (event.assistantMessageEvent.type === 'thinking_start') return step({ type: 'step', kind: 'thinking', label: 'Thinking' })
        return undefined
      case 'compaction_start':
        return step({ type: 'step', kind: 'compaction', label: 'Compacting the conversation' })
      case 'auto_retry_start':
        return step({ type: 'step', kind: 'retry', label: 'Retrying the model request' })
      case 'message_end': {
        const message = event.message as { role?: string; content?: unknown }
        if (message.role !== 'assistant' || !Array.isArray(message.content)) return undefined
        const content = message.content as AssistantContent[]
        if (!content.some((part) => part.type === 'toolCall')) return undefined
        const text = content
          .filter((part) => part.type === 'text' && typeof part.text === 'string')
          .map((part) => part.text!)
          .join('')
          .trim()
        return text ? { type: 'say', text } : undefined
      }
      default:
        return undefined
    }
  }
}
