/**
 * sessions domain contract. Method signatures are the source of truth:
 * unary methods take the RpcRequest<P> narrow form and the impl echoes rpcId; everything
 * else references RequestPayload<'session.*'> / ResponseValue<'session.*'>.
 */

import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions/types'
import type { ApprovalRequestId } from '@deepseek-ai/dsh-user-approval/types'
import type { AttachmentIdType, ImageAttachmentLimits, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm/types'
import type { DurablePromptOrigin, PromptOrigin } from '@deepseek-ai/dsh-llm/message'
import type { CallId } from '@deepseek-ai/dsh-llm/brand'
import type { SessionEvent, SessionId, TurnEndReason } from '@deepseek-ai/dsh-session/types'
// The pure-type outlet: api/ is browser-importable, and the package root's
// cordis Context merge (via dsh-agent) must not enter client aggregates.
import type { SessionProjectionMap } from '@deepseek-ai/dsh-session-projection/types'
import type { RpcId, RpcRequest, RpcResponse } from './rpc.ts'
import type { HostBootId } from './host.ts'
import type { JobView } from './jobs.ts'
import type { QueuedInboxItem, ToolEventView } from './events.ts'
import type { WorkspaceId } from './workspace.ts'
import type { SESSION_SEARCH_TYPES } from './session-search.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /**
     * Session-list hints persisted by the projection cache. `blank: false`
     * is monotonic and may suppress a cold-log probe; `blank: true` is only a
     * checkpoint-prefix fact and must not hide a cold Session without direct
     * verification. `lastPromptAt` is the latest human-authored prompt time.
     */
    sessionListMetadata: SessionListMetadata
    /**
     * The deployment's image-intake limits: the attachments service's config
     * as this proxy enforces it at prompt admission, constant per host boot.
     * Clients pre-check count and bytes at intake and show the limits in
     * upload affordances. Key absence means no attachment service is
     * composed — clients skip the pre-check and let the host answer.
     */
    imageLimits: ImageAttachmentLimits
  }
}

/** Persisted hints used to summarize a cold Session without reading a large log. */
export interface SessionListMetadata {
  /** Whether the checkpoint prefix contains no turn/start event. */
  blank: boolean
  /** Latest source.kind=user message time in the checkpoint prefix. */
  lastPromptAt: number | null
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * The prompt's rpcId is passed through MessageSource into the `user/message` event
     * (the client uses it to reconcile the optimistically
     * echoed provisional message with the event stream). kind stays `'user'` — the model face
     * carries no transport vocabulary; rpcId and the optional Host-validated browser zone are
     * durable JSON fields passed back to the client with the event. `origin` is the resolved
     * channel the prompt declared (`llm/prompt-origin`); absent when the caller declared none.
    */
    'user-rpc': { kind: 'user'; rpcId: RpcId; clientTimeZone?: string; origin?: DurablePromptOrigin }
  }
}

/**
 * One history page entry: the raw event plus the optional host-computed render
 * intent (same semantics as the mux frame's `view` slot — a pagination-time
 * derivation, never persisted).
 */
export interface HistoryEntry {
  event: SessionEvent
  view?: ToolEventView
}

/** Effective delivery path of one admitted prompt message. */
export type SessionWorkDelivery = 'queue' | 'steer'

/** Durable lifecycle of one admitted prompt message. */
export type SessionWorkStatus =
  | { state: 'unknown' }
  | { state: 'queued'; delivery: SessionWorkDelivery }
  | { state: 'claimed'; turn: number; delivery: SessionWorkDelivery }
  | { state: 'settled'; turn: number; delivery: SessionWorkDelivery; reason: TurnEndReason }
  | { state: 'discarded'; delivery?: SessionWorkDelivery }

/** Immediate receipt carrying the exact durable inbox identity. */
export interface PromptReceipt {
  accepted: true
  messageId: MessageId
  /** Operation that can be queried after this admission response. */
  operationId: string
}

/** Backward message pages for display, or forward event pages for synchronization. */
export type SessionHistoryRequest =
  | {
    sessionId: SessionId
    projectionMode?: 'omit'
    beforeSeq?: number
    maxMessages?: number
    afterSeq?: never
    maxEvents?: never
  }
  | {
    sessionId: SessionId
    projectionMode: 'only'
    beforeSeq?: never
    maxMessages?: never
    afterSeq?: never
    maxEvents?: never
  }
  | {
    sessionId: SessionId
    projectionMode?: never
    afterSeq: number
    maxEvents: number
    beforeSeq?: never
    maxMessages?: never
  }

