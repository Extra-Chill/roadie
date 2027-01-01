// Chat platform seam for the session runtime.
//
// `ChatThread` lists the conversation operations the session runtime performs
// on the conversation it answers in. Each platform implements this interface
// at ingress so the runtime does not need its SDK.

/** A message the platform accepted. */
import type { AgentFormRequest, AgentPermissionRequest, AgentToolStatus } from '../agent-backend/events.js'
import type { AskUserQuestionInput } from '../commands/ask-question.js'
import type { ActionButtonOption } from '../commands/action-buttons.js'
import type { ActivitySnapshot } from '../session-handler/activity-card.js'

/**
 * Activity cards (`collapsed` verbosity): one rich message per run of
 * tool/thinking parts. The platform renders and stores the snapshot so its
 * own Expand/Collapse control can re-render it later. Platforms without it
 * get the run's lines or a one-line summary when it settles.
 */
export type ChatActivityCards = {
  send(snapshot: ActivitySnapshot): Promise<Error | ChatMessage>
  update(messageId: string, snapshot: ActivitySnapshot): Promise<Error | void>
}

export type ChatWait = {
  wakeAt: Date
  reason?: string
  wakeNow(): Promise<void>
  cancel(): Promise<void>
}

/** Upserts for one tool or reasoning step. IDs are stable across state changes. */
export type ChatTurnStep = { id: string; sessionId: string; messageId: string; label: string } & (
  | { kind: 'tool'; tool: string; input: Record<string, unknown>; result?: string; state: AgentToolStatus }
  | { kind: 'reasoning'; state: 'running' | 'completed'; result: string }
)

export type ChatInteractions = {
  /** `text` is the prompt as people see it, reported in `message_sent`. */
  permission(input: { permission: AgentPermissionRequest; directory: string; subtaskLabel?: string }): Promise<{ messageId: string; contextHash: string; text?: string }>
  addPermissionRequest(input: { contextHash: string; requestId: string }): boolean
  clearPermission(contextHash: string): void
  /** Returns the prompt messages it posted (none when deduped or failed), reported in `message_sent`. */
  question(input: { sessionId: string; directory: string; requestId: string; input: AskUserQuestionInput; silent?: boolean }): Promise<ChatPostedMessage[] | void>
  /**
   * An MCP form elicitation (form.asked): the server's message with Accept /
   * Decline / Cancel. Optional: a platform without it gets the form answered
   * cancel, so a server never runs on a form nobody could see.
   */
  form?(input: { sessionId: string; directory: string; requestId: string; request: AgentFormRequest; silent?: boolean }): Promise<void>
  /** Retire a form prompt after the backend settles it. */
  retireForm?(input: { requestId: string; action: 'accept' | 'decline' | 'cancel' }): Promise<void>
  actions(input: { sessionId: string; directory: string; buttons: ActionButtonOption[]; silent?: boolean }): Promise<void>
  upload(input: { sessionId: string; directory: string; prompt: string; maxFiles: number }): Promise<string[]>
  hasQuestion(): boolean
  hasPending(): boolean
  cancelQuestion(): Promise<void>
  dispose(): void
}

export type ChatMessage = {
  id: string
  /**
   * Every platform message the send produced, in order, when the platform
   * split the content (`id` is the first). Absent means the one message `id`.
   */
  parts?: ChatPostedMessage[]
}

/** One platform message and the text it shows. */
export type ChatPostedMessage = { id: string; text: string }

/** One message of a thread's history, as `ChatThread.readRecentMessages` reads it. */
export type ChatHistoryMessage = {
  id: string
  author: string
  /** Sent by this bot (agent output, notices) rather than a person. */
  fromBot: boolean
  text: string
}

