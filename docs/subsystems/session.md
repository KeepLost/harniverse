# Sessions

English | [中文](session.zh.md)

The in-memory, event-sourced model of [dsh-session](../../packages/core/session). A `Session` is an **append-only log** of typed `SessionEvent`s — the single source of truth for an agent's whole interaction history. The LLM message history is *derived* from the log, never stored separately; replay is re-derivation from the same events. How the log is made **durable** (the persistence seam, backends, crash recovery) is the sibling concern on [persistence.md](persistence.md).

Source: [`packages/core/session/src/types.ts`](../../packages/core/session/src/types.ts)

## `SessionEventMap` — the event vocabulary

The append-only event types. Merge-extensible: a plugin declares extra event types via declaration merging — e.g. the [compaction seam](compaction.md) adds `compaction/start` / `compaction/summary` / `compaction/end`, and `@deepseek-ai/dsh-hook-protocol` adds log-only `hook/invoked` / `hook/result` records for a hook bridge. Like `compaction/*`, these are NOT `SurfaceEventType`s (no `surfaceOp`). The generated [persistence log event catalog](../persistence-catalog.md) enumerates every member — core and merged — with its payload, surface badge, and declaration site.

```ts type-equiv
/** A user-role specialization of the one shared message representation. */
interface UserMessage extends Message {
  readonly role: 'user'
}
```

```ts type-equiv
/**
 * The merge-extensible, append-only source of truth for an agent interaction.
 * Message history is derived from this log. Every event is lossless JSON and
 * sequence numbers stay contiguous, including raw chunks, so persistence can
 * store the canonical log verbatim.
 */
interface SessionEventMap {
  /**
   * Opens turn `turn` before the loop claims queued input or runs pre-step.
   * Rejection, empty input, cancellation, or failure may close it with no
   * step; otherwise the following identified `user/message` event or batch
   * records the messages entering the step.
   */
  'turn/start': { turn: number }
  /**
   * Closes turn `turn` with the {@link TurnEndReason} that ended it. A turn
   * with no entered step has no `step/start` or `step/end`. The loop does not await a
   * flush at turn boundaries: `dsh-session-checkpoint-policy` owns the
   * per-request durability checkpoint, and consumers that read storage after
   * `whenIdle()` flush themselves. Success commits the turn; rejection is
   * reported live and does not prevent later work.
   */
  'turn/end': { turn: number; reason: TurnEndReason }
  /** Opens step `step` of turn `turn` — one model call plus the tool executions it requested. */
  'step/start': { turn: number; step: number }
  /** Closes step `step` of turn `turn`. */
  'step/end': { turn: number; step: number }
  /**
   * A user-role message on the model-visible surface: a direct human prompt
   * (the queued message claimed for this turn), a synthetic `agent.inject()`
   * context (file-change notices, subdir AGENTS.md, skill content, cron
   * notifications, …), or an entered goal continuation round. All three
   * project their `content` verbatim; `source` tells them apart.
   */
  'user/message': UserMessage
  /**
   * Durable generic-file references admitted alongside the user prompt whose
   * `user/message` follows in the same claim batch (correlated by position:
   * the event is appended immediately before its message). Each reference also
   * rides the message's own handle-text content block, so replay and model
   * requests never depend on this log-only record; it exists for UI file
   * badges, export manifests, and admission auditing.
   */
  'user/file': { files: readonly FileAttachmentRef[] }
  /** Raw stream chunk — token-level replay fidelity. */
  'assistant/chunk': { turn: number; step: number; chunk: StreamChunk }
  /**
   * Assembled assistant message for one step (derived history uses this).
   * Carries the step's `usage` when the adapter reported token accounting, so
   * the model output and its accounting travel together (there is no separate
   * usage record). `usage` is absent when the adapter reported none.
   */
  'assistant/message': {
    turn: number
    step: number
    message: AssistantMessage
    usage?: TokenUsage
    /** True when this message is the visible prefix finalized by cancellation. */
    interrupted?: true
  }
  /**
   * The model requested one tool invocation: `name` with the raw `arguments`
   * JSON string exactly as the model produced it (unparsed). `callId` pairs the
   * call with its `tool/result`.
   */
  'tool/call': { turn: number; step: number; callId: CallId; name: string; arguments: string }
  /**
   * A completed tool call's model-facing result, current and optional original
   * failure identities, optional tool-private `meta`, and an optional complete
   * result artifact. `meta` is
   * opaque to the core (the producing tool owns its shape and reads it back in
   * `presentResult`) but MUST be JSON-serializable: `Session.append`
   * runtime-validates all event data with `isJsonValue`, so a non-serializable
   * `meta` is rejected at the source, and the durable log reproduces the
   * identical card on replay. Absent
   * unless the tool attaches one (e.g. `dsh-tool-fs` carries its result-time
   * contextual diff here). `usage` is the tool's report of the metered external
   * service requests this call consumed; the tool executor records it for every
   * call, and a tool that contacts no metered service attaches none.
   */
  'tool/result': {
    turn: number
    step: number
    message: ToolResultMessage
    error?: { name: string; code: string }
    originalError?: { name: string; code: string }
    meta?: JsonValue
    artifact?: ToolResultArtifact
    usage?: ToolUsage
  }
  /** Whole-list snapshot; latest write wins on replay. Log-only UI state; never derived history. */
  'todo/write': { todos: TodoItem[] }
  /**
   * Full header for the next request, appended inside its step before dispatch.
   * It is log-only; the latest snapshot reconstructs the request header.
   */
  'request/header': { header: EpochHeader; reason: RequestHeaderReason }
  /**
   * Route metadata for the next request, logged only when the route or capacity
   * changes. It does not participate in request reconstruction or header equality.
   */
  'request/context': RequestContext
  /** Provider-wire facts for one adapter attempt; conversation content stays in the session log. */
  'llm/wire-attempt': LlmWireAttemptEventData
  /**
   * One reasoning-chain drop an adapter reported while serving a request:
   * the route could not replay earlier reasoning, or the provider removed it
   * and said so. Log-only: it never becomes history itself, and the note the
   * next request derives from a provider drop is not logged as a message.
   */
  'llm/reasoning-drop': LlmReasoningDropEventData
  /**
   * Marks the end of a constructor seed. Events before it have smaller seq
   * values and came from the seed (resume, fork, or replay); this lifecycle
   * produced none of them. This log-only event is the durable projection of
   * {@link Session.firstLiveSeq}. Its payload is empty — position and `time`
   * carry the meaning.
   *
   * Locate the LAST one in stored history. A seed already ending in one is not
   * re-marked, so reopening an untouched session does not grow its log per
   * pickup and the event need not be at the current `firstLiveSeq`.
   *
   * `Session`'s constructor is the only legitimate writer. The invariant
   * companion deliberately constrains nothing here, so a plugin appending one
   * would silently classify every live bracket before it as seed history.
   *
   * An owner of a standalone open/close bracket (`compaction/start` …
   * `compaction/end`) reads it because seed history and live work are otherwise
   * byte-identical: an unmatched opening marker before this event belongs to
   * an ended lifecycle, whatever ended it. NOT a liveness signal about other
   * writers — a concurrently live session holds its own boundary elsewhere,
   * so tolerating concurrent writers needs a signal beyond the log.
   */
  'session/end-seed': Record<string, never>
}

```

`UserMessage` is the identified, frozen user-role value shared by ordinary prompts, injected context, steering, and live inbox events. Event wrappers add only event-local position or outcome facts; the loop adds only driver-owned routing state while an item remains pending.

### `TodoItem` — one todo-list entry

The unit of the `todo/write` event's whole-list snapshot. Deliberately minimal — a `content` line and a four-state `status` (`pending`, `in_progress`, `completed`, `blocked`; no id, priority, or `activeForm`): the list is replaced wholesale on every write, so entries need no stable identity. `blocked` is the state a model sets for a task that cannot proceed now, so a list whose every item is `completed` or `blocked` holds no open work. See the [todo_write Agent Note](../../.agents/notes/implemented/feature/2026-06-29-todo-write-tool.md).

