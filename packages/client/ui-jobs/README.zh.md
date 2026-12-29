# @deepseek-ai/dsh-client-ui-jobs

[English](README.md) | 中文

Web 后台任务特性的归属方：为当前会话可见的 `ctx.jobs` 记录提供会话页头条目及其弹层、固定面板，以及 transcript（文本记录）通知行。列表状态来自 [`dsh-client-runtime`](../runtime/README.md) 从 `session/jobs` 帧折叠出的 `jobsBySession` 镜像；展开行的输出查看器与停止通过共享的 connection api client 写入（`jobs.follow` / `jobs.kill` / `jobs.readOutput`），因此本包不持有任何业务状态。带 `foreground` 的记录属于前台命令，由启动它的工具调用在 transcript 中的卡片跟随：它永不进入列表、永不转动页头圆环、也永不触发 toast。弹层与固定面板显示同一个分组的主体，即后台任务表面：内置的 后台作业 组位于任务列表之上，其他插件贡献的分组按顺序排在它前后。

| 界面 | slot | 注册 |
|---|---|---|
| 页头条目 | `conversation.session.header.utilities` | 列表条目 `job-list`，order 10，紧邻工作台按钮（order 20）左侧 |
| 固定面板 | 由 [`ui-layout`](../ui-layout/README.md) 拥有的 `jobs` 列 | 唯一占用者 |
| 分组主体 | 工厂 `jobs.surface`，每个已显示的表面渲染一次 | 带唯一子 slot `jobs.group` 的定义 |
| 后台作业组 | `jobs.group` | 列表条目 `jobs`，order 20 |
| transcript 通知行 | `conversation.chat.node` | 键 `job-notice`，为 `job-notice` Definition 渲染 |

## 页头条目、弹层与固定

该条目是一个标注为 后台任务 的命令提示符图标按钮，只要存在当前会话就一直显示，无论有没有任务。只要至少一个列出的任务处于 `running` 或 `stopping`，一圈业务状态色的圆环便绕图标转动；在 `prefers-reduced-motion` 下，同一圈圆环作为静态高亮保留。它的 `aria-pressed` 状态即固定事实。

面板未固定时，点击会切换一个锚定在按钮下方、页头右缘的弹层：标题栏写着 后台任务，最右端是固定控件，其下是分组的表面；没有任务时后台作业组显示 还没有后台任务。在其外部按下指针或按 Escape 会关闭弹层；Escape 还会把焦点交还按钮。固定控件的按下状态即固定事实，按下时调用 `ctx.layout.toggleJobsPinned()`：固定会把面板停靠为会话与右侧区域之间的列，弹层随之让位；取消固定后条目回到弹层。固定期间，该按钮执行取消固定，而不是打开弹层。

固定事实是一个插件自有的快照存储。面板占用者从其 owner props 把 `mode !== 'closed'` 发布进去，页头条目通过注册的 inject `hooks` 区（`jobsPinned`）读取它。

## 固定面板

`jobs` slot 的占用者在 `closed` 时什么都不渲染，但仍发布未固定的事实。在 `column` 与 `overlay` 形态下，它绘制同样的标题栏（固定控件为按下态），其下是填满高度的分组表面，尺寸由 `width` owner prop 决定。在 `page` 形态（手机上的全幅表面）下，它取得初始焦点，Escape 取消固定，并把焦点交还此前持有焦点的元素。

## 分组表面

主体是 `jobs.surface` 工厂，会话作用域，每个已显示的表面渲染一次——弹层与固定面板各一次——因此两者永不分歧。它的组件只渲染一个子 slot `jobs.group`（会话作用域的列表），别无其他；每个条目自带标题、行、动词与文案。条目按 `order` 升序渲染：内置的后台作业组位于 20，属于它之前的分组注册更小的 order，之后的注册更大的 order——[`ui-subagent`](../ui-subagent/README.md) 以 10 注册 子代理，[`ui-scheduler`](../ui-scheduler/README.md) 以 30 注册 定时任务。分组无内容可显示时不渲染任何东西，所以普通会话只看到后台作业组；分组是可加的，缺少某个贡献方的组合只是少了那一组。

每个条目收到会话套件（`sessionId`、`useSession`、`useSessions`）、自己的 `locale` 与 inject 面，以及来自本包的两份共享。slot 级 inject 面携带分组外观——`groupClass` 与 `headingClass`，即内置分组根元素与标题的类名——因此贡献的分组无需复制样式表就读起来与内置分组一致。owner 共享携带 `dismiss`，只出现在弹层那次出现上：像子代理目录这样会导航离开的分组调用它关闭弹层。固定列不是临时表面，不提供该动词。

## 任务列表

后台作业组持有一个平铺列表——Bash、PowerShell、PTY 与 Workflow 作业作为同一列表的行，不再分层：活跃行在前，按 `startedAt` 升序；随后是终态行，按 `finishedAt` 降序；毫秒相同的并列按启动顺序打破，宿主的 map 迭代顺序永远不参与决定。一行以状态标记和等宽字体的命令开头，命令至多两行；右侧在活跃时显示已耗时，终态后显示结局与耗时：退出码为零是绿点且只显示耗时，非零是红点并显示 `退出码 N`，停止是灰点并显示 `已停止`，失败是红点并显示 `已失败`。活跃行显示期间，已耗时每秒推进一次。停止已在进行中的行显示 正在停止，不再提供第二次停止。

