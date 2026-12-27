# Agent Note：两个用量读端点改为事件流与累计快照

Status: implemented

[English](2026-12-27-usage-streams-and-cumulative-summary.md) | 中文

- Date: 2026-12-27
- Scope: `@deepseek-ai/dsh-session-query`, `@deepseek-ai/dsh-session-query-sqlite`, `@deepseek-ai/dsh-host-apiproxy`
- PR: pending (this note ships with the change)
- Extends: [用量账本与计量工具上报](2026-12-23-usage-ledger-and-metered-tool-reports.md)

Owner 要求这两个用量端点在不新增端点的前提下讲完整的消费故事：`usage.read` 变成可实时跟随的事件流，`usage.summary` 变成累计快照——程序按自己的间隔取值、自己做差，就像 Prometheus 抓取 vLLM 那样；但不是让 Prometheus 来抓，不开第二个端口，Harniverse 依然绝不上传任何遥测。

## Problem

- **两个读端点只回答按需查询。** 想实时跟随消费的消费者只能自己按钟点轮询 `usage.read`；没有流。
- **请求周围的结构不可见。** 账本只结算模型请求、线路尝试和上报用量的工具调用：没有轮边界的行，没有未上报用量的工具调用的行，也没有任何行携带会话的血缘（父会话、来源、委派深度、代理配置）或 `request/header` 命名的请求参数。
- **汇总合计没有稳定零点。** 算速率的消费者需要定义在明确区间上的计数器；对整本账求和混进了历史运行，删会话还会让合计变小。

## Decision

### 五个行族，带血缘与请求参数

账本从日志里多结算两个行族。每个 `turn/start` 与 `turn/end` 是一行 `turn`：结束行带结束原因的 kind 与"开始 → 结束"的时长。每个 `tool/result` 是一行 `tool`——工具名、模型调用 id、成败、时长——无论工具是什么、是否上报了用量；`run_code` 子调用仍只出 `vendor` 行。所有行现在都携带会话头声明的血缘（`parentSessionId`、`origin`、`delegationDepth`、`agentProfile`），`llm` 行携带最新 `request/header` 命名的请求参数（`maxTokens`、`temperature`、`stopSequences`、`reasoningEffort`），与既有的路由并列。`vendor` 行补上模型调用 id。派生索引 schema 版本 16 → 17，就地重建索引并从日志重新派生行。

派生量保持派生：缓存命中率（`cacheReadTokens` 除以三个输入桶之和）、解码与端到端 token 速率、每 token 时延、OTel 含缓存口径的 token 合计（`input + cacheRead + cacheWrite`），都是既有字段上的公式，写进 README 而不是新造列。内容——提示词、工具参数与结果、错误消息——依旧绝不进账本。

### `usage.read` 以 GET 提供服务器推送事件

`GET /api/usage.read` 加入 fetch handler 的"无信封 GET 流"家族。`after` 查询参数（或 `Last-Event-ID` 请求头）从该游标重放持久行，随后流跟随账本：每帧是一个 `usage/page` 载荷，内容就是一个一元页，消费者用同一个类型解析流与一元读。流在宿主的 `session/event` 上被唤醒；读取下一页期间到达的结算会被锁存；每十秒轮询一次——宿主未持活会话的 harness 日志由此被发现。

生产是拉动的：只有消费者要下一帧时才读账本，慢消费者把宿主内存限制在一页之内，落后体现在持久账本上而不是服务端缓冲。这取代了最初方案里的"有界队列 + 丢最旧 + gap 帧"：行不可变、按 `(sessionId, seq)` 键控，落后不丢任何东西，消费者凭自己的游标经一元读补齐即可。流的取消属于响应而不是请求——消费者关掉响应体即刻中止追尾的下一次轮询。能力仍是 `harniverse.observe`；同一路径继续服务一元 POST 读。

### `usage.summary` 回答累计快照

