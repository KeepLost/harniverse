# @deepseek-ai/dsh-tool-bash

[English](README.md) | 中文

模型侧 `bash` 工具，注册在 `ctx.shell` 执行器 seam 上。执行始终位于该 seam 之后：后台进程句柄会注册到通用 `ctx.jobs` 运行时，并通过 `job_output`、`job_list` 和 `job_kill` 控制；这些工具由 `@deepseek-ai/dsh-tool-jobs` 提供。前台命令在运行期间会注册为前台任务，使查看者可以跟随或停止它。

需要加载执行器 Service Provider（例如 `@deepseek-ai/dsh-bash-local`）与 [`@deepseek-ai/dsh-shell-env`](../shell-env/README.md) 注册表；在每个注入服务就绪之前，插件会保持等待状态（`inject: ['tools', 'bash', 'systemPrompt', 'bashEnv']`）。工具约定是 bash 方言——请挂载能解析 bash 的执行器。

包根只公开 Cordis 插件约定（`name`、`inject`、`Config`、`apply`）；结果渲染和后台进程适配仍保留在包内部。

插件还会提供 `tool:bash` 提示词段落（顺序 105）：检查每个结果中的 `[exit code: N]` 标记，发现失败时先调查原因再继续。

## 工具

### `bash`

| 参数 | 类型 | 说明 |
|---|---|---|
| `command` | string（必填） | 通过平台默认 POSIX shell 运行（macOS 上为 `zsh -c`，其他平台为 `bash -c`）。调用之间不保留状态；请使用 `workdir`，不要使用 `cd`。 |
| `description` | string（必填） | 用一行主动语态概述命令（5～10 个词），仅用于 UI／日志显示，不影响执行。 |
| `timeoutMs` | number | 前台超时时间（毫秒）。省略 `timeoutMs` 时命令在执行器默认上限处被终止；传入显式 `timeoutMs`（上限按执行器最大值钳位）且启用 `promoteOnTimeout`（默认 `true`）并挂载 `ctx.jobs` 时，超时不会终止命令，而是转为后台 `bash` 任务并返回 job id，否则终止命令。 |
| `workdir` | string | 本次调用的工作目录。默认为调用方 agent（智能体）会话 cwd 的文件系统标识（`session.header.cwd`），使每个会话都在自己的工作区中运行；相对 `workdir` 也以同一标识为基准解析。 |
| `run_in_background` | boolean | 立即返回 job id；不应用超时。 |
| `sandbox_permissions` | string enum | 仅当已挂载执行器启用沙箱时才公开（`ctx.shell.sandboxMode` 报告具有限制作用的默认值）：普通调用省略；被拒后以 `workspace-write`/`danger-full-access` 中足够且严格更宽的最窄模式重试。enum 属于全局注册表，有效模式按调用确定。同模式或更窄模式的声明是冗余的，按常驻策略执行且不发起审批，因为沙箱从不收窄调用。 |
| `justification` | string | 普通调用省略；真正升权必须用一句非空理由解释为何本命令需要更宽权限。同模式声明会丢弃此字段，即使它为空。 |

执行前，`command`、`workdir` 和 `timeoutMs` 会通过 `ctx.shell.resolve()` 依据执行器配置默认值完成解析，因此 Service Definition（`ShellExecSpec`）收到显式的 `workdir`/`timeoutMs` 值。工具层会根据调用方 agent 的 `session.header.cwd` 应用工作目录默认值，然后才调用 `resolve()`：由于 N 个会话共享一个执行器，逐会话 cwd 必须来自 `exec.agent`；只有无法取得会话 cwd 时，执行器才回退到自身配置／`process.cwd()`。存在沙箱策略时，工具会复用已经规范化的 `workspaceRoot` 作为工作目录基准，防止限制逻辑与进程启动过程对同一个会话路径拼写产生不同解析结果。

### 托管 shell 环境

每次模型发起的前台或后台 bash 调用都会通过共享的 [`dsh-shell-env`](../shell-env/README.md) 注册表收到新收集的一组可信 `DSH_*` 环境变量：`DSH_HOME`（Harness home 绝对路径）、`DSH_SHELL=1`、agent 的 `DSH_SESSION_ID`，以及当活跃持久化后端能定位时的 `DSH_SESSION_JSONL`。注册表约定——贡献方注册、重复键／未声明键的显式报错机制、内置项保留与贡献方示例——载于该包的 README。快照通过专用的 `ShellExecRequest.dshEnv` 通道传递；本地执行器会先删除继承的所有 `DSH_*` 再合并，因此嵌套 harness 和并发的父／子 agent 不会泄漏陈旧身份，且绝不修改 `process.env`。工具说明只教授通用 `$DSH_*` 约定，不会点名持久化专用变量，也不会添加永久的系统提示词段落。

