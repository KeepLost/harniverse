# 会话

[English](session.md) | 中文

[dsh-session](../../packages/core/session) 的内存事件溯源模型。`Session` 是一份由类型化 `SessionEvent` 组成的**仅追加日志**，是 agent（智能体）完整交互历史的唯一真源。LLM（大语言模型）消息历史从日志*派生*而来，从不单独存储；回放即从同一组事件重新派生。日志如何实现**持久化**（持久化 seam、后端、崩溃恢复）是兄弟文档 [persistence.md](persistence.md) 的关注点。

源码：[`packages/core/session/src/types.ts`](../../packages/core/session/src/types.ts)

## `SessionEventMap`：事件词汇

仅追加的事件类型。可通过声明合并扩展：插件通过 declaration merging 声明额外的事件类型。例如[压缩（compaction） seam](compaction.md) 添加了 `compaction/start` / `compaction/summary` / `compaction/end`，`@deepseek-ai/dsh-hook-protocol` 为钩子桥接添加了仅记录日志的 `hook/invoked` / `hook/result` 记录。与 `compaction/*` 一样，这些都不是 `SurfaceEventType`（没有 `surfaceOp`）。生成的[持久化日志事件目录](../persistence-catalog.md)列举了所有成员（核心与合并扩展的），包含其 payload、surface 标记与声明位置。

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

`UserMessage` 是普通提示词、注入上下文、steering（中途引导）与实时收件箱事件共享的带标识且冻结的 user-role 值。事件包装层只会增加事件本地的位置或结果事实；条目待处理期间，loop 只额外附加驱动器自有的路由状态。

### `TodoItem`：一条待办项

这是 `todo/write` 事件全量列表快照中的单元。它有意保持精简：一行 `content` 加一个四态 `status`（`pending`、`in_progress`、`completed`、`blocked`；没有 id、优先级或 `activeForm`）；列表在每次写入时整体替换，因此条目无需稳定标识。`blocked` 是模型为当前无法推进的任务设置的状态；当列表中每一项都是 `completed` 或 `blocked` 时，列表不再有待办工作。见 [todo_write Agent Note](../../.agents/notes/implemented/feature/2026-06-29-todo-write-tool.md)。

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

### 请求头事件：`request/header`

请求信封（即 `EpochHeader`：调用配置 + 适配器所提供默认值的标记 + 渲染后的系统提示词 + 已组装的工具 schema）会作为会话状态写入日志，因此每个对话请求都是日志的纯函数（见可重建性 Agent Note）。带有 reason `'initial'` 或 `'resume'` 的完整 `request/header` 快照记录每个 agent loop 实例的边界；之后请求发生变化时，系统会以 reason `'change'` 记录另一份完整快照。`foldRequestHeader(events)` 通过选择最新快照重建请求头。该事件不是 `SurfaceEventType`，不产生 LLM 消息。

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

规范形式：空系统提示词和空工具列表都表示为字段缺失，与请求构建方式一致。包含旧版 `request/header-delta` 事件或完整快照原因为 `fallback` 的旧版 v0 日志，会在 seed、append 和持久化加载边界被拒绝，而不会以不完整方式回放。

### 路由容量事件：`request/context`

请求所解析到的路由的上下文元数据是独立的已记录状态，在同一步骤内紧随 `request/header` 追加，且仅在提供方、模型或容量与上一条记录不同时追加。它保持在 `EpochHeader` 之外，因为该类型是 `headerEquals` 逐字段比较的重建约定。容量描述的是路由，不是请求输入，把它折叠进去会让一次容量变化被登记为请求信封的 `change`，也会把适配器元数据拉进 loop 的重建不变式。与 `request/header` 一样，它不是 `SurfaceEventType`，也不产生 LLM 消息。`session.requestContext()` 以增量方式归并最新一条记录。适配器不公布容量的路由会以缺失 `contextWindow` 的形式记录，因此新记录可以清除较早路由的容量。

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

### 网络尝试事件：`llm/wire-attempt`

`llm/wire-attempt` 在不复制对话内容的情况下记录一次实际适配器尝试。它的会话索引标识组装请求时使用的历史截点、完整请求标头和路由上下文；紧凑的网络字段保存协议参数、规范请求 fingerprint 与大小、响应状态和选定的诊断 header、耗时及归一化错误。回放可以根据引用的 Session 事件重建请求，并将再次得到的提供方状态和错误与记录结果比较。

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