点击一行展开其输出，再点一次收起，无论任务活跃与否；终态任务留在列表中，直到会话被归档。活跃行提供两步停止：第一次点击进入 2.5 秒后自行还原的确认态，第二次点击调用 `jobs.kill`——一次人类停止，不认领 owner 的常规完成通知。被拒绝或失败的停止就地渲染。两个动词都要求 `harniverse.operate` 能力，并在线路侧失败关闭，而不是靠隐藏控件。

## 输出

展开的行是一张以命令为首的终端卡片，带复制命令、换行与搜索控件，输出按其 ANSI 序列着色。它每 500 ms 从上次返回的偏移量轮询 `jobs.follow`，一次只进行一个读取，追加每个返回窗口，在任务运行期间跟随最新一行，并在有界的框内滚动；任务终态后再读取一次便停止。读取失败就地渲染，轮询在任务活跃期间持续重试。没有输出的终态任务显示 无输出。

当输出环截掉了早期输出，或持有比窗格已收到的更多的内容时，卡片提供 查看完整输出，它经 `jobs.readOutput` 以 65,536 字节的分页，打开一个浏览任务完整输出流的分页查看器。对 stderr 流的一次探测决定是否提供 stdout / stderr 标签页：只有 stderr 有字节时它们才出现，并决定查看器读取哪一个流。任务终态后探测会再运行一次，因为 stderr 可能到得晚。

## 完成 toast

当页面曾见其为活跃的列出任务终态结束，而其输出并未在已显示的表面中展开时，顶部居中的 toast 显示 `<command 的第一行> 已结束 · <outcome>`，并带一个 查看 动作，在弹层或固定面板中打开并展开该任务。每个任务至多触发一次；会话首次加载时已是终态的任务不触发。

## transcript 通知行

后台任务结束时，[`dsh-tool-jobs`](../../jobs/tool-jobs/README.md) 会记录一条 `user/message`，其插件来源带有 `form: 'notice'` 与 `subject: { kind: 'job', id }`。`job-notice` Definition 为 chat 目标独占该事件，因此通用上下文行永远不会绘制它。该行按任务的结局定标题：`后台任务完成 · {jobId}`、`后台任务已停止 · {jobId}` 或 `后台任务已失败 · {jobId}`，右侧是结局与耗时，第二行显示命令：默认只显示第一行，可展开为完整命令并在内部滚动，复制命令 复制原始命令。查看输出 通过一个携带待揭示任务的插件级存储，在弹层或固定面板中揭示该任务，弹层关闭时将其打开。镜像不再持有该任务时（服务重启过），该行标题为 `后台任务已结束 · {jobId}`，说明任务已随服务重启结束，且不提供任何动作。

此列表呈现 shell 与终端后台任务；异步 subagent Session 在 [subagent 目录](../ui-subagent/README.md)中保留自己的身份，该目录贡献同一表面的 子代理 组；持久 prompt 经 [`ui-scheduler`](../ui-scheduler/README.md) 贡献 定时任务 组——两者都使用 Session 控件而非本注册表，会话页头也不再为它们各自保留入口。样式只用 token；文案走本包自己的 `job` locale 命名空间。注册皆为 Cordis effect：dispose（资源释放）插件会撤回 Definition、词典、工厂及其 slot 与每个条目。[Web 后台任务展示 Agent Note](../../../.agents/notes/implemented/feature/2026-08-08-web-background-job-display.md) 记录了任务状态为何以镜像帧到达浏览器，[后台任务面板 Agent Note](../../../.agents/notes/implemented/feature/2026-12-29-background-tasks-panel.md) 记录了每会话活动为何汇入此表面。

## 键盘快捷键

经可选的 `shortcuts` 边（[dsh-client-shortcuts](../shortcuts/README.md)），插件把 `jobs.toggle`（Alt+Shift+J；macOS 为 Cmd+Option+J）绑定到 `ctx.layout.toggleJobsPinned()`——固定控件自己的动词——在所有聚焦区域生效。[应用快捷键 Agent Note](../../../.agents/notes/implemented/feature/2026-12-29-application-shortcuts.md)记录了键位。

## 模型体验

无，因为本包为人类渲染宿主计算出的注册表状态与一条持久通知，不触及 prompt、schema、流或工具结果。模型对同一批任务的视角仍属于 [`dsh-tool-jobs`](../../jobs/tool-jobs/README.md)；人类 `jobs.kill` 特意不认领终态报告，模型仍会收到它的完成通知。

#### KV Cache effect

无；本包从不组装或发送 provider 请求。

## 已知限制与暂缓事项

- **stdout / stderr 标签页位于行的页脚，而非查看器内部** —— `PagedTextViewer` 只暴露标题、单一的 `load` 与标签，没有标签栏的位置，因此这些标签决定查看器打开时读取哪一个流，而不能在查看器打开期间切换流。
- **toast 一次只观察一个会话** —— 只有当该会话的页头条目已挂载且曾见该任务活跃时，终态才会被通告；任务在另一个会话为当前会话期间结束时不会触发 toast。
- **列表不等于注册表自己的集合** —— 它展示的是「一个会话通过线路视图能看到什么」，所以别的会话拥有的任务在这里永远不出现；而进程重启会清空列表，transcript 里却保留着这些任务的通知。无主任务（在没有活体 `Agent` 时启动的）是反过来的情形：它会进入每一个会话的列表，与 `list(caller)` 对每个调用方的报告一致。
