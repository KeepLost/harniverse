# @deepseek-ai/dsh-tool-session-query

[English](README.md) | 中文

位于 `ctx.sessionQuery` 之上的模型工具，对精确观察执行 id 绑定，并支持可选发现/搜索过滤。该包注册一个搜索工具和一个统一检查工具；已交付的 base 与 Agent Profile 组合默认挂载它。标题发现与压缩轮次读取并入 `session_search`，取代了原先的 `session_find` 和 `compaction_history_inspect` 工具。

## 配置

| 键 | 默认值 | 含义 |
|---|---:|---|
| `maxSearchResults` | `100` | 在内部提供方分页中收集的最大命中数，或单次列保留的事件数 |
| `searchTimeoutMs` | `30000` | 附加到发现、两遍搜索和事件列出的协作式截止时间 |
| `messageTailLimit` | `10` | `session_inspect` 的 messages 视图返回的默认折叠当前消息数；最大 50 |
| `logTailLimit` | `20` | `session_inspect` 的 history 视图返回的默认完整原始事件数；最大 50 |

调用方只能来自 `ToolExecution.exec.agent`。精确目标由不透明 session id 选择，所有返回观察都必须保持该 id；`cwd` 仅是可选的精确发现/搜索过滤器，省略时不限制部署可见语料，`null` 选择没有 cwd 的会话。发现和搜索不公开提供方游标、偏移、分页大小或模型可控上限。`session_search` 会独占执行，因为一次操作可能在内部消费与世代绑定的提供方游标；`session_inspect` 可并行执行。

每个提供方分页都请求剩余的全部结果预算，因此在预算内的结果集一页即可到齐，而不必按默认分页大小逐轮请求。分页上限较低的提供方会以 `SESSION_QUERY_INVALID_LIMIT` 拒绝这第一页；随后以一半的大小重新请求，直到某一页被接受，后续分页保持这一被接受的大小，使其游标仍绑定到同一请求。

`session_search` 有三种读取形态。传入 `query` 时，它搜索事件内容并返回每个会话的最强匹配事件及其 seq 和摘录；中日韩子词和驼峰标识符的各部分可命中，被压缩的轮次仍可搜索。会话的事件只要包含任一查询词，该会话就命中：事件合计包含更多查询词的会话排在前面，各词可以分布在该会话的不同事件里。传入恰好一个 `session_ids` 条目时（字面量 `current` 指调用方会话），它改为列出该会话的全部匹配事件，调用方自己会话的列出止于当前活动步骤之前；不带 `query` 时，该列出按时间顺序保留通过 `event_types`、序列和时间过滤的事件，并为每个 `compaction/summary` 事件标注其轮次覆盖的跨度和并入的更早轮次。传入 `title`，或两种词都不传时，它按当前标题、创建时间、原始事件活动时间和会话元数据列出会话，不含内容匹配。`query` 与 `title` 互斥，`title` 也不能与恰好一个 session id 组合。跨会话的内容搜索会省略调用方会话；当只有该会话持有匹配时，它会说明这一点，而不是报告没有结果。请求的父 id 会被去重，并在索引操作前检查是否存在。`session_inspect` 通过一个有界只读约定分发摘要状态、折叠消息、原始历史、单个事件窗口或 lineage，并且不会恢复 cold 会话。messages 视图只读取折叠当前表层；history 和 event 会渲染包括 shadowed 与 log-only 记录在内的完整原始事件。单独通过 event 视图读取 `compaction/summary` 事件时，渲染为摘要文本和轮次事实，而不是原始 JSON；带 `before` 或 `after` 时窗口保持原始形态。在 lineage 中加入 `seq` 会检查该事件的替换与来源关系，并给出替换它的压缩轮次。

每个可信 `ctx.sessionQuery` 调用都会经过一个模型边界净化器。首先检查调用方取消，并精确保留。可获取的语料库诊断信息和提供方诊断信息（包括可安全检查的嵌套原因）会尽力记录到内部日志；不可打印的失败使用固定日志占位符。诊断格式化和错误分类各自独立受保护，因此不可打印的原因无法逃逸，也无法阻止已安全分类的外层错误；不安全的分类或日志记录则回退到固定 `SESSION_QUERY_TOOL_FAILED` 代码和消息。本地参数验证和授权错误保留精确的工具自有消息。