结果文本依次包含 stdout、可选的 `[stderr]` 段落和适用的沙箱拒绝、超时、信号、退出代码、停止及截断标记。超时与最终退出状态分别报告；非零退出仍是由模型解释的结果，不会成为 `isError`。被人在运行期间停止的命令是一个普通结果，其最后一个标记为 `[stopped by the user]`，取代信号或退出代码标记。截断会按字节顺序列出该流的每一个 spill 文件，没有任何文件时报告文件不可用。只有 spawn 错误和中止等基础设施故障才会产生 `isError`。

已完成前台进程的规范成功值为 `{ kind: 'foreground', ...ShellRunResult }`，以 `stopped: boolean` 收尾，并在每个流上于 `spillPath` 之外携带 `spillPaths`；显式 `timeoutMs` 到期并转为后台任务时为 `{ kind: 'timeout-background', jobId, timeoutMs }`，已发布任务则为 `{ kind: 'background', jobId }`。Native renderer 保留上述文本，包括精确的 `started background job <id>` 与 `timed out after <timeoutMs>ms; the command keeps running as background job <jobId>`；程序化消费方使用带类型字段，无需解析这些字符串。执行器的流上限仍是 `ShellRunResult` 的采集限制，并携带其 spill 路径。

`output.presentationMeta` 随每个 `tool/result` 持久化 Web UI 读取的任务事实：`background` 与 `timeout-background` 结果为 `{ jobId: <id> }`，被人停止的前台结果为 `{ stopped: true }`，结果不携带此类事实时为 `null`。`presentCall` 与 `presentResult` 只读取其参数和持久结果。

当 `run_in_background` 为 true 时，此插件会在 spawn 前预检 `ctx.jobs.start()`，把调用方 agent 注册为持有者，并将返回的 `ShellProcess` 句柄适配为通用的 `ctx.jobs` 钩子：`cancel` 终止进程，`done` 报告结果并带上进程的退出代码和信号，模型消费式的 `readOutput` 游标与句柄非消费式的 `tapOutput` 泵经由同一个增量渲染器渲染，句柄的 `outputStreams` 支撑输出分页与 `job_output (extract: true)`。每个游标至多收到一次沙箱拒绝或 runner 故障通知，因为执行器在结算时才加盖沙箱事实。任务运行时负责 job id、跨会话隔离、完成通知、等待和 dispose（资源释放）清理；此插件只把 bash 退出／沙箱事实映射为任务输出和结果详情。`enableRunInBackground: false` 会移除该参数，并在执行时拒绝强制后台调用。

前台命令在运行期间就是任务。挂载 `ctx.jobs` 时，工具传入 `ShellExecRequest.onProcess`，观察者以相同的钩子注册 `{ kind: 'bash', label: <command>, owner, foreground: true, toolCall: { callId }, cwd }`；该记录不计入任务上限，永不被通告，也不会出现在 `job_list` 中。注册表拒绝（例如没有控制器服务该 agent）只记录一次日志并让命令保持未注册，停止查询失败也只记录一次日志并视为未停止：命令的结果绝不依赖其记录。运行结束后，若注册表曾要求钩子取消且记录处于 `stopping`，或为 `killed` 且其报告未被认领，则该调用是被人停止的；此时结果携带 `stopped: true`。显式超时的命令在开始时以同样方式注册，到期时通过 `ctx.jobs.promote` 晋升该记录而非注册新任务，因此查看者跟随的 id 就是模型收集的 id；若注册表拒绝该记录，运行保持未注册，到期时改为把活动进程接管为新任务。

## UI 展示

工具持有自己的 `presentCall`/`presentResult` 渲染意图。前台调用是终端卡片，包含命令、说明、cwd、输出和解析后的退出状态。由于卡片以独立的 pill 展示退出状态，解析所消耗的 `[exit code: N]` / `[killed by signal: …]` 标记会从输出中移除；其他所有标记（截断、超时、沙箱、停止）都保留在输出中。后台启动只返回 job id，因此使用通用执行卡片；通用 `job_*` 工具持有各自的卡片。这些 presenter 是纯函数，可安全回放。

## 工具仅使用具名参数构建请求

