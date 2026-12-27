/**
 * usage domain contract (the map keys usage.* of RpcMethodMap): the usage
 * ledger's two reads, stated in this browser-safe layer's own vocabulary. The
 * ledger states what each session consumed, when, and through which provider
 * or vendor, how each model request ended, and what its provider wire cost
 * in time; what it costs in money is the caller's business. The host's
 * session-query service answers in the same shapes.
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RpcRequest, RpcResponse } from './rpc.ts'

/**
 * Which metered service a ledger row is about: a model request, one
 * provider-wire attempt of a model request, the external requests one tool
 * call made, one turn boundary, or one tool call.
 */
export type UsageFamily = 'llm' | 'attempt' | 'vendor' | 'turn' | 'tool'

/** Which kind of model request an `llm` row is: a conversation step, a compaction summary, or a title request. */
export type UsageLlmKind = 'step' | 'compaction' | 'title'

/** Normalized outcome of one provider-wire attempt, before any retry. */
export type UsageAttemptOutcome = 'success' | 'http-error' | 'stream-error' | 'transport-error' | 'aborted'

/** The disjoint token buckets of one model request or group; a bucket the provider did not report counts 0. */
export interface UsageTokens {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

/** The session lineage every ledger row carries, from the session header. */
export interface UsageLineage {
  /** Parent session of a delegated session; `null` for an ordinary one. */
  parentSessionId: SessionId | null
  /** Durable origin classification of the session; `null` for an ordinary one. */
  origin: 'subagent' | 'peer' | null
  /** Delegation depth of the session; `null` when it is not delegated. */
  delegationDepth: number | null
  /** Agent profile the session ran under; `null` when none was named. */
  agentProfile: string | null
}

/** The request parameters one `request/header` named, as an `llm` row carries them. */
export interface UsageRequestParams {
  /** Max output tokens the request named; `null` when the log records none. */
  maxTokens: number | null
  /** Sampling temperature the request named; `null` when the log records none. */
  temperature: number | null
  /** Stop sequences the request named; `null` when the log records none. */
  stopSequences: readonly string[] | null
  /** Reasoning effort the request named; `null` when the log records none. */
  reasoningEffort: string | null
}

/**
 * One model request a session log records, whether or not it succeeded.
 * `seq` names the event that settled it, so `(sessionId, seq)` identifies the
 * row. The row's attempt is the one that streamed the settled reply, or the
 * last one a request that settled without a reply took.
 */
export interface UsageLlmRow extends UsageTokens, UsageLineage {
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
  /**
   * Why the request ended: the `kind` of its finish chunk (`stop`,
   * `tool-calls`, `max-tokens`, `aborted`, or `error`), the outcome its last
   * wire attempt proves when no finish chunk landed, or `''` when the log
   * records neither. `aborted` is a cancellation on the Harness side.
   */
  finish: string
  /** Provider-wire attempts the step took up to the settling event; 0 when the adapter reported none. */
  attempts: number
  /** Retries and fallbacks the step recorded up to the settling event. */
  retries: number
  /** Dispatch of the row's attempt → its first non-empty delta; `null` when the log cannot place both. */
  ttftMs: number | null
  /** First non-empty delta → last non-empty delta of the row's attempt; `null` when it streamed none or did not succeed on the wire. */
  decodeMs: number | null
  /** Dispatch → end of the row's attempt on the wire; `null` when it did not succeed or the adapter reported none. */
  durationMs: number | null
  /** Failure code of the row's attempt when it failed; `''` when it did not. */
  code: string
  /** HTTP status of that failure; `null` when it carried none. */
  status: number | null
  /** Origin of the endpoint the row's attempt hit; `''` when the adapter reported no wire attempt. */
  endpoint: string
  /** Request parameters the step's `request/header` named; `null` fields when the log records none. */
  params: UsageRequestParams | null
}

/** One provider-wire attempt of a step's model request, as its adapter reported it. */
export interface UsageAttemptRow extends UsageLineage {
  family: 'attempt'
  sessionId: SessionId
  /** Seq of the `llm/wire-attempt` event that reported it. */
  seq: number
  /** Wall-clock time (epoch ms) of the report. */
  time: number
  /** Turn and step containing the logical model request. */
  turn: number
  step: number
  /** Provider route the request named. */
  provider: string
  /** Model the request named. */
  model: string
  /** Adapter protocol the attempt spoke, such as `openai-completions`. */
  api: string
  /** Origin of the endpoint the attempt hit; `''` when its URL names no origin. */
  endpoint: string
  /** One-based attempt number inside the adapter dispatch. */
  attempt: number
  /** Normalized outcome of the attempt. */
  outcome: UsageAttemptOutcome
  /** HTTP status of the response; `null` when none arrived. */
  status: number | null
  /** Failure code; `''` when the attempt succeeded. */
  code: string
  /** Dispatch → the attempt's terminal observation on the wire. */
  durationMs: number
  /** Serialized size of the request body in bytes. */
  requestBytes: number
  /** Delay the provider asked for before a retry; `null` when it named none. */
  retryAfterMs: number | null
}

/** One tool call's report of the external service requests it consumed. */
export interface UsageVendorRow extends UsageLineage {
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
  /** Dispatch of the call → its result; `null` for a `run_code` sub-call or a call the log did not record. */
  durationMs: number | null
  /** Id the model's call and its result share; `null` for a `run_code` sub-call. */
  callId: string | null
}

/** One turn boundary a session log records. */
export interface UsageTurnRow extends UsageLineage {
  family: 'turn'
  sessionId: SessionId
  /** Seq of the `turn/start` or `turn/end` event that settled the row. */
  seq: number
  /** Wall-clock time (epoch ms) of that event. */
  time: number
  turn: number
  /** A turn boundary names no step. */
  step: null
  /** Whether the row opens or closes the turn. */
  kind: 'start' | 'end'
  /** Kind of the end reason that closed the turn; `''` for a start row. */
  finish: string
  /** Turn start → turn end; `null` for a start row, and for an end row whose start the indexed log does not hold. */
  durationMs: number | null
}

/** One tool call a session log records, whatever tool it named and whether or not it reported usage. */
export interface UsageToolRow extends UsageLineage {
  family: 'tool'
  sessionId: SessionId
  /** Seq of the `tool/result` event that settled the call. */
  seq: number
  /** Wall-clock time (epoch ms) of the result. */
  time: number
  /** Turn and step the result settled in. */
  turn: number
  step: number
  /** Tool name; empty when its call event is not part of the indexed log. */
  tool: string
  /** Id the model's call and its result share. */
  callId: string
  /** Whether the call succeeded. */
  ok: boolean
  /** Call → result; `null` when the log does not hold the call event. */
  durationMs: number | null
}

/** One metered request, attempt, turn boundary, or tool call. */
export type UsageRow = UsageLlmRow | UsageAttemptRow | UsageVendorRow | UsageTurnRow | UsageToolRow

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
  /** Read one family only; absent reads all three. */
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
export type UsageBucket = 'minute' | 'hour' | 'day'

/**
 * A summary group key: `bucket`, `session`, `provider`, `model`, `endpoint`,
 * `kind`, and `finish` for `llm`; `bucket`, `session`, `provider`, `model`,
 * `endpoint`, `api`, `outcome`, `status`, and `code` for `attempt`; `bucket`,
 * `session`, `tool`, `vendor`, and `ok` for `vendor`; `bucket`, `session`,
 * `kind`, and `finish` for `turn`; `bucket`, `session`, `tool`, and `ok` for
 * `tool`.
 */
export type UsageDimension =
  | 'bucket'
  | 'session'
  | 'provider'
  | 'model'
  | 'endpoint'
  | 'kind'
  | 'finish'
  | 'api'
  | 'outcome'
  | 'status'
  | 'code'
  | 'tool'
  | 'vendor'
  | 'ok'

/**
 * A distribution a summary computes per group. `tokensPerSecond` is a
 * request's reported output tokens over its decode span.
 */
export type UsageStat = 'ttftMs' | 'decodeMs' | 'durationMs' | 'tokensPerSecond' | 'inputTokens' | 'outputTokens'

/** Nearest-rank distribution of one measure over the rows of a group; a row without the measure is no sample. */
export interface UsageStatSummary {
  /** Samples the measure counted. */
  count: number
  min: number | null
  p50: number | null
  p95: number | null
  p99: number | null
  max: number | null
  mean: number | null
}

/** The stats a request named, each under its own name. */
export type UsageStats = Readonly<Partial<Record<UsageStat, UsageStatSummary>>>

/** usage.summary grouped request payload. Unknown fields are refused. */
export interface UsageGroupedSummaryRequest {
  family: UsageFamily
  /** Inclusive lower bound of the settling event's time (epoch ms). */
  from?: number
  /** Exclusive upper bound of the settling event's time (epoch ms). */
  to?: number
  /** Bucket width; required to group by `bucket`. */
  bucket?: UsageBucket
  /** Group keys, in row order; absent returns totals only. */
  by?: UsageDimension[]
  /** Distributions to compute per group and over the window; absent computes none. Only `llm` rows carry every stat. */
  stats?: UsageStat[]
  /** Summarize these sessions only; at most 500. */
  sessionIds?: SessionId[]
}

/** usage.summary cumulative request payload: the whole-ledger snapshot since the host process started. Unknown fields are refused. */
export interface UsageCumulativeSummaryRequest {
  cumulative: true
}

/** usage.summary request payload. */
export type UsageSummaryRequest = UsageGroupedSummaryRequest | UsageCumulativeSummaryRequest

/** Request and time totals of one `llm` group. */
export interface UsageLlmTotals extends UsageTokens {
  requests: number
  /** Time of the group's earliest and latest row; `null` for an empty group. */
  firstTime: number | null
  lastTime: number | null
}

/** Request and time totals of one `attempt` or `vendor` group. */
export interface UsageRequestTotals {
  requests: number
  /** Time of the group's earliest and latest row; `null` for an empty group. */
  firstTime: number | null
  lastTime: number | null
}

/** One `llm` group: the requested keys, then its totals and stats. */
export interface UsageLlmGroup extends UsageLlmTotals {
  bucket?: string
  sessionId?: SessionId
  provider?: string
  model?: string
  endpoint?: string
  kind?: UsageLlmKind
  finish?: string
  stats?: UsageStats
}

/** One `attempt` group: the requested keys, then its totals and stats. */
export interface UsageAttemptGroup extends UsageRequestTotals {
  bucket?: string
  sessionId?: SessionId
  provider?: string
  model?: string
  endpoint?: string
  api?: string
  outcome?: UsageAttemptOutcome
  status?: number | null
  code?: string
  stats?: UsageStats
}

/** One `vendor` group: the requested keys, then its totals and stats. */
export interface UsageVendorGroup extends UsageRequestTotals {
  bucket?: string
  sessionId?: SessionId
  tool?: string
  vendor?: string
  ok?: boolean
  stats?: UsageStats
}

/** One `turn` group: the requested keys, then its totals and stats. */
export interface UsageTurnGroup extends UsageRequestTotals {
  bucket?: string
  sessionId?: SessionId
  kind?: 'start' | 'end'
  finish?: string
  stats?: UsageStats
}

/** One `tool` group: the requested keys, then its totals and stats. */
export interface UsageToolGroup extends UsageRequestTotals {
  bucket?: string
  sessionId?: SessionId
  tool?: string
  ok?: boolean
  stats?: UsageStats
}

/** usage.summary response value. */
export type UsageSummaryValue =
  | { family: 'llm'; rows: readonly UsageLlmGroup[]; totals: UsageLlmTotals & { stats?: UsageStats }; pendingSessions: number }
  | { family: 'attempt'; rows: readonly UsageAttemptGroup[]; totals: UsageRequestTotals & { stats?: UsageStats }; pendingSessions: number }
  | { family: 'vendor'; rows: readonly UsageVendorGroup[]; totals: UsageRequestTotals & { stats?: UsageStats }; pendingSessions: number }
  | { family: 'turn'; rows: readonly UsageTurnGroup[]; totals: UsageRequestTotals & { stats?: UsageStats }; pendingSessions: number }
  | { family: 'tool'; rows: readonly UsageToolGroup[]; totals: UsageRequestTotals & { stats?: UsageStats }; pendingSessions: number }
  | UsageCumulativeSnapshot

/** Fixed bucket boundaries (ms) of the cumulative duration histograms: the OTel GenAI duration buckets, extended for long inferences. */
export const USAGE_DURATION_BUCKETS_MS: readonly number[] =
  [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000, 300000, 600000]

/** Fixed bucket boundaries of the cumulative per-request token histograms: the OTel GenAI token buckets. */
export const USAGE_TOKEN_BUCKETS: readonly number[] =
  [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864]

/** One fixed-bucket histogram of a cumulative snapshot. */
export interface UsageHistogram {
  /** Upper bounds of the buckets, ascending; values above the last boundary fall only into `count`. */
  boundaries: readonly number[]
  /** Observations at or below each boundary, in boundary order. */
  counts: readonly number[]
  /** All observations: the `+Inf` bucket. */
  count: number
  /** Sum of all observations; divides by `count` for the mean. */
  sum: number
}

/** The counters of a cumulative snapshot. */
export interface UsageCumulativeCounters {
  /** Model requests, whether or not they succeeded. */
  requests: number
  /** Provider-wire attempts. */
  attempts: number
  /** Tool calls, whatever tool they named and whether or not they reported usage. */
  toolCalls: number
  /** Turns an end boundary settled. */
  turns: number
  /** External service requests the metered tools reported. */
  vendorRequests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

/** The fixed-bucket histograms of a cumulative snapshot, over the `llm` rows that carry the measure. */
export interface UsageCumulativeHistograms {
  ttftMs: UsageHistogram
  decodeMs: UsageHistogram
  durationMs: UsageHistogram
  inputTokens: UsageHistogram
  outputTokens: UsageHistogram
}

/**
 * The cumulative snapshot of the whole ledger since the host process started:
 * counters and fixed-bucket histograms a consumer samples on its own
 * interval and differences, the way a Prometheus scraper works. Rows settled
 * before `startTime` count nowhere, so deleting a session no live run settled
 * cannot lower a counter; deleting a session this run settled can, and
 * remains the snapshot's one non-monotonic edge.
 */
export interface UsageCumulativeSnapshot {
  /** When the host process started (epoch ms); the snapshot's zero. A changed `startTime` means the counters restarted. */
  startTime: number
  /** Sessions whose in-flight model request has not settled. */
  pendingSessions: number
  counters: UsageCumulativeCounters
  histograms: UsageCumulativeHistograms
}

/** One page frame of a `usage.read` stream: the same value a unary page answers. */
export interface UsagePageFrame {
  type: 'usage/page'
  page: UsageReadValue
}

/** The frames a `usage.read` stream emits. */
export type UsageStreamFrame = UsagePageFrame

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
   * groups exceed the ledger's bound, or whose stats would read more rows
   * than it samples, is refused with `usage-request-rejected` rather than
   * truncated.
   * @param request - family, time bounds, bucket width, group keys, and stats.
   * @param signal - optional cancellation.
   * @returns the groups and window totals, or `usage-unavailable` when no ledger serves this deployment.
   */
  summarize(request: RpcRequest<UsageSummaryRequest>, signal?: AbortSignal): Promise<RpcResponse<UsageSummaryValue>>
  /**
   * Streams the ledger as server-sent events on `GET /api/usage.read`: a
   * replay from the request's cursor, then a live tail that follows the
   * ledger as rows settle. Every frame is one page in the unary read's
   * shape, so a consumer parses both with one type. The ledger — not the
   * stream — is the record: a consumer that falls behind re-reads the span
   * it missed from its own cursor through the unary read, deduplicating rows
   * by `(sessionId, seq)`.
   * @param request - cursor, page size, and optional family or session scope, as `read` takes them.
   * @param signal - cancellation of the stream itself.
   * @returns page frames until the stream ends.
   */
  stream(request: RpcRequest<UsageReadRequest>, signal: AbortSignal): AsyncIterable<RpcRequest<UsageStreamFrame>>
}
