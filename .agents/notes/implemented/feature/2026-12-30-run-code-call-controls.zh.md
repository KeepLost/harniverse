# Agent Note: `run_code` 逐程序调用控制

Status: implemented

[English](2026-12-30-run-code-call-controls.md) | 中文

## Problem

在 `code` 预设下，模型通过一个 `run_code` 程序使用所有工具，但程序本身此前只接受 `code` 和 `description`。需要比运行时默认值更长时间的程序无法申请，被文件沙箱限制的程序也无法扩权：模型唯一的出路是对每个嵌套工具调用分别用该工具自己的提权参数重新请求，这会逐次弹窗审批，而程序自身的直接文件系统访问仍然受限。上游 DeepSeek Harness 为此提供了三个可选的 `run_code` 参数；[PTC 产品线吸纳](../architecture/2026-11-08-ptc-line-absorption.md)未移植它们，而 Node 运行时 README 却已把它们描述为开放。

## Decision

`run_code` 保持 `code` 和 `description` 必填，并接受三个可选控制项。每一项只在所挂载的 `PtcRuntime` 报告对应描述符时才出现在面向模型的 schema 中，而静态参数规格接受全部三项，因此不受支持的控制项会到达 `execute`，并在任何操作执行前以 `INVALID_ARGS` 失败。

- `timeoutMs`（在 `runtime.timeout` 下公开，描述中写明默认值与上限）是本次程序的正数毫秒时限，含嵌套工具与审批等待。省略时沿用运行时默认值；超过运行时上限的值由运行时解析器封顶而非拒绝；`0`、负数或非有限值是参数错误。
- `sandbox_permissions` + `justification`（在 `runtime.sandboxMode` 下公开）为本次执行申请 `workspace-write` 或 `danger-full-access`。该参数对由 `validateEscalationArgs` 校验（申请模式却无非空理由是参数错误；只有理由则被忽略），并由现有的 `approveEscalation` 针对会话常设策略恰好审批一次：允许则程序在更宽的模式下运行；`rejected`、`cancelled` 或 `unavailable`（`never` 审批策略、被暂停或无人监督的会话）则程序不运行，错误交还给模型；不比常设策略更宽的目标是空操作，绝不弹窗。

授权范围是一个程序及其发出的 `tools.*` 调用。`SandboxPolicyService.registerExecutionMode(token, mode)` 在运行期间以外层执行的 token 保存已批准的模式；每个嵌套调用本就携带该 token 作为 `parent`，bash、pwsh、`write` 与 `edit` 把它传入 `sandboxPolicy.resolve({ session, parent })`，其优先级依次为显式批准的 `mode`、外层执行的模式、会话的 `sandbox/mode` 折叠、部署默认值，并全部受生效中的实例上限（`limitMode`）封顶。该授权绝不追加 `sandbox/mode` 事件，因此会话常设策略、其他会话、后续程序和子代理均不受影响；运行无论因何结算，释放函数都会移除它。

受限运行时现在在每次 `run_code` 调用（无论是否提权）上都会收到调用会话已解析的策略，因此审批所依据的模式就是程序实际运行的模式，其工作目录也是会话的目录。提权的程序不传 `stateOwner`：Node 运行时启动一个临时进程，它既不读取也不改写保留环境中的变量，随后被销毁；未提权的程序保留原有的状态所有者。在受限运行时下，生成的 SDK 会从内部工具 schema 中省略逐工具提权参数对（`projectBindingSchema`），工具描述携带一次性执行的提权指引。调用方停止遵循被中止工具的约定（`AbortError` / `ABORTED`），仅在运行时保留状态时保留运行时的中止详情；调用方未请求的中止仍是 `CODE_RUN_FAILED`。

没有浏览器场景为提权程序驱动审批面板：它的回放夹具必须对着真实模型录制，逐次调用控制改为在单元测试里钉在执行器一层。录制该场景是延后事项。

## Alternatives considered

**只在运行时插件上配置预算，即吸纳时的做法。** 全部署范围的默认值无法表达某一个耗时较长的程序，也完全不提供更宽文件策略的途径。

**把审批编排复制进 `dsh-tools`。** `approveEscalation` 是加宽阶梯、逐字拒绝文案和 bash 与 fs 已共享的失败关闭顺序的唯一归属；第二份副本会漂移。

**只为提权的程序传入会话策略。** 审批对照的是会话常设模式，而未提权的程序却会在不带会话解析的部署默认值下运行，于是切换到完全访问的会话永远无法扩权程序，而更严的会话会为运行时本就授予的模式弹窗。

**像上游一样在 SDK 省略时按深度相等匹配规范化提权字段。** Harniverse 的 bash、pwsh 与 fs 工具各自撰写重试文案而非共享常量，因此参数对按其约束识别——`sandbox_permissions` 是枚举为封闭目标词汇非空子集的字符串，旁边是一个 `justification` 字符串——孤立的理由或外来枚举保持不变。

**把用户停止保留为 `CODE_RUN_FAILED`。** 其他所有工具都把调用方停止报告为 `ABORTED`，循环也依据该代码呈现停止状态；用户停止的程序不是模型据以自我修正的失败。

**在程序运行期间切换会话常设模式。** `sandbox/mode` 事件是持久、可重放的，并作为策略上下文对模型可见；一次性执行的授权属于执行 token，绝不属于日志。

**依赖程序内部的逐工具提权。** 每个嵌套调用都要单独弹窗，程序自身的直接文件系统访问仍然受限，模型还得在运行前就知道哪些调用需要扩权。

## Consequences

模型获得了申请更长时限和更宽文件策略的一次性执行途径，代价是在受限的 Node 运行时下多出两个可选 schema 字段和一句指引；ACP 的 `code-mode-turn`、`both-mode-turn` 与 `advanced-toolchain` 工具 schema 快照以及生成的工具目录钉住了确切的 schema 文案。`dsh-tools` 现在依赖 `dsh-sandbox` 与 `dsh-sandbox-policy`，`sandboxPolicy.resolve` 每次调用多读取一个映射。授权被封顶两次——注册时受实例上限，嵌套叶子工具解析时再次受上限——因此在 `limitMode` 之下授权可能回落到常设模式；此时程序不带提权运行并保留状态所有者，而它已消耗的审批不会退还。在受限运行时下，程序的工作目录跟随会话的有效目录，而此前回退到部署根目录。`apps/web/tests/snapshots/run-code-controls/` 下的浏览器场景，以及 `dsh-tools`、`dsh-sandbox`、`dsh-sandbox-policy`、`tool-bash`、`tool-pwsh` 与 `tool-fs` 中的单元规格钉住了上述行为；Headless 组合因暂停审批而继续拒绝每一次提权。