/** One answerable process-local interaction, preserving the rpcId required by `respond`. */
export type SessionPendingInteraction = RpcRequest<
  | { type: 'question/requested'; sessionId: SessionId; questions: AskUserQuestionItem[] }
  | {
    type: 'approval/requested'
    sessionId: SessionId
    approvalId: ApprovalRequestId
    toolName: string
    callId?: CallId
    reason?: string
  }
>

/** One boot-fenced point-in-time view of a Session's durable cursor and live control state. */
export interface SessionStatusSnapshot {
  sessionId: SessionId
  bootId: HostBootId
  /** Whether the Session is currently present in the live Session registry. */
  attached: boolean
  /** Current Agent activity; false when no exact Agent owns the attached Session. */
  running: boolean
  /** Whether an explicit `session.close` currently owns admission for this identity. */
  closing: boolean
  /** Last durable event seq in the sampled Session prefix, or -1 for an empty log. */
  lastSeq: number
  /** Complete process-local inbox projection; empty for a cold Session. */
  queue: QueuedInboxItem[]
  /** Complete visible background-job set; empty for a cold Session or absent jobs service. */
  jobs: JobView[]
  /** Complete answerable question/approval set for this Session in this Host boot. */
  interactions: SessionPendingInteraction[]
}

/**
 * The projection baseline riding the history tail page: one synchronous cut
 * over every registered projection unit, read from the registry's watermark
 * cache. `asOfSeq` is the seq of the last committed event every value
 * reflects — the window tail event seq (`-1` for an empty log, mirroring
 * `session/subscribed.lastSeq`), directly comparable with
 * `session/projection` frame seqs under the client's higher-seq-wins rule. A
 * key absent from `values` means the capability is absent (its domain plugin
 * is unmounted).
 */
export interface SessionProjectionsBlock {
  /** Seq of the last event the values reflect; -1 for an empty log. */
  asOfSeq: number
  /** Whole current value per registered projection key. */
  values: Partial<SessionProjectionMap>
}

/** Browser-submitted prompt content; the host promotes image bytes to durable references. */
export type PromptContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: ImageMediaType; data: string; name?: string }
  /**
   * A prior image staging receipt (`POST /api/attachment/upload-image`); the
   * host verifies the referenced object instead of re-admitting encoded bytes.
   */
  | { type: 'image'; ref: ImageAttachmentRef }
  /** A prior upload receipt (POST /api/attachment/upload) admitted as prompt content. */
  | { type: 'file'; attachmentId: string; bytes: number; name?: string; mediaType?: string }

/** Complete model selection for one session. */
export interface ModelSelection {
  /** Registered provider route. */
  provider: string
  /** Provider-owned model id. */
  model: string
  /** Adapter-owned reasoning effort; absence preserves adapter/provider default behavior. */
  reasoningEffort?: string
}

/** Logical concrete-model or named-route target on the API wire. */
export type ModelTarget =
  | { kind: 'model'; selection: ModelSelection }
  | { kind: 'route'; route: string }

/** Public descriptor of the Session's durable Model Profile. */
export interface ModelProfileDescriptor {
  id: string
  name: string
  description?: string
  unrestricted: boolean
  defaultTarget?: ModelTarget
}

/** Public descriptor of one Profile-visible Model Route. */
export interface ModelRouteDescriptor {
  id: string
  name?: string
  targets: readonly ModelSelection[]
  configured: boolean
}

/** One adapter-owned reasoning effort displayed for an exact model route. */
export interface ModelReasoningEffort {
  /** Opaque value submitted back to the owning adapter. */
  id: string
  /** Adapter-supplied display name. */
  name: string
  /** Optional adapter-supplied description. */
  description?: string
}

/** Selectable reasoning metadata for one exact model route. */
export interface ModelReasoning {
  /** Efforts in adapter-preferred display order. */
  efforts: ModelReasoningEffort[]
  /** Adapter-configured default; absence preserves the provider default. */
  defaultEffort?: string
}

/** One model displayed inside its provider group. */
export interface ModelCatalogModel {
  /** Provider-owned model id. */
  id: string
  /** Provider-supplied display name. */
  name: string
  /** Optional provider-supplied description. */
  description?: string
  /** Exact-route reasoning metadata when the adapter exposes it. */
  reasoning?: ModelReasoning
}

