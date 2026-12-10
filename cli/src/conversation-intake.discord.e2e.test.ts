import { test } from 'vitest'
import { findPi } from './agent-backend/pi/find-pi.js'
import { setupConversationIntakeSuite } from './conversation-intake-e2e-setup.js'
const scenario = setupConversationIntakeSuite('discord')
test.skipIf(!findPi())(
  'Discord: mention, starter follow-up, context-only, second-person admission, context switch, restart and judge skip',
  scenario,
  40_000,
)
