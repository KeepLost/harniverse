# Session Query

English | [中文](session-query.zh.md)

Query vocabulary over the live-preferred logical session corpus. The [Service Definition package](../../packages/session-query/session-query) owns exact reads, source precedence, relationship tracing, semantic extraction, and provider-independent filters, while the [SQLite provider](../../packages/session-query/session-query-sqlite) owns indexed current-title/time discovery and content-search lifecycle.

Source: [`packages/session-query/session-query/src/types.ts`](../../packages/session-query/session-query/src/types.ts)

## Logical records

`SessionRecord` is returned by the cross-corpus list. It exposes source availability independently from the cloned live-preferred header. `SessionEventRecord` is a lightweight raw-log projection; classification uses the same `foldSurface()` transitions as model-history derivation.

```ts type-equiv
/** Whether an event is current model context, replaced context, or raw-log-only. */
type SessionEventSurface = 'current' | 'shadowed' | 'log-only'
```

```ts type-equiv
/** Lightweight identity and source availability for one logical session. */
interface SessionRecord {
  /** Cloned session header selected from the live-preferred corpus. */
  header: SessionHeader
  /** Whether the id currently exists in `ctx.sessions`. */
  live: boolean
  /** Whether the active persistence backend currently materializes the id. */
  persisted: boolean
}
```

`SessionLogSnapshot` is the complete detached, replay-validated raw log used by resume preflight. `SessionSurfaceSnapshot` is one exact-read surface observation rather than a retained subscription.

```ts type-equiv
/** One validated detached observation of a logical session's complete raw log. */
interface SessionLogSnapshot {
  /** Cloned session header selected from the same observation as `events`. */
  session: SessionHeader
  /** Cloned contiguous raw events after persistence repair and replay validation. */
  events: SessionEvent[]
}
```

```ts type-equiv
/** One atomic live-preferred observation of a session's current model surface. */
interface SessionSurfaceSnapshot {
  /** Cloned session header selected from the same corpus observation as `events`. */
  session: SessionHeader
  /** Highest raw-log seq included in the observation, or `null` for an empty log. */
  capturedThroughSeq: number | null
  /** Cloned current surface events in model-history order. */
  events: SurfaceEvent[]
}
```

`SessionLogTail` differs from the folded current surface: it retains complete recent raw events, including records that are shadowed or never enter model history.

```ts type-equiv
/** Bounded latest raw-log observation from one logical session. */
interface SessionLogTail {
  /** Cloned header selected from the same corpus observation as the events. */
  session: SessionHeader
  /** Highest raw-log seq included in the observation, or `null` for an empty log. */
  capturedThroughSeq: number | null
  /** Latest complete raw events in chronological order. */
  events: SessionEvent[]
  /** Whether older raw events were omitted by the requested limit. */
  truncated: boolean
}
```

`SessionTitleObservation` applies the same atomic-observation rule to title folding, so an authorization consumer can validate the source header that supplied the title. Batch reads return one ordered `SessionTitleObservationResult` per unique requested id: operational failures remain local to that id, while cancellation rejects the complete operation.

```ts type-equiv
/** Latest folded title bound to the same session-header observation. */
interface SessionTitleObservation {
  /** Cloned header selected with the event log used for the title fold. */
  session: SessionHeader
  /** Latest title snapshot, absent when the observed log has no title. */
  title?: SessionTitleSnapshot
}
```

```ts type-equiv
/** One ordered result from a batch title observation. */
type SessionTitleObservationResult =
  | {
    /** Requested session id. */
    sessionId: SessionId
    /** Successful atomic header/title observation. */
    status: 'fulfilled'
    /** Header and optional latest title from one logical source. */
    value: SessionTitleObservation
  }
  | {
    /** Requested session id. */
    sessionId: SessionId
    /** Operational failure isolated to this session. */
    status: 'rejected'
    /** Original failure from logical-source resolution or title folding. */
    reason: unknown
  }
```

```ts type-equiv
/** Lightweight metadata for one event within a logical session. */
interface SessionEventRecord {
  /** Session that owns the event. */
  sessionId: SessionId
  /** Monotonic event seq within the session. */
  seq: number
  /** Discriminant of the session event. */
  type: SessionEventType
  /** Event timestamp in Unix epoch milliseconds. */
  time: number
  /** Event placement in the folded session surface. */
  surface: SessionEventSurface
}
```

## Provider-independent filters and documents

Session and event filter arrays are ANDed; values inside one list clause are ORed. Ranges are inclusive. The event `text` clause is a literal Unicode case-insensitive, whitespace-flexible regular-expression scan over extracted semantic text, independent of full-text providers.

