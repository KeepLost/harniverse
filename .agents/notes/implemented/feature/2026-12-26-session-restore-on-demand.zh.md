# Agent Note：恢复的会话只加载最近一个完整回合之后的窗口

Status: implemented

[English](2026-12-26-session-restore-on-demand.md) | 中文

## 问题

恢复一个长会话时，进程先是卡住，随后在 2240 MB 的默认堆下死于 JavaScript 堆内存溢出。JSONL/zstd 后端每次打开都要解码、校验并冻结整份日志，而这份日志只会增长：它只追加，压缩也只是遮住旧内容。Owner 的那个会话有 374353 条逻辑事件，分布在 13156 个帧里。在此之上，大约二十五个包里的六十来处调用点在在线路径上读取 `session.events`，每个回合都把前缀重新物化一遍。合成日志证实了这一形态：906000 条事件的恢复耗时 8.7 秒，常驻堆 1118 MB；一个未压缩的 4000 回合会话在回合开始时达到 2200 MB。早先的[窗口化检查点恢复](2026-09-09-checkpoint-window-fold.md)决策把这两个缺口都留了下来。

## 决策

### 每个完整回合都是一个检查点

`turn/end` 发布时，`Session` 捕获边界状态：该回合之后的第一条序号、surface、分类型的计数与最后位置、生效中的投影改写，以及各服务在这次发布期间通过 `setCheckpointState` 存入的全部状态。持久写入落盘后，协调器把它交给后端，每个边界只交一次。冷恢复只加载该序号之后的事件。这条规则比 SQLite 写在 replacement 处的检查点更紧，后者会把一个工具密集的长回合一并留在窗口里。

### JSONL 后端打开窗口

后端通过只扫描帧头维护一张“偏移 → 帧”的目录，并在 zstd 日志旁写一个派生旁车文件 `session.checkpoint.json`。打开时对照帧目录和针对原始压缩字节的哈希链（每 4 MiB 一个链环；写入只对上一个链环之后的字节计算哈希，冷打开只重新计算最后一个链环之后的区段）校验记录，修复残帧，然后从包含基准序号的帧解码到末尾。任何疑点都按缓存未命中处理：完整重放，再用重放所到达的回合重写记录，旧日志因此只付一次完整加载的代价。普通日志保持完整加载。`readStoredEventAt`、`readStoredRange`、`loadStoredFrom` 以及历史分页与原始事件分页都只读取自己需要的部分。

### 在线路径不再读取前缀

`Session` 用内存和边界摘要回答 `latestEvent`、`hasEvent`、`countOfEvent` 与 `historySummary`，并通过 `readEvents` 流式读取区间。各消费方均已迁移：代理循环、模型策略与回退、重试、token 计量、收件箱、agent instructions、技能、计划、todo、目标、通知、钩子、压缩、消息投影、标题、会话查询、API 代理、子代理、审批、监管、权限预设、沙箱策略、终端、peer host、ACP 与 headless。`events` 保持完整日志的语义，只留在用户明确发起的路径上。分叉仍取完整的种子，改为从存储流式读取。

## 考虑过的替代方案

- 把默认后端换成 SQLite：消费方照样会物化前缀，现存日志要整体迁移，而且它的生产成熟度未经证实。
- 在压缩时裁剪日志：违背只追加的持久格式，并把所有读取方推到归档上。
- 每次检查点都对整份日志流式计算哈希：这里的 SHA-256 约 366 MB/s，每个回合都要重读整份日志；哈希链让写入只与新增字节成正比。

## 后果

恢复的开销与常驻内存取决于窗口，而不取决于历史。携带边界状态的窗口除了位于窗口之前的 surface 节点（每个各读一次）之外，不读取任何更早的事件；代理循环在首个请求之前还会读取已存的最近一条 `request/header`、`request/context`、`turn/start` 与 `llm/wire-attempt`。SQLite 后端保留它的检查点规则，不提供边界状态，因此它的窗口会话在回答这些问题时仍需流式读取或回溯已存前缀。最后一个链环之前的链环一经写入即被信任。窗口化的分叉子会话仍不在范围内，因为它需要改动持久格式。任何需要完整历史的新折叠都必须登记检查点状态，否则恢复后的第一个回合就会读取前缀。

## 测试

`packages/core/session/tests/turn-boundary.spec.ts` 覆盖边界捕获与窗口化访问器。`packages/session/session-persistence-jsonl/tests/window.spec.ts` 覆盖记录的写入、打开、损坏、截短、残帧与自愈。共享的 `packages/session/session-persistence/tests/window-contract.ts` 同时在 SQLite 与 JSONL 上运行。`packages/core/agent-loop/tests/windowed-resume.spec.ts` 固定了恢复后第一个回合的读取内容，每个迁移过的包都带有一个窗口测试，其解析器拒绝任何存储读取。
