# Agent Note: 在输出上限处被截断的回复在系统提示之后自动续写

Status: implemented

[English](2026-12-15-output-cap-continuation.md) | 中文

## Problem

提供方在单次请求的输出上限处结束回复时，agent loop 会丢弃被截断的工具调用、追加 `assistant/message` 锚点，并以 `max-tokens` 结束轮次。聊天流显示一条提示，让用户发送“继续”；没有任何机制自行续写回复，模型也从不被告知回复在哪里停止、保留了多少。

## Decision

- **由循环自己续写被截断的回复。** 以 `max-tokens` 结束时，驱动器征询 `agent/max-tokens` waterfall，其默认行为是在 `next-step` inbox 中排入一条系统注入并返回 `null`；轮次再走一步，该步以这条提示为输入进入，轮次的结束原因取决于这一步自身的结果。这条提示是一条 `user` 角色消息，source 为 `{ kind: 'plugin', plugin: '@deepseek-ai/dsh-agent-loop', form: 'system-injection' }`，因此它是持久的、模型可见的，并渲染为系统注入行。
- **提示写明两个数字。** 它写明被截断的请求所携带的输出上限（`maxTokens`，路由未发送时缺省），以及提供方为已保留回复报告的输出 token 数（`usage.outputTokens`，未报告时缺省），然后要求模型从回复停止处接着写，不要重复已保留的部分。该数字是提供方对被截断回复自己的计数，因此也包含循环未保留的输出；不做任何估算，缺失的事实就如实写明缺失。
- **连续被截断的步骤有界。** `Config.maxTokenContinuations`（默认 4，`0` 表示禁用）限制每轮连续被截断的步骤数；正常结束的步骤会重置计数，超出预算的截断步骤直接让轮次以 `max-tokens` 结束，不再征询。
- **无论历史处于什么状态，提示都会排入。** 压力不拦截注入。提示排入之后，续写那一步与其他任何步骤走同一个请求边界，所以压缩插件照旧在阈值处压缩、照旧执行溢出恢复，窗口装不下的请求照旧失败。因此 `dsh-compaction-basic` 不再保留 `agent/max-tokens` listener；这个 waterfall 留给需要整体接管决定的插件。

## Alternatives considered

**在 `turn-max-tokens` 提示上放“继续”按钮** — 否决：续写应当是自动的，而且必须把输出上限和已保留的输出 token 数告诉模型，用户手动输入的“继续”做不到这一点。

**让压缩策略回应 `agent/max-tokens`** — 否决：在阈值处跳过提示，会让模型在压缩恰好改写其周围历史的那一刻不知道自己的回复被截断；在超出窗口时直接失败，则轮次在任何提示存在之前就已结束。请求边界本来就为每一步处理压力与溢出，续写那一步并不特殊。

**为已保留部分估算 token 数** — 否决：提供方的 `usage.outputTokens` 是唯一实际计费的数字，估算值会与之矛盾。

**不设预算** — 否决：每一步都写满上限的模型会一直续写到用户取消为止，压缩后再次填满，无休无止；连续四次被截断即停止，既约束这种失控，又给小上限的路由留出长篇交付物的空间。

**自动续写后仍以粘性的 `max-tokens` 结束轮次** — 否决：粘性规则服务于通过 steering 强制让被截断轮次继续的插件；循环自己续写到完成的回复就是完整的，轮次如实记为完成。

## Consequences

- 被截断的回复在同一轮次内、在一条可见的系统注入之后续写。续写完成时轮次以 `completed` 结束，只有未被续写的截断步骤才让轮次以 `max-tokens` 结束。
- `agent/max-tokens` 是 waterfall：不调用 `next()` 就返回的 listener 接管决定，只做观察的 listener 必须返回 `next()`。
- 在压缩阈值处，续写那一步在压缩后带着保留尾部中的被截断回复读到提示；超出上下文窗口时提示照旧排入，轮次经请求路径失败，恢复耗尽后以提供方的溢出错误结束。
- 授权不受影响：提示经由与 steering 消息相同的 inbox 传递。

## Testing

- `packages/core/agent-loop/tests/max-tokens-continuation.spec.ts` 钉住提示文本与 source、持久的 inbox splice、预算及其重置、禁用的组合，以及 listener 的三种结果。
- `packages/compaction/compaction-basic/tests/compaction-loop-repro.spec.ts` 用真实循环驱动 basic 引擎：达到压力阈值时提示被排入，一次压力压缩落在续写请求之前；超出窗口时提示照旧排入，轮次以提供方的溢出错误结束。
- `apps/cli/tests/output-cap-continuation.snapshot.ts` 用两条脚本化路由启动随附的 base 组合：默认行为在钉住的提示之后续写并以 `completed` 结束；续写时越过随附阈值的路由在一次压力压缩之后继续；`maxTokenContinuations: 0` 时在一次请求后以 `max-tokens` 结束。
