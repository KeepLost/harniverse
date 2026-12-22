/**
 * usage domain contract (the map keys usage.* of RpcMethodMap): the usage
 * ledger's two reads, stated in this browser-safe layer's own vocabulary. The
 * ledger states what each session consumed, when, and through which provider
 * or vendor; what it costs is the caller's business. The host's session-query
 * service answers in the same shapes.
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RpcRequest, RpcResponse } from './rpc.ts'

/** Which metered service a ledger row is about: a model request, or the external requests one tool call made. */
export type UsageFamily = 'llm' | 'vendor'

/** Which kind of model request an `llm` row is: a conversation step, a compaction summary, or a title request. */
export type UsageLlmKind = 'step' | 'compaction' | 'title'

/** The disjoint token buckets of one model request or group; a bucket the provider did not report counts 0. */
export interface UsageTokens {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

/** One model request a session log records. `seq` names the event that settled it, so `(sessionId, seq)` identifies the row. */
export interface UsageLlmRow extends UsageTokens {
  family: 'llm'
  sessionId: SessionId
  seq: number
  /** Wall-clock time (epoch ms) of the settling event. */
  time: number
  /** Turn the request ran in; `null` for a compaction summary or a title request. */
  turn: number | null
  /** Step the request ran in; `null` for a compaction summary or a title request. */
  step: number | null
  kind: UsageLlmKind
  /** Provider route that served the request; empty when the log recorded none. */
  provider: string
  /** Model that served the request; empty when the log recorded none. */
  model: string
}

/** One tool call's report of the external service requests it consumed. */
export interface UsageVendorRow {
  family: 'vendor'
  sessionId: SessionId
  /** Seq of the event that reported the requests. */
  seq: number
  time: number
  /** Turn and step the call ran in; `null` for a `run_code` sub-call. */
  turn: number | null
  step: number | null
  /** Tool name; empty when its call event is not part of the indexed log. */
  tool: string
  /** Id of the external service that served the requests. */
  vendor: string
  /** How many requests that service served. */
  requests: number
  /** Whether the call succeeded. */
  ok: boolean
}

/** One metered request. */
export type UsageRow = UsageLlmRow | UsageVendorRow

/** A session whose ledger rows were removed with it. */
export interface UsageDeletion {
  sessionId: SessionId
  /** When the session's rows were removed (epoch ms). */
  deletedAt: number
}

/** usage.read request payload. Unknown fields are refused. */
export interface UsageReadRequest {
  /** Continuation an earlier page returned; absent starts at the first row. */
  after?: string
  /** Rows per page; 1 to 5000, default 1000. */
  limit?: number
  /** Read one family only; absent reads both. */
  family?: UsageFamily
  /** Read these sessions only; at most 500. */
  sessionIds?: SessionId[]
}

/** usage.read response value. */
export interface UsageReadValue {
  /** Rows after the cursor, in ledger order whatever their event time. */
  rows: readonly UsageRow[]
  /** Sessions removed since the cursor. */
  deletions: readonly UsageDeletion[]
  /** Sessions whose in-flight model request has not settled; their rows land on a later read. */
  pendingSessions: number
  /** Continuation; absent when the ledger holds no further row. */
  nextCursor?: string
  /** The cursor named a ledger that was rebuilt, so this page started at the first row. */
  restarted?: true
}

/** Time bucket of a summary group; buckets are UTC. */
export type UsageBucket = 'hour' | 'day'

/**
 * A summary group key: `bucket`, `session`, `provider`, `model`, and `kind` for `llm`; `bucket`, `session`,
 * `tool`, `vendor`, and `ok` for `vendor`.
 */
export type UsageDimension = 'bucket' | 'session' | 'provider' | 'model' | 'kind' | 'tool' | 'vendor' | 'ok'

/** usage.summary request payload. Unknown fields are refused. */
export interface UsageSummaryRequest {
  family: UsageFamily
  /** Inclusive lower bound of the settling event's time (epoch ms). */
  from?: number
  /** Exclusive upper bound of the settling event's time (epoch ms). */
  to?: number
  /** Bucket width; required to group by `bucket`. */
  bucket?: UsageBucket
  /** Group keys, in row order; absent returns totals only. */
  by?: UsageDimension[]
  /** Summarize these sessions only; at most 500. */
  sessionIds?: SessionId[]
}

/** Request and time totals of one `llm` group. */
export interface UsageLlmTotals extends UsageTokens {
  requests: number
  /** Time of the group's earliest and latest row; `null` for an empty group. */
  firstTime: number | null
  lastTime: number | null
}

/** Request and time totals of one `vendor` group. */
export interface UsageVendorTotals {
  requests: number
  firstTime: number | null
  lastTime: number | null
}

/** One `llm` group: the requested keys, then its totals. */
export interface UsageLlmGroup extends UsageLlmTotals {
  bucket?: string
  sessionId?: SessionId
  provider?: string
  model?: string
  kind?: UsageLlmKind
}

/** One `vendor` group: the requested keys, then its totals. */
export interface UsageVendorGroup extends UsageVendorTotals {
  bucket?: string
  sessionId?: SessionId
  tool?: string
  vendor?: string
  ok?: boolean
}

/** usage.summary response value. */
export type UsageSummaryValue =
  | { family: 'llm'; rows: readonly UsageLlmGroup[]; totals: UsageLlmTotals; pendingSessions: number }
  | { family: 'vendor'; rows: readonly UsageVendorGroup[]; totals: UsageVendorTotals; pendingSessions: number }

/** Usage-ledger unary methods. */
export interface UsageApi {
  /**
   * Reads ledger rows after a cursor. Rows are immutable and keyed by
   * `(sessionId, seq)`; a cursor of a ledger that was rebuilt restarts at the
   * first row with `restarted: true`, so a reader that keys its records
   * re-reads idempotently.
   * @param request - cursor, page size, and optional family or session scope.
   * @param signal - optional cancellation.
   * @returns the page, or `usage-unavailable` when no ledger serves this deployment.
   */
  read(request: RpcRequest<UsageReadRequest>, signal?: AbortSignal): Promise<RpcResponse<UsageReadValue>>
  /**
   * Summarizes one family of the ledger over a time window. A request whose
   * groups exceed the ledger's bound is refused with `usage-request-rejected`
   * rather than truncated.
   * @param request - family, time bounds, bucket width, and group keys.
   * @param signal - optional cancellation.
   * @returns the groups and window totals, or `usage-unavailable` when no ledger serves this deployment.
   */
  summarize(request: RpcRequest<UsageSummaryRequest>, signal?: AbortSignal): Promise<RpcResponse<UsageSummaryValue>>
}