```ts type-equiv
/**
 * One entry in an agent's todo list — the unit of the `todo/write`
 * {@link SessionEventMap} event's whole-list snapshot.
 *
 * Deliberately minimal: a human-readable `content` line and a four-state
 * `status`. No id, priority, or `activeForm` — the list is replaced wholesale
 * on every write (last-write-wins), so entries need no stable identity. The
 * statuses describe the complete portable lifecycle needed by model and
 * UI consumers.
 */
interface TodoItem {
  /** What this task is — a short imperative line shown in the UI. */
  content: string
  /**
   * Lifecycle state. `in_progress` marks a task being worked now (parallel work
   * may mark several); `blocked` marks one that cannot proceed now.
   */
  status: 'pending' | 'in_progress' | 'completed' | 'blocked'
}
```

<a id="the-request-header-event-requestheader"></a>

### The request header event: `request/header`

The request envelope — the `EpochHeader` (call config + markers for adapter-supplied defaults + rendered system prompt + assembled tool schemas) — is logged session state, so every conversation request is a pure function of the log (the reconstructability Agent Note). A full `request/header` snapshot with reason `'initial'` or `'resume'` records each loop-instance boundary; a later changed request records another full snapshot with reason `'change'`. `foldRequestHeader(events)` reconstructs the header by selecting the latest snapshot. The event is not a `SurfaceEventType`: it produces no LLM message.

```ts type-equiv
/**
 * Logged request state outside derived history: call config, system prompt, and
 * tools. The latest full `request/header` snapshot reconstructs it; canonical
 * empty optional fields are absent.
 */
interface EpochHeader {
  /** The conversation's call configuration (provider, model, reasoning effort, and sampling scalars). */
  config: LlmCallConfig
  /** Effective config fields materialized from the exact adapter rather than proposed by a caller. */
  adapterDefaults?: LlmCallConfigAdapterDefaults
  /** Rendered system prompt text; absent for a system-less request. */
  system?: string
  /** Assembled tool schemas; absent for a tool-less request. */
  tools?: ToolSchema[]
}
```

Canonical form represents an empty system prompt or tool list as an absent field, matching how requests are built. Legacy v0 logs containing the legacy `request/header-delta` event or its full-snapshot `fallback` reason are rejected at seed, append, and persistence-load boundaries rather than replayed incompletely.

### The route capacity event: `request/context`

The context metadata of the route a request resolved to is separate logged state, appended beside `request/header` inside the same step and only when the provider, model, or capacity differs from the previous record. It stays outside `EpochHeader` because that type is the reconstruction contract compared field-wise by `headerEquals`: capacity describes a route, not a request input, so folding it in would let a capacity change register as a request-envelope `change` and would pull adapter metadata into the loop's reconstruction invariant. Like `request/header`, it is not a `SurfaceEventType` and produces no LLM message. `session.requestContext()` folds the latest record incrementally. A route whose adapter advertises no capacity is recorded with `contextWindow` absent, so the new record clears an older route's capacity.

```ts type-equiv
/** Registration-bound metadata for one resolved model route. */
interface RequestContext {
  /** Registered provider route the metadata belongs to. */
  provider: string
  /** Provider-owned model id the metadata belongs to. */
  model: string
  /** Maximum combined request and response context in tokens, when advertised. */
  contextWindow?: number
}
```

### The wire-attempt event: `llm/wire-attempt`

`llm/wire-attempt` records one actual adapter attempt without duplicating the conversation. Its session indexes identify the history cut, full request header, and route context used to assemble the request; its compact wire fields preserve the protocol parameters, canonical request fingerprint and size, response status and selected diagnostic headers, timing, and normalized failure. A replay can rebuild the request from the cited Session events and compare its provider status and error to the recorded result.

```ts type-equiv
/** Session index fields that bind one wire attempt to the exact log snapshot it used. */
interface LlmWireAttemptEventData extends LlmWireAttempt {
  /** Turn and step containing the logical model request. */
  readonly turn: number
  readonly step: number
  /** Last Session event available when the request was assembled, if non-empty. */
  readonly historyCutSeq?: number
  /** Full request/header snapshot used by the request. */
  readonly requestHeaderSeq: number
  /** Route metadata snapshot used by the request, when one was logged. */
  readonly requestContextSeq?: number
}
```

<a id="the-reasoning-drop-event-llmreasoning-drop"></a>

### The reasoning-drop event: `llm/reasoning-drop`

