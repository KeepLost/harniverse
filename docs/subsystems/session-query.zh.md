# 会话查询

[English](session-query.md) | 中文

本文定义逻辑会话语料库的查询词汇；当 live 数据存在时，该语料库优先使用 live 数据。[Service Definition 包](../../packages/session-query/session-query)负责精确读取、来源优先级、关系追踪、语义提取，以及与提供方无关的过滤器；[SQLite 提供方](../../packages/session-query/session-query-sqlite)负责索引化的当前标题/时间发现与内容搜索生命周期。

源码：[`packages/session-query/session-query/src/types.ts`](../../packages/session-query/session-query/src/types.ts)

## 逻辑记录

`SessionRecord` 由全语料库列表返回。它除了克隆的、优先取自 live 源的 header 外，还单独公开各源的可用性。`SessionEventRecord` 是轻量的原始日志投影；分类使用与模型历史推导相同的 `foldSurface()` 状态转换。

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

`SessionLogSnapshot` 是供恢复预检使用的完整原始日志：它脱离运行时，并经过回放验证。`SessionSurfaceSnapshot` 表示一次精确读取的 surface 观测结果，而不是持续保留的订阅。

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

`SessionLogTail` 不同于折叠当前 surface：它保留最近的完整原始事件，其中包括被 shadowed 或从不进入模型历史的记录。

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

`SessionTitleObservation` 将同样的原子观测规则应用于标题折叠，使执行授权检查的消费方能够验证提供标题的源 header。批量读取会按顺序为每个唯一请求 id 返回一个 `SessionTitleObservationResult`：操作失败只影响对应 id，而取消会拒绝整个操作。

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

## 与提供方无关的过滤器和文档

会话和事件过滤器数组内的各项按逻辑与（AND）组合；单个列表子句中的各值按逻辑或（OR）组合。范围包含两端。事件的 `text` 子句会对提取出的语义文本执行正则表达式扫描：搜索文本按字面量处理，按 Unicode 规则执行不区分大小写的匹配，并允许灵活匹配空白字符；该过程与全文搜索提供方无关。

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

`ctx.sessionQuery.filterSessions(filters)` 会对完整的逻辑会话语料库应用 `SessionResultFilter`；`ctx.sessionQuery.filterEvents(sessionId, filters)` 按 seq 升序返回匹配的文档。消息、推理（reasoning）、工具调用和工具结果、被阻止的提示词、待办事项，以及失败和状态详情会纳入语义文本；结构事件和流分片则不会。

## 发现与全文搜索结果页

`findSessions()` 按当前标题和会话/原始活动元数据发现会话；其结果不包含内容命中。两个全文搜索范围仍彼此独立：`searchSessions()` 按匹配度最强的事件对语料库分组，`searchEvents()` 搜索单个会话。两者都召回包含任一查询词的事件并按相关性排序；`match: 'all'` 则改为要求每个词都出现在同一条匹配事件内。请求将不透明游标与规范化后的查询或发现字段、元数据过滤器和结果数量上限绑定。提供方的元数据过滤器有意不包含事件文本扫描。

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

与跨会话分组 hit 不同，会话内搜索结果即使没有命中项，也必须公开搜索时观测到的目标 header。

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

## 会话谱系

`SessionLineageTrace` 按由近及远的顺序携带已知 parent，以及由直接 descendant 递归嵌套而成的森林。完整性判别字段使已知 root 与缺失 parent 互斥。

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

## 有界事件读取

请求指定一个原始 seq 及可选的邻近数量。结果携带 `SessionHeader` 而非可用性标志，使已知的 live 目标可以独立于持久化健康状态。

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

## 压缩轮次

每个压缩轮次读取自原始日志中的一个 `compaction/summary` 事件。当紧随其后的事件是按第二位来源引用该摘要的检查点替换时，该轮次即已提交；已提交轮次的检查点是后来替换它的轮次的父链接。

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

## 事件关系

事件追踪会区分位置替换与被引用为来源的事件。除 `replacementChain` 外，每个 seq 列表都只包含直接链接；该链从目标沿直接 replacer 追踪到最终的位置替换。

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

## 用量账本

`readUsage` 与 `summarizeUsage` 读取提供方的用量账本：会话日志记录的每一次计量请求、每一次提供方线路尝试各对应一行不可变记录，按账本顺序返回，与事件时间无关。[`createUsageFold`](../../packages/session-query/session-query/README.md#usage-ledger) 把事件结算成行，[SQLite 提供方](../../packages/session-query/session-query-sqlite/README.md#usage-ledger) 把行保存在其派生索引中并应答这两种读取。一行记录说明某个会话在何时、经由哪个提供方或厂商消耗了什么、每次模型请求因何结束、其线路在时间上花了多少；账本里没有任何定价。

每条 `llm/wire-attempt` 报告落盘时写入一条 `attempt` 行：它写明端点 origin、适配器协议、结果、HTTP 状态、失败码、耗时、请求体积，以及提供方要求的重试延迟。一条 `llm` 行是某一步的一次模型请求，不论成败：由其 `assistant/message` 结算；没有消息的请求在其 `step/end` 结算，日志以终态结束时则在其最后证据所在处结算。该行携带 token、`finish`、该步的尝试与重试次数，以及流出回复的那次尝试的时延；在报告 usage 块的那次尝试仍可能关闭时，usage 块暂代消息。`compaction/summary` 和由提供方写出的 `session/title` 的用量是不属于任何 turn 的 `llm` 行，其派发路径不记录线路尝试。`vendor` 行来自 `tool/result` 或 `tool/code-dispatch` 携带的 `usage`。fork 从父会话复制来的事件不结算任何记录；运行中会话的在途请求在结算前不进账本，因此 `pendingSessions` 告诉读取方何时再来。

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

来源：[`packages/session-query/session-query/src/usage.ts`](../../packages/session-query/session-query/src/usage.ts)

## 错误

封闭的 code 联合类型区分请求校验、目标缺失、surface 日志格式错误、可选后端故障、部署关闭搜索与矛盾的源元数据。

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