`{ cumulative: true }` 请求返回自宿主进程启动以来的整本账快照：`startTime`、`pendingSessions`、五个行族上的计数器（请求数、尝试数、工具调用数、已结束轮数、vendor 请求数、五个 token 桶），以及固定桶直方图——OTel GenAI 的时长桶上限 60 秒之后为长推理追加了更大的桶，token 桶用 OTel 的边界——每条带累计桶计数、观测总数与总和。查询在 SQL 里以 `time >= startTime` 完成，从不读行回来。`startTime` 之前结算的行不计入，所以删除一个本次运行未结算的会话不可能让计数器下降；删除本次运行结算过的会话可以，这是快照唯一的非单调边缘。分组与时间窗汇总保持不变。

### 依旧不做 Prometheus 端点

[前一篇 note](2026-12-23-usage-ledger-and-metered-tool-reports.md) 否决过 Prometheus 文本暴露端点；本次变更没有复活它。没有新端点、没有文本格式、没有抓取凭据问题：`usage.summary` 保持 POST JSON 形状，要计数器的消费者对快照取样自己做差。直方图之所以存在，是因为消费者要的正是分布形状的数据，而快照可以在不读行的情况下携带它。

## Alternatives considered

- **在两个读端点旁边加一个 `usage.events` 端点** — owner 否决：不为这件事加新端点，这两个读就是契约。
- **每订阅者有界队列 + 丢最旧 + gap 帧** — 最初的草案。拉动式响应下队列永远不会满，gap 协议会是死机器；在持久账本上落后比丢弃再让消费者补齐严格更安全。
- **从 ReadableStream 的队列派生 gap 帧** — 急切排水的载体的生产者感受不到消费者背压，那里的队列约束不了任何东西；内存只会挪进响应流的缓冲。
- **Prometheus 文本暴露端点** — [账本 note](2026-12-23-usage-ledger-and-metered-tool-reports.md) 已否决；累计快照在不加端点、不加文本格式、不加抓取凭据的前提下满足同样的计数器与桶需求。

## Consequences

- 消费者从 `GET /api/usage.read` 实时跟随消费，或对 `{ cumulative: true }` 取样自己做差；两者都用一元读已发布的类型解析，不需要第二套连接家族。
- 这次变更后的第一个 `usage.*` 调用会把派生索引重建一次（schema 17）并从日志重新派生账本，与任何 schema 升级一样。
- 每行账本都标注会话血缘，`llm` 行标注请求参数，消费者可以按委派深度、来源或采样设置分组，而不必读消息正文。
- 流的追尾是拉动的：慢消费者把宿主内存限制在一页，落后落在持久账本上，凭游标经一元读补齐；不丢任何东西，也没有需要实现的 gap 协议。
- 累计计数器只会在删除本次运行结算过的会话时下降；该边缘已写进两个包的 README，快照的 `startTime` 暴露了消费者必须重置的重启点。
- 内容——提示词、工具参数与结果、错误消息——依旧绝不进账本或流，沿用账本 note 确立的构造保证。

## Verification

- `packages/session-query/session-query/tests/usage.spec.ts` — turn 与 tool 行、血缘与请求参数、累计请求的规范化。
- `packages/session-query/session-query-sqlite/tests/usage.spec.ts` — 新行族与列经索引往返、血缘与参数经存储存活、turn/tool 汇总、累计快照的计数器、桶计数与 `startTime` 过滤。
- `packages/host/apiproxy/tests/api-proxy-usage.spec.ts` — 流的重放与追尾、游标命名、唤醒锁存、无账本拒答，以及 GET 载体的 SSE 帧、查询参数与 `Last-Event-ID`；累计 wire schema。
- `apps/web/tests/smoke-real.e2e.ts` — 经组装后的 Host 跑一轮真实对话：账本里与计量行并列的 turn 与 tool 行、它们的汇总、累计快照，以及 `usage.read` 路径上的 GET 重放。
- `pnpm run typecheck`、变更文件上的 oxlint，以及四个被触及的测试套件。
