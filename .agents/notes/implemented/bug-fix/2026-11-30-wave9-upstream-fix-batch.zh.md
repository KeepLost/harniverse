# Agent Note: Wave-9 上游修复批次（等待后的重复提醒、带框时间读数、CLI 退出排空、更窄的沙箱请求、MCP 会话过期、源码启动的堆诊断）

Status: implemented

[English](2026-11-30-wave9-upstream-fix-batch.md) | 中文

## Problem

冻结的 wave-9 增量（pin `841f76d3c5`，dsh 0.2.3-alpha.3）中的六项上游修复纠正了本树同样存在的缺陷。每一项都在移植前对照上游 diff 确认本树确实缺失：

1. **簿记与等待掩盖重复循环** —— 基础 bundle 跟踪所有工具，因此两次相同调用之间的一次 `todo_write` 或 `update_goal` 会重置链，夹杂簿记的循环永远不会触发提醒；而重复的 `job_output` 或 `ask_user_question` 等待却被算作它们自身的循环（上游 `3a0d5f0d0b`）。
2. **时间读数未标记为注入上下文** —— 三行读数以不带外框的用户消息到达模型（上游 `1f44b874a4`）。
3. **启动器通过 `process.exit` 退出** —— `--version`、`--help`、用法错误以及每一条 `plugin` 命令都调用 `process.exit`，而 V8 后台编译线程请求前台回收时它可能阻塞（上游 `ece60ba9c7`、`c8f38d5b5e`）。
4. **更窄的 `sandbox_permissions` 请求使调用失败** —— 在有效模式为 `danger-full-access` 的会话里，请求 `workspace-write` 会抛出 "not strictly wider"，尽管它并不需要审批（上游 `2cc4d25bba`、`b0ece668f9`）。
5. **被遗忘的 Streamable HTTP 会话永远不会重连** —— 服务器重启后每个请求都得到 HTTP 404，而监督器仍报告连接正常，因为 SDK 通过 `onerror` 报告失败的 POST，监督器却从未设置它（上游 `afad4cd500`、`ef850884df`、`e4f9506d5f`）。
6. **源码启动内存耗尽时不留下诊断**（上游 `0daacca2ed`、`acf8daa08e`）。

## Decision

每项修复均按上游形态移植；本树契约不同之处记录为偏差。

- **重复提醒**：新增 `restartCountAfter` 模式列表，匹配工具的成功调用会结束该 agent 的链且自身不计数；失败的调用与其他调用一样计数。基础 bundle 列出 `job_output` 与 `ask_user_question`，并把 `todo_write` 与 `update_goal` 排除在跟踪之外。偏差：上游还列出 `wait_agent` 并排除 `team_task_update`；这两个工具在本树都不存在，且本树的 `subagent` 工具没有等待动作。
- **时间读数**：读数是一个 `<system-reminder>` 块；快照来源保留不带外框的文本。本树仍保留的包级运行时不变量现在要求外框内恰好是一个读数，并把快照分节与不带外框的读数比较。
- **CLI 退出**：`parseDshArgs` 返回携带 Commander 状态码的 `exit` 调用（帮助、版本、用法诊断）；`bin` 设置 `process.exitCode` 后返回。`plugin` 模式用 `runPlugin` 的结果设置 `process.exitCode`，不再以其结果调用 `process.exit`。非 Commander 错误现在会向上抛出，而不是以状态 1 退出。
- **沙箱升权**：请求模式等于有效模式或更窄时，`approveEscalation` 无需审批即返回有效模式；未知的目标或有效模式以 `unsupported sandbox escalation from "<effective>" to "<requested>"` 失败。保留 `normalizeRedundantEscalation`：两个工具族仍在配对校验之前丢弃同模式的一对字段，因此与上游一样，配对校验先于空操作。
- **MCP 会话过期**：新增的 `session-expiry.ts` 分类 SDK 的 `StreamableHTTPError`（失败的 POST 得到 HTTP 404，或提及会话的 HTTP 400），并承载 `McpSessionRefused`。监督器设置 `generation.onerror`；当前已连接且持有会话 id 的 generation 上出现的会话拒绝会把它标记为过期，并按配置的重连策略安排重连。过期的 generation 在重连延迟期间保持为当前且打开，因此服务器仍能应答的请求会返回结果，每个被拒绝的请求以各自的错误拒绝；重连定时器在替代连接建立之前先关闭它。被服务器拒绝的工具调用没有运行：桥接等待第一次替代尝试（以 `toolCallTimeoutMs` 与调用方信号为界），然后把同一调用再发送一次；否则该调用以“未运行”消息失败。事件流被拒绝时发送一次 ping 探测，只有被以会话为由拒绝的 ping 才启动重连。与上游的偏差：`ToolBridgeOptions.recovery` 是由监督器拥有的单个 `resend` 钩子，而非上游的 `refusal` 加 `publish(sends)` 一对，因为本树的 register 模式桥接与 shared 模式的 `callTool` 路径不同；`replacement` 解析为布尔值而非替代连接的发送函数；重连被禁用或预算耗尽时，等待方立即得到 `false`，generation 在稍后的宏任务中关闭；已中止的调用方保留 SDK 自己的拒绝，而不是重新抛出信号原因；分类器匹配传输层的 `Error POSTing to endpoint` 标记，因为 SDK 1.32.0 没有带类型的 HTTP 错误码。
- **堆诊断**：`dsh` 脚本以 `--heapsnapshot-near-heap-limit=1` 与 `--report-on-fatalerror` 启动源码启动器；仓库根目录忽略 `Heap.*.heapsnapshot` 与 `report.*.json`。偏差：本树没有 `start:web` 脚本，其 `dev:web` 也不启动该启动器。
- **已核实为不适用、未移植**：`50669559f5`（`INVALID_TOOL_ARGUMENTS` 可重试）—— pi-ai 0.87.1 会修复或部分解析已完成的工具参数，从不会使其失败，因此该失败在本树没有产生方；pi-ai 1.3.0 线落地时重开。 [wave-10 修复批次](../bug-fix/2026-12-07-wave10-upstream-fix-batch.md)后来为该 code 提供了产生方：DeepSeek Messages 适配器以它报告已完成的非法工具参数。`ba5795bad8`（`verify-package-dependencies` 类型检查）—— 本树没有该脚本。headless 运行器的 `--session-id` 预设扫描 —— 本树的 headless 运行器不接管会话。`run_code` 指引中的 `inspect(await tools.read(...))` 示例句（上游 `74cf97c265`）—— 暂缓：七个已提交的 ACP 与 headless 示例快照固定了该提示词文本，重新录制需要真实密钥。

