// Pending permission requests owned by thread runtimes.

import type { AgentPermissionRequest } from '../agent-backend/events.js'

// Track multiple pending permissions per thread (keyed by permission ID).
// Pi handles blocking/sequencing — we just need to track all pending
// permissions to avoid duplicates and properly clean up on reply/teardown.
// The runtime is the sole owner of pending permissions per thread.
export const pendingPermissions = new Map<
  string, // threadId
  Map<
    string,
    {
      permission: AgentPermissionRequest
      messageId: string
      directory: string
      contextHash: string
      dedupeKey: string
    }
  > // permissionId -> data
>()

export function buildPermissionDedupeKey({
  permission,
  directory,
}: {
  permission: AgentPermissionRequest
  directory: string
}): string {
  const normalizedPatterns = [...permission.patterns].sort((a, b) => {
    return a.localeCompare(b)
  })
  return `${directory}::${permission.permission}::${normalizedPatterns.join('|')}`
}
