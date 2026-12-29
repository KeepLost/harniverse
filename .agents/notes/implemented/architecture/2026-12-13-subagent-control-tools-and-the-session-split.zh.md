# Agent Note: 子代理控制工具与会话工具的分工

Status: implemented

[English](2026-12-13-subagent-control-tools-and-the-session-split.md) | 中文

## Problem

派发之后管理子代理有两套并行的工具。出厂预设只挂了会话这一套，2026-08-19 的决定让 `session_message` 续写一个可继续的子代理、`session_inspect` 读取它；上游 DSH 的控制包（`send_message`、`subagent_history`、`interrupt_agent`、`list_agents`）仍在发布，却没有挂进任何预设。结果是模型派发之后无法列出、也无法打断子代理，而 `session_unload` 拒绝子代理目标时却让模型去用 subagent lifecycle control。两套里各有两个工具功能重复。

`send_message` 发给正在干活的子代理时要等它当前这一轮结束，所以无法让正在进行的工作转向；而反方向的报告早已是下一步送达。

Child Profile 不能与 `childPreset` 同时使用：服务直接拒绝这一对，所以 orchestrator 预设——它把每个子代理都送到 `standard`——只能关掉 profile 管理，默认授权也只是父代理自己的只读工具。

## Decision

**会话工具读，子代理工具管。** `session_*` 可以读写会话、可以读子代理，但不能干预子代理运作。`session_message` 拒绝子代理目标并指向 `subagent_message`；`session_search` 的 `parent_session_ids` 接受 `"current"`，用来列出本会话的直接子代理；`session_inspect` 照旧读取子代理会话。

**两个控制工具，统一前缀，挂进四个预设。** `send_message` 改为 `subagent_message`，`interrupt_agent` 改为 `subagent_interrupt`（参数 `subagent_id`）。`list_agents` 与 `subagent_history` 不再是工具：列出的需求由 `session_search` 满足，读历史由 `session_inspect` 满足。standard、code、cordis、orchestrator 都在 `tool-subagent` 旁挂上这一包。`wait_agent` 不采纳。

**下一步送达。** `SubagentFollowupOptions.delivery` 取 `next-step` 时，正在干活的子代理在下一个 pre-step 读到消息，空闲的子代理照旧开新的一轮。`subagent_message` 始终传 `next-step`；人类从 Web 向子代理发消息的路径不变。子代理向父代理的报告保持独立的义务，不与发消息合并。

**Profile 叠加在预设之上。** `startContinuable` 不再拒绝 preset 与 Child Profile 同时出现：子代理按预设组合，profile 在其范围内收窄。配置了 `childPreset` 时，默认授权取子预设组合所提供的工具，而不是父代理自己的。orchestrator 默认开启 profile 管理。

**同一前缀。** `child_profile_define` 与 `child_profile_list` 改为 `subagent_profile_define` 与 `subagent_profile_list`，模型可见的参数改为 `subagent_profile_id` 与 `subagent_profile_ids`。

本条决定取代 [Cross-session query and delivery](../feature/2026-08-19-cross-session-query-delivery.md) 中“通过身份把委派接入 Session 操作”的部分；跨会话查询与投递本身不变。

## Alternatives considered

- *保留上游的 `send_message`、`list_agents`、`subagent_history`，只做改名。* 两套工具继续重叠，模型仍然看到两条做同一件事的路。否决。
- *让会话这一套吸收打断与列出，退役上游控制包。* 打断要走祖先授权，与投递会话的权限模型不同。否决。
- *`wait_agent`（等待收件箱新输入）。* 这里子代理结束时会通知把父代理叫醒，PTC 程序里用同步模式加并发也能一起派出一起等；它也不是子代理专属的。否决。
- *steer 统一原语。* 2026-09-06 否决的是把“父发给子、子向父报告、用户插话”合并成一个原语并删掉报告工具。本条只让父代理的消息在子代理下一步送达，报告义务不动，不重开那次否决。
- *跨树按名字发消息、逐次选模型。* 维持否决；Harniverse 用子代理 profile 做模型的授权；自[委派参数决定](../feature/2026-12-29-subagent-delegation-parameters.md)起，能力也可以随单次委派传递。
- *orchestrator 去掉 `childPreset`，改用一份默认 profile。* profile 只活在 live 父代理的内存里，冷下来的父代理会丢掉它；部署级的子预设才是持久的做法。否决。

## Consequences

模型需要改派正在干活的子代理时，消息在它下一步就到，而不是等这一轮结束。`subagent_message` 仍只接受直接子代理；`subagent_interrupt` 可以触达更深的后代。

旧工具名不再存在，引用它们的保存转录按通用工具行回退渲染；`tool-subagent-control/list-agents` 子路径导出随之移除。orchestrator 定义的 profile 可以授予 `standard` 的工具，包括 shell 与编辑器。

## Testing

`subagent/tests/continuation.spec.ts` 证明 `next-step` 的后续消息进入子代理正在运行的那一轮；`tool-subagent-control/tests` 覆盖改向、打断后停泊的消息、以及只注册两个工具。`continuation-preset.spec.ts` 证明 preset 与 profile 可以同时使用并且子代理只看到 profile 授予的部分；`tool-subagent/tests/profile-grant-preset.spec.ts` 证明默认授权来自子预设。`session-delivery-local/tests` 证明子代理目标被拒绝且不会冷恢复；`tool-session-query` 的 spec 证明 `"current"` 解析为调用会话。
