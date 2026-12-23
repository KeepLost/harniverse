# Agent Note：用量账本报告每个会话消耗了什么，工具报告自己的计量请求

Status: implemented

[English](2026-12-23-usage-ledger-and-metered-tool-reports.md) | 中文

- Date: 2026-12-23
- Scope：`@deepseek-ai/dsh-session-query`、`@deepseek-ai/dsh-session-query-sqlite`、`@deepseek-ai/dsh-host-apiproxy`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-session`、`@deepseek-ai/dsh-agent-loop`、`@deepseek-ai/dsh-web`、`@deepseek-ai/dsh-tool-web`、`@deepseek-ai/dsh-session-title`、`@deepseek-ai/dsh-session-title-llm`
- PR：待定（本说明随本次改动一起交付）

owner 希望统计 Harniverse 消耗了什么——按会话、按模型、按时段的 token，以及 `web_search`、`web_fetch` 这类工具发出的厂商请求——以便套用上游的计费政策。更早的一份提案想在 Harniverse 内置开销或限额功能，它被否决了：提供方的定价和限额随时会变，把它们写进插件只会随每次变化而失效。本说明记录取代它的那种分工。Harniverse 只做计量：说明何时、哪个会话、经由哪个提供方或厂商消耗了什么。外部程序读取这些事实并掌握政策。同一份账本也说明每次模型请求因何结束、其线路在时间上花了多少，让程序能像 Prometheus 盯 vLLM 那样查看某条模型线路的健康状况；这些度量走的是同样两次读取。

## 问题

- **token 用量只有一个整会话总量。** [`dsh-token-meter`](../../../../packages/llm/token-meter/README.md) 的 `tokenUsage` 投影为一个会话累加四个桶，既不指明模型也不指明轮次。想按模型统计用量的程序只能对每个会话分页拉取完整的 `session.history`（连同消息正文），再自己重新实现那套折叠。
- **辅助请求不可见。** 生成标题背后的那次模型请求把提供方报告的用量直接丢弃；日志的任何读取方都无法统计它。
- **厂商请求无法追溯。** [`WebSearchResult`](../../../../docs/subsystems/web.md) 与 `WebFetchResult` 不指明提供方，持久化的 `tool/result` 不带请求数，而一次 `web_search` 调用会扇出至多四个提供方请求。统计 `tool/call` 事件既回答不了“打给了谁”，也回答不了“发了几个请求”。
- **`run_code` 子调用不保留展示载荷。** `presentationMeta` 只在顶层调用时运行，任何骑在它上面的约定都会漏掉程序派发的每一个工具。
- **没有任何地方说明请求因何结束、在时间上花了多少。** `sessionStats` 投影只按会话累加首 token 时间，失败后被重试的尝试除了原始的 `llm/wire-attempt` 与 `llm/retry` 事件外不留痕迹。程序无法区分一条健康的模型线路和一条正在失败、不断重试的线路，也无法按请求、按模型定位首 token 或 decode 跨度。

## 决策

### 一个账本，放在 session-query 索引里

`readUsage` 与 `summarizeUsage` 加入了 [`SessionQueryEngine`](../../../../packages/session-query/session-query/README.md#usage-ledger) 这个 seam，[SQLite 提供方](../../../../packages/session-query/session-query-sqlite/README.md#usage-ledger) 把账本保存在其派生索引中（schema 版本 15）：`usage_rows` 为每次模型请求、每次线路尝试、每份工具调用报告各保存一行不可变记录，并为每个离开语料的会话保存一行 `deleted`；每个会话行为其暂存后缀和可见后缀分别保存折叠状态。每次索引扫描都对它本就暂存的事件驱动共享的纯函数 `createUsageFold`，因此一行记录在结算它的事件所在分片事务里写入，日志不会被读第二遍。丢弃陈旧后缀的扫描从可见的折叠状态续起；重建的会话重新推导其行。

### 行从日志结算而来

三个族的行从日志结算而来。每条 `llm/wire-attempt` 报告落盘时写入一条 `attempt` 行——agent loop 本就为每次线路尝试记录一条——带端点 origin、适配器协议、结果、HTTP 状态、失败码、耗时、请求体积，以及提供方要求的重试延迟。一条 `llm` 行是某一步的一次模型请求，不论成败：由其 `assistant/message` 以它报告的用量结算；没有消息的请求在其 `step/end` 结算，已终结的日志若结束在该步之内则在其最后证据所在处结算，不带 token。适配器对每次请求至多报告一个 usage 块，因此同一步出现第二个块就是一次重试：较早的那个成为独立的一行并携带那次尝试的事实；而某步在没有报告用量的消息情况下关闭时，它的 usage 块就是该请求的行，路由取自最近的 `request/header`。`compaction/summary` 和由提供方写出的 `session/title` 的用量是不属于任何 turn 的 `llm` 行。`vendor` 行来自 `tool/result` 或 `tool/code-dispatch` 携带的 `usage`，工具名取自其 `tool/call`，并带该调用的耗时。`tokenUsage` 投影只保留最后一次尝试，所以含重试步骤的会话，其账本会大于状态栏。fork 从父会话复制来的事件（`seq` 小于 `header.seedLength`）不结算任何记录：父会话的账本里已经有它们了。运行中会话的未决请求在结算前保持 pending——`pendingSessions` 统计这类会话——而冷会话或空闲会话在日志末尾结算其未决请求。

游标指明账本的纪元和已读到的最后一行。原地重建的索引获得新纪元，旧纪元的游标从第一行重新开始并置 `restarted: true`；由于一行以 `(sessionId, seq)` 为键，按该键 upsert 的读取方可以无重复地吸收这次重启。移除会话会丢弃其行并记录一条删除，读取方由此得知自己的副本成了唯一的记录。

### 每个请求都写明结果与时延

一条 `llm` 行的尝试，是流出其已结算回复的那次尝试，或没有回复的请求所做过的最后一次尝试。`finish` 是该次尝试 finish 块的 `kind`——`stop`、`tool-calls`、`max-tokens`、`aborted` 或 `error`——没有 finish 块时则是其线路报告所证明的结果；`aborted` 是 Harness 一侧的取消，不是提供方故障。`attempts` 统计该步到结算事件为止的线路报告数，`retries` 统计其 `llm/retry` 与 `model/fallback` 记录数。时延从日志推导而不是重新测量：成功报告的时间减去其 `durationMs` 就是该次尝试的派发时刻，因此 `ttftMs` 是到其首个非空 delta 的时间，`decodeMs` 是到最后一个 delta 的跨度，`durationMs` 是整次尝试。未报告线路尝试的适配器使计数保持为 0、时延为 `null`；压缩和标题请求在 agent loop 之外派发，不记录尝试，因此只携带 token。没有任何持久化事件改变：自线路报告引入以来的每个构建都已写下折叠所读的内容，因此 schema 15 的重建为既有会话回填结果与时延。

### 汇总携带精确分布

`usage.summary` 把 `llm` 行按 `bucket`、`session`、`provider`、`model`、`endpoint`、`kind`、`finish` 分组；`attempt` 行按 `bucket`、`session`、`provider`、`model`、`endpoint`、`api`、`outcome`、`status`、`code`；`vendor` 行按 `bucket`、`session`、`tool`、`vendor`、`ok`，时间桶可取 UTC 的 `minute`、`hour` 或 `day`。`stats` 列表指明度量——`llm` 行有 `ttftMs`、`decodeMs`、`durationMs`、`tokensPerSecond`、`inputTokens` 和 `outputTokens`；`attempt` 与 `vendor` 行有 `durationMs`——每个分组和总量都获得一个精确的最近秩分布，含 `count`、`min`、`p50`、`p95`、`p99`、`max` 和 `mean`。没有该度量的行不计入样本。样本就是时间窗内的行本身，因此统计需要读取超过 200,000 行的请求以 `SESSION_QUERY_INVALID_FILTER` 被拒绝，而不是抽样。

### 工具经执行器上报用量

`ToolUsage { vendor, requests }` 位于 [`@deepseek-ai/dsh-session`](../../../../packages/core/session/README.md)，工具可以声明 `output.usage(args, value)`。[`@deepseek-ai/dsh-tools`](../../../../packages/core/tools/README.md) 的执行器对每次成功执行都调用它——顶层调用和 `run_code` 子调用一视同仁——在分离之后校验报告（非空的 `vendor` 与至少为 1 的安全整数 `requests`），不满足时以 `ToolOutputError` 使该调用失败。报告随持久化结果落为 `tool/result.usage` 或 `tool/code-dispatch.usage`。报告说明消耗了什么、经由哪个服务；定价绝不属于它。

### web seam 指明服务它的提供方

`WebRuntime.search()` 与 `fetch()` 返回 `ServedWebSearchResult` 与 `ServedWebFetchResult`：提供方的结果加上服务它的提供方 id。`web_search` 在其规范值上携带 `provider` 与 `requests`（实际运行的去重查询数），`web_fetch` 携带 `provider`；两者都通过 `output.usage` 上报。失败的调用不报告：不存在供执行器投影的成功结果。这里假定一次调用只使用一个提供方，这成立是因为一次扇出的每个查询都在同一个同步 tick 内解析其提供方。

### 标题请求记录其用量

`SessionTitleProviderResult` 与 `session/title` 事件携带可选的 `usage`，其校验方式与 `model` 相同。失败的标题请求不记录任何内容，因为没有标题事件落地。

### `/api` 上的两次读取

`usage.read({ after?, limit?, family?, sessionIds? })` 按账本顺序分页返回三个族的行，连同 `deletions` 与 `pendingSessions`；`usage.summary({ family, from?, to?, bucket?, by?, stats?, sessionIds? })` 把一个族按上述键分组，超过 10,000 个分组或统计读取超过 200,000 行时以 `SESSION_QUERY_INVALID_FILTER` 失败而不是截断。两者都是传统 unary 映射表中的 `harniverse.observe` 读取，因为外部程序已经在用那里的会话读取，而 `api.describe` 会枚举它们。线上类型写在 [`dsh-host-apiproxy` 的浏览器安全契约层](../../../../packages/host/apiproxy/src/api/usage.ts)，而不是从 session-query 的根入口导入——那会把宿主服务拖进每一个客户端程序。没有账本的部署应答 `usage-unavailable`；被拒绝的请求以 `usage-request-rejected` 应答，`reason` 携带账本的封闭代码。

### 持久化格式的增量

三个既有事件各增加了一个可选字段，别无其他：`tool/result.usage`、`tool/code-dispatch.usage` 与 `session/title.usage`。在此之前写下的日志回放不变，因为每个读取方都把缺失的字段视为“无报告”。在此之后写下的日志可以在更早的构建上回放，因为信封校验忽略未知的数据字段。[`docs/session-contract-digest.json`](../../../../docs/session-contract-digest.json) 已为这些载荷重新生成；`session-title-after-turn` 无密钥快照已通过常规应用组合重新制作，现在携带标题请求的用量，其余每个快照逐字节不变。

## 考虑过的替代方案

- **内置开销或限额插件**——owner 在这项工作之前就已否决：它把上游的定价和限额写死，而这些随时会变。
- **只用逐会话投影**——`usageByModel` 与 `usageByTurn` 单元不需要新的线上方法，但轮次级的跨会话总量要每个会话调用一次，冷会话只能回答到上次检查点，也无法按时间窗提问。
- **独立用量插件加自己的账本**——它隔离了计账行，却必须重新实现增量扫描、单所有者锁和检查点——这些搜索索引已经有了——还要把每份冷日志再读一遍。
- **Prometheus 文本暴露端点或指标插件**——计数器会丢失逐请求的精度，而至多十五分钟的 Access Token 寿命对抓取方并不友好；想要计数器的脚本可以从 `usage.summary` 推导。owner 要的是这些度量而不是专门的端点，所以它们搭载在每个使用方本来就有的两次读取上。
- **服务端按 `turn` 与 `step` 分组**——最初的设计在服务端按轮次分组；owner 的设想是指标流，所以行把 `turn` 与 `step` 作为字段携带，由读取方分桶。
- **`tool/result.meta.usage` 约定**——`presentationMeta` 只在顶层调用时运行，`run_code` 子调用将一无所报；一等公民的 `output.usage` 投影器对每次调用都会运行。
- **像 `tokenUsage` 那样替换一步内较早的采样**——它把重试过的步骤少算到最后一次尝试；账本为每次尝试保留一行，因为每次尝试都是一个计费请求。
- **固定的直方图桶**——Prometheus 在数据存在之前就定下桶边界，并把桶内的尾部抹平；账本保留每一行，因此汇总计算精确的最近秩分位数，并拒绝大到读不完的时间窗。
- **在线路上测量时延**——在每个适配器里放一个实时计时器，需要为每个度量新增一个持久化字段，而且对此前写下的日志什么也计不了；agent loop 本就记录每条线路报告和每个 chunk 的时间，所以由折叠推导这些度量，并由重建回填。
- **只统计报告了用量的请求**——失败的请求不报告用量，而失败的请求恰恰是线路健康所关注的；每步请求结算一行，每次线路尝试也是一行。

## 结果

- 外部程序无需读取消息正文就能按消耗计费：每个时间间隔一页 `usage.read`，以 `(sessionId, seq)` 为键，就是完整的记录。
- 语料变化后的首次 `usage.*` 调用会先索引变化的会话再应答，与搜索同一套规则；本次改动后的首次调用会把索引重建一次，任何 schema 升级都是如此。
- 删除会话会移除其账本行并记录一条删除；按历史计费的程序必须已经读过它们。
- 失败或被取消的工具调用不报告任何内容，因此某个兄弟查询失败的 `web_search` 扇出会少报其提供方已经服务的请求。
- 在 `cordis-host-runner` 沙箱内定义的工具不转发 `output.usage`，一无所报。
- 账本覆盖索引能看到的每个会话，包括 subagent 来源的会话。
- 在报告用量之前就失败的请求是一行 token 为零的 `llm` 行，而不带过滤的 `usage.read` 也会返回 `attempt` 行；把行数当作请求数的程序需要按 `family` 与 `finish` 过滤。
- 统计读取其时间窗内的每一行，因此超过 200,000 行的时间窗会被拒绝；监控程序按分钟或小时分桶。

## 测试

- 单元测试，每个新用例在改动前先确认失败。`@deepseek-ai/dsh-session-query` 折叠消息、仅有 chunk、重试、失败、中止、切换、压缩、标题、厂商、带时延的尝试与 fork 继承的事件，并规范化两种读取；`@deepseek-ai/dsh-session-query-sqlite` 用游标分页、在另一个纪元上重新开始、读取每个族、保持运行中会话的流式请求为 pending、结算空闲会话的未决请求、记录删除、在日志改写后重新推导、在存储的折叠状态格式错误时失败、按各自的键对每个族分组、按分钟分桶、按分组和整窗计算精确统计、在统计超过行数上限时拒绝；`@deepseek-ai/dsh-host-apiproxy` 把服务的拒绝与取消映射到线上，并校验请求和值的 schema、`attempt` 行与统计。
- `@deepseek-ai/dsh-tools` 为顶层调用和 `run_code` 子调用报告用量，把无效报告和抛错的投影器变成输出错误，并在没有声明投影器时不记录任何内容；`@deepseek-ai/dsh-agent-loop` 把报告带到 `tool/result` 上；`@deepseek-ai/dsh-web` 在两种结果上加盖服务它的提供方；`@deepseek-ai/dsh-tool-web` 报告去重查询数与 `requests: 1`，失败时不报告；`@deepseek-ai/dsh-session-title` 与 `@deepseek-ai/dsh-session-title-llm` 携带并校验标题用量。
- 真实组合：`apps/web/tests/smoke-real.e2e.ts` 从发布入口启动 `dsh web` 对接模拟提供方，跑一轮——第一个模型步调用带两个查询的 `web_search` 和一次 `web_fetch`——让收尾请求的首次尝试以 HTTP 500 失败、由 `llm-retry` 重发，等待提供方写出的标题，然后断言 `usage.read` 返回两条步骤行、一条标题行和两条带预期请求数的厂商行；重试的那一步写明 `attempts: 2`、`retries: 1`、其 `finish` 和非空时延，旁边有三条 `attempt` 行——成功、`http-error` 500 `SERVER`、成功；`usage.summary` 对两个族分组、按结果、状态和失败码给尝试分组并携带 `stats`；被拒绝的汇总携带 `SESSION_QUERY_INVALID_FILTER`。
- `session-title-after-turn` 无密钥快照已通过 `DSH_SNAPSHOT=refresh` 刷新；会话契约摘要在上文记录增量载荷之后重新生成。
