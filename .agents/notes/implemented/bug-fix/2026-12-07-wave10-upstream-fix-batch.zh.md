# Agent Note: Wave-10 上游修复批次（统一错误渲染、无 message 的取消原因、非法工具参数、fail-loud 栈、同名 catalog 类型、QQ 主动消息被拒、附件解码、客户端修复）

Status: implemented

[English](2026-12-07-wave10-upstream-fix-batch.md) | 中文

## 问题

冻结的 wave-10 增量（pin `da0d984253`，dsh 0.2.3-alpha.4）中有十三项修复对应本树同样存在的缺陷。Owner 选定了 wave-10 普查的四行直接移植项（第 3、13、16、17 行）；每一项都在移植前读过其上游 diff：

1. **无 message 的取消原因渲染成 `[object Object]`** —— 停止一轮会以 `AgentCancelCause` 对象中止 signal，抛出它的工具显示 `Error: [object Object]`（上游 `8eacb684a5`）。
2. **五个包各保留一份私有的错误消息辅助函数**，其中四份把不带字符串 message 的抛出对象字符串化成 `[object Object]`（上游 `aad1caba46`、`cf67f555e7`、`d7fc99514c`）。
3. **DeepSeek Messages 适配器把已完成的非法工具参数报成 `MALFORMED_RESPONSE`**，不带解析错误，且本树没有 `INVALID_TOOL_ARGUMENTS` code（上游 `7de67a6fad`、`2bd08162f3`）。
4. **fail-loud 诊断丢失嵌套失败的栈** —— `util.inspect` 会缩进、折叠或截断它们（上游 `bf599bb5f9`）。
5. **运行时 Cordis catalog 丢弃了所有被多个已索引声明共有的类型名**，这移除了 `Session`、`GoalId`、`Workspace` 以及另外三十二个签名可达的类型（上游 `042a73cacd`）。
6. **QQ 主动消息被拒读起来像缺少权限** —— 平台回答 `40034105 主动消息失败, 无权限`，而原因是所应答事件的被动窗口已用尽（上游 `f28cefc4bd`）。
7. **历史会话图像经 `atob` 加逐字符映射解码，并在构造 Blob 前再拷贝一次**（上游 `bd5ce1da19`）。
8. **Trajectory 把实时一轮的初始系统提示词显示在更早的轮次之上**——针对未带模型请求导入的会话（上游 `a3cbd7a177`）。
9. **终端输入法提交可能丢失** —— xterm.js 把 keyCode 229 之后的提交留给一次延迟的 textarea diff（xtermjs/xterm.js#5835）（上游 `5bee419dee`）。
10. **推荐选项连同标记一起提交**，模型收到一个它从未提供的标签（上游 `e729f269dc`）。
11. **运行状态行可被选中**（上游 `d5bc6cb705`、`ae5fbf5819`）。
12. **高亮器预热在模块加载时以零延时定时器运行**，排在随后加载的插件脚本之前（上游 `c4a48a693f`）。
13. **输入框每增长一次就重绘整个 transcript**，而读取输入框高度的只有一个浮动控件（上游 `1d4ae6e22c`）。

## 决策

每项修复都按上游形状移植；本树契约不同之处记录为偏差。

