# @deepseek-ai/dsh-session-query

[English](README.md) | 中文

`SessionQueryEngine` 是组合式抽象 `ctx.sessionQuery` 约定。它对实时 `ctx.sessions` 和可选的动态挂载 `ctx.sessionPersistence` 实现精确会话历史取回、关系跟踪和与提供方无关的过滤；具体后端实现当前标题/时间发现和两个内容全文方法，并可以维护用量账本。匹配 id 只产生一条记录：实时事件优先，而 `live` 和 `persisted` 会报告两种来源的可用性。如果不可变 header 存在冲突，则以 `SESSION_QUERY_SOURCE_CONFLICT` 失败。

## 读取

- `listSessions(signal?)` 读取当前持久化元数据，以实时记录优先的方式合并它们，并按确定性的最新优先顺序返回克隆记录。
- `readSession(sessionId)` 在执行与恢复相同的核心回放验证后，返回一份完整、脱离存储的原始日志；它绝不会将该会话放入实时存储。
- `filterSessions(filters, signal?)` 对同一份克隆逻辑语料库应用与提供方无关的会话元数据和可用性谓词。
- `filterEvents(sessionId, filters)` 提取第一方语义文档，并按 seq 升序应用与提供方无关的元数据和字面文本谓词。
- `readTitleSnapshots(sessionIds, signal?)` 从一次实时优先的语料库观察中解析唯一 id，将取消信号传递给持久化列表查询和检查，并按顺序返回每个会话的结算结果，使某个缺失或格式错误的标题来源不会导致其他会话的结果被丢弃。每个实时来源直接 fold，每个持久化 worker fold 为脱离存储的 header/标题结果，并在出队下一个 id 前释放完整日志。取消会拒绝整个批次。`readTitleSnapshot(sessionId, signal?)` 是单次观察视图；`readTitle(sessionId, signal?)` 只返回其可选的 folded `session/title`。
- `listEvents(sessionId)` 加载实时优先的原始日志，将每个事件分类为 `current`、`shadowed` 或 `log-only`；该分类使用共享 `dsh-session` 表层 fold。
- `readSurface(sessionId)` 返回一个克隆 header、原始日志捕获边界，以及按模型历史顺序排列的完整折叠后当前表层。实时会话优先于持久化；压缩（compaction）只会在其替换追加之前或之后被观察，绝不会出现合成混合。
- `readRuntimeStatus(sessionId, signal?)` 报告明确的 loaded 状态、来源可用性、精确 live Agent 活动和观察到的最终 seq，且不会恢复 cold 会话。
- `readMessageTail(sessionId, limit, signal?)` 从一次当前表层观察投影规范最终消息，并返回带来源 seq/time 与截断元数据的有界时间顺序尾部。
- `readLogTail(sessionId, limit, signal?)` 从一次实时优先观察返回完整原始事件的有界时间顺序尾部，其中包括 shadowed 和 log-only 记录。
- `readEvent(request, signal?)` 返回一个克隆 header、完整目标事件和有界的原始 seq 窗口。`before` 和 `after` 默认为 0，且不得超过 `readWindowMax`。
- `readCompactionRounds(sessionId, signal?)` 按 seq 顺序读取一份原始日志中的每个 `compaction/summary` 事件，给出每轮替换的跨度、token 数、写入路由、摘要文本、提交它的检查点，以及它并入的更早轮次。
- `traceSession(sessionId, signal?)` 只读取一次语料库，返回从直接父级向外的祖先，以及确定性的递归后代树。`complete: false` 标识第一个缺失父级；与目标相连的循环会以 `SESSION_QUERY_INVALID_LINEAGE` 失败。
- `traceEvent(request, signal?)` 只加载一次逻辑日志，返回其克隆源 header、直接位置替换和直接引用的源事件链接。`replacementChain` 沿位置替换者跟踪到最终替换；源事件链接仍不传递。

持久化是可选的，可动态挂载或卸载。已挂载持久化无法读取时，跨语料库列表和血缘跟踪以 `SESSION_QUERY_PERSISTENCE_FAILED` 失败；已经成功读取、但无法通过 Session 校验的持久化记录则以 `SESSION_QUERY_CORRUPT_SESSION` 失败。针对已知实时会话的标题读取、事件跟踪或事件读取不会查询持久化，因此持久化后端的健康状态无法使当前内存状态变得不可读。持久化标题和事件操作在加载前先执行列表查询，并在元数据不匹配时拒绝，而不会组合不一致的观察。血缘跟踪的取消信号会传递给持久化列表查询；事件跟踪和事件读取的取消信号会传递给持久化列表查询和检查。每项操作都会等待已启动的后端调用结算，然后使用信号的精确原因拒绝，即使后端忽略了该信号。针对已知实时会话且预先中止的标题读取、事件跟踪或事件读取会在 fold 或快照之前拒绝，且不查询持久化。批量标题观察执行一次元数据列表查询，使用最多 `persistedInspectConcurrency` 个 worker 检查唯一持久化 id，并保留每个标题自己观察到的 header，供下游授权使用。取消不会启动已排队检查，且只在已启动 worker 结算后拒绝。`listSessions()` 仍保持轻量，不加载日志或索引标题。

