# @deepseek-ai/dsh-tool-scheduler

[English](README.md) | 中文

预设选配的模型侧调度工具：`schedule_create`、`schedule_list`、`schedule_update`、`schedule_delete`，运行在宿主 `ctx.scheduler` 服务之上。服务保持在宿主平面；本包的预设行决定其 agent 能否调用这些工具，与 `@deepseek-ai/dsh-tool-goal` 同构。设计决策见[定时投递 Agent Note](../../../.agents/notes/implemented/feature/2026-09-08-host-scheduler.md)。

## 工具

| 工具 | 契约 |
|---|---|
| `schedule_create` | 提供 `prompt` 和一条时间规则，可选 `name`（最多 120 个字符）。复制任务时，用原提示词和支持的设置再次创建。副本有独立的 ID 和历史。 |
| `schedule_list` | 跨会话列出任务，按到期时间升序排列。可用 `name` 按名称子串筛选，忽略大小写。 |
| `schedule_update` | 提供 `schedule_id`，就地修改名称、提示词、状态（`paused`/`active`）或时间规则，保留 ID 和历史。目标、作业设置和上下文模式不可修改。要立即投递作业，只传 `schedule_id` 和 `run_now: true`。 |
| `schedule_delete` | 按 `schedule_id` 跨会话取消任务。 |

创建和改期时只能选择一种时间规则。用 `run_at` 指定首次执行时刻，或用 `after_minutes` 指定首次执行前的延迟。可加 `every_minutes`（最少 5 分钟）从首次执行起按固定间隔重复。`local_time` 指定每天的本地时刻，可用 ISO `weekdays` 限定星期。也可使用五个数字字段的 `cron`，或 `FREQ=DAILY` 这样的 `rrule` 规则体，后者须配合精确到整秒、带 Z 或偏移量的 ISO `start`。`time_zone` 适用于 `local_time`、`cron` 和 `rrule`，默认为宿主时区。

`target: "current"`（默认）投递到创建会话。`context` 默认为 `continue`；`fresh` 会在投递前重置上下文。两种模式都禁止立即投递到已有会话。`target: "job"` 每次都新建普通会话，不继承聊天历史、临时授权或审批结果。目录、预设和模型默认取创建会话的有效值。可用绝对路径 `cwd`、`preset` 和 `model` 显式指定，模型可用 `{"provider":"…","model":"…"}` 固定，也可用 `"default"` 跟随部署默认值。准入与权限检查仍然生效。

## 组合

| 方面 | 行为 |
|---|---|
| 注入 | 依赖 `scheduler`；没有该服务的组合中保持 pending。 |
| 作用域 | 在挂载它的预设作用域上注册，`minimal` Profile 因此保持两工具契约。 |
| 访问权限 | 每次调用都需要 Agent。跨会话管理受内置工具和会话级权限约束。创建时记录 `{kind: 'model', sessionId}`。 |

## Model Experience

### 调度任务工具

#### 模型所见

创建结果给出首次 UTC 时刻及适用的日历时区。列表展示 ID、名称、提示词、设置、投递目标和下次执行时间。复制后的 `current` 指向调用会话。暂停时无下次执行时间；恢复后若还有执行机会，则报告第一个未来时刻。手动运行返回投递状态和运行 ID，后续结果由目标会话负责。

#### Token 影响

工具 schema 在列出工具的请求中增加固定成本。列表结果随匹配任务数量和提示词长度增长。投递的 prompt 作为普通 user 消息按其自身 token 计费。

#### KV Cache 影响

工具 schema 与渲染结果都是静态文本；重复调用除记录的值本身外不增加 KV-cache 增长。


## Known Limitations and Deferred Work（已知限制与延后工作）

- **`schedule_create` 不支持任意 `session` 目标** —— 将任务绑定到任意命名会话是经管理视图 Remote 面做出的人工决策。
