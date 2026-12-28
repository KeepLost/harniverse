# @deepseek-ai/dsh-client-ui-scheduler

[English](README.md) | 中文

定时任务管理面：仪表盘的「定时任务」选项卡（`dashboard.center.tab`）覆盖全部已存储任务——表格含 ID、指令、绑定会话、规则、到期时刻、状态与最近一次投递的目标会话——外加新建/编辑抽屉（指令、绑定会话（可指定任意会话）、规则、起始/间隔、上下文模式、状态、执行历史），以及会话头列表（`conversation.session.header.actions`）的暂停/恢复/删除操作。选项卡走 host 权限 Remote 面（`listAll`/`runsOf`/`create`/`updateAny`/`deleteAny`）；会话头条目保持会话属主限定。两个界面在宿主转发每一次 `scheduler/change` 时以及重连完成后都会重新读取，因此在别处新建、编辑、投递或删除的任务无需刷新即可出现。

选择一次性时间、每日或每周多选时，编辑器默认使用宿主操作系统时区。可主动选择浏览器时区或指定命名时区。保存后固定使用所选时区。每周可快捷选择周一至周五或周末，不考虑节假日和调休。暂停的任务显示恢复时重算下次执行时间。仅修改提示词会保留原定时刻。

## 组合

| 方面 | 行为 |
|---|---|
| 注入 | `sessions`、`slots`、`locale`、`remote`、`remote.scheduler`、`connection`。 |
| 插槽 | `conversation.session.header.actions`，id `schedule-list`，order 10（先于 job 目录）。 |
| 选项卡插槽 | `dashboard.center.tab`，id `schedules`，order 10（仪表盘选项卡环的第一个）；外壳（`dsh-client-ui-dashboard`）持有标题、返回与选项卡环。 |
| 手机形态 | 在框架的 `phone` 形态下（见[Web 样式](../../../docs/web-styling.md)），表格每一行画成标签/值配对的卡片，表头文字通过各单元格的 `data-label` 提供。 |
| 数据 | 每次挂载、每次变更后、宿主转发每一次 `scheduler/change` 时以及重连完成后读一次 Remote；变更触发的读取保留已渲染的行，只有最新的应答会落地；无业务存储，storage-domain 表始终是权威。 |
| 头部标签 | 运行中的任务优先，其次是已暂停的；只有已结束任务时显示已结束。 |
| 变更 | 会话头走会话属主的 `update`/`delete`；视图走全局 `updateAny`/`deleteAny`（能力鉴权），创建通过 `create` 归属到当前会话。 |
| 溯源 | 中央记录提供单调递增的 `promptRevision`，以及服务端生成的 `lastPromptEdit` 操作者/时间元数据；视图经 `updateAny` 的修订归属到记录 origin。 |

## Model Experience

None，因为本包为人类渲染 scheduler Remote 状态，不接触任何 prompt、消息、schema、流或工具结果。模型对同一批调度的视角在 [`dsh-tool-scheduler`](../../schedule/tool-scheduler/README.md)。

#### KV Cache 影响

无；本包从不组装或发送提供方请求。


## Known Limitations and Deferred Work（已知限制与延后工作）

- 编辑抽屉不能改绑目标会话或上下文模式（scheduler 更新契约没有这些字段）；变通方式是新建任务。
- 抽屉的 `every` 规则接受 5 至 43,200 整分钟。新建或更改间隔时立即开始。
