import type { AgentPart } from '../agent-backend/events.js'
import { applyPromptConfig, getPromptConfig } from '../prompt-config.js'

const SKIP = '<roadie:skip/>'

export function conversationJudgeInstruction(): string {
  const config = getPromptConfig()
  return applyPromptConfig({
    intro: '',
    sections: [{
      id: 'conversation-judge',
      text: `\nOther people are in this conversation. For this message only, if it is not addressed to you and you have nothing essential to add (a correction, an answer to a question you own, or a requested action), reply with exactly ${SKIP} and do nothing else.\n`,
    }],
    config: config && { disable: config.disable, replace: config.replace },
  })
}

export function isConversationJudgeSkip(parts: AgentPart[]): boolean {
  return !parts.some((part) => part.kind === 'tool') && parts
    .flatMap((part) => part.kind === 'text' && !part.synthetic ? [part.text] : [])
    .join('') === SKIP
}
