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

随附任务接口提供 Operator 操作的子集：提交一次任务并观察这次运行。不签发 Grant，也不提供设置、凭据、授权、Peer 或网络管理。实例使用已配置的提供方和模型策略。运行器将文件策略限制在 `workspace-write` 以内，保留只读限制，拒绝审批请求，已保存的策略不变。普通跨会话投递工具已禁用。系统账户、已安装插件、配置覆盖层和执行环境仍需可信。写入限制不会隐藏该账户可读的文件。请妥善保管提示词、回答和重定向日志。

## 输入与输出

任务参数优先于 stdin。单独的 `-` 或省略任务时，从非交互式输入读取 UTF-8 文本至 EOF（上限 1 MiB），保留空白。空白输入、混用标记和交互式读取都会失败。`--session-id` 接受原工作目录下已有的 `session-` 标识。核心恢复会话时优先使用记录的模型。占用或不兼容的根会话、有待处理输入的会话、导入档案、子代理、Peer 会话以及要求 agent（智能体）预设的会话均被拒绝。未知 ID 不会新建对话。

默认向 stdout 写入本次运行最后一条非空助手文本和换行。`--progress` 另向 stderr 输出阶段和工具标签。也可以改用 `--json`，在 stdout 上每行输出一个 JSON 对象。`session` 报告标识、是否续跑、模型和生效模式。`status`、`tool_call`、`tool_result`、`text` 与 `usage` 报告根会话活动。文本和计数来自已提交的助手消息，计数不含已丢弃的尝试。前台 Bash 或 PowerShell 命令如有 `tool_result.exitCode`，请单独检查。省略参数、结果正文及推理内容。

根会话与正在运行的后代停稳后，运行器对会话执行 flush。`final` 携带 `sessionId`、`text` 及最后一轮的 `reason`（无终止事件时为 `null`）。运行器失败时改发 `error`；启动和参数错误可能发生在事件流建立之前。应同时要求退出码为 0 且 `final.reason.kind` 为 `completed`，随后独立验收任务。失败诊断写入 stderr。

## 模型体验

无直接影响，因为运行器提交来源为 `cli` 的普通用户消息，由已有沙箱和审批插件提供生效的限制。

#### KV Cache 影响

选择输出方式不会增加提示词前缀。恢复会话时运行上下文和工具清单可能变化。

## 已知限制与暂缓事项

- 每次调用只提交一个任务。没有实时审批通道，不会自动连接其他实例。
- 必须提供 `ctx.appExit`。事件流丢失或进程中断不能证明任务完成。
