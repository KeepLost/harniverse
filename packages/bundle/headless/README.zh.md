# `@deepseek-ai/dsh-headless`

[English](README.md) | 中文

通过 [base](../base/README.md) 执行一个本地任务后退出。[组合包](cordis.patch.yml)不挂载 Web Host、监听器或浏览器。[启动器](../../../apps/cli/reference/README.md)保留宿主准入和独占的 home、profile 租约。使用同一 home 前先停止 Web。

```sh
dsh --profile headless "Summarize this project"
dsh --profile headless --json - < task.md > run.jsonl
dsh --profile headless --progress --session-id "$SID" "Continue the review"
```

## 本地访问

使用归自己所有且具有完整控制权的私有目录。显式指定的 `DSH_HOME` 必须存在，默认 `~/.dsh` 可在首次使用时创建。POSIX 要求根目录权限为 `0700`；Windows 由启动器通过 Windows PowerShell 检查当前用户 SID 和私有 ACL。所有权或权限不符合要求时停止启动，启动器不会代为修复权限。互不信任的任务应使用独立的系统账户和 home。

随附任务接口提供 Operator 操作的子集：提交一次任务并观察这次运行，列出可续跑的会话和可选择的模型。不签发 Grant，也不提供设置、凭据、授权、Peer 或网络管理。实例使用已配置的提供方和模型策略。运行器将文件策略限制在 `workspace-write` 以内，保留只读限制，拒绝所有审批请求，已保存的策略不变。普通跨会话投递工具已禁用。系统账户、已安装插件、配置覆盖层和执行环境仍需可信。写入限制不会隐藏该账户可读的文件。请妥善保管提示词、回答和重定向日志。

## 参数

| 参数 | 作用 |
|---|---|
| `[task...]` / `-` | 任务词，或读取非交互式 stdin 至 EOF（上限 1 MiB） |
| `--session-id <id>` | 在当前目录续跑已有的兼容会话 |
| `--model <id>` | 以 `provider/model` 回答，或默认选择所属提供方下的模型 id |
| `--permission <mode>` | 将本次运行的文件操作限制在 `read-only`、`workspace-write` 或 `danger-full-access` 以内 |
| `--timeout <duration>` | 超过正整数个 `ms`、`s`、`m` 或 `h` 后取消运行；不带单位表示秒 |
| `--tool-plan <plan>` | 让新会话从一份出厂工具方案开始：`development`、`investigation`、`cordis`、`native` 或 `chat` |
| `--json` / `--progress` | 在 stdout 每行输出一个事件，或在 stderr 输出阶段标签 |
| `sessions` / `models` | 以一个 JSON 文档列出本 home 可续跑或可选择的内容 |

`--model` 须通过会话的模型策略门槛；预设不允许的模型在任务提交前失败，默认选择和会话记录的模型都不会被改写。`--permission` 只收紧：运行器将它与会话的生效模式比较，新会话取受限的部署默认值，续跑会话取其自身模式。更宽的值是用法错误（`--json` 下为 `INVALID_PERMISSION`）；更窄的值作用于本进程的每次解析，子代理亦不例外。审批始终被拒绝，没有对应参数。`--timeout` 从任务提交时开始计时。到期后根 agent（智能体）被取消，带 `RUN_TIMEOUT` 代码的 `error` 行先于 `final` 行输出，退出码为 1。这三个控制都不写入会话事件、设置或已保存的选择。

`--tool-plan` 把一份出厂工具方案复制进新会话，与 Web 端“未来模式”预设的做法一致：会话记录一条 `tools/plan` 事件，模型经 `hv` SDK 使用方案启用的工具，方案未启用的工具在执行前即被拒绝。`--json` 下，`session` 行之后输出一条 `toolPlan` 行，给出生效的模板、修订号与各成员状态。该参数与 `--session-id` 同时出现时被拒绝（`INVALID_TOOL_PLAN`）：续跑的会话保留其记录的方案，不受参数影响。不带该参数时，新会话照旧不带方案运行。

首词为 `sessions` 或 `models` 的任务会被视为列表调用；此类任务请通过 stdin 送入。

## 列出会话与模型

`dsh --profile headless sessions` 与 `dsh --profile headless models` 不接受任何选项，在 stdout 精确输出一个美化打印的 JSON 文档并退出 0。它们与运行任务持有同一独占租约，因此该 home 的其他实例必须已退出，且绝不会开始运行。

`sessions` 按最新 `createdAt` 在前列出本 home 中头部没有父会话的每个顶层会话，不打开搜索索引：

```json
[
  {
    "id": "session-…",
    "createdAt": 1766966400000,
    "cwd": "/work/project",
    "title": "Summarize this project"
  }
]
```

会话没有标题时 `title` 为 `null`，头部没有目录时 `cwd` 为 `null`。列表不按目录或兼容性过滤；`--session-id` 仍会拒绝不兼容的会话。

`models` 按提供方再按 id 排序，列出默认模型策略预设允许新会话使用的模型，因此列出的每个 `provider/model` 都能被 `--model` 接受。列出失败的提供方会被跳过：

```json
[
  {
    "provider": "deepseek-official",
    "id": "deepseek-v4-flash",
    "name": "DeepSeek V4 Flash"
  }
]
```

## 输入与输出

任务参数优先于 stdin。单独的 `-` 或省略任务时，从非交互式输入读取 UTF-8 文本至 EOF（上限 1 MiB），保留空白。空白输入、混用标记和交互式读取都会失败。`--session-id` 接受原工作目录下已有的 `session-` 标识。核心恢复会话时优先使用记录的模型。占用或不兼容的根会话、有待处理输入的会话、导入档案、子代理、Peer 会话以及要求 agent（智能体）预设的会话均被拒绝。未知 ID 不会新建对话。

默认向 stdout 写入本次运行最后一条非空助手文本和换行。`--progress` 另向 stderr 输出阶段和工具标签。也可以改用 `--json`，在 stdout 上每行输出一个 JSON 对象。`session` 报告标识、是否续跑、所选的提供方与模型以及生效模式。`status`、`tool_call`、`tool_result`、`text` 与 `usage` 报告根会话活动。文本和计数来自已提交的助手消息，计数不含已丢弃的尝试。前台 Bash 或 PowerShell 命令如有 `tool_result.exitCode`，请单独检查。省略参数、结果正文及推理内容。

根会话与正在运行的后代停稳后，运行器对会话执行 flush。`final` 携带 `sessionId`、`text` 及最后一轮的 `reason`（无终止事件时为 `null`）。运行器失败时改发 `error`；启动和参数错误可能发生在事件流建立之前。应同时要求退出码为 0 且 `final.reason.kind` 为 `completed`，随后独立验收任务。失败诊断写入 stderr。

## 模型体验

无直接影响，因为运行器提交来源为 `cli` 的普通用户消息，由已有沙箱和审批插件提供生效的限制。

#### KV Cache 影响

选择输出方式不会增加提示词前缀。恢复会话时运行上下文和工具清单可能变化。

## 已知限制与暂缓事项

- 每次调用只提交一个任务。没有实时审批通道，不会自动连接其他实例。
- 没有会话历史、全文搜索、用量查询、额外可写目录或 Auto Review。任务首词不能是子命令名。
- 必须提供 `ctx.appExit`。事件流丢失或进程中断不能证明任务完成。