/** One provider and the models it advertised successfully. */
export interface ModelProviderGroup {
  /** Provider route id used for requests. */
  id: string
  /** Provider display name. */
  name: string
  /** Models in provider-preferred order. */
  models: ModelCatalogModel[]
}

/** A provider whose asynchronous catalog lookup failed. */
export interface ModelCatalogFailure {
  /** Provider route id. */
  id: string
  /** Provider display name. */
  name: string
  /** Lookup failure diagnostic. */
  message: string
}

/** Detached model-directory snapshot for one session. */
export interface SessionModels {
  /** Model selection for the session's next assembled step. */
  current: ModelSelection
  /** Durable Model Profile governing this session. */
  profile?: ModelProfileDescriptor
  /** Profiles available for an explicit Session switch. */
  profiles?: ModelProfileDescriptor[]
  /** Logical target selected for subsequent requests, when one is recorded. */
  target?: ModelTarget
  /** Routes visible under the current Profile. */
  routes?: ModelRouteDescriptor[]
  /**
   * Whether an adapter currently serves `current.provider`, and therefore
   * whether this session can start a turn at all. Deliberately NOT derivable
   * from `groups`: catalog membership is advisory, so a route serving a model
   * it stopped advertising is absent from the groups yet perfectly usable,
   * while a route whose adapter is gone can serve nothing. A surface that
   * blocks input must read this rather than the groups.
   */
  routable: boolean
  /** Successfully loaded provider groups. */
  groups: ModelProviderGroup[]
  /** Provider-local failures; successful groups remain usable. */
  failures: ModelCatalogFailure[]
}

/** A client-requested mutation of one still-pending queue item. */
export type QueueAction =
  | { kind: 'edit'; content: ContentBlock[] }
  | { kind: 'remove' }
  | { kind: 'steer' }

/** One Session list entry. */
export interface SessionSummary {
  sessionId: SessionId
  /**
   * The later of creation and the latest human-authored prompt. Attached
   * Sessions fold their live log; cold Sessions use a projection-cache hint or
   * an exact small-artifact read, falling back to creation time.
   */
  updatedAt: number
  /** Status of the attached agent; always false for cold (unattached) sessions. */
  running: boolean
  /**
   * Derived conversation-not-started bit: true while no turn has run.
   * Standalone plugin events — command lifecycle
   * records, plan/mode, titles, goals — do not open a turn and therefore do
   * not clear it. Clients hide blank Sessions from lists and reuse them for
   * New Session on the same workspace. A cold Session is true only when a
   * small-artifact read verifies that no `turn/start` exists; unavailable
   * or oversized artifacts conservatively report false.
   */
  blank: boolean
  /** fork/spawn lineage (session.header.parentSession passthrough); absent for root sessions. */
  parentSessionId?: SessionId
  /** Coarse durable origin used by navigation surfaces; never proves resumability. */
  origin?: 'subagent' | 'peer'
  /** Session working directory (header.cwd passthrough); absent when unrecorded. */
  cwd?: string
  /**
   * Agent profile this session's agent was composed from (header passthrough);
   * absent when the deployment composes no profiles.
   */
  agentProfile?: string
  /**
   * Projection baseline for this row, with zero log loads: attached sessions
   * read the registry's live watermark cut; cold sessions read the persisted
   * projection cache's stored rows — as stale as that session's last durable
   * checkpoint (`asOfSeq` says exactly how stale), never wrong, and directly
   * seedable into the client's per-session value store under its
   * higher-seq-wins rule (a list baseline can never overwrite a newer push
   * frame). Absent when no value is available (no registry, no cache row for
   * a cold session, or a fail-soft cache read miss); a listing client treats
   * absence as "no title yet", exactly like a blank session.
   */
  projections?: SessionProjectionsBlock
}

/** One session-content search result; display metadata stays owned by `session.list`. */
export interface SessionSearchItem {
  sessionId: SessionId
  /** Position and epoch milliseconds of the best matching event. */
  seq: number
  time: number
  type: typeof SESSION_SEARCH_TYPES.all[number]
  surface: 'current' | 'log-only'
  /** Plain-text excerpt around the strongest matching event. */
  snippet: string
}

/** Session-domain unary methods (the map keys session.* of RpcMethodMap). */
export interface SessionsApi {
  /** Lists persisted sessions (updatedAt descending). v1 returns everything; cursor is a reserved seat, unimplemented. */
  list(request: RpcRequest<{ cursor?: string }>): Promise<RpcResponse<{ items: SessionSummary[] }>>