`llm/reasoning-drop` records one reasoning-chain drop an adapter reported while serving a request, appended by the agent loop inside the open step. `origin` is `'route'` when the request's route could not replay earlier assistant reasoning and sent it as plain assistant text, and `'provider'` when the provider removed reasoning and said so in its response; `count` is the number of dropped chains, `reasons` the provider's codes verbatim, and `api` the reporting protocol. The payload `LlmReasoningDrop` is on the [LLM streaming page](llm-streaming.md#the-model-request-and-result), and the adapter side is in the [reasoning-drop Agent Note](../../.agents/notes/implemented/feature/2026-12-19-reasoning-drop-visibility.md).

```ts type-equiv
/** Session index fields that bind one reasoning drop to the request that reported it. */
interface LlmReasoningDropEventData extends LlmReasoningDrop {
  /** Turn and step containing the logical model request. */
  readonly turn: number
  readonly step: number
  /** Registered provider route the request resolved. */
  readonly provider: string
  /** Provider-owned model id the request resolved. */
  readonly model: string
}
```

The event is log-only and required-on-read: it never enters the surface, and the session invariant companion requires the open turn and step it names, as it does for `llm/wire-attempt`. It is required rather than `ignorable` because the next request's note is derived from the record, so a reader that skipped it could not honor what the log owes the model.

After a provider drop, the next request the loop builds carries one derived note as its last message. The log owes the model that note exactly while a provider drop is recorded after the log snapshot the last dispatched request was assembled from, which is the `historyCutSeq` of the last `llm/wire-attempt`; the comparison therefore reads sequence numbers, never event order, and a wire attempt without a history cut was assembled from an empty log, so every drop follows it. Every removal a provider reports is told, several untold drops merge into one note, and route drops never trigger the note, because the adapter's own degrade notice rides the request that carries them. The note is a `user`-role message with a `plugin` source. It is derived from the log on every build and never logged, so it lives for one request and a resumed session derives the same note.

## `SessionEvent<T>` — one log entry

A proper discriminated union over `type` (not independent `type`/`data` unions), so `switch (event.type)` narrows `event.data` without casts. `seq` is the monotonic position in the log (`seq = log.length`); `time` is epoch ms.

```ts type-equiv
/**
 * One immutable entry in the session log.
 *
 * A proper discriminated union over `type` (not independent `type`/`data`
 * unions), so `switch (event.type)` narrows `event.data` without casts.
 *
 * The {@link sourceEventSeqs} and {@link surfaceOp} fields are conditional:
 * they only exist on {@link SurfaceEventType} variants (`user/message`,
 * `assistant/message`, `tool/result`).
 * Non-surface events (boundary markers, chunks, usage, errors) never carry
 * surface metadata — the compiler enforces this at `Session.append()`
 * call sites.
 */
type SessionEvent<T extends SessionEventType = SessionEventType> = {
  [K in SessionEventType]: {
    type: K
    /** Monotonic sequence number within the session. */
    seq: number
    /** Unix epoch milliseconds. */
    time: number
    data: SessionEventMap[K]
    /**
     * Marks an event a reader may safely skip when it does not recognize
     * `type`. Absent means required: a reader meeting an unrecognized type
     * without this marker MUST refuse to reconstruct the session instead of
     * silently dropping the event, because an unrecognized required event may
     * change how the rest of the log is interpreted. A writer sets `true` only
     * on purely informational records whose loss cannot affect reconstruction;
     * defaulting to required means a forgotten marker over-refuses (an
     * inconvenience) rather than silently resuming a gutted session.
     */
    ignorable?: true
  } & (K extends SurfaceEventType ? {
    /**
     * Seq numbers of earlier events that this event cites as sources
     * (e.g. the `assistant/chunk` seqs that built an `assistant/message`,
     * or the surface nodes shadowed by a compaction replace node). An
     * `assistant/message` may carry a present empty array for a known empty
     * provider stream; when the field is absent, the event does not record which
     * earlier events produced the message.
     */
    sourceEventSeqs?: number[]
    /** How this event entered the surface; absent for non-surface events. */
    surfaceOp?: SurfaceOp
  } : object)
}[T]
```

`SessionEventType = keyof SessionEventMap`. Because `SessionEventMap` is merge-extensible, switches over `SessionEvent` must NOT use `assertNever` — a plugin-added variant is a valid unknown value; handle the known cases and fall through `default`.

For `assistant/message`, a present `sourceEventSeqs: []` is a complete known-empty provider stream, while a legacy or foreign event with no field does not record which earlier events produced the message. The loop writes the field for every successful model call; every other surface event requires a non-empty list when the field is present.

## Surface types

The three message-producing types (`SurfaceEventType` — `user/message`, `assistant/message`, `tool/result`) carry surface metadata declaring how they join the ordered derived surface. See the [session surface Agent Note](../../.agents/notes/implemented/architecture/2026-06-18-session-surface.md).

### `SurfaceEventType` — the message-producing subset of event types

```ts type-equiv
/**
 * The subset of {@link SessionEventType} values whose events produce LLM
 * messages and are eligible to appear on the ordered surface. Only these
 * event types may carry {@link SurfaceOp} and {@link SessionEvent.sourceEventSeqs}.
 */
type SurfaceEventType =
  | 'user/message'
  | 'assistant/message'
  | 'tool/result'
```

### `SurfaceOp` — how an event entered the surface

```ts type-equiv
/**
 * How a session event entered the ordered surface. Only valid on
 * {@link SurfaceEventType} events.
 *
 * - `'append'`: added to the tail — normal path for user/assistant/tool
 *   messages.
 * - `{ op: 'replace', start, end }`: replaces surface nodes from `start`
 *   (inclusive) through `end` (inclusive) with this node. Both must exist as
 *   surface nodes in the current surface. `start === end` replaces a single
 *   node. The node's {@link SessionEvent.sourceEventSeqs} must include every
 *   shadowed surface node. Used by compaction; any surface-replacing producer
 *   may use it.
 */
type SurfaceOp =
  | 'append'
  | { op: 'replace'; start: number; end: number }
```

`'append'` is the normal tail-append path. `replace` shadows surface entries from `start` through `end` inclusive (both must be valid surface seqs; `start === end` replaces a single entry) and inserts the new event in their place.

### `SurfaceIntent` — the parameter to `session.append()`

```ts type-equiv
/**
 * Surface placement and cited source-event seqs for {@link Session.append}. Required on
 * message-producing events and forbidden on log-only events.
 */
interface SurfaceIntent {
  surfaceOp: SurfaceOp
  /**
   * Complete set of known source-event seqs. `assistant/message` may use a
   * present empty array for a known empty provider stream; when the field is
   * absent, the event does not record which earlier events produced the message.
   * Other surface events require a non-empty set when this field is present.
   */
  sourceEventSeqs?: number[]
}
```

Required for `SurfaceEventType` events — every message-producing event must declare how it joins the surface, the sole source of derived model history. A human-facing transcript is the other projection and reads the log's append-origin events instead, because the surface deliberately shadows the ranges a replacement summarizes (`isAppendSurfaceEvent` in [dsh-session](../../packages/core/session/README.md)). Non-surface types reject it at compile time.

Only `assistant/message` may carry a present empty `sourceEventSeqs`; when the field is absent, the event does not record which earlier events produced the message, and the provider may still have emitted chunks.

### `SessionSurface` — the live readonly surface projection

`Session.surface` returns the session's stable `SessionSurface` view. The same incremental manager validates append candidates before commit and advances this projection from committed events; callers can observe membership and replacement generation but cannot invoke validation.

`SurfaceManager(log, baseSeq?)` can instead fold a contiguous loaded window whose first event has the absolute sequence `baseSeq`. Every event remains contiguous in that absolute sequence space, and a replacement that crosses the window head fails because its declared range is absent.

```ts type-equiv
/** Readonly live projection of the message-producing session events. */
interface SessionSurface {
  /** Current surface event sequences in model-visible order. */
  readonly nodes: readonly number[]
  /** Monotonic count of committed positional replacements. */
  readonly replaceGeneration: number
}
```

### `SurfaceFoldReplacement` and `SurfaceFoldResult` — a complete surface replay

`foldSurface(events)` returns detached current event sequences together with the actual sequences shadowed by each declared replacement range. The live manager uses the same transitions without retaining replacement history. Its `replaceGeneration` increments for each committed replacement so incremental consumers can distinguish pure tail growth from a rewrite.

```ts type-equiv
/** One replacement operation observed while folding a session surface. */
interface SurfaceFoldReplacement {
  /** Seq of the event that replaced the prior surface range. */
  seq: number
  /** Declared inclusive start seq of the replaced surface range. */
  start: number
  /** Declared inclusive end seq of the replaced surface range. */
  end: number
  /** Actual surface entries removed by the operation, in surface order. */
  shadowedSeqs: number[]
}
```

```ts type-equiv
/** Complete result of replaying the surface operations in a session log. */
interface SurfaceFoldResult {
  /** Current surface event sequences in model-visible order. */
  nodes: number[]
  /** Replacement operations in event order. */
  replacements: SurfaceFoldReplacement[]
}
```

## `Session` public API

The body-stripped declaration keeps the plain class's detached factory, state accessors, append method, and history projections synchronized with source. Store operations remain in the generated [`ctx.sessions` section](#ctxsessions--sessionstore).

Reading `events` explicitly materializes a complete, frozen, independent array in absolute sequence order. A caller-held snapshot stays readable after the history backend closes and never grows on later appends. A windowed Session caches this array only through `WeakRef`; it reuses a surviving snapshot until append invalidates the cache, and otherwise rebuilds it. Non-windowed Sessions retain the strong snapshot cache.

`eventAt(seq)` resolves one event on demand without materializing the full array. Windowed historical payloads are cached in `Map<number, WeakRef<SessionEvent>>`, so payloads without other strong references can be collected after callers release their snapshots; later uncached reads require the history backend. Map metadata still grows with the historical sequences accessed. Agent inbox replay still reads complete history, and synchronous full-history materialization still incurs its peak allocation; total memory is not strictly bounded by the window. Checkpoint hash verification also retains physical-prefix I/O; see the [checkpoint decision](../../.agents/notes/implemented/feature/2026-09-09-checkpoint-window-fold.md).

A session restored through a window keeps only the events after its base sequence resident. Live code asks it for stored history through `latestEvent(types, beforeSeq?)`, `hasEvent(type)`, `countOfEvent(type)`, `readEvents(fromSeq, toSeq, visit)`, and `eventsFrom(fromSeq)`, which answer from resident memory and the per-type facts the window's boundary state carries and otherwise stream or walk back through storage; `historicalReadCount` reports how many events before the window were read. `events` keeps its complete-log meaning and belongs on explicit user-driven paths only. `turnBoundaryState()` is the state captured when a completed turn published its `turn/end`, including every service state stored through `setCheckpointState(key, value)` during that publication; a restored window hands those states back through `checkpointState(key)`.

```ts public-api
/**
 * An event-sourced session: an append-only log of {@link SessionEvent}s.
 *
 * Plain class (not a Service) — create live instances via
 * `ctx.sessions.create()` and detached instances via {@link create}.
 * Seeding with an existing event log replays/forks a session.
 * @typert object
 */
declare class Session {
  /** The ordered surface over this session's event log. */
  get surface(): SessionSurface;
  /**
     * Detached, deep-frozen creation metadata (format version, cwd, lineage,
     * seed boundary). Supplied by the store via `ctx.sessions.create()`. When a
     * `Session` is created without a store-owned header, a minimal header is
     * synthesized (stamped with the current {@link SESSION_FORMAT_VERSION}) so
     * `session.header` is always present. Kept out of the event log — it is a
     * storage concern, not replayable conversation state.
     */
  readonly header: SessionHeader;
  /** The session identity, derived from its durable header's single copy. */
  get id(): SessionId;
  /**
     * The first seq appended IN THIS PROCESS: the length of the constructor
     * seed (0 without one). Events with smaller seq values entered through
     * construction — replay, fork, or resume — and were never published on the
     * `session/event` firehose (constructor seeds do not emit), so consumers
     * that replay the log as a publication substitute (telemetry adoption)
     * start here. Distinct from `header.seedLength`, the DURABLE fork-lineage
     * boundary: a resumed session's constructor seed is its full stored log,
     * while its header keeps the original fork value — this field is the
     * in-process construction fact.
     *
     * Not persisted itself: a seeded session projects it into the log as the
     * `session/end-seed` event, which is what a consumer reading STORED history
     * reads. Locate the LAST such event, not necessarily one at this seq — a
     * seed already ending in one is not re-marked, so reopening an untouched
     * session leaves that event at a smaller seq than `firstLiveSeq`. Prefer
     * this field in-process: it is exact before the marker reaches storage.
     *
     * When this lifecycle appends the marker, it occupies this seq before the
     * store attaches and therefore does not publish either. Otherwise this seq
     * holds an ordinary published write.
     */
  readonly firstLiveSeq: number;
  /** Absolute sequence of the first resident event in this instance. */
  get firstResidentSeq(): number;
  /**
     * Create a detached session by validating and snapshotting borrowed seed
     * events and storage metadata.
     * @param id - session identity.
     * @param seed - optional borrowed replay or fork events.
     * @param header - optional borrowed storage metadata.
     * @param projections - pure interpreters for plugin-owned message changes.
     * @returns a detached session.
     */
  static create(
      id: SessionId,
      seed?: readonly SessionEvent[],
      header?: SessionHeader,
      projections?: readonly SessionMessageProjection[],
    ): Session;
  /**
     * Restore a detached session by taking ownership of fresh persistence values.
     * The storage format, event envelopes, sequence continuity, surface transitions,
     * and header fields are validated before the restored objects are frozen.
     * @param id - restored session identity.
     * @param seed - fresh detached events whose ownership is transferred.
     * @param header - fresh detached metadata whose ownership is transferred.
     * @param history - optional absolute-sequence resolver for a windowed seed.
     * @param surface - optional surface state already folded at the window boundary.
     * @param projections - pure interpreters for plugin-owned message changes.
     * @param boundary - optional state the live session captured at the window boundary.
     * @returns a restored detached session.
     */
  static fromRestore(
      id: SessionId,
      seed: readonly SessionEvent[],
      header: SessionHeader,
      history?: SessionHistorySource,
      surface?: { readonly nodes: readonly number[]; readonly replaceGeneration: number },
      projections?: readonly SessionMessageProjection[],
      boundary?: SessionBoundaryState,
    ): Session;
  /**
     * An immutable snapshot of the append-only event log. The snapshot is reused
     * until the next append; a previously returned array does not grow later.
     * Events and their nested data are deep-frozen at acceptance, so neither a
     * cast nor ordinary JavaScript can rewrite durable history.
     */
  get events(): readonly SessionEvent[];
  /**
     * Resolve one event by its absolute sequence without requiring a full snapshot.
     * @param seq - absolute event sequence to resolve.
     * @returns the event at `seq`, or `undefined` when it is outside the log.
     */
  eventAt(seq: number): SessionEvent | undefined;
  /**
     * Return the resident suffix at an absolute sequence without expanding a historical prefix.
     * @param fromSeq - absolute sequence at which the resident suffix starts.
     * @returns immutable resident events from `fromSeq` through the current end.
     */
  eventsFrom(fromSeq: number): readonly SessionEvent[];
  /**
     * Per-type facts about every event of this session so far, stored or resident.
     * @returns counts and last positions by event type.
     */
  get historySummary(): SessionHistorySummary;
  /**
     * How many events of one type the session holds.
     * @param type - event type to count.
     * @returns the number of such events, stored or resident.
     */
  countOfEvent(type: string): number;
  /**
     * Whether the session holds at least one event of one type.
     * @param type - event type to look for.
     * @returns whether such an event exists, stored or resident.
     */
  hasEvent(type: string): boolean;
  /**
     * The latest event of any of the given types. Only the returned event is
     * read from storage; nothing else before the window is touched.
     * @param types - event types to accept.
     * @param beforeSeq - optional exclusive upper bound; defaults to the log end.
     * @returns the latest matching event, or undefined when none exists.
     */
  latestEvent(types: readonly string[], beforeSeq?: number): SessionEvent | undefined;
  /**
     * Visit the events of `[fromSeq, toSeq)` in sequence order. Resident events
     * come from memory; events before the window come from storage, streamed
     * when the source can seek and resolved one by one otherwise.
     * @param fromSeq - first absolute sequence to visit.
     * @param toSeq - exclusive end of the range.
     * @param visit - receives each validated, immutable event.
     */
  readEvents(fromSeq: number, toSeq: number, visit: (event: SessionEvent) => void): void;
  /** How many events before the window this instance has read from storage. */
  get historicalReadCount(): number;
  /**
     * Store a service-owned state for the turn boundary being published. Services
     * call it from a `session/event` listener while that boundary's `turn/end` is
     * published; a state stored at any other moment never reaches a boundary.
     * @param key - the contributing service's name.
     * @param value - the state; it must be losslessly JSON-serializable.
     */
  setCheckpointState(key: string, value: unknown): void;
  /**
     * The state a contributing service stored for the boundary this window
     * starts at.
     * @param key - the contributing service's name.
     * @returns the stored state, or undefined outside a window or when none was stored.
     */
  checkpointState(key: string): unknown;
  /**
     * The latest completed-turn boundary this instance published through, with
     * the surface and service states in force there.
     * @returns the boundary, or undefined before this instance completes a turn.
     */
  turnBoundaryState(): SessionTurnBoundary | undefined;
  /**
     * The boundary state a completed turn would have captured at `baseSeq`,
     * computed from a fully resident log. No service contributes to it.
     * @param baseSeq - the first sequence after a completed turn.
     * @returns the boundary state, or undefined when it cannot be derived exactly.
     */
  boundaryStateAt(baseSeq: number): SessionTurnBoundary | undefined;
  /** The next event's sequence number — the window base plus the log length (the contiguity contract). */
  get seq(): number;
  /**
     * During a tuple-array append's publication, the member being delivered to
     * `session/event` observers right now; undefined at every other time.
     * Observers use it to tell which batch member they are seeing, since each
     * is delivered only after the complete batch has entered the log.
     */
  get currentBatchPublication(): SessionEvent | undefined;
  /**
     * Append one typed event to the log and synchronously notify observers via
     * the store-owned, module-private publication hooks. The hot path never blocks
     * on I/O — persistence plugins buffer asynchronously. Once the event enters
     * the log, the append is committed: observer failures are logged and
     * contained per listener, so they do not change the return value or prevent
     * later listeners from observing the same accepted event.
     *
     * @param type - The event type (key of {@link SessionEventMap}).
     * @param data - The event payload; must be JSON-serializable.
     * @param opts - Surface metadata: `surfaceOp` controls how the event enters
     *   the ordered surface; `sourceEventSeqs` lists the seq numbers of earlier
     *   events this one derives from. REQUIRED for
     *   {@link SurfaceEventType} events (every message-producing event must
     *   declare how it joins the surface, the sole source of derived model
     *   history) and
     *   rejected by the compiler for non-surface types like `turn/start` or
     *   `assistant/chunk`.
     * @returns the logged event — its assigned `seq`/`time` plus the SNAPSHOT of
     *   `data` that entered the log, so reading `event.data` back sees the logged
     *   value, never the caller's still-mutable input.
     * @throws if `data` or surface metadata is not losslessly JSON-serializable
     *   (BigInt, function, symbol, undefined, negative zero, non-finite number,
     *   circular reference, sparse array, or an exotic object such as
     *   Map/Set/Date/class instance), or when the candidate violates the
     *   canonical surface contract (marker shape and eligibility, unique
     *   earlier source-event references, positional replacement validity, and complete
     *   shadowed-node coverage). One recursive pass reads, validates, and
     *   copies each nested value once, so a stateful getter cannot supply one value
     *   to validation and another to storage. The event log is the durable source
     *   of truth, so a bad event fails at the append site rather than later during
     *   a backend flush. A synchronous internal dispatch validation failure or an
     *   append reentered while this acceptance/publication boundary is open also
     *   rejects before the log changes.
     */
  append<T extends SessionEventType>(
      type: T,
      data: SessionEventMap[T],
      ...opts: T extends SurfaceEventType ? [opts: SurfaceIntent] : []
    ): SessionEvent<T>;
  /**
     * Append a whole batch of typed events as one publication: every member is
     * validated and snapshotted first, then the complete batch enters the log
     * and its members are delivered to `session/event` observers in order, under
     * a single publication envelope ({@link currentBatchPublication} names the
     * member in flight). A rejected member rejects the whole batch before the
     * log changes.
     * @param inputs - the batch, in log order.
     * @returns the logged events, in input order.
     */
  append(inputs: readonly SessionEventInput[]): readonly SessionEvent[];
  /** Implementation signature of the two `append` overloads above. */
  append(
      type: SessionEventType | readonly SessionEventInput[],
      data?: SessionEventMap[SessionEventType],
      ...opts: [opts?: SurfaceIntent]
    ): SessionEvent | readonly SessionEvent[];
  /**
     * The {@link EpochHeader} in force after the log's last header event — the
     * header the NEXT request will be compared against — or undefined before
     * the first `request/header` snapshot. The live, incrementally-maintained
     * form of `foldRequestHeader(session.events)`: each header event is folded
     * once, when first seen, so a per-step read costs O(new events).
     * @returns the folded header, or undefined when no header event exists yet.
     */
  requestHeader(): EpochHeader | undefined;
  /**
     * Return the latest resolved route metadata, or `undefined` before the first
     * `request/context` event. Each event is folded once.
     * @returns the latest immutable route metadata.
     */
  requestContext(): RequestContext | undefined;
  /**
     * Derive the LLM message history by walking the ordered sequences of
     * message-producing events maintained by `surfaceOp` markers. The
     * surface is the single source of derived history: every message-producing
     * append records its `surfaceOp`, so a raw event with no marker (a chunk, a
     * turn boundary) is correctly absent, and a compaction `replace` deletes the
     * shadowed nodes from the derivation. The projection rules are
     * {@link deriveEventMessage}, folded per node, then the registered
     * {@link SessionMessageProjection} interpreters rewrite messages named by
     * plugin-owned decision events (model-visible projections such as
     * `image/offload`); projections supplied at construction stay fixed for the
     * session's life.
     *
     * CACHED: each surface node is projected exactly once, when first seen — a
     * call costs O(new nodes), and a surface rewrite (a `replace`;
     * {@link SessionSurface.replaceGeneration}) rebuilds. The returned array is
     * a fresh snapshot per call (later appends never grow an array a caller
     * already holds); the `Message` objects in it are SHARED and **deep-frozen**.
     * Their content reuses the already frozen durable event data, so the cache
     * needs no second deep clone and consumers still cannot mutate the log.
     * @returns a fresh array of the shared, frozen derived history.
     */
  deriveMessages(): Message[];
  /**
     * Read a current surface message with all durable projections applied.
     * @param seq - absolute sequence of the surface event.
     * @returns the projected message, or undefined for a shadowed or empty node.
     */
  projectedMessageAt(seq: number): Message | undefined;
  /**
     * Instance face of the pure per-node `deriveEventMessage` export from
     * `surface.ts`.
     * @param event - the event to project.
     * @returns the derived message, or null when the event produces none.
     */
  deriveEventMessage(event: SessionEvent): Message | null;
}
```

## Derived history: `deriveMessages()` and `deriveEventMessage()`

`Session.deriveMessages()` projects the event log into the `Message[]` the model sees — cached (each surface node projected once, when first seen; a surface rewrite rebuilds) and frozen (a fresh array per call over shared, deep-frozen messages, so mutating logged history through a projection is unrepresentable). `deriveEventMessage(event)` is the per-node pure function the fold applies — public so external reconstructors and the dev invariant project a log prefix with exactly the same rules and cannot disagree with the cache. The projection rules:

- `user/message` → a user message carrying exact `content`; an optional envelope remains log-only display metadata.
- `assistant/message` → an assistant message with the provider and model that produced it plus optional adapter-private replay state. Raw `assistant/chunk` events are replay/UI data and are **skipped** in derivation (the assembled message is authoritative). An **empty-content** `assistant/message` is also skipped — a max-tokens step cut off with no content still records an `assistant/message` to hold its usage, provider, and model, but a content-less assistant turn must not enter the provider transcript.
- `tool/result` → a user message carrying a `tool-result` block.
- `user/message` (injected context, i.e. non-`user` source) → a user-role message carrying its `content` verbatim at its chronological position; its typed source names the producer and carries any producer-specific data.

Everything else (`turn/*`, `step/*`, the log-only `llm/wire-attempt` and `llm/reasoning-drop`, plugin-owned `llm/retry`) is structural and does not project into a message. Token accounting reads per-step `assistant/chunk { type: 'usage' }` records and treats `assistant/message.usage` as the committed-step fallback when no usage chunk exists; failed model-request attempts have no assistant message, so their usage chunk is the durable accounting record. Because this unreleased format intentionally has no compatibility promise, seed/load validation rejects request headers and assistant messages that omit provider/model instead of guessing a route for historical data.

### Message projections

`Session.create`/`Session.fromRestore` accept an optional list of [`SessionMessageProjection`](#ctxsessions--sessionstore) objects — `{ type, project(event, context) }` — fixed at construction. After the base fold records each node's derived message, each projection re-walks the log tail for its own event type and may return replacement messages keyed by node seq; a changed replacement rebuilds the derived array from the composed map, and a surface rewrite replays the whole projection history. `SessionStore.registerMessageProjection(type, …)` registers projections for store-created sessions (duplicate types throw; the disposer unregisters). [`dsh-compaction-image-offload`](../../packages/compaction/compaction-image-offload/README.md) is the current owner: its `image/offload` projection renders the durable offload stub in place of the targeted image blocks, keeping every other block position — and therefore the KV-cache prefix — stable. Projections change only what `deriveMessages()` returns; `deriveEventMessage(event)` and display surfaces keep the original messages.

<a id="prompt-origin"></a>

## Prompt origin

A human prompt's `user/message` source may carry an `origin` that names the channel the prompt entered through. The producers declare their own channel: the web client sends `web`, the headless CLI runner builds its in-process message with `cli`, and the chat bridge sends `bot` with the IM platform and the sender's platform user id, never a display name. ACP, subagents, and `commands/execute` declare none, so their messages are logged without an origin.

```ts type-equiv
/**
 * The channel a prompt declares it entered through: a browser, a terminal
 * command line, or an IM bot. A `bot` origin names the IM platform and the
 * platform's unique id of the sender; that id is all the model may ever learn
 * of the sender, and a display name never rides here.
 */
interface PromptOrigin {
  channel: 'web' | 'cli' | 'bot'
  platform?: string
  platformUserId?: string
}
```

`session.prompt` validates the declared shape (a `bot` origin carries `platform` and `platformUserId`, `web` and `cli` carry neither) and asks the [`llm/prompt-origin`](llm-streaming.md#llmprompt-origin--waterfall) waterfall with the caller's principal, the session, and the declared origin. The innermost resolution logs `web` and `cli` as declared and refuses `bot`, so a `bot` origin is logged only when a listener vouches for its caller; a refusal answers the prompt with `origin-not-allowed`. [`chat-manager`](../../packages/chat/chat-manager/README.md#prompt-origin) is that listener: it accepts `bot` for the bridge Grant alone and decides whether the model may learn the sender.

```ts type-equiv
/**
 * The origin logged on a user message. `modelVisible` is decided by the Host
 * when the prompt is admitted and is the only condition under which a request
 * projection may name the sender to the model; the field itself never reaches
 * the model as a field.
 */
type DurablePromptOrigin = PromptOrigin & { modelVisible?: boolean }
```

```ts type-equiv
/**
 * The caller behind one declared prompt origin: an authenticated grant or the
 * loopback bypass, reduced to what an origin resolver may read.
 */
type PromptOriginPrincipal = { readonly kind: 'grant'; readonly grantId: string } | { readonly kind: 'bypass' }
```

```ts type-equiv
/** One declared origin the Host is about to log, with the caller that declared it. */
interface PromptOriginRequest {
  /** Host-verified identity of a network caller; absent for an in-process caller. */
  readonly principal?: PromptOriginPrincipal
  readonly sessionId: Branded<'SessionId'>
  /** The declared origin, after its request shape was validated. */
  readonly origin: PromptOrigin
}
```

What the listener returns is stored on the logged user message's source as additive durable JSON: `SESSION_FORMAT_VERSION` stays `0`, the `user/message` payload text is unchanged, and the decision is fixed at admission, so a later change never rewrites a logged message. The origin never reaches the model as a field. When `modelVisible` is `true`, the manager's `user/message` message projection opens the first text block of that message with `[User <platformUserId> from <Platform>]\n`; the raw logged message stays unchanged, `deriveEventMessage(event)` returns it unmarked, and sessions that were live when the projection registered keep the projections they were constructed with.

## Live-session fork API

`ctx.sessions.create(id, { seed, meta })` is the low-level replay/fork primitive. For ordinary live-session forks, `SessionStore` exposes one policy API:

- `fork(source, boundary?, childSessionId?)` accepts a live `Session` object or live `SessionId`, selects source events through the inclusive `boundary` seq (default: current last event), requires the selected prefix to end outside an open turn, then creates a live child session with deep-cloned seed events plus child metadata (`parentSession`, `seedLength`, and inherited `cwd`).

An explicit `boundary` lets callers fork from any stable between-turn position, including a previous `turn/end` or a later standalone log-only event, even if the source has newer events or an open current turn. The API rejects a prefix that ends inside an open turn instead of clipping silently. Broader execution-relation sanity stays in the existing `dsh-invariants` plugin and persistence repair path rather than being duplicated in `fork()`. `dsh-subagent-fork-in-process` keeps its completed-prefix clipping because tool-time delegation usually starts while the parent turn is open; ordinary session branching should make the requested boundary explicit.

## Why a turn ended: `TurnEndReasonMap`

`turn/start` has no trigger field. The entered `user/message` batch records what entered each step, `llm/retry` records request recovery, and idle injection remains pending until a waking delivery reaches a later pre-step. Live turns retain the typed [`AgentCancelCause`](core.md#the-agent-handle) that stopped the driver; persistence uses the additional `{ kind: 'legacy' }` cause only when importing a supported coarse cancellation record that did not store its caller.

```ts type-equiv
/** Durable cancellation cause, including imports whose original coarse record carried no cause. */
type TurnEndCancelCause = AgentCancelCause | { readonly kind: 'legacy' }
```

```ts type-equiv
/**
 * Why a turn ended. Merge-extensible sum type.
 */
interface TurnEndReasonMap {
  completed: { kind: 'completed' }
  /** A cancellation request interrupted the live turn. */
  aborted: { kind: 'aborted'; reason: TurnEndCancelCause }

  blocked: { kind: 'blocked' }
  /**
   * The turn failed. `error` is always a structured failure: the `LlmError`
   * facts verbatim, or `{ message: errorChain(error), code: 'UNKNOWN' }`
   * flattened from any other error.
   */
  error: { kind: 'error'; error: LlmFailure }
  /** A cut-off step the loop did not continue reached its output-token ceiling; later steps do not downgrade it. */
  'max-tokens': { kind: 'max-tokens' }
  /**
   * A persistence backend closed a crash-orphaned turn on reload. The loop never
   * emits this marker, and the events recorded before the crash remain intact.
   */
  interrupted: { kind: 'interrupted' }
}
```

`max-tokens` mirrors the model-call `FinishReason` of the same name: a cut-off step the loop did not continue makes the whole turn end `max-tokens` rather than `completed`, and later steps, including one a plugin forces through steering, do not downgrade it (the cut-short fact wins over a later continuation), so a consumer can tell a clean stop from a truncated one. A step the loop continues behind its output-cap notice is not recorded as a turn ending. Cancellation and errors remain distinct outcomes. `interrupted` is the one reason no loop emits—it is synthesized by crash recovery (see [persistence.md](persistence.md)). The map is merge-extensible.

## Execution enclosure and standalone events

A turn encloses one model-loop execution, not the whole session log. AgentLoop records injected `user/message` events only from entering pre-step batches inside a turn; plugin-owned log-only events may still appear between `turn/end` and the next `turn/start`, consuming event seqs without incrementing turn numbers. Persistence admits every contiguous accepted event into a bounded durable batch, while crash repair closes only a genuinely open trailing turn. A producer that needs an immediate durability barrier explicitly awaits `ctx.sessions.flush(session)`.

The optional `dsh-session/invariant` companion enforces the relations owned by core: turn and step numbering, execution-event enclosure, and same-step tool call/result pairing. Merge-extensible event relations belong to the plugin that declares them, so core does not reject an unknown event merely because no turn is open. See [the standalone-event decision](../../.agents/notes/implemented/simplification/2026-07-28-remove-synthetic-log-only-turns.md).

## The end-seed boundary: `session/end-seed`

A seeded session — resume, fork, or replay — appends this log-only event immediately after its constructor seed, as its first live write. Events before it have smaller seq values and came from the seed. It is the durable projection of `firstLiveSeq`: that field answers where this lifecycle's writes start for a consumer holding the object, while the event answers the same question for one holding only stored bytes. The payload is empty, so position and `time` carry the whole meaning, and it produces no message. `Session`'s constructor is the only legitimate writer.

An explicitly supplied empty seed writes `session/end-seed` at seq 0, which distinguishes an empty resumed session from a fresh one. A seed already ending in `session/end-seed` is not re-marked, so reopening an untouched session does not grow its log per pickup. Locate the LAST `session/end-seed` in stored history rather than assuming one exists at `firstLiveSeq`: after a pickup with no work, the event has a smaller seq than the next lifecycle's `firstLiveSeq`.

It exists because seed history and live work are otherwise byte-identical, which defeats any plugin owning a standalone open/close bracket: an unmatched `compaction/start` reads the same whether the writer crashed mid-compaction or is compacting right now. An opening marker before `session/end-seed` came from the constructor seed and belongs to an ended lifecycle, whatever ended it (a crash, a succeeding process, or a fork out of a still-running parent), so its owner may treat it as dead. That covers only brackets *this* session inherited: a concurrently live session holding an open bracket over the same history has its own boundary elsewhere, so tolerating concurrent writers needs a liveness signal beyond the log. Core writes the boundary and reads nothing from it — a bracket's vocabulary stays with its owning plugin, which is why crash repair closes turn/step/tool boundaries and never `compaction/*`.

Consumers that order Sessions by human activity exclude this boundary: picking a Session up is not work, so ordering by the log tail would float every opened Session to the top.

## Plugin-contributed log-only events

A plugin may declaration-merge extra `SessionEventMap` types. These are **log-only**: NOT `SurfaceEventType`s (they carry no `surfaceOp` and contribute nothing to derived history). Their owner decides whether they belong to an open execution turn or may stand between turns, and enforces any relation in its own invariant companion. The generated [persistence log event catalog](../persistence-catalog.md) enumerates every core and plugin-contributed event with its payload, surface badge, and declaration site; the compaction seam's `compaction/*` semantics are discussed on [compaction.md](compaction.md).

When several events in one plugin-owned family assemble into one Web Client Conversation Node, every start, update, result, resource, or interruption event in that family carries or independently derives the same stable business id. This requirement applies to correlated Node families, not to every Session event; it lets the client group each event without guessing from adjacency or scanning history. See the [Conversation Node cookbook](../cookbook/adding-a-conversation-node.md).

The hook bridges' `hook/invoked` / `hook/result` pairs (from `@deepseek-ai/dsh-hook-protocol`) correlate by `handlerId`. `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, and `Stop` fire inside the loop's open turn, so their `hook/*` records are turn-enclosed by construction. `SessionStart` gets no `hook/*` record because it runs before turn 1; its context remains pending in the inbox until a waking delivery opens a turn (see [the hook-bridges Agent Note](../../.agents/notes/implemented/feature/2026-06-30-hook-bridges.md)).

## Durability contract

What a persistence backend relies on: the durable log persists every event losslessly, **including** `assistant/chunk` — `seq` must stay contiguous, so chunks cannot be filtered out of the canonical log. A backend may choose its own storage encoding for an event batch as long as `load` returns the exact appended events (the JSONL backend's default packed chunk rows are such an encoding — see [persistence.md](persistence.md)). All `event.data` must be JSON-serializable; `Session.append` enforces this at the source (throwing on non-serializable data), so a bad event never enters the log and `session.events` always equals what a backend can persist. Adding an event type that carries non-serializable data, corrupts core execution nesting, or violates its owner's declared relation is a breaking change to the on-disk format.

The backends that consume this contract are on [persistence.md](persistence.md).

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxcontextreset--contextresetservice"></a>

### `ctx.contextReset` — `ContextResetService`

Whole-surface context reset. A successful run replaces every current surface node with one checkpoint marker and leaves the shadowed history in the log. Load one instance per context as `ctx.contextReset`.

```ts cordis-catalog
/**
 * Explicitly reset the model context even while the log keeps growing.
 * The operation synchronously starts an idle task before any asynchronous
 * work, replaces the whole current surface in one atomic append, then waits
 * for one durability flush. Later waking prompts remain accepted in FIFO
 * order and start only after the flush settles.
 *
 * @param agent - agent whose session surface should be reset.
 * @param signal - cancellation scoped to this reset request.
 * @param sourceCommandId - initiating command identity for a manual reset.
 * @returns the reset result, or `null` when the surface is already empty.
 * @throws {@link ContextResetError} for expected busy, agent-cancellation,
 * commit-stage, or persistence failures; an aborted request preserves its
 * exact abort reason.
 */
resetNow( agent: Agent, signal: AbortSignal, sourceCommandId?: CommandId, ): Promise<ContextResetResult | null>
```

Types: [Agent](core.md) · [CommandId](commands.md)

Source: [`packages/context/context-reset/src/index.ts:79`](../../packages/context/context-reset/src/index.ts)

<a id="ctxsessionreading--sessionreadingservice"></a>

### `ctx.sessionReading` — `SessionReadingService`

Reading ledger behind `ctx.sessionReading`.

```ts cordis-catalog
/**
 * Read every record the Host holds.
 * @returns frozen copies in first-settlement order.
 */
@Remote({ requiredCapability: 'harniverse.observe' }) list(): Promise<SessionReadingListValue>

/**
 * Apply one reader action. `read` acknowledges every completed turn and
 * lowers a manual mark; `unread` raises the manual mark. A session already
 * carrying the requested state is returned unchanged and announces nothing.
 * @param sessionId - session the action addresses.
 * @param action - reader action.
 * @returns the stored record, or absence when the session holds none and `read` asked for no change.
 */
@Remote({ requiredCapability: 'harniverse.operate' }) mark(sessionId: SessionId, action: SessionReadingAction): Promise<SessionReadingMarkValue>
```

Types: [SessionId](core.md)

Source: [`packages/client/session-reading/src/index.ts:59`](../../packages/client/session-reading/src/index.ts)

<a id="ctxsessions--sessionstore"></a>

### `ctx.sessions` — `SessionStore`

In-memory session store (`ctx.sessions`).

Persistence is intentionally not implemented here — persistence plugins subscribe to `session/event` and flush on `session/flush` / dispose.

```ts cordis-catalog
/**
 * Register one message-projection interpreter for sessions this store
 * prepares afterwards. Already-live sessions keep the interpreters they
 * were constructed with; disposing the contribution removes it from later
 * preparations only.
 * @param projection - pure definition owned by the event's plugin.
 * @returns the fiber-owned disposer.
 * @throws when another definition already interprets this event type.
 */
registerMessageProjection(projection: SessionMessageProjection): () => void

/**
 * Create a session owned by the calling fiber: disposing that fiber stops
 * event notification and removes the session from the store. `options.seed`
 * populates the session with a copy of those events (replay/fork);
 * `options.meta` attaches creation metadata (validated absolute `cwd`, seed
 * and parent lineage, and delegation depth) as the immutable
 * {@link SessionHeader} (the store fills `version`/`id`/`createdAt`).
 *
 * For an agent whose session must be torn down IN ORDER with its loop (so the
 * loop's final events are published before the store attachment ends), do NOT use this
 * — fold the session lifecycle into the agent's own effect via
 * {@link prepare} + {@link enter} + {@link announce} (see
 * `dsh-agent-loop`'s creation transaction).
 *
 * @param id - the session id; omitted, the store mints `session-<n>`.
 * @param options - seed events and/or creation metadata for the header.
 * @returns the live session, already entered and announced.
 * @throws if a session with `id` already exists, metadata is not a plain
 *   lossless-JSON record with valid scalar fields, or `meta.cwd` is a
 *   non-absolute path (storage backends key directories off it).
 */
create(id?: SessionId, options?: CreateSessionOptions): Session

/**
 * Build a session WITHOUT entering it into the store — validate the id/cwd and
 * construct the {@link Session} (with its immutable {@link SessionHeader}).
 * Pairs with {@link enter} + {@link announce}: a caller that owns a composite
 * `ctx.effect` (the agent factory) folds the session lifecycle into that ONE
 * effect so a fiber unload tears the session + agent down as a single ORDERED
 * chain rather than as racing sibling effects — which would remove the publication hooks
 * before the driver's closing events commit, dropping them.
 *
 * @param id - the session id; omitted, the store mints `session-<n>`.
 * @param options - seed events and/or creation metadata for the header. With
 *   `seedSource: 'persistence'`, metadata and events must be fresh detached
 *   graphs whose ownership transfers to this call: they are validated and
 *   frozen in place through {@link Session.fromRestore}, so the caller must
 *   retain no mutable aliases.
 * @returns the constructed session, NOT yet in the store.
 * @throws if a session with `id` already exists, metadata is not a plain
 *   lossless-JSON record with valid scalar fields, or `meta.cwd` is a
 *   non-absolute path.
 */
prepare(id?: SessionId, options?: PrepareSessionOptions): Session

/**
 * Enter a {@link prepare}d session into the store: install the module-private
 * append publication hooks and add it to the store. Returns the DETACH
 * disposer (hooks + store removal). Does NOT emit `session/created` —
 * the caller yields this disposer inside its effect and THEN calls
 * {@link announce}, so a throwing `session/created` listener rolls the attach
 * back instead of leaking it.
 *
 * Re-checks the id for a duplicate: `prepare` and `enter` are public
 * cross-package primitives and a caller may interleave arbitrary work (or
 * another create) between them, so a stale prepared session must NOT overwrite
 * a live store entry of the same id — its detach disposer would later delete
 * the REAL session. The {@link create} convenience and the agent factory call
 * the two back-to-back so they never trip this, but the public API cannot
 * assume that.
 *
 * @param session - a {@link prepare}d session not yet in the store.
 * @returns the detach disposer (publication hooks + store removal). When called from
 *   a synchronous `session/created` listener, removal and disposal wait until
 *   that creation dispatch unwinds.
 * @throws if a session with this id is already in the store.
 */
enter(session: Session): () => void

/** Emit `session/created` exactly once for an {@link enter}ed session (with
 * the carrier {@link enter} captured). Separate from {@link enter} so the
 * caller can yield the detach disposer first (rollback safety — see
 * {@link enter}).
 * @param session - the entered session to announce to listeners.
 * @throws if the session is not live or its announcement already began,
 *   including a reentrant call from a creation listener. */
announce(session: Session): void

/**
 * Publish one successfully completed explicit close with per-listener
 * containment. The close owner calls this only after detach succeeds.
 * @param event - session identity retained before detach.
 */
emitClosed(event: SessionClosedEvent): void

/**
 * Dispatch the awaited `session/flush` durability checkpoint for `session`,
 * with the carrier captured at {@link enter}. THE flush entry point: the
 * store owns the carrier, so callers (the checkpoint policy's per-request
 * barrier, goal-round-driver's idle checkpoint, teardown drains, and consumers
 * that flush themselves before reading storage) must come through here
 * rather than dispatch a raw `ctx.parallel('session/flush', …)` — one owner,
 * one spelling, and the scoped-dispatch invariant can pin it.
 * @param session - the session whose buffered events must reach durable storage.
 * @returns whether at least one durability listener participated, after every
 *   listener has settled successfully.
 * @throws the first registered listener failure after every listener settles.
 */
async flush(session: Session): Promise<boolean>

/**
 * Look up a live session.
 * @param id - the session id to look up.
 * @returns the session, or undefined when no live session has that id.
 */
get(id: SessionId): Session | undefined

/**
 * All live sessions, in creation order.
 * @returns a fresh array; mutating it does not affect the store.
 */
list(): Session[]

/**
 * Create a live child session from a stable prefix of a live source.
 * `boundary` is an inclusive source event seq; omitted means the source's
 * current last event. The selected slice may end with a between-turn event
 * but must not end inside an open turn.
 *
 * @param source - Live source session object or id.
 * @param boundary - Inclusive source event seq to fork through; omitted means
 *   the source's current last event, and omitted on an empty source forks an
 *   empty child.
 * @param childSessionId - Optional child session id; omitted delegates to
 *   `SessionStore`'s id policy.
 * @returns The created live child session.
 */
fork(source: SessionForkSource, boundary?: number, childSessionId?: SessionId): Session
```

Types: [CreateSessionOptions](persistence.md) · [PrepareSessionOptions](persistence.md) · [SessionId](core.md)

Source: [`packages/core/session/src/index.ts:1412`](../../packages/core/session/src/index.ts)

<a id="ctxworkingdirectory--workingdirectoryservice"></a>

### `ctx.workingDirectory` — `WorkingDirectoryService`

One owner for each session's effective directory and its model-visible changes.

```ts cordis-catalog
/**
 * Read the committed directory without filesystem I/O.
 * @param session - session whose directory is requested.
 * @returns its effective absolute directory.
 */
get(session: Session): string

/**
 * The directory the session's own log names, without the deployment
 * default: its last committed change, else its header cwd. Consumers that
 * own a fallback of their own — the sandbox policy root — derive from this
 * so their boundary follows a logged change and nothing else.
 * @param session - session whose directory is requested.
 * @returns the logged directory, or `undefined` when the session names none.
 */
directoryOf(session: Session): string | undefined

/**
 * Validate the current directory and restore the original project when it
 * disappeared. A session that never recorded a change commits its implicit
 * starting directory so replay and resume carry it.
 * @param agent - live agent owning the session.
 * @param signal - cancellation for filesystem inspection.
 * @returns the existing directory; recovery is committed before fulfillment.
 * A notice failure is warned without reverting the committed state.
 * @throws when neither the current nor the original directory exists.
 */
ensure(agent: Agent, signal?: AbortSignal): Promise<string>

/**
 * Change one session's directory. The sandbox policy derives a session's
 * `workspace-write` root from the committed directory at each resolution, so
 * the writable boundary moves with it; operations and processes that already
 * resolved their policy keep it.
 * @param agent - live agent owning the session.
 * @param path - absolute path or a path relative to the current directory.
 * @param signal - cancellation before the durable change.
 * @returns the canonical absolute directory, committed before fulfillment.
 * @throws when the requested path is not an existing directory.
 */
set(agent: Agent, path: string, signal?: AbortSignal): Promise<string>
```

Types: [Agent](core.md)

Source: [`packages/session/working-directory/src/index.ts:67`](../../packages/session/working-directory/src/index.ts)

<a id="session-events"></a>

### `session/*` events

<a id="sessionclosed--emit"></a>

#### `session/closed` — emit

Emitted after an explicit session-close owner successfully drains, flushes, and detaches the agent and session. This is distinct from generic disposal. Listener failures are logged and contained after the close commit point.

```ts cordis-catalog
/**
 * Emitted after an explicit session-close owner successfully drains, flushes,
 * and detaches the agent and session. This is distinct from generic disposal.
 * Listener failures are logged and contained after the close commit point.
 * @param event - retained session identity from immediately before detach.
 * @mode emit
 */
'session/closed'(event: SessionClosedEvent): void
```

Source: [`packages/core/session/src/index.ts:78`](../../packages/core/session/src/index.ts)

<a id="sessioncreated--emit"></a>

#### `session/created` — emit

Creation announcement during session publication. A synchronous throw vetoes and rolls back with a paired disposal; detach requested during dispatch is deferred. A returned-promise rejection is logged but cannot retroactively veto this synchronous boundary. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only sessions entered through that agent's context.

```ts cordis-catalog
/**
 * Creation announcement during session publication. A synchronous throw vetoes and rolls
 * back with a paired disposal; detach requested during dispatch is deferred.
 * A returned-promise rejection is logged but cannot retroactively veto this
 * synchronous boundary.
 * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners
 * receive only sessions entered through that agent's context.
 * @param session - the session just entered and announced.
 * @dshScopeScan unsupported
 * @mode emit
 */
'session/created'(this: Scoped<Session>, session: Session): void
```

Types: [Scoped](scope.md)

Source: [`packages/core/session/src/index.ts:60`](../../packages/core/session/src/index.ts)

<a id="sessiondisposed--emit"></a>

#### `session/disposed` — emit

Emitted once when an announced session leaves the store, including publication rollback, but never for an entry whose creation announcement did not begin. Listener failures are logged and contained. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`) reuses the owner scope.

```ts cordis-catalog
/**
 * Emitted once when an announced session leaves the store, including
 * publication rollback, but never for an entry whose creation announcement
 * did not begin. Listener failures are logged and contained.
 * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`) reuses the owner scope.
 * @param session - the session that is no longer live in the store.
 * @dshScopeScan unsupported
 * @mode emit
 */
'session/disposed'(this: Scoped<Session>, session: Session): void
```

Types: [Scoped](scope.md)

Source: [`packages/core/session/src/index.ts:70`](../../packages/core/session/src/index.ts)

<a id="sessionevent--emit"></a>

#### `session/event` — emit

Post-commit, fire-and-forget append feed. The listener snapshot resolves before the log push, but callbacks run after it; observer failures are logged and contained without making the committed append fail. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only events from sessions entered through that agent's context.

```ts cordis-catalog
/**
 * Post-commit, fire-and-forget append feed. The listener snapshot resolves
 * before the log push, but callbacks run after it; observer failures are
 * logged and contained without making the committed append fail.
 * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners
 * receive only events from sessions entered through that agent's context.
 * @param session - the session whose log grew.
 * @param event - the appended event, exactly as recorded.
 * @dshScopeScan unsupported
 * @mode emit
 */
'session/event'(this: Scoped<Session>, session: Session, event: SessionEvent): void
```

Types: [Scoped](scope.md)

Source: [`packages/core/session/src/index.ts:90`](../../packages/core/session/src/index.ts)

<a id="sessionflush--parallel"></a>

#### `session/flush` — parallel

Awaited parallel durability checkpoint: every listener runs and the caller awaits all of them, with no waterfall veto. Scope-filtered dispatch (`@deepseek-ai/dsh-scope`) reuses the session's owner scope.

```ts cordis-catalog
/**
 * Awaited parallel durability checkpoint: every listener runs and the
 * caller awaits all of them, with no waterfall veto. Scope-filtered dispatch
 * (`@deepseek-ai/dsh-scope`) reuses the session's owner scope.
 * @param session - the session whose buffered events must reach durable storage.
 * @dshScopeScan unsupported
 * @mode parallel
 */
'session/flush'(this: Scoped<Session>, session: Session): Promise<void> | void
```

Types: [Scoped](scope.md)

Source: [`packages/core/session/src/index.ts:99`](../../packages/core/session/src/index.ts)

<a id="sessionimported--emit"></a>

#### `session/imported` — emit

One archival import settled durably. The session is persisted but not attached in memory, so carriers that announce new sessions to clients listen here instead of `session/created`.

```ts cordis-catalog
/**
 * One archival import settled durably. The session is persisted but not
 * attached in memory, so carriers that announce new sessions to clients
 * listen here instead of `session/created`.
 * @param header - the imported archive's immutable header.
 * @mode emit
 */
'session/imported'(header: SessionHeader): void
```

Types: [SessionHeader](persistence.md)

Source: [`packages/session/session-import/src/types.ts:72`](../../packages/session/session-import/src/types.ts)

<a id="sessionreading-events"></a>

### `sessionReading/*` events

<a id="sessionreadingchanged--emit"></a>

#### `sessionReading/changed` — emit

A reading record was added or changed. The payload is empty: consumers refetch `sessionReading.list`, which stays the authoritative ledger.

```ts cordis-catalog
/**
 * A reading record was added or changed. The payload is empty: consumers
 * refetch `sessionReading.list`, which stays the authoritative ledger.
 * @mode emit
 */
'sessionReading/changed'(): void
```

Source: [`packages/client/session-reading/src/types.ts:48`](../../packages/client/session-reading/src/types.ts)
<!-- END GENERATED cordis-surface -->