```ts type-equiv
/**
 * One logical-session predicate. A filter array is ANDed; `values` within a
 * clause are ORed.
 */
type SessionResultFilter =
  | { kind: 'id'; values: readonly SessionId[] }
  | { kind: 'cwd'; values: readonly (string | null)[] }
  | ({ kind: 'created-at' } & SessionResultRange)
  | { kind: 'parent'; values: readonly (SessionId | null)[] }
  | { kind: 'availability'; values: readonly SessionAvailability[] }
```

```ts type-equiv
/**
 * One event predicate. A filter array is ANDed; list-valued clauses are ORed.
 * Text is a literal, case-insensitive, whitespace-flexible semantic-text scan.
 */
type SessionEventResultFilter =
  | ({ kind: 'seq' } & SessionResultRange)
  | ({ kind: 'time' } & SessionResultRange)
  | { kind: 'type'; values: readonly SessionEventType[] }
  | { kind: 'surface'; values: readonly SessionEventSurface[] }
  | { kind: 'text'; text: string }
```

```ts type-equiv
/** Searchable semantic document derived from one session event. */
interface SessionEventSearchDocument extends SessionEventRecord {
  /** First-party semantic text used by scan filters and full-text indexes. */
  text: string
}
```

`ctx.sessionQuery.filterSessions(filters)` applies `SessionResultFilter` to the complete logical corpus; `ctx.sessionQuery.filterEvents(sessionId, filters)` returns matching documents in ascending seq order. Messages, reasoning, tool calls/results, blocked prompts, todos, and failure/status detail contribute semantic text; structural events and stream chunks do not.

## Discovery and full-text search pages

`findSessions()` discovers sessions by current title and session/raw-activity metadata; its results contain no content match. The two full-text scopes remain separate: `searchSessions()` groups the corpus by strongest matching event, while `searchEvents()` searches one session. Both recall an event that holds any query term and rank by relevance; `match: 'all'` requires every term inside one matching event instead. Requests bind an opaque cursor to the normalized query or discovery fields, metadata filters, and limit. The event text scan is intentionally absent from provider metadata filters.

```ts type-equiv
/** Provider-owned opaque continuation token returned by session search. */
type SessionSearchCursor = Branded<'SessionSearchCursor'>
```

```ts type-equiv
/** Session discovery request over current titles and session/activity metadata. */
interface SessionFindRequest {
  /** Optional literal full-text query over each session's current folded title. */
  title?: string
  /** Logical-session predicates applied before discovery ranking. */
  sessionFilters?: readonly SessionResultFilter[]
  /** Inclusive raw-event activity interval; at least one event must match. */
  activity?: SessionResultRange
  /** Maximum sessions in this page. */
  limit?: number
  /** Opaque cursor returned for the identical normalized request. */
  cursor?: SessionSearchCursor
}
```

```ts type-equiv
/** One session discovered by current title or metadata, without a content match. */
interface SessionFindHit extends SessionRecord {
  /** Current folded title indexed from the same logical-session observation. */
  title?: string
  /** Latest raw-event timestamp, or `null` when the session log is empty. */
  latestActivityAt: number | null
  /** Latest raw-event timestamp inside the requested activity interval. */
  matchedActivityAt?: number
}
```

```ts type-equiv
/** Cross-session full-text search request. */
interface SessionSearchRequest {
  /** Full-text query interpreted as data, never executable FTS syntax. */
  query: string
  /** Require every term inside one matching event; omit to rank partial matches by relevance. */
  match?: SessionMatchMode
  /** Logical-session predicates applied before event ranking. */
  sessionFilters?: readonly SessionResultFilter[]
  /** Event predicates applied before event ranking. */
  eventFilters?: readonly SessionEventMetadataFilter[]
  /** Maximum sessions in this page. */
  limit?: number
  /** Opaque cursor returned for the identical normalized request. */
  cursor?: SessionSearchCursor
}
```

```ts type-equiv
/** Within-session full-text search request. */
interface SessionEventSearchRequest {
  /** Session whose live-preferred logical log is searched. */
  sessionId: SessionId
  /** Full-text query interpreted as data, never executable FTS syntax. */
  query: string
  /** Require every term inside one matching event; omit to rank the events that hold any term. */
  match?: SessionMatchMode
  /** Event predicates applied before ranking. */
  filters?: readonly SessionEventMetadataFilter[]
  /** Maximum events in this page. */
  limit?: number
  /** Opaque cursor returned for the identical normalized request. */
  cursor?: SessionSearchCursor
}
```

```ts type-equiv
/** One cursor-paginated result page. */
interface SessionSearchPage<T> {
  /** Results for this page in contract-defined order. */
  items: readonly T[]
  /** Opaque continuation cursor, absent on the final page. */
  nextCursor?: SessionSearchCursor
}
```

