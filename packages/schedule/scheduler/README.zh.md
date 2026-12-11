# @deepseek-ai/dsh-scheduler

[English](README.md) | 中文

宿主级持久调度器（`ctx.scheduler`）。定时 prompt 存放在唯一的中央 storage-domain 存储里；at/after/every 规则驱动 wall-clock 定时器；投递经 idle 维护相位到达热会话、经 `agents.resume` 冷唤醒冷会话，可先重置表面，并惰性创建专属作业会话。每条投递消息在逐字 prompt 外携带模型面进展信封（调度 id、规则、计划与实际触发时刻、下次运行），同样的事实以结构化字段随消息 source 传递；模型面工具位于预设作用域的 `@deepseek-ai/dsh-tool-scheduler`。[定时投递 Agent Note](../../../.agents/notes/implemented/feature/2026-09-08-host-scheduler.md) 拥有设计决策。

## Remote 面

会话作用域的 Typert Remote 方法（带能力门控）把同一存储暴露给浏览器：`list` 与 `runs`（`harniverse.observe`），以及 `create` / `update` / `delete`（`harniverse.operate`）。全局管理面为定时任务管理视图补充 `listAll` / `runsOf`（`harniverse.observe`）与 `updateAny` / `deleteAny`（`harniverse.operate`）：读取覆盖全部记录，编辑以能力认证的人工取代会话所有权检查；全局面上的 prompt 修订归属记录来源。生成的 `@deepseek-ai/dsh-scheduler/remote` 客户端经 `dsh-api-remotes` 装配，Web UI 组合的正是工具所用的同一组方法。

每一次对存储的持久写入都会自我通告：创建、属主编辑、删除、投递推进其记录、作业会话绑定以及记录一次运行，都会在新状态可读后发出无载荷的宿主事件 `scheduler/change`。宿主将其作为 `host/remote-event` 帧转发给浏览器，Web 定时任务面在每次通告后经这些 Remote 重新读取；抛错的监听器只会被记入日志，不会让已提交的写入失败。

## 服务契约

| 操作 | 结果 |
|---|---|
| `create({prompt, rule, target, contextMode, createdBy})` | 校验并存储一条记录；首个到期时刻武装定时器。 |
| `list()` / `listForSession(sessionId)` | 全部记录按下次到期排序；某会话拥有的子集。 |
| `listRuns(scheduleId, ownerSessionId?)` | 按最新优先返回持久化投递尝试；可选 owner 限制读取范围。 |
| `update(id, {prompt?, status?, rule?}, by?)` | 在会话所有权下编辑 prompt、生命周期或规则；规则补丁从当下重算下次到期并重新武装定时器；恢复时把下次到期移到当下之后的第一次出现，没有剩余出现的记录置为完成；省略 `by` 为宿主权限。 |
| `remove(id, by?)` | 以相同所有权规则删除。 |

目标沿用官方词表并加一个下游扩展：`current`（创建者会话）、`job`（惰性创建的专属会话）、`session`（由人工经管理视图显式绑定的任意命名会话——热或冷唤醒；所有权仍归创建者）。

规则沿用官方词表：`after`（一次性延迟）、`at`（一次性时刻，逾期补跑一次）、`every`（锚定周期，最短五分钟，错过跳至最近槽位）。失败的一次性任务十分钟后重试并记录 `lastError`；失败的 `every` 在下一槽位继续。派发在提示词入队的时刻认领槽位：记录在派发等待空闲阶段期间被暂停、删除或重排，则不再投递；等待跨过更多 `every` 边界时，只投递最近错过的槽位。恢复已暂停的记录会排到恢复时刻之后的第一次出现：暂停期间错过的出现不补跑，时刻已过的一次性任务直接置为完成、不再运行。`fresh` 投递先经 `ctx.contextReset` 重置目标表面。每次派发追加一条 log-only 的 `schedule/dispatch` 溯源事件与一条 plugin source 为 `schedule` 的 `user/message`，随后 flush。

向某会话投递的活跃记录通过 `workspace/session-activity` 的 `schedule` 家族上报（记录 id 加截断的 prompt 标签），归档该会话因此会点名该计划；调度器不注册停止监听——计划保留。送达会话已归档的到期槽位按成功推进，并记录一条状态为 `skipped`、无错误的运行，取消归档后在下一个到期时刻恢复投递。

## 组合

```yaml
- id: storage
  name: '@deepseek-ai/dsh-storage'
- id: storage-json
  name: '@deepseek-ai/dsh-storage-json'
  config:
    root: !!js dshHomePath('storages')
- id: storage-domain
  name: '@deepseek-ai/dsh-storage-domain'
  config:
    backend: json
- id: scheduler
  name: '@deepseek-ai/dsh-scheduler'
```

随附 web-app bundle 在 storage 行之后装载；opt-in 的官方 `dsh-schedule`（会话内提醒）仍可供偏好上游设计的组合使用 —— 二者只能组合其一，以免 `schedule_*` 工具重名。

## 模型体验

### 定时 prompt

#### 模型看到什么

`schedule_create` 接受 `prompt` 与一个时间参数（`run_at` 或 `after_minutes`）、可选的 `every_minutes` 周期、可选的 `target`（`current`/`job`）与 `context`（`continue`/`fresh`）。每次投递以一条 plugin source 为 `schedule` 的 `user/message` 到达，前有 log-only 的 `schedule/dispatch` 溯源事件。

#### Token 影响

工具 schema 与结果在列出工具的请求中增加少量固定成本；投递的 prompt 作为普通 user 消息按其自身 token 计费。

#### KV Cache 影响

调度器不再注册任何运行时上下文 section：创建、运行或删除定时任务都不会扰动 context-snapshot 状态机，调度事实仅通过每条投递的信封到达模型。执行历史是中央存储元数据，不注入模型上下文。

## 已知限制与暂缓事项

- **无 cron 表达式与 DST 锚定的日历周期** —— `every` 是锚定首次运行的固定毫秒间隔；日历锚点暂缓。
- **作业会话以组合默认运行** —— 调度器尚未为惰性创建的作业会话挂载录制的 Agent Profile。
- **错过的运行合并为一次投递** —— 逾期的 `every` 按最近错过槽位补跑一次后继续；不提供逐槽追赶。
- **`session` 目标在派发时校验而非创建时** —— 写错或已被删除的目标会话以带 `lastError` 的失败运行呈现，而非创建时拒绝；管理视图的选择器只提供已知会话。
- **已完成的任务不可重排** —— `done` 记录拒绝规则补丁；请重新创建。