精确读取借用其来源而非复制。实时会话出借其已冻结的 header 和日志，而 `inspect()` 本就返回已分离的值，因此一次读取只克隆它返回的内容：在长日志上读取一个事件只克隆该事件及其 header，绝不克隆整个日志。


## 过滤与提取

`SessionResultFilter` 覆盖 id、可空 cwd、创建时间范围、可空父级和来源可用性。`SessionEventResultFilter` 覆盖 seq/时间范围、事件类型、表层和语义文本。过滤器数组使用 AND；同一列表子句内的值使用 OR。空列表值不匹配任何内容，范围包含端点，而格式错误的范围或封闭联合值以 `SESSION_QUERY_INVALID_FILTER` 失败。

文本子句刻意与 FTS 提供方无关：调用方文本会被转义为不区分大小写的 Unicode 正则表达式，每段连续空白匹配一个或多个空白字符。它是字面语义文本扫描，而非全文查询。`extractSessionEventText()` 和 `buildSessionEventSearchDocuments()` 定义共享的第一方文档投影；压缩摘要会投影其 summary 块，而推理（reasoning）块、结构边界、流分片、请求 header 和未知声明合并变体不产生文档。`buildSessionEventSearchDocumentsFrom(sessionId, events, from, classify)` 只投影从 `from` 起的事件，供已持有更早事件的索引使用；`classifySessionEventSurface(events)` 返回每个事件的表层及已提交的替换计数。

## 发现与全文方法

`SessionQueryEngine.findSessions(request, exec?)` 按当前折叠标题、会话元数据或活动时间范围发现会话；活动范围要求至少一个完整原始事件落在区间内。其命中携带当前标题及最新/匹配活动时间，但刻意不包含内容事件、seq 或摘录。`searchSessions(request, exec?)` 则按最强语义事件对内容命中分组，`searchEvents(request, exec?)` 搜索单个逻辑会话内的内容。三者都返回带有自有品牌 `SessionSearchCursor` 的分页结果并接受可选取消；只有两个内容方法公开摘录。事件搜索分页结果还携带来自与命中相同索引世代的克隆目标 header，使授权消费方可将策略绑定到此次载荷观察。内容搜索请求只接受事件元数据过滤器，因为字面文本过滤使用上文所述扫描路径。

该包没有提供方协调器、回退实现或独立具体插件。具体服务后端继承已实现的读取、过滤和跟踪，同时负责发现/搜索观察、对账、排名、游标世代和查询执行；第一个实现是 [`@deepseek-ai/dsh-session-query-sqlite`](../session-query-sqlite/README.md)。

`SessionQueryError.code` 是一个封闭联合，覆盖请求验证、缺失目标、格式错误的表层、来源冲突、持久化/索引失败、取消、无效或陈旧游标，以及未提供用量账本的部署；精确字面值在 [`src/config.ts`](src/config.ts) 中定义。

`listEvents()`、`readSurface()` 和 `traceEvent()` 执行同一个单遍 `dsh-session` 表层 fold。只有当事件 seq 从零开始且连续、表层标记符合事件类型的适用性要求、源事件数组非空且无重复、引用指向较早事件，且每个位置替换都命名并引用它移除的每个表层节点时，加载的日志才有效；任何违规都以 `SESSION_QUERY_INVALID_SURFACE` 失败。

<a id="usage-ledger"></a>
## 用量账本

`readUsage(request, exec?)` 与 `summarizeUsage(request, exec?)` 读取用量账本：会话日志记录的每一次计量请求、每一次提供方线路尝试、每一个轮边界、每一次工具调用各对应一行不可变记录，以 `(sessionId, seq)` 为键。基类服务不维护账本，两次读取都以 `SESSION_QUERY_USAGE_UNAVAILABLE` 失败；维护账本的提供方在把账本对齐到语料后才应答。一行记录说明某个会话在何时、经由哪个提供方或厂商消耗了什么、每次模型请求因何结束、其线路在时间上花了多少，并一并携带会话头声明的血缘（`parentSessionId`、`origin`、`delegationDepth`、`agentProfile`）。账本里没有任何定价：那是调用方的事。