Unlike grouped cross-session hits, a within-session search must also expose its observed target header even when the page contains no hits.

```ts type-equiv
/** Event-search results bound to the indexed target-session observation. */
interface SessionEventSearchPage extends SessionSearchPage<SessionEventSearchHit> {
  /** Cloned target header from the same indexed generation as `items`. */
  session: SessionHeader
}
```

```ts type-equiv
/** One event full-text search hit with a bounded plain-text excerpt. */
interface SessionEventSearchHit extends SessionEventRecord {
  /** Plain text excerpt selected around the match. */
  snippet: string
}
```

```ts type-equiv
/** One grouped cross-session hit, ranked by its strongest matching event. */
interface SessionSearchHit extends SessionRecord {
  /** Strongest matching event for this session. */
  bestMatch: SessionEventSearchHit
}
```

## Session lineage

`SessionLineageTrace` carries known parents in immediate-to-outward order and a forest of recursively nested direct descendants. The completeness discriminant makes a known root and a missing parent mutually exclusive.

```ts type-equiv
/** Recursive descendant node in a session-lineage trace. */
interface SessionLineageNode {
  /** Detached logical-corpus record for this descendant. */
  session: SessionRecord
  /** Direct children, each carrying its own recursive descendants. */
  descendants: SessionLineageNode[]
}
```

```ts type-equiv
/** Known ancestry and descendants for one logical session. */
type SessionLineageTrace = {
  /** Detached record for the session that was traced. */
  target: SessionRecord
  /** Known parents from the immediate parent outward. */
  ancestors: SessionRecord[]
  /** Complete known descendant trees rooted at the target's direct children. */
  descendants: SessionLineageNode[]
} & (
  | {
    /** The complete parent chain is present in the logical corpus. */
    complete: true
    /** Detached record at the top of the complete lineage. */
    root: SessionRecord
  }
  | {
    /** The parent chain leaves the visible logical corpus. */
    complete: false
    /** First parent id that is not present in the logical corpus. */
    unresolvedParentId: SessionId
  }
)
```

## Bounded event reads

The request addresses one raw seq and optional neighboring counts. The result carries a `SessionHeader` rather than availability flags so a known live target can remain independent of persistence health.

```ts type-equiv
/** Request for one event plus raw neighboring log context. */
interface SessionEventReadRequest {
  /** Session that owns the target event. */
  sessionId: SessionId
  /** Target event seq. */
  seq: number
  /** Number of preceding raw events to include. */
  before?: number
  /** Number of following raw events to include. */
  after?: number
}
```

```ts type-equiv
/** Full target event and a bounded raw-log window. */
interface SessionEventWindow {
  /** Cloned header for the live-preferred source read. */
  session: SessionHeader
  /** Full cloned target event. */
  target: SessionEvent
  /** Full cloned events from `startSeq` through `endSeq`. */
  events: SessionEvent[]
  /** First seq included in `events`. */
  startSeq: number
  /** Last seq included in `events`. */
  endSeq: number
}
```

## Compaction rounds

One round is read from each `compaction/summary` event of the raw log. A round commits when the next event is the checkpoint replacement that cites the summary second in its sources; a committed round's checkpoint is the parent link of a later round that replaced it.

```ts type-equiv
/** One compaction round, read from its `compaction/summary` event in the raw log. */
interface SessionCompactionRound {
  /** Seq of the round's `compaction/summary` event. */
  seq: number
  /** Seq of the checkpoint replacement that committed the round; absent while the round is still pending. */
  checkpointSeq?: number
  /** Seq of the first surface event the round replaced. */
  start: number
  /** Seq of the last surface event the round replaced. */
  end: number
  /** Every surface event the round replaced, in surface order. */
  replacedEventSeqs: readonly number[]
  /** Heuristic token count of the replaced content. */
  tokenCount: number
  /** Provider route that wrote the summary. */
  provider: string
  /** Model that wrote the summary. */
  model: string
  /** Text blocks of the summary, newline-joined. */
  text: string
  /** Summary seqs of the committed rounds this round folded in. */
  parentSeqs: readonly number[]
}
```

## Event relationships

Event traces distinguish positional surface replacement from events cited as sources. Every seq list contains direct links except `replacementChain`, which follows immediate replacers from the target to the final positional replacement.

```ts type-equiv
/** Request for direct surface replacements and relationships to cited source events around one event. */
interface SessionEventTraceRequest {
  /** Session that owns the target event. */
  sessionId: SessionId
  /** Target event seq. */
  seq: number
}
```

