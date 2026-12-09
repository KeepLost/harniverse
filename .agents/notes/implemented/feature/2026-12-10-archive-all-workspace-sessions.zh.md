# Agent Note: 一次操作归档某个工作区的全部 Session

Status: implemented

[English](2026-12-10-archive-all-workspace-sessions.md) | 中文

## 问题

整理一个已完工的工作区，要么对每个 Session 重复执行行菜单归档，要么打开侧边栏批量归档选择器、手动勾选该工作区的成员。选择器作用于整个实时账户而非单个工作区，而且一个所有 Session 都已归档的工作区仍然给出同样的入口。

上游 `deepseek-harness` 用一个工作区范围内的一次写入归档补上了这一缺口（`81f3269159`，由 `e4600a14ff` 定名为 `archiveAllSessions`；本树固定在 `da0d984253`）。它的后续提交 `941b9add0b` 把逐个 Session 的清理挪到了 `workspace/session-archived` 事件之后，而本树没有这个事件。

## 决策

- **注册表。** `ctx.workspaceRegistry.archiveAllSessions(workspaceId)` 在一次持久写入中归档该工作区记账的全部未归档 Session，并在同一次写入中去掉这些 Session 的置顶。已归档的成员、工作区本身以及每一个记账席位都保持不变，因此每个 Session 都可以单独取消归档并回到原位。`workspace/session-activity` 瀑布对每个候选成员询问一次；只要有成员处于活动状态，整个调用就在写入任何内容之前以 `WorkspaceActiveSessionsError`（工作区、每个活动成员及其活动）拒绝。该调用按工作区顺序返回新归档的 id（没有剩余成员时为空），对未知工作区返回 `undefined`。
- **线路。** `workspace.archiveAllSessions({ workspaceId })`（能力 `harniverse.operate`，效果 `mutate`）返回 `{ archivedSessionIds, newlyArchivedSessionIds }`。拒绝是带类型的错误码 `workspace/sessions-active`，携带 `{ workspaceId, sessions: [{ sessionId, activity }] }`；未知工作区返回 `workspace-not-found`，存储失败返回 `internal` 且不归档任何内容。
- **Host 生命周期。** 一次写入之后，被归档 Session 的空闲 Agent 通过 `workspace.list` 本来就会执行的已归档 Agent 清理关闭，因此各行一同变冷。在活动检查与该清理之间开始运行的 Session 会保持已归档且已挂载，直到清理在它空闲时将其关闭——这与“停止并归档”路径已经产生的状态相同。
- **客户端运行时。** `WorkspaceRuntime.archiveAllSessions(workspaceId)` 安装返回的归档集合，并根据一元回显去掉被归档成员的置顶；如果当前 Session 被归档，投影扫描会清理当前选择，与单个 Session 的归档完全一致。被拒绝时抛出 `WorkspaceSessionsActiveError`，点名每个活动成员。
- **菜单。** 工作区行菜单在“重命名”与破坏性的“删除工作区”之间提供**归档所有会话**。当该工作区记账的成员全部归档后，此项置灰。成功无需提示，因为各行随归档集合的回显消失；被拒绝时通过浏览器的内联提示报告活动成员的数量，其他拒绝则显示其消息。该操作从不停止工作：停止工作仍是通过行菜单对单个 Session 进行的确认。

## 备选方案

**从菜单对每个成员各调用一次现有的 `workspace.archiveSession`。** N 次写入之间留有空窗：在循环中途开始运行的 Session 会让工作区归档一半，而客户端会报告一个 Host 从未选择过的部分结果。

**当某个成员的 Agent 无法关闭时将其回滚。** 单个 Session 的路径在这种情况下会回滚其标记，但一次工作区写入覆盖多个 Session，部分回滚需要做谱系决策——被回滚的父会话若其后代仍保持归档，会阻断它自己的续接。已归档 Agent 的监视器本来就负责已挂载的归档 Session。

**沿用选择器的逐会话活动报告。** 选择器点名 Session 标题，因为它作用于实时账户。对于工作区范围内的调用，Host 的回答是活动 Session 的集合，而正在运行的行原地可见，因此提示只报告有多少成员处于活动状态。

**带成功数量的 Toast（上游的形状）。** 本树的浏览器通过行消失和一个内联提示来报告归档结果；侧边栏没有 Toast 系统，为单个操作新增一套是一个新的界面面。

## 后果

- 一次 Host 写入取代了针对一个工作区的 N 次往返，并且拒绝是全有或全无的：只要有一个 Session 在运行，所有成员都保持可见，用户不会遇到归档了一半的工作区。
- 代价是上面提到的竞态：在检查之后开始运行的 Session 会在运行中被归档，其回合被归档闸门挡住，直到在归档查看器里取消归档。
- 验证：三个注册表用例（一次写入、去掉置顶、保留记账；拒绝时点名每个活动成员且不写入；未知工作区）；`packages/host/apiproxy/tests/api-proxy-workspace.spec.ts` 中基于真实组合的 Host 契约测试（一次写入、一帧、去掉置顶、关闭空闲 Agent、拒绝、未知工作区、存储失败）；`packages/client/runtime/tests/workspaces-service.client.spec.ts` 中的运行时回显、置顶去除、选择清理与带类型的拒绝；`TestWorkspaces` 镜像；`ui-workspace` 组件规格中的行菜单顺序、置灰行、计数提示与原样拒绝；以及 `apps/web/tests/workspace-management.e2e.ts` 中的 Web e2e 场景（行菜单 → RPC → 持久集合 → 菜单项置灰），全程零模型调用。
- `workspace.archiveAllSessions` 已列入 `docs/api-catalog.json` 与 Cordis 运行时目录；`workspace/sessions-active` 加入封闭的错误码词表。
- 关系：带“停止并归档”确认的行菜单归档以及归档查看器，仍如[会话归档生命周期](../architecture/2026-08-24-session-archive-lifecycle.md)所记录；侧边栏选择器保留其跨工作区的全选（[侧边栏批量归档选择器](2026-11-01-sidebar-batch-archive-picker.md)）。`gen-cordis-inspect-catalog` 的客户端运行时目录副本因既有的生成器缺陷而过期，本次未触碰。
