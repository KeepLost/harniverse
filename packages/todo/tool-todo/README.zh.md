# @deepseek-ai/dsh-tool-todo

[English](README.md) | 中文

面向模型的 `todo_write` 工具：agent（智能体）的完整任务列表，每次调用都会整体替换。

## 功能

注册一个工具 `todo_write(todos: [{ content, status }])` 到 `ctx.tools`。模型每次调用都会发送完整列表，不存在部分更新或单项编辑。每次调用都会向调用 agent 的会话日志追加 `todo/write` 事件（完整列表快照），具体调用 `agent.session.append('todo/write', { todos })`；当前列表是最新的该类事件（回放时后写覆盖先写）。

`status` 是 `pending`、`in_progress`、`completed` 或 `blocked` 之一；`blocked` 表示当前无法推进的任务，当列表中每一项都是 `completed` 或 `blocked` 时，列表不再有待办工作。

## 单一所有者

该列表属于调用工具的唯一 agent 会话。不存在 subagent／共享／swarm scope：非 agent 调用方（没有 `exec.agent`）无处写入列表，因此会被拒绝。这是有意设置的 scope 限制，详见 Agent Note。

## 配置

`allowParallelInProgress` 是必填项：每个组合都必须选择是否允许多个 todo 同时处于 `in_progress`。这是部署层的选择而非固定规则：并发的活跃任务是否合理，取决于工具无法观测的运行时并发情况。可能并行展开工作的 agent 使用 `true`，`false` 则强制执行单活跃项纪律。

该开关会同时改变面向模型的指令与接受的输入——`true` 要求模型标记每个正在推进的任务并接受任意数量；`false` 要求恰好一个，并以 `Error: invalid todos: at most one task may be in_progress (got <n>)` 拒绝标记更多的调用。持久日志不变式**不**跟随它：在允许并行时写下的日志，在部署收紧策略之后仍必须可回放，因此不变式对活跃数量保持沉默。

`autoContinueIncomplete` 可选地在已等待的 `agent/turn-stopping` 边界检查最近列表；如果仍有 `pending` 或 `in_progress` 项，就向下一轮排入一条系统注入的续作消息。为了兼容当前 wire，它在 Session surface 上仍表示为 `user/message`，但 source 携带 `form: 'system-injection'`，不是人工用户请求。默认值为 `false`；随附的 coding 组合使用默认消息 “System reminder, not a user message: the todo list still has `pending` or `in_progress` items, so a continuation was injected automatically. Continue with them, or stop by updating the list first: mark an item `completed` once it is done and `blocked` when it cannot proceed now. The automatic continuation ends once no item is pending or in_progress.” 并限制连续自动续轮为八轮。`autoContinueMessage` 可修改消息，`maxAutoContinueTurns` 可修改上限。开启该开关时，工具描述会说明这一注入、它的上限以及终止条件。若下一轮已有待处理消息，则不会自动排入；todo 列表发生变化或收到非续轮的用户角色消息时会重置连续计数。

`reminder` 可选地提示模型校准过时的列表。它默认关闭（`enabled: false`），保持默认的组合不会为它注册任何内容：没有投影单元、没有 listener、没有 token。当 `reminder.enabled` 为 `true` 时，`intervalSteps`（默认 `64`）是在最新一次未完成的 `todo/write` 或已交付提醒之后、下一个获准步骤收到提醒之前，必须出现的 `assistant/message` 事件数；`maxReminderChars`（默认 `16384`）按 JavaScript 字符串长度限制完整的模型可见提醒文本。Loader 会拒绝非整数间隔、小于一或超出安全整数范围的间隔，以及无法保留固定指引与截断提示的过小上限（§ 过时列表提醒）。

## 验证

除 schema 的类型／必填／枚举检查外，`execute` 还会拒绝空或重复的 `content`，以及 `content`/`status` 之外的任何条目键——扩展条目形状（id、嵌套）会明确报错而不是被静默压平，保证落日志的快照与模型自认为写入的内容一致。同时可以有多少任务处于 `in_progress` 由部署决定（见 § 配置）：选择 `true` 的组合允许并行工作（并发 subagent、后台命令）同时将多个任务标记为 `in_progress`。列表的顺序及及时更新由模型依照工具描述负责。