```ts type-equiv
/** Direct surface replacements and relationships to cited source events for one event. */
interface SessionEventTrace {
  /** Lightweight target record. */
  target: SessionEventRecord
  /** Immediate positional replacement event, when the target was shadowed. */
  replacedBy?: number
  /** Positional replacers from the immediate replacement to the final replacement. */
  replacementChain: number[]
  /** Surface nodes directly removed when the target itself performed a replacement. */
  replacedEventSeqs: number[]
  /** Earlier events cited directly as sources, in their recorded order. */
  sourceEventSeqs: number[]
  /** Later events that directly cite the target as a source, in log order. */
  derivedEventSeqs: number[]
}
```

```ts type-equiv
/** Event relationships bound to the same session-header observation. */
interface SessionEventTraceObservation extends SessionEventTrace {
  /** Cloned header selected with the event log used for the trace. */
  session: SessionHeader
}
```

## Usage ledger

`readUsage` and `summarizeUsage` read a provider's usage ledger: one immutable row per metered request or provider-wire attempt a session log records, in ledger order whatever the event time. [`createUsageFold`](../../packages/session-query/session-query/README.md#usage-ledger) settles the events into rows, and the [SQLite provider](../../packages/session-query/session-query-sqlite/README.md#usage-ledger) keeps them in its derived index and serves both reads. A row states what was consumed, when, by which session, and through which provider or vendor, how each model request ended, and what its provider wire cost in time; nothing in the ledger prices a request.

An `attempt` row is written as each `llm/wire-attempt` report lands: it names the endpoint origin, the adapter protocol, the outcome, the HTTP status, the failure code, the duration, the request size, and the retry delay the provider asked for. An `llm` row is one step's model request, whether or not it succeeded: its `assistant/message` settles it, and a request that got no message settles at its `step/end` or, when the log ends settled, where its last evidence landed. The row carries the tokens, the `finish`, the step's attempt and retry counts, and the timing of the attempt that streamed the reply; a usage chunk stands in for the message while the attempt that reported it may still close. `compaction/summary` and provider-written `session/title` usage are `llm` rows outside any turn whose dispatch paths log no attempt. A `vendor` row comes from the `usage` a `tool/result` or `tool/code-dispatch` carries. Events a fork copied from its parent settle nothing, and a running session's in-flight request stays out of the ledger until it settles, so `pendingSessions` tells a reader when to come back.

```ts type-equiv
/**
 * One model request a session log records, whether or not it succeeded. `seq`
 * is the event that settled it, so `(sessionId, seq)` identifies the row. The
 * row's attempt is the one that streamed the settled reply, or the last one a
 * request that settled without a reply took.
 */
interface UsageLlmRow extends UsageTokens, UsageLineage {
  readonly family: 'llm'
  readonly sessionId: SessionId
  readonly seq: number
  /** Wall-clock time (epoch ms) of the settling event. */
  readonly time: number
  /** Turn the request ran in; `null` for a compaction summary or a title request. */
  readonly turn: number | null
  /** Step the request ran in; `null` for a compaction summary or a title request. */
  readonly step: number | null
  readonly kind: UsageLlmKind
  /** Provider route that served the request; empty when the log recorded none. */
  readonly provider: string
  /** Model that served the request; empty when the log recorded none. */
  readonly model: string
  /**
   * Why the request ended: the `kind` of its finish chunk (`stop`,
   * `tool-calls`, `max-tokens`, `aborted`, or `error`), the outcome its last
   * wire attempt proves when no finish chunk landed, or `''` when the log
   * records neither. `aborted` is a cancellation on the Harness side.
   */
  readonly finish: string
  /** Provider-wire attempts the step took up to the settling event; 0 when the adapter reported none. */
  readonly attempts: number
  /** Retries and fallbacks the step recorded up to the settling event. */
  readonly retries: number
  /** Dispatch of the row's attempt → its first non-empty delta; `null` when the log cannot place both. */
  readonly ttftMs: number | null
  /** First non-empty delta → last non-empty delta of the row's attempt; `null` when it streamed none or did not succeed on the wire. */
  readonly decodeMs: number | null
  /** Dispatch → end of the row's attempt on the wire; `null` when it did not succeed or the adapter reported none. */
  readonly durationMs: number | null
  /** Failure code of the row's attempt when it failed; `''` when it did not. */
  readonly code: string
  /** HTTP status of that failure; `null` when it carried none. */
  readonly status: number | null
  /** Origin of the endpoint the row's attempt hit; `''` when the adapter reported no wire attempt. */
  readonly endpoint: string
  /** Request parameters the step's `request/header` named; `null` fields when the log records none. */
  readonly params: UsageRequestParams | null
}
```

