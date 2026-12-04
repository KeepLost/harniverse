/**
 * events domain contract: signatures and frame unions for the two logical
 * streams. Four-quadrant: streams yield the narrow form `RpcRequest<Frame>` (server-request
 * view) — rpcId must be exposed to the business layer, because responses to answerable frames
 * (approval/question requested) echo it; for pure pushes it identifies that one push.
 * signal is a local stream-control parameter, independent of the request (never on the wire).
 */

import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions/types'
import type { ApprovalChoice, ApprovalOutcome, ApprovalRequestId } from '@deepseek-ai/dsh-user-approval/types'
import type { Message } from '@deepseek-ai/dsh-llm/types'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { CallId } from '@deepseek-ai/dsh-llm/brand'
import type { JsonValue, SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
import type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-tools/presentation'
import type { TerminalAttachmentId, TerminalFrame, TerminalRetentionFrame, WebTerminalId } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { BrowserAttachmentId, BrowserFrame, HostBrowserPageId } from '@deepseek-ai/dsh-api-browser-controller/types'
import type { RpcError, RpcId, RpcRequest, RpcResponse } from './rpc.ts'
import type { JobView } from './jobs.ts'
import type { WorkspaceId, WorkspaceView } from './workspace.ts'
import type { WorkspaceFileWatchFrame } from './workspace-files.ts'

// Client-side consumers take the render-intent vocabulary from the contract;
// dsh-tools remains its owner.
export type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-tools/presentation'

/**
 * Host-computed render intent accompanying a `tool/call` or `tool/result`
 * event. A pure derivation of args/result through the presenter registered at
 * emission time — never persisted (the session log carries only the event), so
 * the same event may carry a different view (or none) on a later delivery.
 * `for` names which vocabulary applies without re-inspecting the event type.
 * An absent view means the client's documented default (generic JSON card).
 */
export type ToolEventView =
  | { for: 'call'; view: ToolCallView }
  | { for: 'result'; view: ToolResultView }

/** One pending inbox occurrence in the authoritative `session/queue` snapshot. */
export interface QueuedInboxItem {
  /** Message identity used by inbox mutations. */
  id: MessageId
  /** Agent-resolved FIFO placement; queued and steering items render on different surfaces, context items stay invisible until claimed. */
  placement: 'queued' | 'steering' | 'context'
  /** Complete pending message; it is not durable until the Agent claims it. */
  message: Message
}

/** Streaming face of the contract: the two logical stream openers (mux + host). */
export interface EventsApi {
  /**
   * All-session aggregated mux stream. On open, emits a subscribed control frame for every
   * attached session, then replays each session's still-pending approval/question requested
   * frames (rpcId reused verbatim — the refresh-recovery baseline). Session titles ride the
   * generic projection pair (history-tail projections block + session/projection frames).
   * `since` maps each attached Session to the last contiguous durable seq the
   * caller applied. The stream emits that Session's later durable events up to
   * its subscription cut before live delivery. Missing entries request no
   * durable replay; transient baselines still replay on every open.
   *
   * `page` names the opening browser page (a stable token the client mints
   * once per page load): it binds the stream as that page's presence carrier,
   * so `session/notify` frames route to the page holding the session open and
   * the binding dies with the stream.
   */
  mux(request: RpcRequest<{ since?: Record<SessionId, number>; page?: string }>, signal: AbortSignal): AsyncIterable<RpcRequest<MuxFrame>>

  /**
   * Declare which sessions the sending page currently has open. Idempotent
   * whole-set replacement, ordered per session: the most recent declarer owns
   * the session's `session/notify` frames; when none of a session's declarers
   * holds a live mux stream the notifications are dropped. Pure presence
   * state — no capability is granted beyond frame routing, and delivery still
   * passes each stream's own session-visibility fence.
   */
  adopt(request: RpcRequest<{ page: string; sessionIds: SessionId[] }>): Promise<RpcResponse<{}>>

  /**
   * Host-level info stream: session create/destroy, running-status flips, and
   * agent failures with no turn position. Empty payload uses `{}`.
   */
  host(request: RpcRequest<{}>, signal: AbortSignal): AsyncIterable<RpcRequest<HostFrame>>

  /**
   * Terminal attachment stream: opening claims the exclusive input attachment
   * (the payload's attachmentId) and emits the screen recovery snapshot, then
   * output and metadata frames until the attachment detaches. Stream abort is
   * the detach; the open lifetime equals the attachment lifetime.
   */
  terminal(request: RpcRequest<TerminalStreamBinding>, signal: AbortSignal): AsyncIterable<RpcRequest<TerminalStreamFrame>>

  /**
   * Terminal window-hold stream: opening retains the terminal against idle
   * reclamation while the stream stays open (the hold acknowledgement is the
   * first frame); abort releases the hold.
   */
  hold(request: RpcRequest<TerminalHoldBinding>, signal: AbortSignal): AsyncIterable<RpcRequest<HoldStreamFrame>>

  /**
   * Host browser page stream: opening claims the exclusive control attachment
   * (the payload's attachmentId) and emits the page's current metadata with the
   * newest image the host holds, then images and metadata until the attachment
   * detaches. Stream abort is the detach and never closes the page.
   */
  browser(request: RpcRequest<BrowserStreamBinding>, signal: AbortSignal): AsyncIterable<RpcRequest<BrowserStreamFrame>>

  /**
   * Entity-stream downlink: one page-scoped carrier every per-entity stream
   * family (terminal, hold, browser, workspace file watch) multiplexes onto as
   * addressable substreams, so a page holds a constant number of long-lived
   * connections regardless of how many directories, terminals, or workspaces
   * it watches. The `page` token binds the downlink the same way it binds a
   * mux stream; subscriptions opened by `streamsOpen` arrive only on this
   * carrier, and the page's last live downlink reaps every substream it still
   * holds.
   */
  streams(request: RpcRequest<{ page: string }>, signal: AbortSignal): AsyncIterable<RpcRequest<StreamsFrame>>

  /**
   * Open one substream on the page's live entity-stream downlink. The family
   * selects the per-entity producer (identical semantics to opening that
   * family's own stream); the minted `sub` addresses its frames on the
   * downlink. Closing the substream — `streamsClose`, substream end, or the
   * downlink's death — detaches exactly like aborting the family's own stream.
   */
  streamsOpen(request: RpcRequest<EntityStreamOpenPayload & { page: string }>): Promise<RpcResponse<{ sub: string }>>

  /**
   * Close one substream by id. Idempotent: an unknown or already closed `sub`
   * still answers ok, so a client racing a reconnect cannot fail the close.
   */
  streamsClose(request: RpcRequest<{ page: string; sub: string }>): Promise<RpcResponse<{}>>
}

/** The per-entity stream families that multiplex onto the entity-stream downlink. */
export type EntityStreamFamily = 'terminal' | 'hold' | 'browser' | 'files-watch'

/** One family-tagged substream subscription payload. */
export type EntityStreamOpenPayload =
  | { family: 'terminal'; payload: TerminalStreamBinding }
  | { family: 'hold'; payload: TerminalHoldBinding }
  | { family: 'browser'; payload: BrowserStreamBinding }
  | { family: 'files-watch'; payload: { workspaceId: WorkspaceId; path?: string } }

/**
 * Entity-stream downlink frames. `sub/ready` confirms the subscription is
 * live (the downlink analogue of a family stream's open), `sub/frame` carries
 * one family frame verbatim, and `sub/end` closes that substream — without
 * `error` for a natural end, with `error` when the channel-level delivery
 * failed. Family failures keep riding the family's own `stream/error` frame
 * inside `sub/frame`, so per-family semantics are unchanged.
 */
export type StreamsFrame =
  | { type: 'sub/ready'; sub: string }
  | { type: 'sub/frame'; sub: string; frame: TerminalStreamFrame | HoldStreamFrame | BrowserStreamFrame | WorkspaceFileWatchFrame }
  | { type: 'sub/end'; sub: string; error?: RpcError }

/** Attachment identity for a terminal stream open. */
export interface TerminalStreamBinding {
  sessionId: SessionId
  id: WebTerminalId
  attachmentId: TerminalAttachmentId
}

/** Window-hold identity for a hold stream open. */
export interface TerminalHoldBinding {
  sessionId: SessionId
  id: WebTerminalId
}

/** Attachment identity for a host browser page stream open. */
export interface BrowserStreamBinding {
  sessionId: SessionId
  id: HostBrowserPageId
  attachmentId: BrowserAttachmentId
}

/**
 * Mux stream frames: raw session-event passthrough + control frames +
 * approval/question frames (requested = answerable server-request, the rest are pure pushes).
 */
export type MuxFrame =
  | { type: 'session/event'; sessionId: SessionId; event: SessionEvent; view?: ToolEventView }
  | { type: 'session/subscribed'; sessionId: SessionId; lastSeq: number }
  | {
    type: 'approval/requested'
    sessionId: SessionId
    approvalId: ApprovalRequestId
    toolName: string
    callId?: CallId
    reason?: string
    /** The requester's own answer options, offered to the person as they came. */
    choices?: readonly ApprovalChoice[]
  }
  | { type: 'approval/resolved'; sessionId: SessionId; approvalId: ApprovalRequestId; outcome: ApprovalOutcome }
  | { type: 'question/requested'; sessionId: SessionId; questions: AskUserQuestionItem[] }
  | { type: 'question/resolved'; sessionId: SessionId; questionRpcId: RpcId; outcome: 'answered' | 'cancelled' }
  /**
   * Complete transient inbox state after every enqueue, mutation, claim, or
   * discard. Pending work lives in durable `agent/inbox/spliced` events (the
   * log's record of what was admitted and how it left the inbox) while this
   * whole snapshot is the live convergence signal: it makes edit, recall,
   * claim, cancel, and reconnect land on one authoritative value without
   * replaying the splice history. `session/queue` covers both resolved
   * placements: queued items render in QueueDock, while pending steering
   * renders at the conversation tail.
   */
  | { type: 'session/queue'; sessionId: SessionId; items: QueuedInboxItem[] }
  /**
   * Complete set of background jobs this session can see, after every registry
   * commit that changes it: registration, the stopping transition, settlement,
   * and owner-disposal removal. The registry is process-local and holds no
   * durable event, so — exactly like `session/queue` — the whole snapshot is
   * what makes a start, a kill, a reconnect, and a second tab converge on one
   * authoritative value.
   *
   * Sent as a subscription baseline only for a session that currently has
   * tasks; an absent key means an empty set. A change that empties the set
   * still sends `[]`, since that transition is the only one absence cannot
   * express.
   */
  | { type: 'session/jobs'; sessionId: SessionId; jobs: JobView[] }
  /**
   * One notification occurrence the host detected for this session (turn
   * completion/failure, a requested approval or question, a background job's
   * terminal edge, the goal projection entering `blocked`, or a live
   * agent-error). Delivered only on the mux streams of the page that most
   * recently adopted the session — every other page stays silent, and a
   * session with no adopting page is not delivered at all. `sourceKey`
   * deduplicates the occurrence across reconnects; `questions` rides only the
   * `question` kind so the receiving page can classify plan-review locally.
   */
  | { type: 'session/notify'; sessionId: SessionId; kind: 'approval' | 'question' | 'completion' | 'failure' | 'goal-blocked'; sourceKey: string; questions?: AskUserQuestionItem[] }
  /**
   * One projection unit's finished value changed (session-projection RFC).
   * Live push state, never logged — replay recomputes on the host (the
   * tool-view posture). `value` is the unit's schema-validated view output;
   * `seq` is the unit's watermark at emission. Clients keep one generic
   * per-session value store under higher-seq-wins, seeded by the history
   * tail page's projections block.
   */
  | { type: 'session/projection'; sessionId: SessionId; key: string; value: unknown; seq: number }
  /** Live auxiliary compaction output; not replayed or persisted as session history. */
  | {
    type: 'compaction/progress'
    sessionId: SessionId
    compactionId: string
    phase: 'reasoning' | 'summary'
    text: string
  }
  | { type: 'stream/error'; error: RpcError }

/**
 * Host stream frames. session-added carries the lineage anchor, product
 * origin, project cwd, and blank bit (the list-summary fields a client cannot
 * wait for a refresh to learn); the frame fires at session/created, so blank is
 * constantly true — clients flip it on the session's first
 * `host/session-status(running:true)` (a blank session never runs), and a
 * reconnecting client takes `session.list`'s summary.blank as authoritative.
 * agent-error is the only outlet for live failures with no turn position;
 * workspace-changed pushes the full new snapshot after every durable
 * workspace mutation (create/attach/order change — the client upserts, while
 * `workspace.list` provides the reconnect baseline); workspace-removed is the
 * committed registration-deletion increment and never implies directory or
 * session-log deletion; workspace-order-changed pushes the complete durable
 * registry order after a reorder; archived-sessions-changed pushes the full registry
 * archive set after every durable change, and pinned-sessions-changed the full
 * registry pin set (same full-snapshot posture as workspace-changed —
 * `workspace.list` re-baselines both on reconnect).
 */
export type HostFrame =
  | {
    type: 'host/session-added'
    sessionId: SessionId
    blank: boolean
    parentSessionId?: SessionId
    origin?: 'subagent' | 'peer'
    cwd?: string
    agentProfile?: string
  }
  | { type: 'host/session-removed'; sessionId: SessionId }
  | { type: 'host/session-status'; sessionId: SessionId; running: boolean }
  | { type: 'host/agent-error'; sessionId: SessionId; message: string }
  | { type: 'host/workspace-changed'; workspace: WorkspaceView }
  | { type: 'host/workspace-removed'; workspaceId: WorkspaceView['workspaceId'] }
  | { type: 'host/workspace-order-changed'; workspaceIds: WorkspaceView['workspaceId'][] }
  | { type: 'host/archived-sessions-changed'; archivedSessionIds: SessionId[] }
  | { type: 'host/pinned-sessions-changed'; pinnedSessionIds: SessionId[] }
  /**
   * One allowlisted host cordis event forwarded verbatim. The allowlist is
   * owned by `@deepseek-ai/dsh-api-remotes` (`API_REMOTE_FORWARDED_EVENTS`),
   * which is also the only control point over what a consumer can receive.
   * `event` is the host's own event name and `args` its argument list: this
   * path applies no projection, no redaction, and no renaming, so the payload
   * contract is the owner package's cordis `Events` declaration rather than
   * anything stated here. Delivery lands on `ctx.remote.$on`, not on a
   * per-event frame variant.
   */
  | { type: 'host/remote-event'; event: string; args: JsonValue[] }
  | { type: 'stream/error'; error: RpcError }

/**
 * Terminal stream frames: the controller's follower frames verbatim, plus the
 * shared stream/error closer.
 */
export type TerminalStreamFrame = TerminalFrame | { type: 'stream/error'; error: RpcError }

/** Hold stream frames: the retention acknowledgement, plus the shared stream/error closer. */
export type HoldStreamFrame = TerminalRetentionFrame | { type: 'stream/error'; error: RpcError }

/**
 * Browser stream frames: the controller's follower frames verbatim, plus the
 * shared stream/error closer.
 */
export type BrowserStreamFrame = BrowserFrame | { type: 'stream/error'; error: RpcError }
