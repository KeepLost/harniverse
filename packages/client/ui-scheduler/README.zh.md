# @deepseek-ai/dsh-client-ui-scheduler

[English](README.md) | 中文

仪表盘列出全部定时任务，可按名称、指令或 ID 搜索，按状态筛选。复制会打开沿用原设置的草稿，保存后生成独立任务。名称可留空，最多 120 个字符。后台任务表面的 定时任务 组（[`ui-jobs`](../ui-jobs/README.md) 声明的 `jobs.group` slot）显示投递到所查看会话的每个任务——名称或指令、下次执行时间，以及暂停、恢复和删除——没有这样的任务时不渲染任何东西。会话页头不再有自己的定时任务触发器。两个列表在调度变更和重连后刷新。

每个任务选择一种规则：延迟、指定时刻、固定间隔、每周多选（含每日）、Cron 或 RRULE。固定间隔为 5 分钟至 30 天，首次可立即执行、延迟执行（大于零且不超过 30 天）或指定时刻执行。分钟数可含小数。RRULE 必须指定首次时间。时区默认采用宿主系统时区。预览向宿主请求未来最多三次执行时间，异区时附浏览器时间。保存时重新计算相对延迟。仅编辑名称或指令会保留原规则。

每次投递都新建会话的任务才提供「立即运行」。工作目录和预设留空时使用宿主默认值，模型可跟随部署默认值或指定提供方和模型。选择沿用当前会话的模型时，目录和预设也默认取自该会话。指定会话和本会话目标始终使用已有会话，即使选择重置上下文也是如此。

表格从任务记录读取投递信息。编辑时打开投递历史才请求最新一页，可按游标加载更早记录。每条记录显示触发方式、目标会话和已知的实际轮次。投递成功不代表该轮已完成，处理结果请在目标会话查看。

## 组合

| 方面 | 行为 |
|---|---|
| 注入 | `sessions`、`slots`、`locale`、`remote`、`remote.scheduler`、`connection`。 |
| 插槽 | `jobs.group`，id `schedule-list`，order 30（在内置后台作业组之后）。 |
| 选项卡插槽 | `dashboard.center.tab`，id `schedules`，order 10（仪表盘选项卡环的第一个）；外壳（`dsh-client-ui-dashboard`）持有标题、返回与选项卡环。 |
| 手机形态 | 在框架的 `phone` 形态下（见[Web 样式](../../../docs/web-styling.md)），表格每一行画成标签/值配对的卡片，表头文字通过各单元格的 `data-label` 提供。 |
| 数据 | 每次挂载、每次变更后、宿主转发每一次 `scheduler/change` 时以及重连完成后读一次 Remote；变更触发的读取保留已渲染的行，只有最新的应答会落地；无业务存储，storage-domain 表始终是权威。 |
| 列表范围 | 会话作用域的 Remote `list` 返回投递到所查看会话的任务：它的 `current` 记录和点名它的 `session` 记录，无论由谁创建；`job` 记录不在任何会话列出。仪表盘仍列出全部任务。 |
| 变更 | 该分组调用带会话 ID 的 `update` 和 `delete`，遵循调度器既有的管理规则——按投递目标列出不扩大任何权限。仪表盘调用 `updateAny`、`deleteAny` 和 `runNow`。新建会话和指定会话目标通过 `createGlobal` 创建；目标为本会话或显式沿用会话默认值时调用 `create`。 |
| 溯源 | 中央记录提供单调递增的 `promptRevision`，以及服务端生成的 `lastPromptEdit` 操作者/时间元数据；视图经 `updateAny` 的修订归属到记录 origin。 |

## 键盘快捷键

经可选的 `shortcuts` 边（[dsh-client-shortcuts](../shortcuts/README.md)），插件把 `schedule.open`（Alt+Shift+S；macOS 为 Cmd+Option+S）绑定到 `ctx.layout.setCenterView('dashboard', 'schedules')`：仪表盘经其中央视图请求在本包的标签页上打开，这也是本包依赖 `ui-layout` 的原因。[应用快捷键 Agent Note](../../../.agents/notes/implemented/feature/2026-12-29-application-shortcuts.md)记录了键位。

## Model Experience

None，因为本包为人类渲染 scheduler Remote 状态，不接触任何 prompt、消息、schema、流或工具结果。模型对同一批调度的视角在 [`dsh-tool-scheduler`](../../schedule/tool-scheduler/README.md)。

#### KV Cache 影响

无；本包从不组装或发送提供方请求。


## Known Limitations and Deferred Work（已知限制与延后工作）

- 目标和上下文模式在创建后固定。如需更改，可复制任务。