```ts type-equiv
/** One provider-wire attempt of a step's model request, as its adapter reported it. */
interface UsageAttemptRow extends UsageLineage {
  readonly family: 'attempt'
  readonly sessionId: SessionId
  /** Seq of the `llm/wire-attempt` event that reported it. */
  readonly seq: number
  /** Wall-clock time (epoch ms) of the report. */
  readonly time: number
  /** Turn and step containing the logical model request. */
  readonly turn: number
  readonly step: number
  /** Provider route the request named. */
  readonly provider: string
  /** Model the request named. */
  readonly model: string
  /** Adapter protocol the attempt spoke, such as `openai-completions`. */
  readonly api: string
  /** Origin of the endpoint the attempt hit; `''` when its URL names no origin. */
  readonly endpoint: string
  /** One-based attempt number inside the adapter dispatch. */
  readonly attempt: number
  /** Normalized outcome of the attempt. */
  readonly outcome: UsageAttemptOutcome
  /** HTTP status of the response; `null` when none arrived. */
  readonly status: number | null
  /** Failure code; `''` when the attempt succeeded. */
  readonly code: string
  /** Dispatch → the attempt's terminal observation on the wire. */
  readonly durationMs: number
  /** Serialized size of the request body in bytes. */
  readonly requestBytes: number
  /** Delay the provider asked for before a retry; `null` when it named none. */
  readonly retryAfterMs: number | null
}
```

```ts type-equiv
/** One tool call's report of the external service requests it consumed. */
interface UsageVendorRow extends UsageLineage {
  readonly family: 'vendor'
  readonly sessionId: SessionId
  /** Seq of the `tool/result` or `tool/code-dispatch` event that reported the requests. */
  readonly seq: number
  readonly time: number
  /** Turn and step the call ran in; `null` for a `run_code` sub-call, whose event records neither. */
  readonly turn: number | null
  readonly step: number | null
  /** Tool name; empty when its call event was not part of the indexed log. */
  readonly tool: string
  /** Id of the external service that served the requests. */
  readonly vendor: string
  /** How many requests that service served. */
  readonly requests: number
  /** Whether the call succeeded; a report normally exists only for a successful call. */
  readonly ok: boolean
  /** Dispatch of the call → its result; `null` for a `run_code` sub-call or a call the log did not record. */
  readonly durationMs: number | null
  /** Id the model's call and its result share; `null` for a `run_code` sub-call. */
  readonly callId: string | null
}
```

```ts type-equiv
/** A session whose ledger rows were removed with it. */
interface UsageDeletion {
  readonly sessionId: SessionId
  /** When the session's rows were removed (epoch ms). */
  readonly deletedAt: number
}
```

```ts type-equiv
/** A ledger read: rows after a cursor, optionally narrowed. */
interface SessionUsageReadRequest {
  /** Continuation of an earlier read; absent starts at the first row. */
  after?: SessionUsageCursor
  /** Rows per page; at most {@link SESSION_QUERY_USAGE_MAX_LIMIT}, default {@link SESSION_QUERY_USAGE_DEFAULT_LIMIT}. */
  limit?: number
  /** Read one family only; absent reads all five. */
  family?: UsageFamily
  /** Read these sessions only; at most {@link SESSION_QUERY_USAGE_MAX_SESSIONS}. */
  sessionIds?: readonly SessionId[]
}
```

```ts type-equiv
/** One page of the ledger. */
interface SessionUsageReadPage {
  readonly rows: readonly UsageRow[]
  readonly deletions: readonly UsageDeletion[]
  /** Sessions with an unsettled model request; their rows land on a later read. */
  readonly pendingSessions: number
  /** Continuation; absent when the ledger holds no further row. */
  readonly nextCursor?: SessionUsageCursor
  /** The cursor named a ledger that no longer exists, so this page started at the first row. */
  readonly restarted?: true
}
```

```ts type-equiv
/**
 * A distribution a summary computes per group. `tokensPerSecond` is a row's
 * reported output tokens over its decode span.
 */
type UsageStat = 'ttftMs' | 'decodeMs' | 'durationMs' | 'tokensPerSecond' | 'inputTokens' | 'outputTokens'
```

```ts type-equiv
/** Nearest-rank distribution of one measure over the rows of a group; a row without the measure is no sample. */
interface UsageStatSummary {
  /** Samples the measure counted. */
  readonly count: number
  readonly min: number | null
  readonly p50: number | null
  readonly p95: number | null
  readonly p99: number | null
  readonly max: number | null
  readonly mean: number | null
}
```

```ts type-equiv
/** The stats a summary request named, each under its own name. */
type UsageStats = Readonly<Partial<Record<UsageStat, UsageStatSummary>>>
```

```ts type-equiv
/** One `llm` group: the requested keys, then its totals and stats. */
type UsageLlmSummaryRow = UsageLlmTotals & {
  readonly bucket?: string
  readonly sessionId?: SessionId
  readonly provider?: string
  readonly model?: string
  readonly endpoint?: string
  readonly kind?: UsageLlmKind
  readonly finish?: string
  readonly stats?: UsageStats
}
```