- **无 message 的取消**（`core/tools`）：对于已被识别的取消，若抛出的值是不带字符串 `message` 的对象，`cancellationErrorResult` 使用规范的中止结果；原型或 `message` 无法读取的值沿用通用消息路径。
- **统一错误渲染**（`util/error`）：`errorMessage` 按上游最终树的形态移植——`Error` 取其 message，另一个带字符串 message 的对象取该 message，其余值在 `JSON.stringify` 可表示时渲染为 JSON，没有 JSON 文本的对象渲染为 `<unrepresentable thrown value>`，敌对值渲染为 `<unprintable thrown value>`。`core/tools`、`fs-local`、`sdk/client`、`skill` 与 `skill-filesystem` 中的本地拷贝换成导入。
- **非法工具参数**（`llm`、`llm-deepseek`）：`INVALID_TOOL_ARGUMENTS` code 加入 normal 重试默认值，Messages 适配器以它抛出错误，并写明工具名、参数被拒绝的原因和收到的文本。偏差：该 code 是重试策略的模块私有常量，因为插件入口不得新增值导出；上游 `50669559f5` 的可重试一半随之移植，因为 [wave-9 批次](2026-11-30-wave9-upstream-fix-batch.md) 否决该 code 仅由于它没有产生方；该提交的手动续接列表与设置标签在本树没有对应界面；默认重试次数仍为两次；手工编写的 `empty-response-retry` 快照记录了默认策略键，已手工更新。
- **fail-loud 栈**（`app-boot`）：`failureStacks` 列出 reason 的栈、顶层数组 reason 各项的栈、每个 `cause` 的栈以及每个 `AggregateError.errors` 成员的栈（仅限 `inspect` 渲染未逐字展示者），为每个没有栈帧的失败单独标注，并在 50 条或 16 KiB 后停止；自定义 inspector 抛错的 reason 仍以状态 1 退出。带标签摘要的一半（上游 `e7a35cd896`）不适用。
- **同名 catalog 类型**（`typert/generator`）：投影器记录每个方法与属性的 Typert 图成员以及每个事件的监听器类型，遍历运行时签名的声明闭包，对共有名称展示其全部被计入的引用共同解析到的那个已索引声明。偏差：本树不索引 vendored 枚举，因此候选过滤只保留包源码；截断仍固定在 `MAX_DECL_CHARS`；内存工作区辅助文件是上游 `type-model-workspace.ts` 的精简副本；被计入的引用以其声明所在的源文件而不是图符号为键，因为带构建产物的树会经由输出的 `lib/types` 镜像解析跨包导入，否则会把同一个声明计两次——首轮 CI 显示 `ModelTarget` 在干净树中被提供、在已构建的树中被省略。`tool-cordis` 运行时 catalog 已重新生成，现与干净树生成的结果一致。
- **QQ 主动消息被拒**（`chat-adapter-qq`）：`PassiveReplies.explain(route, replyTo)` 基于本树的记账写明情形；被 `40034105` 拒绝的主动文本或文件发送以该句子加 `and this chat does not allow active messages` 报告。偏差：分类仍为 `send-failed`，因为 `ChatAdapterErrorCode` 是 bridge 据以路由的封闭联合，平台自己的回答保留在 `cause` 上；私聊消息在窗口过后即被遗忘，因此该情形报告为“没有应答入站事件”。携带被动票据的发送被拒时保留平台的回答。
- **附件解码**（`client/runtime`、`ui-conversation`）：`base64ToBytes` 在运行时提供时使用 `Uint8Array.fromBase64`，否则填充一个预分配数组；`readAttachment` 声明字节由自己的 `ArrayBuffer` 支持，图像缓存直接交给 `Blob` 而不拷贝。偏差：上游把解码器放在 `dsh-util-crypto`，本树没有该包；它位于其唯一调用方旁边。
- **Trajectory 顺序**（`ui-trajectory`）：初始提示词归属于携带它的请求所在轮次，并排在该轮第一条记录；其余条目保持日志顺序。偏差：本树没有独立的提示词记录，因此请求所在轮次取代了早先的“首个可见轮次”规则；输入在条目排序之前就解析到其轮次与 Step。
- **终端输入法**（`ui-terminal`）：对于跟随 keyCode 229 按键的提交，若模拟器自该按键之后没有发出任何包含该文本的数据，`observeImeCommits` 将其转发；组合中的文本仍留给模拟器。
- **推荐答案**（`ui-user-questions`）：提交的答案以不带推荐后缀的选项标签命名。偏差：只有提交一半适用；本树不恢复已记录的进度。
- **运行状态行**（`ui-conversation`）：`user-select: none`，带 WebKit 前缀。
- **高亮器预热**（`ui-primitives`）：浏览器提供时使用 `requestIdleCallback`，否则回退到定时器。
- **输入框高度**（`ui-conversation`）：`--dsh-composer-height` 是已注册的继承长度，初值为读取方的回退值，仅在测量值变化时写入，并在 transcript 与输入框 seat 处重置。偏差：上游更广的改动还注册了视口高度与 Session 面板预留，本树不发布这两者。
- **已核实不可移植、未移植**：上游 `0ed83eadf9`（tool-goal 开放轮次投影）—— 本树的权限判定读取实时日志视图并只切出开放轮次，它所移除的全日志废弃读取在本树并不存在，而仅主机侧的投影需要注册表尚不具备的注册模式（每个键都会到达 Client 线）；上游 `384f1ae145`（侧栏占用）—— 唯一发布的 Web 组合挂载了侧栏，且本帧的 phone/tablet/regular 模型与上游不同；上游 `bdb7764a58`（统计可读性）—— 本树的 `ui-stats` 是自有组合，上游的卡片与紧凑布局绑定在其 `StatsTable` DOM 上。

## 考虑过的替代方案