`ShellExecRequest` 携带可选的 `stdoutMaxBytes`、`stdin`、普通 `env` 和托管 `dshEnv`，供可信进程内插件及此工具的环境注册表使用。模型侧工具不公开 `stdoutMaxBytes`、`stdin` 或 `env`：它使用具名的命令／工作目录／超时／信号／沙箱字段，加上从注册表收集的 `dshEnv` 来构建请求。额外模型键会被忽略，无法替换托管值。Shell 语法可以提供等价的命令级行为，而本地执行器会把用户的凭据原样透传、不做脱敏，只清除继承的 `DSH_*` 值。参见 [stdin/env Agent Note](../../../.agents/notes/implemented/architecture/2026-06-30-bash-stdin-env-trusted-plugin-api.md)与[未脱敏子进程环境 Agent Note](../../../.agents/notes/implemented/architecture/2026-12-15-unredacted-child-environments.md)。

## 权限与升权

除非启用沙箱的执行器（[`dsh-bash-sandbox`](../bash-sandbox/)）限制命令，否则命令以执行器的完整权限运行。仅拒绝型沙箱会把拒绝作为结果事实报告，并在此渲染为拒绝标记；逐调用的允许／拒绝／询问策略由 `tools/pre-execute` waterfall（瀑布式事件）负责（参见 docs/architecture.md）。

需要升权的 bash 调用会在执行前解析 `ctx.approval`。`allowed-once` 只对该次调用应用请求模式；审批被拒、取消、不可用或缺少审批上下文时，命令完全不会执行，并返回不同的错误。发生真实拒绝后，模型可以在同一轮次中使用满足需要的最窄模式和理由重试同一命令一次；审批提示本身就是征求同意的步骤。升权绝不能预先推测，禁用或拒绝审批即为最终结果。其理由见 [沙箱 Agent Note](../../../.agents/notes/implemented/feature/2026-07-06-sandbox.md)。

普通调用省略 `sandbox_permissions` 和 `justification`，以及默认值足够时的可选参数（会话工作区下的 `workdir`、前台调用的 `run_in_background`、默认超时下的 `timeoutMs`）。未提供 `sandbox_permissions` 时，`justification` 可以省略、为空字符串或仅含空白；未指定模式却提供非空理由会被拒绝。请求模式等于本次调用有效模式时，工具在验证之前丢弃两个升权字段，因此重复当前模式也允许省略理由或提供空白理由；真正的升权——请求不同且严格更宽的模式——仍要求配对的非空理由与审批。无沙箱组合不接受升权字段。

## 逐会话模式切换

对于启用沙箱的执行器，每次调用依次按单次升权、外层执行的已批准授权（从已提权的 `run_code` 程序内分发的调用携带其 `parent` token，并继承该程序的模式）、会话覆盖、执行器默认值解析模式。未启用沙箱以及没有 agent 的调用不携带会话覆盖。策略归属方贡献当前且不区分具体能力的常驻模式；拒绝结果仍负责特定于该操作的有效模式与重试引导。参见 [`dsh-shell` 折叠计算](../shell/README.md)和[沙箱切换约定](../../../.agents/notes/implemented/feature/2026-07-06-sandbox.md)。

## 模型体验

### 系统提示词

#### 模型看到的内容

此插件注册作用域内的每个请求都包含下方 bash 指引。策略归属方通过自身的缓存安全运行时上下文贡献当前沙箱状态，而不改变此段落。作用域工具限制可以隐藏 schema，但不会移除这个独立注册的段落。下方的升权句仅在挂载执行器声明支持沙箱升权时随指引一起出现。

##### Bash 指引

```markdown
Check the [exit code: N] marker on every bash result; investigate failures before moving on. Omit optional arguments that do not change this call.
```

##### 沙箱升权句

```markdown
On ordinary calls, omit both sandbox_permissions and justification; include them only for a denied command retried in a strictly wider mode with a non-empty reason.
```

#### Token 影响

插件活跃期间每个请求产生少量固定输入开销；升权提示句取决于挂载执行器的能力，不受会话模式或切换影响。

#### KV Cache 影响

只要注册作用域和提示词文本不变，前缀即可稳定复用。插件激活或 dispose 可能从此提示词段落开始使复用失效；沙箱模式切换不会。

### 工具 schema

#### 模型看到的内容

模型会看到生成的 [`bash` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-bash)。工具在注册时读取 `ctx.shell.timeoutLimits('bash')`，在描述中写明精确的默认与最大超时毫秒数、超时行为（省略时按默认上限终止；显式传入时除非 `promoteOnTimeout: false` 否则转为后台任务）以及单次调用控制方式（`timeoutMs` 或 `run_in_background: true`）；当执行器未报告上限时，描述回退为不含具体数字的如实表述。仅当此生产方启用 `run_in_background` 时，该字段才会出现；仅当已挂载执行器声明支持沙箱时，`sandbox_permissions` 和 `justification` 才会出现。Agent 作用域的工具限制可以移除该 agent 的定义。

