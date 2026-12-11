# Agent Note: 让 agent 能够停下的自动提醒——todo 的 blocked 状态、压力提醒中的上下文窗口，以及模型自主暂停目标

Status: implemented

[English](2026-12-10-stop-friendly-automatic-reminders.md) | 中文

## 问题

三条自动消息会催促模型，却没有给它干净的停止方式，也没有一条说明自己的来源。todo 续轮只要有一项不是 `completed` 就会触发，因此无法完成全部工作的模型对卡住的事项没有如实的状态可用，除了清空列表也无法终止注入（见[续轮 Note](2026-08-19-todo-turn-continuation.md)）。上下文压力提醒只写占用、不写容量，模型无从判断还剩多少余裕，往往一看到提醒就立刻压缩（见[上下文套件 Note](2026-09-16-context-management-suite.md)）。目标轮次提示词要求模型继续推进并保持目标 active；在自主轮次内，出口只有 `complete` 和 `blocked`——后者还受最低轮次数与具体阻塞条件的限制——因为 `pause` 要求人类轮次（见[目标工具 Note](2026-07-19-model-facing-goal-tools.md)）。每条消息读起来都像指令，却没有说明它是系统发出的，而非用户。

## 决策

- **`blocked` 是 todo 的第四个状态。** 它通过 `TodoItem` 进入持久化的 `todo/write` 载荷，表示当前无法推进的任务。“待办工作”指 `pending` 或 `in_progress`；[reminder.ts](../../../../packages/todo/tool-todo/src/reminder.ts) 中的 `hasOpenWork` 一个判定同时服务于关于列表的两条自动消息，因此每一项都是 `completed` 或 `blocked` 的列表既不会触发轮次续作，也不会触发过时列表提醒。
- **续轮消息说明自己是什么、如何终止。** 默认的 `autoContinueMessage` 声明自己是系统提醒而非用户消息，并写明把剩余事项标为 `completed` 或 `blocked` 即可终止续轮。`autoContinueIncomplete` 开启时，`todo_write` 的描述说明这一注入、它的连续轮次上限和终止条件；关闭时，描述不提续轮。
- **压力提醒写明容量。** [context-nudge](../../../../packages/context/context-nudge/src/index.ts) 读取最新 `request/context` 事件中的 `contextWindow`，把它与测得的占用并列写出；路由没有通告容量时，明确写出未知，而不是静默省略。提醒声明自己是系统通知，并说明不必立刻压缩。
- **目标轮次内可以暂停目标。** `pause` 与 `complete`、`blocked` 一样，成为当前目标轮次可以执行的更新；`edit` 和 `resume` 仍仅限人类，因此模型可以停下目标，却不能重新启用或改写它。轮次提示词声明自己是系统注入，写明只要目标保持 active，每次停下后都会再来一轮（直到轮次上限），并列出终止续行的三种方式。暂停的轮次会收到 `<goal_paused>` 收尾通知，与既有的 complete、blocked 收尾并列，每条收尾都声明自己是系统通知。`create_goal` 的描述说明自动轮次及其终止条件；`update_goal` 的描述与目标指引说明权限和暂停。

## 考虑过的替代方案

- **删除或清空卡住的事项，而不新增状态**——掩盖了工作停下的原因，也丢失了列表读者需要的记录。
- **只改措辞，暂停仍仅限人类**——凡是因未完成、也没有持续阻塞而停下的模型，仍然没有如实的出口。
- **把剩余余裕写成一个数字**——占用本身是估算；估算值与通告的容量都如实，两者的差则不然。
- **在目标上增加持久的暂停原因**——收尾消息已经承担了解释，新增字段只会无谓地改动持久化格式。

## 后果

- 模型可见文本发生了变化：两个工具描述、`tool:goal` 提示段落、续轮消息、压力提醒、轮次提示词以及三条收尾通知。此前录制的会话回放不变，因为旧日志不含 `blocked`；改动之前的二进制读取新日志时，会在不变量处拒绝 `blocked` 项——预发布阶段接受这一点，因为不存在兼容性承诺。会话契约摘要没有变化：`todo/write` 的载荷文本未变。
- 设置了 `autoContinueMessage` 的组合只替换续轮文本；触发规则仍取决于列表。
- 模型可以自行判断暂停目标。用户看到的是已暂停的目标，提出请求即可恢复；没有人类轮次，任何东西都不会恢复它。
- 容量那句话依赖适配器通告 `contextWindow`。未通告的提供方读到的是“未知”一句，这仍比之前的提醒说得多。
- 工具结果新增了 `counts.blocked`，计划条以暂停条图标和独立计数显示阻塞项，cordis inspect 目录携带了拓宽后的 `TodoItem` 声明。

## 测试

- 单元测试，每个新用例都先红后绿：`tool-todo` 在工具处和持久化不变量处接受 `blocked`、报告其计数、对全部 completed 或 blocked 的列表跳过续轮并在阻塞项恢复工作时重新续轮、对这种列表保持过时列表提醒沉默，并且只在启用时于描述中说明续轮；`context-nudge` 写出通告的容量与未知两种情形；`tool-goal` 允许当前目标轮次暂停并收到一条收尾通知，而 `edit` 与 `resume` 仍被拒绝；`goal-round-driver` 渲染来源与停止方式；`TodoPanel` 渲染阻塞图标与计数。
- 经由随附应用的 keyless 快照：新的 `goal-pause` 场景在还剩三轮时于第一轮暂停，收到一条 `<goal_paused>` 收尾通知和一条收尾消息，并且不再准入第二轮；`goal-wrapup` 与 `goal-round-driver` 已按新的提示词与收尾刷新；展示 `todo_write` 或目标工具的场景，其提示与工具 schema 侧车已刷新，差异仅为预期的句子；Web 组合的系统提示 golden 已按指引句子刷新。
- 真实实例：随附的 Web 组合以 Standard 模式运行，经认证的浏览器对接脚本化模型。一份从两个 `in_progress` 项变为一个 `completed`、一个 `blocked` 的列表，只触发了一次 todo 续轮，此后不再触发——两轮、四步——计划条显示 `1 completed · 1 blocked` 与暂停条图标。一个在第一轮内暂停的目标（还剩 255 轮）收到一条 `<goal_paused>` 收尾通知，显示出收尾消息和带 Resume 的 `Paused Goal` 栏，并且没有触发第二轮。压力提醒到达时写明了路由通告的容量（`1000000` tokens），在尚未记录任何容量之前则是“未知”一句。
