// Clean up Discord prompts when their runtime is disposed.

import { getAgentBackendProvider } from '../../agent-backend/registry.js'
import { pendingPermissionContexts } from '../../commands/permissions.js'
import { cancelPendingQuestion } from '../../commands/ask-question.js'
import { cancelPendingFileUpload } from '../../commands/file-upload.js'
import { cancelHtmlActionsForThread } from '../../html-actions.js'

import { pendingPermissions } from '../../session-handler/pending-ui.js'

export function cleanupDiscordUiForThread(threadId: string): void {
  // Permissions: reject each pending permission so Pi doesn't hang,
  // then delete the per-thread tracking map.
  const threadPerms = pendingPermissions.get(threadId)
  if (threadPerms) {
    for (const [, entry] of threadPerms) {
      const ctx = pendingPermissionContexts.get(entry.contextHash)
      if (ctx) {
        const client = getAgentBackendProvider().getBackend(ctx.directory)
        if (client) {
          const requestIds: string[] = ctx.requestIds.length > 0
            ? ctx.requestIds
            : [ctx.permission.id]
          void Promise.all(
            requestIds.map((requestId) => {
              return client.sessions.replyPermission({
                requestId,
                directory: ctx.directory,
                reply: 'reject',
              })
            }),
          ).catch(() => {})
        }
        pendingPermissionContexts.delete(entry.contextHash)
      }
    }
    pendingPermissions.delete(threadId)
  }

  // Questions: cancel deletes pending context without replying to Pi.
  void cancelPendingQuestion(threadId)

  // File uploads: resolves with empty files so Pi unblocks.
  void cancelPendingFileUpload(threadId)

  // HTML actions: clears registered action callbacks for this thread.
  cancelHtmlActionsForThread(threadId)
}