```ts type-equiv
/** One `attempt` group: the requested keys, then its totals and stats. */
type UsageAttemptSummaryRow = UsageRequestTotals & {
  readonly bucket?: string
  readonly sessionId?: SessionId
  readonly provider?: string
  readonly model?: string
  readonly endpoint?: string
  readonly api?: string
  readonly outcome?: UsageAttemptOutcome
  readonly status?: number | null
  readonly code?: string
  readonly stats?: UsageStats
}
```

```ts type-equiv
/** One `vendor` group: the requested keys, then its totals and stats. */
type UsageVendorSummaryRow = UsageRequestTotals & {
  readonly bucket?: string
  readonly sessionId?: SessionId
  readonly tool?: string
  readonly vendor?: string
  readonly ok?: boolean
  readonly stats?: UsageStats
}
```

```ts type-equiv
/** The summary of one family: its groups, and the window totals with the stats the request named. */
type SessionUsageSummary =
  | {
    readonly family: 'llm'
    readonly rows: readonly UsageLlmSummaryRow[]
    readonly totals: UsageLlmTotals & { readonly stats?: UsageStats }
  }
  | {
    readonly family: 'attempt'
    readonly rows: readonly UsageAttemptSummaryRow[]
    readonly totals: UsageRequestTotals & { readonly stats?: UsageStats }
  }
  | {
    readonly family: 'vendor'
    readonly rows: readonly UsageVendorSummaryRow[]
    readonly totals: UsageRequestTotals & { readonly stats?: UsageStats }
  }
  | {
    readonly family: 'turn'
    readonly rows: readonly UsageTurnSummaryRow[]
    readonly totals: UsageRequestTotals & { readonly stats?: UsageStats }
  }
  | {
    readonly family: 'tool'
    readonly rows: readonly UsageToolSummaryRow[]
    readonly totals: UsageRequestTotals & { readonly stats?: UsageStats }
  }
```

```ts type-equiv
/** A usage summary request: one family's windowed groups, or the whole-ledger cumulative snapshot. */
type SessionUsageSummaryRequest = SessionUsageGroupedSummaryRequest | SessionUsageCumulativeRequest
```

```ts type-equiv
/** The summary page of one request: one family's groups and totals, or the whole-ledger cumulative snapshot. */
type SessionUsageSummaryPage = (SessionUsageSummary & {
  readonly pendingSessions: number
}) | SessionUsageCumulativeSnapshot
```

Source: [`packages/session-query/session-query/src/usage.ts`](../../packages/session-query/session-query/src/usage.ts)

## Errors

The closed code union distinguishes request validation, missing targets, malformed surface logs, optional-backend failure, deployment-disabled search, contradictory source metadata, and a deployment without a usage ledger.

```ts type-equiv
/** Stable machine-routable failure taxonomy for session reads, traces, and search. */
type SessionQueryErrorCode =
  | 'SESSION_QUERY_ABORTED'
  | 'SESSION_QUERY_CORRUPT_SESSION'
  | 'SESSION_QUERY_EVENT_NOT_FOUND'
  | 'SESSION_QUERY_INDEX_FAILED'
  | 'SESSION_QUERY_INVALID_CONFIG'
  | 'SESSION_QUERY_INVALID_CURSOR'
  | 'SESSION_QUERY_INVALID_FILTER'
  | 'SESSION_QUERY_INVALID_LIMIT'
  | 'SESSION_QUERY_INVALID_QUERY'
  | 'SESSION_QUERY_INVALID_LINEAGE'
  | 'SESSION_QUERY_INVALID_SURFACE'
  | 'SESSION_QUERY_INVALID_WINDOW'
  | 'SESSION_QUERY_PERSISTENCE_FAILED'
  | 'SESSION_QUERY_SEARCH_DISABLED'
  | 'SESSION_QUERY_SESSION_NOT_FOUND'
  | 'SESSION_QUERY_STALE_CURSOR'
  | 'SESSION_QUERY_SOURCE_CONFLICT'
  | 'SESSION_QUERY_USAGE_UNAVAILABLE'

```

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxsessiondelivery--sessiondelivery-abstract-seam"></a>

### `ctx.sessionDelivery` — `SessionDelivery` (abstract seam)

Service Definition for ordinary-session message delivery.

