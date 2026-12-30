# @deepseek-ai/dsh-scheduler

[English](README.md) | 中文

宿主级持久调度器（`ctx.scheduler`）。定时 prompt 存放在唯一的中央 storage-domain 存储里。固定与日历规则驱动分段等待的墙上时钟定时器。投递经 idle 维护相位到达热会话、经 `agents.resume` 冷唤醒冷会话，可先重置表面，每次作业新建会话。每条投递消息在逐字 prompt 外携带模型面进展信封（调度 id、规则、计划与实际触发时刻、下次运行），同样的事实以结构化字段随消息 source 传递；模型面工具位于预设作用域的 `@deepseek-ai/dsh-tool-scheduler`。[定时投递 Agent Note](../../../.agents/notes/implemented/feature/2026-09-08-host-scheduler.md) 拥有设计决策。

## Remote 面

Remote 读取需要 `harniverse.observe`（`list`、`listAll`、`preview`、`systemTimeZone`、`runPage`、`runs`、`runsOf`），变更需要 `harniverse.operate`（`create`、`createGlobal`、`update`、`updateAny`、`delete`、`deleteAny`、`runNow`）。会话作用域的 `list` 按投递目标筛选，创建会话标识只用于溯源。模型能否跨会话管理取决于工具与会话门禁。

每一次对存储的持久写入都会自我通告：创建、属主编辑、删除、投递推进其记录以及记录一次运行，都会在新状态可读后发出无载荷的宿主事件 `scheduler/change`。宿主将其作为 `host/remote-event` 帧转发给浏览器，Web 定时任务面在每次通告后经这些 Remote 重新读取；抛错的监听器只会被记入日志，不会让已提交的写入失败。

## 服务契约

| 操作 | 结果 |
|---|---|
| `create({name?, prompt, rule, target, contextMode, createdBy})` | 校验并存储一条记录；首个到期时刻武装定时器。 |
| `list()` / `listForDeliveryTarget(sessionId)` | 全部记录按下次到期排序；投递到某会话的子集——该会话的 `current` 记录和点名它的 `session` 记录，无论由谁创建。`job` 记录不在任何会话列出。Remote `list` 提供此读取，不改变管理权限。 |
| `runPage({ scheduleId, before? })` | 每页五条，最新优先。用返回的 `cursor` 排他读取更早一页。`runs`、`runsOf` 仅返回最近一页。 |
| `update(id, patch, by?)` | 修改名称、提示词、状态或时间规则；保留任务 ID 和历史。 |
| `remove(id, by?)` | 删除任务。 |

`current` 投递到创建会话，`session` 指向已有会话；两者可选择延续或在投递前用 `fresh` 重置上下文。`job` 每次新建普通会话，旧 `jobSessionId` 仅保留历史意义。创建任务时固定工作目录和 Agent 预设，模型可固定或随部署默认值变化。会话内创建沿用当前有效配置，全局创建使用宿主默认值。只有 `job` 允许立即运行，手动投递不移动下一次计划。

`after` 延迟一次，`at` 在指定时刻执行一次，`every` 从首次运行开始按五分钟至三十天的固定间隔重复。`weekly` 选择一个或多个 ISO 星期编号（周一为 1，周日为 7），在指定时区的 `HH:mm` 执行。全选七天即每日执行。`systemTimeZone`（`harniverse.observe`）提供宿主默认时区。规则固定使用所选时区。当地时刻不存在时，重复任务跳过该次，一次性任务拒绝保存；时刻重复时只取较早一次。 每项任务选择一条常规规则、五字段数字 Cron 或 RRULE。表达式最长 1024 字符。RRULE 使用单行规则体、独立命名时区和带偏移的整秒起点，如 `FREQ=DAILY;COUNT=3`。宿主用相同算法预览未来最多三次。

宿主启动时跳过停机期间错过的时点。在线时定时器延迟只投递最近一个到期时点。目标忙时等待空闲后重试，最多额外两次。消息入队后不重发；对应 `user/message` 进入步骤才记录成功和实际轮次。后续结果和通知归目标会话。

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

每次投递产生一条来源为 `schedule` 的 `user/message`，前有 `schedule/dispatch` 溯源事件。参数见[调度工具](../tool-scheduler/README.md)。

#### Token 影响

工具 schema 与结果在列出工具的请求中增加少量固定成本；投递的 prompt 作为普通 user 消息按其自身 token 计费。

#### KV Cache 影响

调度器不再注册任何运行时上下文 section：创建、运行或删除定时任务都不会扰动 context-snapshot 状态机，调度事实仅通过每条投递的信封到达模型。执行历史是中央存储元数据，不注入模型上下文。

## 已知限制与暂缓事项

- 日历规则不含法定节假日和调休。
- 存储域启动时加载已有记录并构建索引。分页限制每次查询读取量，历史没有自动过期策略。
- 宿主停机时错过的时点不补发。
- **`session` 目标在派发时校验而非创建时** —— 写错或已被删除的目标会话以带 `lastError` 的失败运行呈现，而非创建时拒绝；管理视图的选择器只提供已知会话。
- **已完成的任务不可重排** —— `done` 记录拒绝规则补丁；请重新创建。