#### Token 影响

工具可见的每个请求都会产生固定 schema 开销；沙箱支持会增加升权字段及其条件说明段落。

#### KV Cache 影响

只要可见性、后台支持和执行器沙箱能力保持不变，前缀即可稳定复用。限制、配置或执行器发生变化时，可能从首个变化的工具定义开始使复用失效。

### 前台结果

#### 模型看到的内容

renderer 先输出依数据而定的 stdout 尾部，再输出可选的 `[stderr]` 和 stderr 尾部。没有输出时，它会精确输出 `(no output)`。条件行精确为 `[output truncated; full output: <paths-or-(unavailable)>]`、`[sandbox: file access denied under <mode> mode]`、`[timed out after <timeoutMs>ms]`、`[killed by signal: <signal>]`、`[exit code: <exitCode>]` 和 `[stopped by the user]`（被人停止的命令以它取代信号或退出代码标记）；沙箱升权与 runner 故障行原文列于 [`dsh-bash-sandbox`](../bash-sandbox/README.md)。

#### Token 影响

调用前结果 token 为零。每条流的输出有界，每个已输出行则会保留在历史中，直至压缩（compaction）。

#### KV Cache 影响

仅追加；新可见内容位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

### 后台任务上下文与结果

#### 模型看到的内容

启动会精确返回 `started background job <jobId>`。此生产方会向通用任务运行时提供增量进程输出、可选的 `[some output was dropped from memory; full output: <paths-or-(unavailable)>]`、每个游标一次的沙箱拒绝或 runner 故障通知，以及 `exit code: <exitCode>` 或 `signal: <signal>` 等终止详情；被晋升的命令沿用其前台记录在开始时注册所得的 id。[`dsh-tool-jobs`](../../jobs/tool-jobs/README.md) 负责模型可见的状态行、完成通知、列表和取消响应。

#### Token 影响

启动确认很短并会保留；收集到的输出依数据而定，并受执行器流缓冲区限制。消费式读取不会重复先前输出。

#### KV Cache 影响

仅追加；新可见内容位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

### 工具错误

#### 模型看到的内容

验证和策略失败统一为 `Error: <message>`。此包的稳定消息包括 `invalid arguments: invalid command: expected a non-empty string`、`invalid arguments: invalid description: expected a non-empty string`、`invalid arguments: invalid timeoutMs: expected a positive number, got <value>`、升权配对失败、`invalid arguments: run_in_background is disabled for this deployment (enableRunInBackground: false)`、`background execution is disabled for this bash tool`、`background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs`、`invalid arguments: sandbox_permissions and justification are not available in this composition (no sandboxing executor to escalate)`、`unsupported sandbox escalation from "<mode>" to "<mode>"`、审批不可用／拒绝／取消变体，以及 `tool call aborted`。每个失败还会在 `tool/result` 上记录 `error.name` 与 `error.code`：参数违规（包括 schema 未公开时传入的 `sandbox_permissions`、`justification` 或 `run_in_background`）为 `ToolArgsError` / `INVALID_ARGS`，缺少任务运行时为 `ToolContextUnavailableError` / `TOOL_CONTEXT_UNAVAILABLE`。

#### Token 影响

只有失败调用会增加这些保留 token；升权被拒时命令不会运行，因此不会添加命令输出。

#### KV Cache 影响

仅追加；新可见内容位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

## 已知限制与延期工作

- **工具描述中的超时数字在注册时读取**：工具仅在 `apply()` 注册 schema 时查询一次 `ctx.shell.timeoutLimits('bash')`，因此之后通过实时设置修改的默认或最大超时只会在工具重新注册后反映到描述中。
- **回放退出状态 pill 从结果文本解析**：如果输出最后一行恰好精确为 `[exit code: N]` / `[killed by signal: …]`，会话回放将显示错误的 pill，并且该行会从卡片正文中丢失，因为解析会把它当作自己消耗的标记；这是仅影响展示的已知残留问题。
- **`bash` 工具不采用 `timeout-policy` 预算**：根据[工具调用 timeout-policy Agent Note](../../../.agents/notes/implemented/architecture/2026-07-07-tool-call-timeout-policy.md)，它保留由执行器持有的 `BASH_TIMEOUT` 路径。
- **后台进程没有执行器超时**：工作不再需要时，调用方必须使用 `job_kill`，或依赖持有者／服务的 dispose。