```ts cordis-catalog
/**
 * Deliver a message as a later FIFO turn and return after inbox acceptance.
 * @param request - exact live sender, target identity, content, and admission cancellation.
 * @returns acceptance receipt without target completion or reply.
 */
abstract deliver(request: SessionDeliveryRequest): Promise<SessionDeliveryReceipt>

/**
 * Unload an idle ordinary session without interrupting queued or owned work.
 * @param request - exact live sender, target identity, and cancellation.
 * @returns whether a live target was detached.
 */
abstract unload(request: SessionUnloadRequest): Promise<SessionUnloadReceipt>

/**
 * Create and publish a fully composed ordinary session.
 * @param request - exact live sender, optional Agent Profile, and cancellation.
 * @returns the durable Session identity after composition and publication.
 */
abstract create(request: SessionCreateRequest): Promise<SessionCreateReceipt>
```

Source: [`packages/session-query/session-delivery/src/index.ts:64`](../../packages/session-query/session-delivery/src/index.ts)

<a id="ctxsessionquery--sessionqueryengine-abstract-seam"></a>

### `ctx.sessionQuery` — `SessionQueryEngine` (abstract seam)

Unified live-preferred session query service.

Exact reads, filters, and traces are backend-independent concrete behavior. A backend implements indexed discovery/content observation, reconciliation, ranking, cursor generations, and query execution on the same service.