  /**
   * Searches current messages (default), logged calls, current results or their union.
   * `archive: 'active'` excludes archived and blank rows from the list-visible set.
   * Each response carries at most 20 sessions. A page with `hasMore` also carries
   * `nextCursor`; sending it back with an otherwise identical request returns the
   * next batch of the same ranked stream. The cursor is opaque Host state bound
   * to the request and the index generation that minted it.
   */
  search(
    request: RpcRequest<{
      query: string
      scope?: keyof typeof SESSION_SEARCH_TYPES
      archive?: 'active'
      cursor?: string
    }>,
    signal: AbortSignal,
  ): Promise<RpcResponse<{ items: SessionSearchItem[]; hasMore: boolean; nextCursor?: string }>>

  /**
   * Creates a real session and its idle agent. At most one of `workspaceId` /
   * `cwd` is accepted; an omitted project uses the OS user home directory. A caller may
   * preallocate `sessionId`: retries with the same id and cwd return the same
   * session, while a different cwd fails with `session-conflict`. Workspace
   * creation attaches the session after publication; an attach failure
   * returns `workspace-attach-failed` with the published session id.
   *
   * `agentProfile` names the server-defined profile the new session's agent is built
   * from; omitted, the effective default applies — the user's stored choice
   * where one exists, else the deployment's own. The resolved id is stored on
   * the session header, so a later resume rebuilds the same agent. An unknown
   * id fails with `agent-preset-not-found`, and a preset whose composition
   * cannot be mounted fails with `agent-preset-invalid`.
   */
  create(request: RpcRequest<{
    workspaceId?: WorkspaceId
    cwd?: string
    sessionId?: SessionId
    agentProfile?: string
    modelProfile?: string
    /**
     * Registry entry the session's shell tool runs under from birth; an
     * unavailable entry fails the create with `shell-unavailable` before
     * anything is created. Absent uses the host default.
     */
    shell?: string
    /**
     * The person's picks for the choices the Profile's rows put before a
     * session starts, by choice id — `agentPreset.choices` says which a
     * Profile asks. A pick that names no declared choice, a value it does not
     * offer, or one that cannot start a session fails the create with
     * `agent-preset-invalid`, and nothing is created. Absent leaves every
     * declaring row the value it stands on. A request that adopts an existing
     * session leaves that session's records as they stand.
     */
    choices?: Readonly<Record<string, string>>
  }>):
  Promise<RpcResponse<{ sessionId: SessionId; agentProfile?: string; modelProfile?: string }>>

  /**
   * Reads a window of history events; page boundaries align to append-origin message
   * boundaries: one page = all raw events owned by a whole number of such messages (including
   * their chunk / tool events), never cut mid-message. Model-only replacement copies consume no
   * `maxMessages`, so a compaction's `compaction/summary` record stays on the page of its replacement. The tail
   * page (beforeSeq absent) additionally carries the in-flight
   * partial — chunk events already emitted for the last unfinalized message.
   * Each entry pairs the raw SessionEvent with the host-computed view (tool events whose
   * presenter produced one, evaluated against the registry at pagination time); the client
   * rebuilds the surface from the events with the shared fold.
   * The default tail page additionally carries `projections` when the
   * deployment mounts the session-projection registry. `projectionMode:
   * 'omit'` serves events without waiting for that baseline; a later
   * `projectionMode: 'only'` request returns no events and one authoritative
   * baseline. loadOlder and forward gap repair never carry projections.
   * A deployment without the registry serves histories without the block.
   * Reading history uses an attached Session or persistence inspection and
   * never resumes or publishes an Agent. The mutually exclusive forward mode
   * returns at most `maxEvents` raw events whose seq is greater than
   * `afterSeq`; it carries no projection baseline and is intended for gap
   * repair rather than display pagination. The carrier signal cancels cold
   * metadata, page, projection-cache, and inspection work.
   */
  history(request: RpcRequest<SessionHistoryRequest>, signal?: AbortSignal):
  Promise<RpcResponse<{ events: HistoryEntry[]; hasMore: boolean; projections?: SessionProjectionsBlock }>>

  /** Reads one boot-fenced durable/live control snapshot without resuming a cold Session. */
  status(request: RpcRequest<{ sessionId: SessionId }>): Promise<RpcResponse<SessionStatusSnapshot>>