该包刻意不执行字节或字符截断，也不导入 spill 后端。需要限制内联输出的部署应挂载 `@deepseek-ai/dsh-spill-policy`，它可在执行后替换已渲染文本，同时保留完整结果。

## 模型体验

### 系统提示词

#### 模型看到的内容

模型会收到一个固定的既往历史指引章节。

##### 既往历史指引

```markdown
Session research: session_search finds prior sessions and their events. With query it searches content and returns each session's strongest matching event with seq and snippet. Write the query as plain words in any language: a session matches when its events hold any of them, the sessions holding more of them rank first, and the words may sit in different events of one session. Sub-word CJK terms and camel-case identifier parts match, and compacted turns remain searchable. Pass exactly one session_ids entry — the literal "current" names this session — to list every matching event of that one session instead; the current session stops before the active step. With that one session, omit query to list its events by event_types, sequence, or time: event_types ["compaction/summary"] lists each compaction round with the span it covers. Pass title instead of query, or neither, to list sessions by current title, creation time, or activity window; that listing returns session metadata only. Read one session with session_inspect: summary status; messages (the current folded view — compacted turns are absent); history (complete raw events, compacted originals included); one event, where a compaction summary renders as its text and round; or lineage, which names the round that replaced an event. Use session_message to continue a known ordinary session; inbox acceptance does not mean completion. Subagents are read-only here: list them with session_search parent_session_ids ["current"], read one with session_inspect, and act on one only with subagent_message and subagent_interrupt. Results are cursor-free.
```

#### Token 影响

插件挂载期间，每次请求都存在一个固定精简章节。

#### KV Cache 影响

插件和指引文本不变时，前缀稳定。

### 工具 schema

#### 模型看到的内容

模型会看到[生成的两个 session-query schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-session-query)：`session_search` 和统一的 `session_inspect` 约定。`session_search` 没有必填参数；`query` 和 `title` 决定读取形态。`cwd` 可作为过滤器输入，但不会出现在结果中。

#### Token 影响

可见期间，每次请求都会发送 2 个固定只读 schema。

#### KV Cache 影响

工具可见性和定义不变时，前缀稳定。

### 工具结果

#### 模型看到的内容

每次成功调用都会发出一个纯文本块。会话列包含当前标题和活动元数据，不含内容匹配字段；内容搜索包含标题和最佳匹配摘录。事件列出和单会话搜索用 seq、类型、surface 和时间标注每个事件；压缩摘要行还会给出其轮次覆盖的跨度。检查的 history 和 event 视图包含完整事件 JSON（单独读取的摘要除外），messages 保持为折叠后的当前模型消息表层，lineage 包含全部已授权关系。通用 spill 策略可以将过大的内联文本替换为预览、不透明定位信息和取回指引。

#### Token 影响

结果取决于数据，并保留在已记录工具历史中直到压缩（compaction）；`maxSearchResults` 限制搜索命中数和列出的事件数。

#### KV Cache 影响

仅追加的结果文本位于可重用请求前缀之后，不会使较早的缓存条目失效。

## 已知限制与暂缓事项

- 搜索最多返回部署上限，匹配更多时会请模型缩小查询；不提供延续 token。
- 相关性是字面的：查询匹配的是它与已存文本共享的词，因此不共享任何词的改写一无所获；通过目录列表、指令模板或冗长摘要共享查询词的会话在覆盖数上打平，随后由各会话最强事件的 bm25、时间和会话 id 决定。搜索提供方的严格合取（`match: 'all'`）不向模型开放。
- 不带 `query` 的事件列出按 seq 顺序读取会话事件并止于部署上限；长会话的最新事件需要 `event_seq_from`、时间边界或 `session_inspect` 的 history。
- 挂载这一可选 Consumer 会暴露部署可见的会话发现；session id 是类似 bearer 的不透明引用，必须保持不可猜测。
- 未挂载通用 spill 策略的自定义组合会以内联方式接收完整跟踪和事件载荷。