```ts cordis-catalog
/**
 * Search the live-preferred logical corpus and group by session.
 * @param request - query text, metadata filters, page size, and cursor.
 * @param exec - optional cancellation control.
 * @returns session hits ranked by their strongest matching event.
 */
abstract searchSessions( request: SessionSearchRequest, exec?: SessionSearchExecContext, ): Promise<SessionSearchPage<SessionSearchHit>>

/**
 * Find sessions by current title and session or raw-activity metadata.
 * @param request - title, metadata filters, activity interval, page size, and cursor.
 * @param exec - optional cancellation control.
 * @returns session metadata without content-match events or snippets.
 */
abstract findSessions( request: SessionFindRequest, exec?: SessionSearchExecContext, ): Promise<SessionSearchPage<SessionFindHit>>

/**
 * Search events within one live-preferred logical session.
 * @param request - target session, query text, filters, page size, and cursor.
 * @param exec - optional cancellation control.
 * @returns matching event hits and their target header from one indexed generation.
 */
abstract searchEvents( request: SessionEventSearchRequest, exec?: SessionSearchExecContext, ): Promise<SessionEventSearchPage>

/**
 * Read the usage ledger after a cursor. Only a provider that keeps a ledger
 * serves this read.
 * @param _request - cursor, page size, and optional family or session scope.
 * @param _exec - optional cancellation control.
 * @returns the settled rows after the cursor, the sessions removed since it, and how many sessions still settle a request.
 * @throws SessionQueryError `SESSION_QUERY_USAGE_UNAVAILABLE` when the provider keeps no ledger.
 */
readUsage( _request: SessionUsageReadRequest, _exec?: SessionSearchExecContext, ): Promise<SessionUsageReadPage>

/**
 * Summarize one family of the usage ledger over a time window. Only a
 * provider that keeps a ledger serves this read.
 * @param _request - family, time bounds, bucket width, and group keys.
 * @param _exec - optional cancellation control.
 * @returns one row per group and the window totals.
 * @throws SessionQueryError `SESSION_QUERY_USAGE_UNAVAILABLE` when the provider keeps no ledger.
 */
summarizeUsage( _request: SessionUsageSummaryRequest, _exec?: SessionSearchExecContext, ): Promise<SessionUsageSummaryPage>

/**
 * List the complete logical corpus using live-preferred records.
 * @param signal - optional cancellation for persistence listing.
 * @returns deterministic newest-first cloned session records.
 */
listSessions(signal?: AbortSignal): Promise<SessionRecord[]>

/**
 * Observe attachment and runtime activity without resuming a cold session.
 * @param sessionId - live or persisted session id to observe.
 * @param signal - optional cancellation for source resolution.
 * @returns source availability, live Agent activity, and the observed log tail.
 */
async readRuntimeStatus( sessionId: SessionId, signal?: AbortSignal, ): Promise<SessionRuntimeStatus>

/**
 * Read and replay-validate one complete logical session log without making it live.
 * @param sessionId - live or persisted session id to read.
 * @returns cloned header and complete raw event log from one observation.
 * @throws when persistence, header compatibility, or replay validation fails.
 */
async readSession(sessionId: SessionId): Promise<SessionLogSnapshot>

/**
 * Filter the complete logical corpus with provider-independent predicates.
 * @param filters - ANDed session metadata and availability clauses.
 * @param signal - optional cancellation for persistence listing.
 * @returns matching cloned records in deterministic newest-first order.
 */
async filterSessions( filters: readonly SessionResultFilter[], signal?: AbortSignal, ): Promise<SessionRecord[]>

/**
 * Fold the latest log-backed title from one live-preferred logical session.
 * @param sessionId - live or persisted session id to read.
 * @param signal - optional cancellation for source resolution and title folding.
 * @returns latest title snapshot, or `undefined` when the log has no title event.
 */
async readTitle( sessionId: SessionId, signal?: AbortSignal, ): Promise<SessionTitleSnapshot | undefined>

/**
 * Fold the latest title and return its source header from one corpus observation.
 * @param sessionId - live or persisted session id to read.
 * @param signal - optional cancellation for source resolution and title folding.
 * @returns cloned source header and optional latest title snapshot.
 */
async readTitleSnapshot( sessionId: SessionId, signal?: AbortSignal, ): Promise<SessionTitleObservation>

/**
 * Fold titles for unique sessions from one cancellable corpus observation.
 *
 * Results preserve first-occurrence input order. Operational failures stay
 * isolated per session, while cancellation rejects the complete operation.
 * @param sessionIds - live or persisted session ids to observe.
 * @param signal - optional cancellation shared by all source reads.
 * @returns one fulfilled or rejected result per unique requested id.
 */
async readTitleSnapshots( sessionIds: readonly SessionId[], signal?: AbortSignal, ): Promise<SessionTitleObservationResult[]>

/**
 * List lightweight raw-log event records for one logical session.
 * @param sessionId - live-preferred session id to read.
 * @returns event records in ascending seq order.
 */
async listEvents(sessionId: SessionId): Promise<SessionEventRecord[]>

/**
 * Scan first-party semantic event documents with provider-independent filters.
 * @param sessionId - live-preferred session id to scan.
 * @param filters - ANDed metadata and literal-text predicates.
 * @returns matching semantic documents in ascending seq order.
 */
async filterEvents( sessionId: SessionId, filters: readonly SessionEventResultFilter[], ): Promise<SessionEventSearchDocument[]>

/**
 * Read one session's complete current model surface from one corpus observation.
 * @param sessionId - live-preferred session id to read.
 * @param signal - optional cancellation for persisted source resolution.
 * @returns cloned header, current surface, and the last sequence number included in the raw-log capture.
 * @throws when source resolution fails or the session surface is invalid.
 */
async readSurface(sessionId: SessionId, signal?: AbortSignal): Promise<SessionSurfaceSnapshot>

/**
 * Read a bounded tail of finalized model-visible messages from one observation.
 * @param sessionId - live or persisted session id to read.
 * @param limit - positive maximum number of messages to return.
 * @param signal - optional cancellation for source resolution.
 * @returns latest messages in chronological order, with their source sequences.
 */
async readMessageTail( sessionId: SessionId, limit: number, signal?: AbortSignal, ): Promise<SessionMessageTail>

/**
 * Read a bounded tail of complete raw events from one corpus observation.
 * @param sessionId - live or persisted session id to read.
 * @param limit - positive maximum number of raw events to return.
 * @param signal - optional cancellation for source resolution.
 * @returns latest complete events in chronological order.
 */
async readLogTail( sessionId: SessionId, limit: number, signal?: AbortSignal, ): Promise<SessionLogTail>

/**
 * Trace known ancestry and descendants from one corpus observation.
 * @param sessionId - logical session id to trace.
 * @param signal - optional cancellation for persistence listing.
 * @returns a complete lineage or the first parent that could not be resolved.
 * @throws when corpus resolution fails, the target is absent, or its known ancestry cycles.
 */
async traceSession(sessionId: SessionId, signal?: AbortSignal): Promise<SessionLineageTrace>

/**
 * Trace one event's direct positional replacements and cited source events.
 * @param request - target session id and event seq.
 * @param signal - optional cancellation for persisted source resolution.
 * @returns source header, direct links, and the target's positional replacement chain.
 * @throws when source resolution fails, the target is absent, or surface/source-event validation fails.
 */
async traceEvent(request: SessionEventTraceRequest, signal?: AbortSignal): Promise<SessionEventTraceObservation>

/**
 * Read the compaction rounds one raw log records, oldest first.
 * @param sessionId - live-preferred session id to read.
 * @param signal - optional cancellation for persisted source resolution.
 * @returns each round's summary, the span it replaced, and the rounds it folded in.
 */
async readCompactionRounds(sessionId: SessionId, signal?: AbortSignal): Promise<SessionCompactionRound[]>

/**
 * Read one full event plus a bounded raw-log context window.
 * @param request - target session/seq and context sizes.
 * @param signal - optional cancellation for persisted source resolution.
 * @returns cloned target and neighboring events.
 */
async readEvent(request: SessionEventReadRequest, signal?: AbortSignal): Promise<SessionEventWindow>
```

Types: [SessionId](core.md) · [SessionTitleSnapshot](session-title.md)

Source: [`packages/session-query/session-query/src/index.ts:129`](../../packages/session-query/session-query/src/index.ts)
<!-- END GENERATED cordis-surface -->