- **为 `base64ToBytes` 创建 `dsh-util-crypto`** —— 否决：一个调用方不足以支撑一个包；解码器放在它旁边。
- **通过现有注册表发布 `goalToolTurn` 投影** —— 否决：此处每个注册的键都会发布到 Client 线，仅主机侧的注册模式是一次接缝变更，需要单独决策。
- **为 QQ 被拒新增 `permission` 适配器错误码** —— 否决：bridge 映射的是封闭的错误码集合，且该被拒仍是一次什么都没发布的发送；解释随消息传递。
- **仅依据带请求的条目为初始提示词排序** —— 否决：提示词会落在该轮用户消息之后，而上游让它成为该轮第一条记录。
- **把上游的统计布局移植到 `ui-stats`** —— 延后：这是对自有组合的重新设计而非移植；已作为需要真实浏览器测量的后续项提给 owner。

## 后果

- 模型可见：无 message 的取消原因读作 `Error: tool call aborted`（或 `tool call aborted before dispatch`）；抛出对象造成的工具失败读作其 JSON 字段；DeepSeek Messages 适配器的已完成非法工具参数以 `INVALID_TOOL_ARGUMENTS` 失败，并按默认策略重试；`tool-cordis` 运行时 catalog 提供了此前丢弃的三十五个类型，源码约多 9.7 KB，经 `cordis_inspect` 按需读取；推荐选项的答案不再带标记。
- 持久事件：新 `llm/retry` 事件的 `policyKey` 在默认策略中列出 `INVALID_TOOL_ARGUMENTS`。
- 运维：致命失败在带标签的摘要之后打印每个嵌套栈，上限 50 条或 16 KiB；QQ 机器人在未授予主动消息权限的会话里应答慢任务时，会报告回复为何必须是主动消息。
- 性能：附件解码不再为每张图像付出逐字符映射和第二次拷贝；高亮器在首个空闲期预热，而不是排在插件脚本之前；输入框增长只重绘为它让位的控件，而不是 transcript。
- 已知缺口：上面记录的三项仍未移植；`scripts/gen-cordis-inspect-catalog.ts` 在本批次前后都会在 TypeScript 检查器内部崩溃，因此 client inspect catalog 是过期的且没有门禁。

## 测试

`packages/core/tools/tests/tools.spec.ts`（对象 signal reason、调度之后与之前的对象调用方 reason、带 message、不可读取；包覆盖率 100 %）、`packages/util/error/tests/error.spec.ts`（新增；`HarnessError` 与每个渲染分支，含两个标签）、`fs-local`、`sdk/client`、`skill` 与 `skill-filesystem` 的包套件及其重新钉定的消息；`packages/llm/llm/tests/retry-policy.spec.ts`（默认错误码）、`packages/llm/llm-deepseek/tests/messages/stream.spec.ts`（四种非法参数形态以 `INVALID_TOOL_ARGUMENTS` 失败，写明工具、原因与文本）、`packages/llm/llm-retry/tests/invalid-tool-arguments.spec.ts`（新增；该失败经真实 Messages 适配器按默认策略重试，轮次完成）、`examples/acp-agent/tests/acp.snapshot.ts`（`empty-response-retry`；旧 fixture 失败，更新后通过）；`packages/boot/app-boot/tests/app-boot.spec.ts`（七个新用例：数组项、cause 与聚合错误、无栈帧 reason、不重复已展示的栈、被折叠的栈与 cause 环、50 条与 16 KiB 上限、嵌套读取抛错、无法渲染的 reason；文件覆盖率 100 %）；`packages/typert/generator/tests/cordis-catalog-runtime-types.spec.ts`（新增；内存工作区上的十三个用例，其中八个在修复前的投影器上失败）、`cordis-catalog.spec.ts`（已提交的产物逐字节复现）；`packages/chat/chat-adapter-qq/tests/adapter.spec.ts` 与 `passive.spec.ts`（被拒的主动文本与文件发送写明情形、带票据的被拒保留平台回答、`explain` 写明每种情形；两个文件覆盖率 100 %）；`packages/client/runtime/tests/session.client.spec.ts`（存在原生解码器时使用它）、`packages/client/ui-conversation/tests`；`packages/client/ui-trajectory/tests/layout.client.spec.tsx`（提示词记录在请求轮次之内与之前的两种情形）；`packages/client/ui-terminal/tests/terminal-ime.client.spec.ts`（新增；假模拟器上的十一个用例，文件覆盖率 100 %）与 `terminal-panel-view.client.spec.tsx`（真实模拟器送达被丢弃的提交）；`packages/client/ui-user-questions/tests`；`turn-status-styles.client.spec.ts`、`composer-height-styles.client.spec.ts`（新增）与 `assembly-surfaces.client.spec.tsx`（重复的测量不会被写入）；`packages/client/ui-primitives/tests/highlight-warmup.client.spec.ts`（新增；空闲路径与定时器回退，两个分支均覆盖）。
