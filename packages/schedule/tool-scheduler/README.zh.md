# @deepseek-ai/dsh-tool-scheduler

[English](README.md) | 中文

预设选配的模型侧调度工具：`schedule_create`、`schedule_list`、`schedule_update`、`schedule_delete`，运行在宿主 `ctx.scheduler` 服务之上。服务保持在宿主平面；本包的预设行决定其 agent 能否调用这些工具，与 `@deepseek-ai/dsh-tool-goal` 同构。设计决策见[定时投递 Agent Note](../../../.agents/notes/implemented/feature/2026-09-08-host-scheduler.md)。

## 工具

| 工具 | 契约 |
|---|---|
| `schedule_create` | 使用 `run_at` 或 `after_minutes`，可加 `every_minutes`（最小 5）；或使用 `local_time`，可加 `weekdays` 和 `time_zone`。可选 `target`（`current`/`job`）与 `context`（`continue`/`fresh`）。经 `ctx.scheduler.create` 创建并归属到调用方 agent。 |
| `schedule_list` | 调用会话拥有的调度，按到期时间升序。 |
| `schedule_update` | 就地改写 prompt 和/或暂停、恢复调用会话拥有的一个调度；至少需要一个字段。暂停时不再报告下次运行；恢复时报告第一个未来运行。 |
| `schedule_delete` | 取消调用会话拥有的一个调度。 |

## 组合

| 方面 | 行为 |
|---|---|
| 注入 | 依赖 `scheduler`；没有该服务的组合中保持 pending。 |
| 作用域 | 在挂载它的预设作用域上注册，`minimal` Profile 因此保持两工具契约。 |
| 归属 | 创建写入 `{kind: 'model', sessionId}`；list、update 与 delete 都按调用会话过滤。 |

## Model Experience

### 调度任务工具

#### 模型所见

`schedule_create` 接受 `prompt`，配合 `local_time: "09:00"` 每日投递。加上 `weekdays: [1, 3, 5]` 即每周一、三、五执行。`time_zone` 默认为创建时宿主系统的时区；响应给出所选时区和首次 UTC 时刻。`schedule_list` 按到期升序列出调用会话的调度；`schedule_update` 按 id 就地改写 prompt 和/或暂停、恢复；`schedule_delete` 按 id 取消一个。

#### Token 影响

工具 schema 在列出工具的请求中增加少量固定成本；每次调用的结果增加一个短块。投递的 prompt 作为普通 user 消息按其自身 token 计费。

#### KV Cache 影响

工具 schema 与渲染结果都是静态文本；重复调用除记录的值本身外不增加 KV-cache 增长。


## Known Limitations and Deferred Work（已知限制与延后工作）

- **模型面不支持改规则** —— `schedule_update` 只覆盖 prompt 与状态；重排意味着删除后重建，模型因此始终留在自己会话的权限域内。
- **`schedule_create` 不支持任意 `session` 目标** —— 将任务绑定到任意命名会话是经管理视图 Remote 面做出的人工决策。