## Alternatives considered

- **移植上游的 `McpGeneration` 与状态单元监督器** —— 否决：本树的监督器带有自己的 OAuth 会话、shared 模式与故障预算；行为在已有接缝处移植。
- **重连后把每个失败的调用都再发送一次** —— 否决：只有被服务器以会话为由拒绝的调用能证明没有运行；连接关闭时仍未应答的请求结果未知，不得运行两次。
- **立即关闭过期的 generation** —— 否决：服务器已接受的请求仍可能返回结果，而在被拒绝的请求拒绝之前关闭会报告关闭原因而非它自己的错误。
- **以提示拒绝更窄的沙箱请求而非执行它** —— 否决：沙箱从不收窄调用，请求已经被满足；失败会让模型重试一个本可安全运行的调用。
- **在没有产生方的情况下把 `INVALID_TOOL_ARGUMENTS` 加入重试默认值** —— 否决：那是一个惰性代码，以及一个本树没有任何失败会产生的设置项标签。
- **随本批次移植 PTC inspect 示例** —— 暂缓而非手工编辑：被固定的快照是录制会话，其请求头携带该提示词。

## Consequences

- 模型可见：夹杂 `todo_write` 或 `update_goal` 的循环现在会触发提醒，重复的 `job_output` 或 `ask_user_question` 等待不再触发，时间读数以 `<system-reminder>` 包裹到达。两种模式都不涉及的会话看不到变化。
- 处于 `danger-full-access` 的会话会以 `danger-full-access` 运行 `workspace-write` 请求而不弹出审批；未知模式的模型可见失败文本改为 `unsupported sandbox escalation from "<mode>" to "<mode>"`。
- 因会话过期而被拒绝的 MCP 工具调用在新会话上运行，模型看不到这次拒绝；其结果不会提示服务器为旧会话保留的状态可能已丢失。当重连被禁用、下一次尝试失败或超过 `toolCallTimeoutMs`、工具不再被列出，或新会话同样被拒绝时，模型看到的是“未运行”消息。
- 保留的已知缺口：重连延迟结束时仍未应答的请求以 SDK 的连接关闭错误失败一次，不会再发送；以 HTTP 200 加 JSON-RPC 错误报告会话过期的服务器不会被检测到。
- 启动器进程在退出前排空事件循环；`plugin` 命令的退出状态现在来自 `process.exitCode`。
- 耗尽堆内存的 `pnpm dsh` 进程会把快照与报告文件写入仓库根目录；二者都包含进程内存（含凭据），`docs/development.md` 现已说明。

## Testing

`repeat-tool-reminder.spec.ts`（重启模式在被 `include`/`exclude` 跳过的工具上的表现；失败的重启类调用计数；包覆盖率 100 %）、`time-context.spec.ts` 与 `invariant.spec.ts`（带框读数、不带框的快照分节、拒绝无框与错误闭合的外框、拒绝带框的分节；包覆盖率 100 %）、`apps/cli/tests/args.spec.ts`（exit 调用、不调用 `process.exit`、版本输出）与 `apps/cli/tests/built-bin.e2e.ts`（`--version`、`--help`、未知标志及三种 `plugin` 用法错误都以预期状态到达 `beforeExit`；既有的全部 plugin 模式场景自然退出）、`sandbox/tests/escalation.spec.ts`、`fs/tool-fs/tests/tools.spec.ts`、`shell/tool-bash` 与 `tool-pwsh` 的 `tools.spec.ts`（更窄与同模式请求按有效模式运行且不提示；未知模式失败关闭；`escalation.ts` 覆盖率 100 %）、`mcp-client/tests/session-expiry.spec.ts`（一个会遗忘会话的回环 Streamable HTTP 服务器：经 HTTP 404 与 HTTP 400 过期、register 与 shared 模式下的再发送、每一种未运行结果、保持打开的过期 generation、被忽略的启动期与无会话拒绝、ping 探测、资源请求；`connection.ts`、`tools.ts`、`session-expiry.ts` 覆盖率 100 %）以及 `source-launch.compat.spec.ts`（启动器标志）。