  /**
   * Derives one admitted message's durable lifecycle without resuming a cold
   * session. `settled` identifies the turn boundary that consumed the work; it
   * does not attribute that turn's assistant output to this message.
   */
  workStatus(request: RpcRequest<{ sessionId: SessionId; messageId: MessageId }>):
  Promise<RpcResponse<{ messageId: MessageId; status: SessionWorkStatus }>>

  /**
   * Reads a fresh advisory model directory for an ordinary session. Provider
   * lookups run independently; subagents reject with `agent-busy`.
   */
  models(request: RpcRequest<{ sessionId: SessionId }>): Promise<RpcResponse<SessionModels>>

  /**
   * Selects the complete model selection for this session. Exact model metadata
   * validates an optional reasoning effort, while catalog membership remains
   * advisory. Session-backed subagents reject with `agent-busy`.
   */
  selectModel(request: RpcRequest<{
    sessionId: SessionId
    provider: string
    model: string
    reasoningEffort?: string
  }>):
  Promise<RpcResponse<{ selected: ModelSelection }>>

  /** Select a logical concrete model or ordered route for later requests. */
  selectModelTarget?(request: RpcRequest<{ sessionId: SessionId; target: ModelTarget }>):
  Promise<RpcResponse<{ target: ModelTarget; selected: ModelSelection }>>

  /** Switch the durable Model Profile and its default target for later requests. */
  selectModelProfile?(request: RpcRequest<{ sessionId: SessionId; profileId: string }>):
  Promise<RpcResponse<{ profile: ModelProfileDescriptor; target?: ModelTarget; selected?: ModelSelection }>>

  /**
   * Read the session's effective shell and every entry this host serves.
   * `switchable` is false on hosts without the shell router; `entries`
   * reports per-entry availability for the switch affordance, and `current`
   * names the effective entry (id, real shell label, stack, and the
   * materialized executable the model was told runs).
   */
  shell?(request: RpcRequest<{ sessionId: SessionId }>):
  Promise<RpcResponse<{
    current: { entry: string; label: string; stack: 'bash' | 'pwsh'; executablePath?: string | undefined; degraded?: string }
    switchable: boolean
    entries: readonly { id: string; label: string; stack: 'bash' | 'pwsh'; available: boolean; resolvedPath?: string; reason?: string }[]
  }>>

  /**
   * Switch the session's shell to another registry entry. Effective at the
   * next model request: the runtime-context snapshot announces the new shell
   * (with an explicit change notice) and the retired stack's tools leave
   * that request's catalog. In-flight shell calls and background terminals
   * keep their frozen promise. Legacy `bash`/`pwsh` family values fold onto
   * the builtin entries.
   */
  switchShell?(request: RpcRequest<{ sessionId: SessionId; entry: string }>):
  Promise<RpcResponse<{ current: string }>>

  /**
   * Renames a session: appends a `session/title` event with the `user`
   * source, which pins the title against automatic regeneration. The
   * normalized accepted title and the title event's seq return so the caller
   * can settle its projection cell without waiting for the push frame. A
   * title that normalizes to empty fails with `title-invalid`.
   * Session-backed subagents reject with `agent-busy`.
   */
  rename(request: RpcRequest<{ sessionId: SessionId; title: string }>):
  Promise<RpcResponse<{ title: string; seq: number }>>

  /**
   * Forks a new session from a completed-turn prefix of the source. `atSeq`
   * anchors the cut: the boundary is the first `turn/end` at or after it
   * (a message's fork button passes the message seq, so the fork includes
   * that whole turn); a boundary past the log end, or an omitted `atSeq`,
   * falls back to the source's last completed turn. An in-log anchor whose
   * turn is still open fails with `fork-unavailable` instead of clipping to
   * an earlier turn. The child inherits the source cwd, latest logged model
   * target and `parentSessionId` lineage; the seed prefix carries the source
   * title. Reading the source uses attached state or persistence inspection
   * without acquiring an Agent. Workspace attachment follows the source
   * directly, or the nearest workspace-owning ancestor when the source is a
   * subagent.
   */
  fork(request: RpcRequest<{ sessionId: SessionId; atSeq?: number }>):
  Promise<RpcResponse<{ sessionId: SessionId }>>