### 推理链丢弃事件：`llm/reasoning-drop`

`llm/reasoning-drop` 记录适配器在服务一次请求期间上报的一次推理链丢弃，由 agent loop 在打开的步骤内追加。请求的路由无法回放更早的 assistant 推理、只能把它作为普通 assistant 文本发送时，`origin` 为 `'route'`；提供方移除了推理并在响应中说明时，`origin` 为 `'provider'`。`count` 是被丢弃的推理链条数，`reasons` 是逐字保留的提供方原因码，`api` 是上报的协议。载荷 `LlmReasoningDrop` 见 [LLM 流式页面](llm-streaming.md#the-model-request-and-result)，适配器一侧见[推理链丢弃 Agent Note](../../.agents/notes/implemented/feature/2026-12-19-reasoning-drop-visibility.md)。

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

该事件只记日志且读取时必需：它从不进入 surface，会话不变量 companion 要求它命名的轮次和步骤处于打开状态，与 `llm/wire-attempt` 的规则相同。它之所以是必需而不是 `ignorable`，是因为下一次请求的说明由这条记录派生，跳过它的读取方就无法兑现日志对模型的承诺。

提供方丢弃之后，agent loop 构建的下一次请求会以一条派生的说明作为最后一条消息。当且仅当有一次提供方丢弃记录在最后一次已派发请求组装所依据的日志快照之后，日志才欠模型这条说明；该快照即最后一条 `llm/wire-attempt` 的 `historyCutSeq`。因此比较读取的是序号而不是事件顺序；没有历史截点的网络尝试是从空日志组装的，所以任何丢弃都在它之后。提供方报告的每一次移除都会被告知，多次未告知的丢弃合并为一条说明，路由丢弃从不触发说明，因为适配器自己的降级说明已经随携带它的请求发出。说明是一条 `user` 角色消息，source 为 `plugin`。它每次构建时从日志派生，从不记入日志，因此只存在于一次请求中，恢复的会话会派生出同样的说明。

## `SessionEvent<T>`：一条日志条目

基于 `type` 的真正可辨识联合（而非独立的 `type`/`data` 联合），因此 `switch (event.type)` 能直接收窄 `event.data`，无需类型断言。`seq` 是日志中的单调递增位置（`seq = log.length`）；`time` 为 epoch 毫秒。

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

`SessionEventType = keyof SessionEventMap`。由于 `SessionEventMap` 可通过合并扩展，对 `SessionEvent` 的 switch 语句禁止使用 `assertNever`：插件添加的变体是合法的未知值；处理已知 case 后在 `default` 中放行。

对于 `assistant/message`，存在的 `sourceEventSeqs: []` 表示提供方流已知且完整地为空；旧格式或外部事件缺少该字段时，没有记录这条消息由哪些早期事件产生。agent loop 会为每次成功的模型调用写入该字段；其他 surface 事件只要包含该字段，其列表就必须非空。

## Surface 类型

三种产生消息的类型（`SurfaceEventType`：`user/message`、`assistant/message`、`tool/result`）携带 surface 元数据，用来声明它们如何加入有序的派生 surface。见 [session surface Agent Note](../../.agents/notes/implemented/architecture/2026-06-18-session-surface.md)。

### `SurfaceEventType`：事件类型中产生消息的子集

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

### `SurfaceOp`：事件如何进入 surface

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

`'append'` 是常规的尾部追加路径。`replace` 会遮蔽从 `start` 到 `end`（含两端）的 surface 条目（两者都必须是有效的 surface seq；`start === end` 时仅替换单个条目），并在原位置插入新事件。

### `SurfaceIntent`：`session.append()` 的参数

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

对 `SurfaceEventType` 事件必填：每个产生消息的事件都必须声明它如何加入 surface（派生模型历史的唯一来源）。面向人类的 transcript（文本记录）是另一个投影，读取的是日志中追加来源的事件，因为 surface 会有意遮蔽替换所概括的范围（见 [dsh-session](../../packages/core/session/README.md) 的 `isAppendSurfaceEvent`）。非 surface 类型在编译期拒绝此参数。

只有 `assistant/message` 可以携带存在但为空的 `sourceEventSeqs`；字段不存在时，该事件没有记录这条消息由哪些早期事件产生，但提供方仍可能发出过分片。

### `SessionSurface`：实时只读 surface 投影

`Session.surface` 返回会话稳定的 `SessionSurface` 视图。同一个增量管理器在提交前校验追加候选事件，并根据已提交事件推进该投影；调用方可以观察成员关系和替换代次，但不能调用校验。

`SurfaceManager(log, baseSeq?)` 也可以折叠一个连续的已加载窗口，其第一个事件的绝对序号为 `baseSeq`。每个事件在该绝对序号空间中仍保持连续；如果替换跨过窗口头部，由于其声明的范围并不存在，该替换会失败。

```ts type-equiv
/** Readonly live projection of the message-producing session events. */
interface SessionSurface {
  /** Current surface event sequences in model-visible order. */
  readonly nodes: readonly number[]
  /** Monotonic count of committed positional replacements. */
  readonly replaceGeneration: number
}
```

### `SurfaceFoldReplacement` 与 `SurfaceFoldResult`：完整的 surface 回放

`foldSurface(events)` 返回一份独立的当前事件 seq 列表，以及每个声明的替换范围实际遮蔽的 seq。实时管理器复用同一套状态转换，但不保留替换历史。每提交一次替换，其 `replaceGeneration` 就递增一次，使增量消费方能够区分纯尾部增长与重写。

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

## `Session` 公共 API

去除方法体的声明与源码中的普通类保持同步，覆盖其脱离态工厂、状态访问器、append 方法和历史投影。存储操作仍由生成的 [`ctx.sessions` 小节](#ctxsessions--sessionstore)记录。

显式读取 `events` 会立即按绝对序列顺序物化完整、冻结的独立数组。调用方持有的快照在历史后端关闭后仍可读取，也不会随后续追加增长。窗口化 Session 仅通过 `WeakRef` 缓存该数组；追加使缓存失效前会复用仍存活的快照，否则重新构建。非窗口化 Session 仍强引用缓存快照。

`eventAt(seq)` 按需解析单个事件，不物化完整数组。窗口化历史载荷缓存在 `Map<number, WeakRef<SessionEvent>>` 中，因此调用方释放快照后，没有其他强引用的载荷可以被回收；之后未命中缓存的读取仍需要历史后端。Map 元数据仍随访问过的历史序列数量增长。Agent inbox 仍回放完整历史，同步物化完整历史仍有分配峰值，因此总内存并不严格受窗口大小约束。检查点 hash 验证也仍有物理前缀 I/O；见[检查点决策](../../.agents/notes/implemented/feature/2026-09-09-checkpoint-window-fold.md)。

经窗口恢复的会话只常驻基准序号之后的事件。在线代码通过 `latestEvent(types, beforeSeq?)`、`hasEvent(type)`、`countOfEvent(type)`、`readEvents(fromSeq, toSeq, visit)` 与 `eventsFrom(fromSeq)` 向它索取已存历史，这些访问器优先用常驻内存和窗口边界状态携带的分类型事实作答，否则流式读取或回溯存储；`historicalReadCount` 报告读过多少窗口之前的事件。`events` 仍表示完整日志，只应出现在用户明确发起的路径上。`turnBoundaryState()` 是完整回合发布其 `turn/end` 时捕获的状态，包括各服务在该次发布期间通过 `setCheckpointState(key, value)` 存入的全部状态；恢复后的窗口通过 `checkpointState(key)` 把这些状态交还。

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

## 派生历史：`deriveMessages()` 与 `deriveEventMessage()`

`Session.deriveMessages()` 将事件日志投影为模型看到的 `Message[]`。它是缓存的（每个 surface 节点在首次出现时投影一次；surface 重写触发重建）且冻结的（每次调用返回一个新数组，引用共享的深冻结消息，因此通过投影修改已记录的历史在类型上不可表达）。`deriveEventMessage(event)` 是折叠所应用的逐节点纯函数，公开暴露以便外部重建器和开发不变式检查能以完全相同的规则投影日志前缀，不会与缓存产生分歧。投影规则：

- `user/message` → 一条携带确切 `content` 的 user 消息；可选 envelope 仅作为日志中的展示元数据保留。
- `assistant/message` → 一条 assistant 消息，包含生成它的提供方和模型，以及可选的适配器私有回放状态。原始 `assistant/chunk` 事件属于回放/UI 数据，在派生时会被**跳过**（组装后的消息才是权威）。**内容为空的** `assistant/message` 也会跳过：因 max-tokens 而截断且无内容的步骤仍会记录一条 `assistant/message` 来保存用量、提供方和模型，但无内容的 assistant 轮次不得进入提供方 transcript（文本记录）。
- `tool/result` → 一条携带 `tool-result` 块的 user 消息。
- `user/message`（注入上下文，即非 `user` 来源）→ 按时间顺序在相应位置生成一条 user-role 消息，并原样承载其 `content`；其类型化 source 标明生产方，并携带所有生产方专用数据。

其余所有事件（`turn/*`、`step/*`、只记日志的 `llm/wire-attempt` 和 `llm/reasoning-drop`、插件所属的 `llm/retry`）均为结构信息，不会投影为消息。token 记账读取每个步骤的 `assistant/chunk { type: 'usage' }` 记录；如果没有用量分片，则将 `assistant/message.usage` 作为已提交步骤的后备。失败的模型请求尝试没有 assistant 消息，因此其用量分片是持久化的记账记录。由于这一尚未发布的格式有意不提供兼容性承诺，seed/load 校验会拒绝没有提供方／模型的请求头和 assistant 消息，而不会猜测历史数据应走的提供方路由。

### 消息投影

`Session.create`/`Session.fromRestore` 接受一个可选的 [`SessionMessageProjection`](#ctxsessions--sessionstore) 列表 —— `{ type, project(event, context) }` —— 在构造时固定。基础折叠记录每个节点的派生消息后，各投影针对自己的事件类型重新走一遍日志尾部，可返回按节点 seq 键控的替换消息；替换发生变化时从组合后的映射重建派生数组，surface 重写会重放整个投影历史。`SessionStore.registerMessageProjection(type, …)` 为 store 创建的会话注册投影（类型重复会抛错；disposer 负责注销）。[`dsh-compaction-image-offload`](../../packages/compaction/compaction-image-offload/README.md) 是当前的所有者：其 `image/offload` 投影在目标图片块的位置渲染持久化的卸载占位文本，其余块位置 —— 因而 KV-cache 前缀 —— 保持稳定。投影只改变 `deriveMessages()` 的返回；`deriveEventMessage(event)` 与展示面保留原始消息。

<a id="prompt-origin"></a>

## 提示词来源

人工提示词的 `user/message` source 可以带一个 `origin`，用来说明提示词从哪个渠道进入。生产方各自声明自己的渠道：Web 客户端发送 `web`，headless CLI runner 为进程内构建的消息声明 `cli`，聊天桥发送 `bot` 并带上 IM 平台和发送者的平台用户 id（从不使用显示名）。ACP、subagent 和 `commands/execute` 不声明来源，因此它们的消息记录时不带来源。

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

`session.prompt` 校验声明的形状（`bot` 来源带 `platform` 和 `platformUserId`，`web` 和 `cli` 两者都不带），然后携带调用方的 principal、会话和声明的来源询问 [`llm/prompt-origin`](llm-streaming.md#llmprompt-origin--waterfall) waterfall。最内层的解析把 `web` 和 `cli` 按声明记录并拒绝 `bot`，因此只有当有监听器为其调用方担保时，`bot` 来源才会被记录；拒绝会让提示词以 `origin-not-allowed` 失败。[`chat-manager`](../../packages/chat/chat-manager/README.md#prompt-origin) 就是这样的监听器：它只为桥的 Grant 接受 `bot`，并决定模型是否可以得知发送者。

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

监听器返回的来源以只增的持久 JSON 保存在已记录的用户消息的 source 上：`SESSION_FORMAT_VERSION` 保持为 `0`，`user/message` 的载荷文本不变，决定在准入时固定，之后的变更不会改写已记录的消息。来源本身从不作为字段到达模型。`modelVisible` 为 `true` 时，管理器的 `user/message` 消息投影让该消息的第一个文本块以 `[User <platformUserId> from <Platform>]\n` 开头；原始的已记录消息保持不变，`deriveEventMessage(event)` 返回的消息不带标识，投影注册时已在运行的会话保留构造时的投影。

## 活跃会话 fork API

`ctx.sessions.create(id, { seed, meta })` 是底层的回放/fork 原语。对于普通的活跃会话 fork，`SessionStore` 暴露一个策略 API：

- `fork(source, boundary?, childSessionId?)` 接受一个活跃的 `Session` 对象或活跃的 `SessionId`，选取到 `boundary` seq（含）为止的源事件（默认为当前最后一个事件），要求所选前缀结束时没有开放轮次，然后创建一个活跃的子会话，包含深克隆的种子事件和子会话元数据（`parentSession`、`seedLength` 及继承的 `cwd`）。

显式 `boundary` 允许调用者从任意稳定的轮次间位置 fork，包括之前的 `turn/end` 或更晚的独立纯日志事件，即使源会话有更新的事件或正在进行的轮次。API 拒绝结束于开放轮次内的前缀，而不是静默截断。更广泛的执行关系健全性检查留在既有的 `dsh-invariants` 插件和持久化修复路径中，不在 `fork()` 中重复。`dsh-subagent-fork-in-process` 保留其已完成前缀截断逻辑，因为工具调用时的委托通常在父轮次仍然打开时启动；普通的会话分支应显式指定请求的 boundary。

<a id="why-a-turn-ended-turnendreasonmap"></a>

## 轮次的结束原因：`TurnEndReasonMap`

`turn/start` 没有 trigger 字段。已进入的 `user/message` 批次记录进入每个步骤的内容，`llm/retry` 记录请求恢复，idle 注入则保持待处理，直到唤醒交付抵达后续 pre-step。实时轮次会保留停止驱动器的类型化 [`AgentCancelCause`](core.md#the-agent-handle)；只有在导入受支持的粗粒度取消记录且记录未保存调用方时，持久化才使用额外的 `{ kind: 'legacy' }` 原因。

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

`max-tokens` 与模型调用中同名的 `FinishReason` 对应：循环未予续写的截断步骤会让整个轮次以 `max-tokens` 而不是 `completed` 结束，之后的步骤（包括插件通过 steering 强制继续的步骤）也不会降低它（截断事实仍优先于后续继续），让消费方能够区分正常停止和截断停止。循环在输出上限提示之后继续的步骤不会记为轮次结束原因。取消和错误仍是不同的结果。`interrupted` 是唯一不会由任何 loop 发出的原因：它由崩溃恢复合成（见 [persistence.md](persistence.md)）。该 map 可通过合并扩展。

## 执行封闭与独立事件

一个轮次包围一次模型循环执行，而不是整个会话日志。AgentLoop 只会在轮次内进入 pre-step 批次时记录注入的 `user/message` 事件；插件所属的纯日志事件仍可出现在 `turn/end` 与下一个 `turn/start` 之间，占用事件 seq 但不递增轮次编号。持久化会将每个连续且已接受的事件纳入有界持久化批次，而崩溃修复只关闭确实仍处于开放状态的尾部轮次。需要即时持久性屏障的生产方会显式等待 `ctx.sessions.flush(session)`。

可选的 `dsh-session/invariant` 配套插件会强制核心拥有的关系：轮次与步骤编号、执行事件封闭，以及同一步骤内的工具调用／结果配对。可合并扩展事件的关系由声明它的插件拥有，因此核心不会仅因没有开放轮次就拒绝未知事件。见[独立事件决策](../../.agents/notes/implemented/simplification/2026-07-28-remove-synthetic-log-only-turns.md)。

## 种子结束边界：`session/end-seed`

带种子的会话（恢复、fork 或回放）紧接构造种子之后追加这个仅日志事件，作为自己的第一次实时写入。在它之前的事件具有更小的 seq，且来自种子。它是 `firstLiveSeq` 的持久投影：该字段为持有对象的消费方回答本生命周期的写入从哪里开始，该事件则为只持有存储字节的消费方回答同一问题。payload 为空，因此位置与 `time` 承载全部含义，且不产生任何消息。`Session` 的构造函数是唯一合法的写入方。

显式传入的空种子会在 seq 0 写入 `session/end-seed`，从而把从空日志恢复的会话与全新会话区分开来。种子本身已以 `session/end-seed` 结尾时不会重复标记，因此重新打开一个未被改动的会话不会每次拾起都增长日志。应定位存储历史中的最后一条 `session/end-seed`，而不是假定 `firstLiveSeq` 处一定有一条：在一次没有产生工作的拾起之后，该事件的 seq 会小于下一个生命周期的 `firstLiveSeq`。

它之所以必要，是因为种子历史与实时工作在字节层面完全相同，这会让任何拥有独立开／闭括号的插件失效：一个未配对的 `compaction/start`，无论写入方是在压缩中途崩溃、还是此刻正在压缩，读起来都一样。在 `session/end-seed` 之前的开启标记来自构造种子，并且属于一个已结束的生命周期，无论结束原因为何（崩溃、进程接替，或从仍在运行的父会话 fork 出来），因此其所有方可以视之为已死。这只覆盖*本*会话继承的括号：另一个并发存活的会话可能在同一段历史上持有开放括号，而它自己的边界在别处，因此容忍并发写入方还需要日志之外的存活信号。核心写入该边界但不从中读取任何内容——括号的词汇表仍归其所属插件，这也正是崩溃修复只关闭轮次／步骤／工具边界而从不处理 `compaction/*` 的原因。

按真人活动排序 Session 的消费方会排除该边界：接手 Session 不算工作，因此按日志尾部排序会把每个打开过的 Session 顶到最前。

## 插件贡献的仅日志事件

插件可以通过 declaration merging 添加额外的 `SessionEventMap` 类型。这些是**仅日志**事件：不是 `SurfaceEventType`（不携带 `surfaceOp`，不参与派生历史）。事件所有方决定它们属于一个开放的执行轮次，还是可以独立位于轮次之间，并在自己的不变量配套插件中强制所需关系。生成的[持久化日志事件目录](../persistence-catalog.md)会列出每个核心或插件贡献的事件，以及其 payload、surface 标记和声明位置；压缩 seam 的 `compaction/*` 语义在 [compaction.md](compaction.md) 中讨论。

如果同一个插件事件族中的多条事件要组装成一个 Web Client Conversation Node，该事件族中的每条 start、update、result、resource 或 interruption 事件都必须携带或独立推导出同一个稳定业务 id。此要求只约束需要关联的 Node 事件族，并不要求每条 Session 事件都有业务 id；Client 因此无须根据相邻关系猜测归属，也无须扫描历史。参见 [Conversation Node 实操手册](../cookbook/adding-a-conversation-node.md)。

钩子桥接层的 `hook/invoked` / `hook/result` 对（来自 `@deepseek-ai/dsh-hook-protocol`）通过 `handlerId` 关联。`UserPromptSubmit`、`PreToolUse`、`PostToolUse` 与 `Stop` 在 loop 已打开的轮次内触发，因此其 `hook/*` 记录天然位于轮次之内。`SessionStart` 不生成 `hook/*` 记录，因为它在轮次 1 之前运行；其上下文会在 inbox 中保持待处理，直到唤醒交付打开一个轮次（见[钩子桥接 Agent Note](../../.agents/notes/implemented/feature/2026-06-30-hook-bridges.md)）。

## 持久性约定

持久化后端依赖的约定如下：持久日志无损保存每个事件，**包括** `assistant/chunk`；`seq` 必须连续，因此不能从规范日志中过滤分片。后端可以为事件批次选择自己的存储编码，只要 `load` 返回与追加时完全一致的事件即可（JSONL 后端默认启用的打包分片行就是此类编码；见 [persistence.md](persistence.md)）。所有 `event.data` 都必须可序列化为 JSON；`Session.append` 会从源头强制这一要求（遇到不可序列化数据时抛出），因此错误事件绝不会进入日志，`session.events` 始终与后端可持久化的内容一致。新增会携带不可序列化数据、破坏核心执行嵌套或违反事件所有方声明关系的事件类型，都会构成磁盘格式的破坏性变更。

消费此约定的后端见 [persistence.md](persistence.md)。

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
