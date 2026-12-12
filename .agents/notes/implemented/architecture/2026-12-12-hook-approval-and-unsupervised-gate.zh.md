# Agent Note: Hook approval, the unsupervised hook gate, and an executor beside the hook tools

Status: implemented

[English](2026-12-12-hook-approval-and-unsupervised-gate.md) | 中文

## Problem

hook 工具随 `standard`、`code`、`cordis` 三个 agent 预设一起交付，而唯一的执行器在所有 shipped 组合里始终禁用，因此模型装上的 hook 从不运行，`hook_add` 却照样报告它会运行。只有 session 作用域要求 supervised 会话；对 unsupervised 模型的拒绝信息反而让它改装到 workspace 或 global 作用域，而在那里没有任何东西阻止它移除用户的门禁，或经任何文件工具改写该文件。hook 文件只在会话目录本身发现，因此在其下一层工作的子代理看不到任何 workspace hook。工具的描述还与执行器不一致：schema 教的是 `pre_tool`，命令读到的却是 `PreToolUse`；文字承诺任何非零退出都拦截，把平实 matcher 称作不锚定的正则，并声称每次运行都有日志。另外，被 unsupervised 模式或 `never` 策略拒绝的审批请求，到模型那里变成了"用户拒绝了"，一个无人做过的决定。

## Decision

- **执行器与工具一同交付。** 三个预设把 `@deepseek-ai/dsh-hooks-claude-code` 与 `@deepseek-ai/dsh-tool-hooks` 放在同一个 `hooks` 组里挂载，位于 `hookExecutor` 领域之后。桥发布 `ctx.hookExecutor`，工具注入它，因此没有执行器的组合不注册任何 hook 工具。
- **工作区 hook 文件只在用户审批了其字节之后才运行。** [`dsh-hook-protocol`](../../../../packages/hooks/hook-protocol/README.md) 在 `$DSH_HOME/hooks/hook-approvals.json` 之下保存 sha256 记录，位于任何会话沙箱之外。工具重写某个文件时，只有该文件此前已审批或不存在才予以审批；仅限人类的 `/hooks approve` 命令审批文件当前的内容，`/hooks` 报告 hook 数量与审批状态。user、plugin、policy 来源属于用户或部署，无需审批，显式的 `configPath` 同样无需审批。发现范围从会话目录向上直到仓库根，即最近的含有 `.git` 条目的目录。
- **unsupervised 会话受门禁约束。** `hook_add` 与 `hook_remove` 在其中拒绝所有作用域并说明系统规则。只要工作区 hook 文件存在却未审批、不再与审批一致，或已审批却消失，或者只要有 hook 没有给出退出码，桥就在每个挂点拦截调用。原因以系统口吻给出并点名 `/hooks approve`；`SessionStart` 与 `SubagentStart` 的上下文被扣留并记日志，`Stop` 不做任何 steer。既没有 supervision 事件也没有 supervision 服务的会话算作 unsupervised。
- **继承属于执行器。** 桥在 `subagent/start` 时用委派父级的会话 hook 为每个子代理下种；工具不再这样做。
- **工具的契约与执行器一致。** 适配器在 stdin 上把平实事件名交给命令。退出码 2 拦截，其余非零退出是非阻塞错误。平实 matcher 按精确匹配其主体，`matcher` 只在 `pre_tool`、`post_tool`、`session_start` 上被接受。只有回合内的运行才有日志。
- **系统拒绝不是用户决定。** 被 unsupervised 模式或 `never` 策略拒绝的审批请求结算为 `unavailable`，工具、升格与 plan mode 的消费方都说明是系统拦截了调用。`rejected` 只留给人的否定。

## Alternatives considered

- **按原样启用桥。** 它会在会话启动时和每次工具调用前运行随克隆检出一起到来的任何 `.dsh/hooks/claude-code.json`，中间没有人工介入。这个风险正是桥默认禁用的原因；审批记录才使启用它们变得安全。
- **通过沙箱保护 hook 文件。** 工作区内的只读子路径需要在四种受限后端里各加一种新策略。审批记录无需它就让篡改失效：被修改或删除的文件拦截会话，而不是放开它。
- **按会话封存 hook 集合。** 子代理，或篡改之后才启动的后续无人值守会话，会把被篡改的状态封存为自己的基线。审批记录是唯一只由用户或 supervised 工具移动的基线。
- **把继承留在工具里。** 只挂桥不挂工具的组合会悄悄丢掉继承。
- **为系统拒绝新增一种结果。** 那会让公开的 `ApprovalOutcome` 联合类型在所有消费方处变宽；`unavailable` 本就意味着无法获得审批。

## Consequences

- 打开一个自带项目 hook 文件的仓库不再运行其中的 hook。supervised 会话显示一条点名 `/hooks approve` 的提示；该工作区里的无人值守会话被拦截，直到用户审批该文件一次。
- 审批以整个文件为单位，因此已审批文件中任何一处手工改动都会让其中所有 hook 失效。
- 不受限运行的会话可以连同 hook 一起改写记录；门禁在受限沙箱之下成立。
- `@deepseek-ai/dsh-hooks-codex` 没有审批层，也不拦截任何东西。
- supervised 会话可以安装 workspace 或 global hook 而无需另行确认；人能看到该工具调用。
- [tool-hooks note](../feature/2026-11-17-tool-hooks.md) 与[其三作用域 note](../feature/2026-11-18-hook-scopes-session-layer.md) 中的决定被部分取代：不设限的文件作用域、工具侧下种、方言形态的 stdin 契约在此被替换。

## Testing

- 经真实桥、真实 bash 执行器与真实 agent 的单元测试：supervised 会话跳过未审批的 workspace hook 并在 prompt 上下文中报告；审批后它们运行；unsupervised 会话在其 hook 未审批、被改动或消失时，以及有 hook 无法收尾时，被系统拦截；仓库根的 hook 管辖在其下打开的会话；`/hooks` 报告并审批；每个子代理只下种一次；所有作用域都以系统规则拒绝 unsupervised 会话。禁用门禁的变异会让其中五个测试失败。
- 经真实 `standard` 预设：审批之前什么都不运行，`/hooks approve` 之后项目 hook 拦截 `hook_list`，unsupervised 会话无法添加 hook 并在文件变化后被拦截，`minimal` 不运行任何 hook。
- 审批服务对 unsupervised 会话与 `never` 策略结算 `unavailable`，工具与升格的消息都点名系统。