`createUsageFold(header, state)` 是所有提供方共用的纯逐会话折叠，结算五个族。每条 `llm/wire-attempt` 报告落盘时写入一条 `attempt` 行，带端点 origin、适配器协议、结果（`success`、`http-error`、`stream-error`、`transport-error` 或 `aborted`）、HTTP 状态、失败码、耗时、请求体积，以及提供方要求的重试延迟。一条 `llm` 行是某一步的一次模型请求，由其 `assistant/message` 结算（无论是否报告用量）；没有消息的请求在其 `step/end` 结算，日志以终态结束时则在其最后证据所在处结算。它携带 token、`finish`（`stop`、`tool-calls`、`max-tokens`、`aborted` 或 `error`）、该步的尝试与重试次数、最近 `request/header` 命名的请求参数（`maxTokens`、`temperature`、`stopSequences`、`reasoningEffort`）；当流出回复的那次尝试在线路上成功时，还带从其派发到首个非空 delta 的时间、到最后一个 delta 的跨度，以及它的整体耗时。适配器对每次请求至多报告一个 usage 块，因此同一步出现第二个块就是一次重试：较早的块成为独立的一行并带那次尝试的事实；而某步在没有报告用量的消息情况下关闭时，它的 usage 块就是该请求的行，路由与参数都取自最近的 `request/header`。`compaction/summary` 和由提供方写出的 `session/title` 的用量是不属于任何 turn 的 `llm` 行；其派发路径不记录线路尝试，因此不记录结果、时延与参数。`vendor` 行来自 `tool/result` 或 `tool/code-dispatch` 携带的 `usage`，工具名与调用 id 取自其 `tool/call`，并带该调用的耗时。每个 `turn/start` 与 `turn/end` 是一行 `turn`——结束行带结束原因的 kind 与「开始 → 结束」时长——每个 `tool/result` 是一行 `tool`，带工具名、调用 id、成败与耗时，无论工具是什么、是否上报了用量。fork 从父会话复制来的事件（`seq` 小于 `header.seedLength`）不结算任何记录。`push(event)` 返回该事件结算的行，`finish(final)` 在日志末尾为终态时结算未决的请求，`state()` 是该会话下一次扫描的起点状态。

一页读取结果按账本顺序携带游标之后的行、自游标以来被移除的会话（`deletions`），以及 `pendingSessions`，即尚有在途请求未结算的会话数。`SessionUsageCursor` 是不透明的，指明账本身份与已读到的最后一行；若游标属于一个已被重建的账本，则从第一行重新开始并置 `restarted: true`，以 `(sessionId, seq)` 为键保存记录的读取方可以无重复地吸收。汇总按请求的分组键返回一行——`llm` 可按 `bucket`、`session`、`provider`、`model`、`endpoint`、`kind`、`finish`；`attempt` 可按 `bucket`、`session`、`provider`、`model`、`endpoint`、`api`、`outcome`、`status`、`code`；`vendor` 可按 `bucket`、`session`、`tool`、`vendor`、`ok`；`turn` 可按 `bucket`、`session`、`kind`、`finish`；`tool` 可按 `bucket`、`session`、`tool`、`ok`——外加时间窗总量；`bucket` 需要指定 UTC 的 `minute`、`hour` 或 `day` 宽度。`stats` 列表为每个分组和总量加上所指明度量的精确最近秩分布（`count`、`min`、`p50`、`p95`、`p99`、`max`、`mean`）：`llm` 行带 `ttftMs`、`decodeMs`、`durationMs`、`tokensPerSecond`、`inputTokens` 和 `outputTokens`，`attempt`、`vendor`、`turn` 与 `tool` 行带 `durationMs`；没有该度量的行不计入样本。`{ cumulative: true }` 的请求改为返回自服务进程启动以来的整本账快照——`startTime`、`pendingSessions`、五个族上的计数器，以及固定桶直方图（OTel GenAI 边界，时长在 60 秒之后为长推理追加更大的桶）——供消费者按自己的间隔取样并做差；`startTime` 之前结算的行不计入，所以删除一个本次运行未结算的会话不会让计数器下降，而删除本次运行结算过的会话可以。格式错误的游标、页大小或范围分别以 `SESSION_QUERY_INVALID_CURSOR`、`SESSION_QUERY_INVALID_LIMIT` 或 `SESSION_QUERY_INVALID_FILTER` 失败。

## 配置

| 键 | 默认值 | 约定 |
|---|---:|---|
| `readWindowMax` | `50` | `before` 或 `after` 的最大原始事件数。 |
| `persistedInspectConcurrency` | `4` | 一次批量读取中的最大并发持久化日志检查数；必须是正的安全整数。 |

## 模型体验

无。该可信查询服务只向调用方返回克隆会话记录，不注册面向模型的提示词、schema、工具或消息。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

## 已知限制与暂缓事项

- **无调用方授权**：这是上下文范围内的可信基础设施；未来的模型工具或 UI 必须限制调用方可检查的会话。
- **无提供方无关的运行时队列细节**：状态只暴露 live/persisted/running 和最终 seq；Host 自有的 job、interaction 与队列投影仍在此 seam 之外。
- **失败的工具调用不产生记录**：`vendor` 行只为成功的调用存在，因此被取消或失败的 `web_search` 扇出会少报其提供方已经服务的请求。
- **失败的标题请求不记录用量**：标题用量只随产生标题的那次请求的 `session/title` 事件落盘。
- **辅助请求不记录结果**：压缩和标题行只携带 token：其派发路径不记录线路尝试，因此不给出 `finish`、时延或尝试事实。
- **时延依赖已报告的线路尝试**：适配器未报告线路尝试的请求，其 `attempts` 为 0、时延为 `null`。
- **token 桶以适配器汇报为准**：丢弃某个桶的提供方适配器在这里记 0（pi-ai 桥不保留推理 token），不上报用量的外部代理适配器产出零 token 行。
- **累计计数器可能因删除本次运行结算的会话而下降**：`startTime` 之前结算的行不计入，删除更早的会话没有影响。