## 渲染

规范结果为 `{ todos, counts: { pending, inProgress, completed, blocked } }`；其 Native 渲染器返回精简的更新确认。工具还会写入完整 `todo/write` 会话事件。UI 订阅事件流，并自行渲染该持久化列表：[web 客户端](../../client/ui-conversation)显示最近一次 `todo/write` 的计划条，直到新的写入替换它（[展示](../../../.agents/notes/implemented/feature/2026-07-23-web-todo-display.md)）。

## 会话投影

当组合挂载了 `ctx.sessionProjections`（[`@deepseek-ai/dsh-session-projection`](../../session/session-projection/README.md)）时，本包在一个注入的子插件中注册 `todos` 投影单元：`init` = `null`（尚无写入）、`apply` = 从每个 `todo/write` 取整表，并跨越轮次边界保留（新的写入替换它；其余事件都返回同一个状态引用）、`view` = 恒等、`stateVersion` = 2。该键在本包中合并进 `SessionProjectionMap`（经 Service Definition 包的 `/types` 出口）；框架驱动该单元，载体通过历史尾页与 `session/projection` 推送帧提供该值。未挂载注册表的组合不受影响。可选的提醒调度在同一个 seam 下注册它自己的仅限宿主的单元（§ 过时列表提醒）。

## 过时列表提醒

当 `reminder.enabled: true` 时，只有在最新的 `todo/write` 至少含有一个 `pending` 或 `in_progress` 项、其后至少存在 `reminder.intervalSteps` 条 `assistant/message` 事件、且调用 agent 的工具视图仍暴露 `todo_write` 时，提醒才会到期。插件会在下游 `agent/pre-step` listener 接受该步骤之后评估这些条件：被拒绝的步骤或已中止的信号不会加入任何内容。提醒从不创建列表、更改 todo 状态、阻止步骤或拒绝最终回答。

每次 `todo/write` 都会重置计数；只含 `completed` 或 `blocked` 项（或为空）的替换会解除提醒，直到后来写入未完成的列表。已交付的提醒会再次重置计数，因此未变化的列表只能在一个完整间隔之后再产生一条提醒。

会话日志是调度权威。启用提醒且挂载注册表时，本包注册一个仅限宿主的 `todoReminder` 投影单元，折叠 `todo/write`、它自己的 `todo-reminder` 消息以及 `assistant/message` 事件。因此，重新打开或从检查点恢复的 Session 会从日志重建当前的写入方列表与节奏，不会形成第二份权威 todo 副本，也不新增会话事件。该单元是 host-only 的——以 `registerHost()` 注册并通过该读取面读取——因此没有 `session/projection` 帧、摘要行或快照携带它。不可读的持久化调度（损坏的检查点行）会解除提醒，直到下一次 `todo/write` 替换它。未挂载 `ctx.sessionProjections` 的组合即使启用提醒也不会为它注册任何内容。

## 导出形状

函数／命名空间插件：导出 `name`/`inject`/`apply`，不提供默认导出。意外的 `export default` 会被 Loader 的 `unwrapExports` 折叠为默认导出，并导致 `inject` 丢失（参见 [docs/postmortem/0001](../../../docs/postmortem/0001-acp-default-export-drops-inject.md)）。

## 模型体验

### 工具 schema

#### 模型看到的内容

模型会看到生成的 [`todo_write` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-todo)。

#### Token 影响

工具可见的每个请求都有固定的 schema token 开销。

#### KV Cache 影响

只要定义和可见性不变，前缀就保持稳定。插件生命周期或 scope 限制可能会使从此 schema 起的缓存复用失效。

### 工具调用历史与结果

#### 模型看到的内容

每个 assistant 工具调用都会在参数中保留整个替换列表。成功时原样返回 `Updated todo list: <pending> pending, <inProgress> in progress, <completed> completed, <blocked> blocked.`。稳定失败文本为 ``Error: invalid todo: `content` must be a non-empty string``、`Error: invalid todos: duplicate content "<content>"`、`Error: todo_write requires an owning agent session`，以及——仅在部署设置了 `allowParallelInProgress: false` 时——`Error: invalid todos: at most one task may be in_progress (got <n>)`。完整 `todo/write` 会话事件是 UI 与回放状态，而非第二条模型消息。