  /**
   * Starts a new live session that continues an imported archive. The seed
   * is the archive's mapped history without its archival marker or notice,
   * opened by a model-visible note about its origin, with unanswered tool
   * requests closed by error results. The session lands in `workspaceId`, or
   * in the workspace owning the archive (else the archive's cwd) when
   * omitted, and records no lineage, so the archive stays deletable.
   * `agentProfile` and `modelProfile` resolve as in `create`. A source that
   * is not an imported archive fails with `fork-unavailable`; an unknown
   * source with `session-not-found`. Optional: a deployment without archival
   * imports (the fixture transport) answers `internal`.
   */
  continueArchive?(request: RpcRequest<{
    sessionId: SessionId
    workspaceId?: WorkspaceId
    agentProfile?: string
    modelProfile?: string
  }>):
  Promise<RpcResponse<{ sessionId: SessionId; agentProfile?: string }>>

  /**
   * Sends text and images to an ordinary session Agent after durable host
   * admission: image parts carry encoded bytes or a staging receipt from
   * `POST /api/attachment/upload-image`, which the Host verifies against
   * storage instead of re-admitting. Browser callers attach their current IANA
   * zone; the Host validates, canonicalizes, and records it on that exact user
   * message. `origin` declares the channel the prompt entered through; the
   * `llm/prompt-origin` waterfall decides what is logged, a `bot` origin is
   * refused with `origin-not-allowed` unless a listener vouches for its
   * caller, and a malformed origin is rejected like any invalid payload.
   * Omission of both remains valid for non-browser callers. Session-backed
   * subagents reject with `agent-busy` and use `subagent.prompt`. The response
   * identifies the exact admitted inbox message; slash commands use the
   * separate command API and never enter this method.
   */
  prompt(request: RpcRequest<{
    sessionId: SessionId
    mode: 'queue' | 'steer'
    content: PromptContentPart[]
    clientTimeZone?: string
    origin?: PromptOrigin
  }>):
  Promise<RpcResponse<PromptReceipt>>

  /**
   * Reads one durable image after proving that this session's log references its id.
   * `variant: 'model'` returns the image projected the way the model route that
   * next carried it receives it (that route's request-image policy, resolved
   * from the log's call config): `projected` is true with the projected
   * metadata in `attachment`, and false — with the stored original — when the
   * route or its policy cannot be resolved or the provider cannot project. The
   * default variant is the stored original and omits `projected`.
   */
  attachment(request: RpcRequest<{
    sessionId: SessionId
    attachmentId: AttachmentIdType
    variant?: 'original' | 'model'
  }>):
  Promise<RpcResponse<{ attachment: ImageAttachmentRef; data: string; projected?: boolean }>>

  /**
   * Edits, removes, or strictly steers one pending queued occurrence on an ordinary session.
   * A `next-step` occurrence accepts mutations only while it is user-origin — injected
   * context refuses with `queue-item-not-user` — while `next-turn` keeps admitting plugin
   * follow-ups. When the address is no longer pending, `queue-item-not-found` details carry
   * the occurrence's durable `status` (`claimed`/`settled` separates a model-read batch,
   * `discarded` an already-recalled one, `unknown` a cold session the Host did not resume).
   * The response includes the post-mutation lifecycle so callers need not issue a second lookup.
   * Session-backed subagents reject with `agent-busy`.
   */
  updateQueue(request: RpcRequest<{ sessionId: SessionId; itemId: MessageId; action: QueueAction }>):
  Promise<RpcResponse<{ accepted: true; messageId: MessageId; status: SessionWorkStatus }>>

  /**
   * Stops an ordinary session's active turn, preserving pending inbox work
   * that resumes in FIFO order after cancellation settles. Session-backed
   * subagents reject with `agent-busy`.
   */
  cancel(request: RpcRequest<{ sessionId: SessionId }>): Promise<RpcResponse<{ accepted: true }>>

  /**
   * Stops admission, drains continuable descendants, cancels the ordinary
   * Agent, flushes its Session, and detaches both live objects. Durable history
   * remains available for a later resume. Session-backed subagents reject.
   */
  close(request: RpcRequest<{ sessionId: SessionId }>): Promise<RpcResponse<{ closed: true }>>

  /**
   * Permanently deletes one cold leaf Session. The operation journals recovery,
   * fences projection write-back, commits the authoritative log deletion, then
   * removes workspace/archive references and clears the journal. Shared
   * content-addressed attachments are retained for global garbage collection.
   * A live Session must be closed first, and a Session with descendants is refused.
   */
  delete(request: RpcRequest<{ sessionId: SessionId }>):
  Promise<RpcResponse<{ deleted: true; attachmentsRetained: true }>>

}