export type ChatThread = {
  /** Optional native presentation of a backend session title. */
  syncTitle?(title: string): Promise<void | Error>
  /** Render intermediate narration, or return undefined to leave it plain. */
  formatNarration?(text: string): string | undefined
  /** Override the notice for an interrupted turn that is too old to continue. */
  readonly staleRestartNotice?: string
  /**
   * Conversations that share their container with other traffic (a channel
   * answered inline, without threads) anchor each turn's first reply to the
   * message that started it. The runtime passes that message when a turn
   * starts; the next `sendPart`/`sendMessage` replies to it once.
   */
  setReplyAnchor?(messageId: string | undefined): void
  /** Publish an opted-in shared turn after its visible replies have landed. */
  publishTurn?(turn: { triggerId: string; replyIds: string[] }): Promise<void>
  readonly platform: string
  readonly interactions: ChatInteractions
  /** Set or clear a wait without posting a transcript message. */
  setWait?(wait: ChatWait | null): Promise<Error | void>
  /** Render tool and reasoning steps instead of activity cards or text. */
  updateTurnStep?(step: ChatTurnStep): Promise<Error | void>
  /** Rich activity cards for `collapsed` verbosity; see `ChatActivityCards`. */
  readonly activityCards?: ChatActivityCards
  /** Name the activity card summary uses (`<name> is working`). Defaults to Roadie. */
  readonly agentName?: string
  readonly capabilities: {
    rename: boolean
    typing: boolean
    /** Set to false to suppress the model banner and completion footer. Defaults to true. */
    footers?: boolean
  }
  footerMentionUserId(sessionUserId?: string): Promise<string | undefined>
  /** Platform id of the thread (or of the channel, for inline conversations). */
  readonly id: string
  /** Current thread title. */
  readonly name: string
  /** Channel that contains the thread, if any. */
  readonly parentId: string | null
  /** Server or workspace that contains the thread, if any. */
  readonly spaceId: string | null
  /** When the thread was created (epoch ms), if known. */
  readonly createdAt: number | null
  /** The bot's own user id on this platform, once connected. */
  readonly botUserId: string | undefined

  /**
   * Short status line, sent as one message exactly as given and never
   * notifying anyone. Optionally anchored as a reply to an earlier message.
   */
  sendNotice(content: string, options?: { replyTo?: string }): Promise<Error | ChatMessage>
  /** Formatted content (markdown, tables). Long content is split. Silent unless `notify`. */
  sendMessage(content: string, options?: { notify?: boolean }): Promise<ChatMessage>
  /** Post files, silently. Optional: platforms without it report files as not posted. */
  sendFiles?(files: Array<{ name: string; data: Buffer }>): Promise<Error | void>
  /** One rendered session part (assistant text, tool line). Silent unless `notify`. */
  sendPart(
    content: string,
    options?: { leadWithBlankLine?: boolean; notify?: boolean },
  ): Promise<ChatMessage>
  /** Current text of a message in this thread. */
  readMessageText(messageId: string): Promise<Error | string>
  /**
   * The thread's most recent messages, oldest first. Optional: platforms that
   * cannot read a thread's tail cheaply, and inline channel conversations
   * (whose container holds other traffic), omit it.
   */
  readRecentMessages?(limit: number): Promise<Error | ChatHistoryMessage[]>
  /** Replace the text of a message the bot sent in this thread. */
  editMessageText(messageId: string, content: string): Promise<Error | void>
  /**
   * Mark (`on`) or unmark a message in this thread as waiting for the agent's
   * next step boundary. The platform chooses the marker (Discord and Slack
   * use an hourglass reaction).
   */
  setPendingMarker(messageId: string, on: boolean): Promise<Error | void>
  /** Show a typing indicator. */
  sendTyping(): Promise<Error | void>
  /**
   * Change the title. For automatic updates, the platform may apply a
   * different name (return it), decline the rename (return false), or use
   * the name as supplied (return nothing). Rejects on failure.
   */
  rename(name: string, options?: { automatic?: boolean }): Promise<string | false | void>
  /** Topic of the channel holding this thread (`channelId` when the parent is not cached). */
  channelTopic(channelId?: string): Promise<string | undefined>
}