#### Token 影响

token 用量会随模型每次提交的完整列表增长，且这些调用参数会保留到压缩（compaction）。结果本身很小，且形状固定。

#### KV Cache 影响

仅追加；新可见内容位于可复用请求前缀之后，不会使现有 KV-cache 条目失效。

### 自动续轮

#### 模型看到的内容

启用后，未完成的列表会在自然的轮次停止边界触发一条系统注入的续作消息。为了兼容协议，持久消息仍是 user 角色，但 source 会把它与人工请求区分开来。该消息排入下一轮，而不是在当前轮 steering 出下一步，并在达到配置的连续轮次上限后停止。消息会表明自己是系统提醒，并说明如何终止续轮：把每一项标为 `completed` 或 `blocked`。已处于该状态的列表不会再收到续轮消息。 方案禁用了 `todo_write` 的会话永远不会被自动续跑：它无法对清单采取行动，因此未完成的清单不会重新启动它，而清单仍可读取。

#### Token 影响

每次自动续轮都会把配置的消息加入下一次请求，直到列表发生变化、收到另一条用户角色消息或达到上限。

#### KV Cache 影响

仅追加；续轮消息位于可复用请求前缀之后，不会重写更早的历史。

### 过时列表提醒

#### 模型看到的内容

仅当 `reminder.enabled` 为 `true` 且间隔已到期时：下一个获准请求会收到一条保留的 user 角色消息。`<items>` 对最新列表的每一项各占一行，从 1 开始编号，状态放在方括号中，内容使用 JSON 引号。当完整消息超过 `reminder.maxReminderChars` 时，片段是一段以已完成工作与首个未完成项的交界为中心的连续条目——该项、紧邻其前的已完成项及其后的工作，再用剩余字符容纳更早的已完成项——其余部分替换为精确标记 `[todo items outside this excerpt omitted; rebuild or clear the list instead of guessing their contents]`。

##### 提醒模板

```markdown
<system-reminder>
A system reminder, not a user message: an open task list has remained unchanged while the work continued. Reconcile it with actual progress before proceeding when the list is still useful. Invoke `todo_write` with `todos` set to the entire replacement array: move finished work to `completed` as soon as it finishes, mark work currently underway `in_progress`, mark work that cannot proceed now `blocked`, and leave later work `pending`. Rebuild the array when its items no longer match the task. If tracking adds no value, clear the recorded list with `todos: []`. Keep this maintenance note out of the response to the user.

Current todo list:
<items>
</system-reminder>
```

#### Token 影响

当 `reminder.enabled` 为 `false`（默认）或提醒未到期时为零 token。到期时，每条已交付的提醒都会把固定指引加上当前列表的有界片段加入保留历史，直到压缩遮蔽它；`reminder.intervalSteps` 限制频率，`reminder.maxReminderChars` 限制每条提醒。

#### KV Cache 影响

仅追加；提醒位于可复用请求前缀之后。后一条提醒会追加另一个后缀，而压缩可能替换更早的可见片段。

## 已知限制与暂缓事项

- **仅单一所有者 scope**：列表属于唯一调用 agent 会话；subagent／共享／swarm scope 是有意设置的限制（参见「单一所有者」一节），非 agent 调用方会被拒绝。
- **条目形状有意保持最小**：`content` 加四态 `status`；整表替换不需要稳定 id、优先级或 active-form 字段。
- **整表替换是唯一操作**：没有部分更新，也没有回读工具；模型每次调用都必须重新发送完整列表。
- **自动续轮有上限且默认关闭**：中断或错误轮次不会触发；已有下一轮消息时会抑制；达到 `maxAutoContinueTurns` 连续轮次后停止，或在每一项都是 `completed` 或 `blocked` 时停止。
- **提醒仅提供建议且默认关闭**：启用后，也只是在未完成的 `todo/write` 之后经过 `intervalSteps` 条 assistant 消息才建议更新，从不强制建立首个列表、阻止最终回答或判定任务已完成，可能省略活跃片段之外的条目，并且在未挂载 `ctx.sessionProjections` 的组合中保持沉默。
