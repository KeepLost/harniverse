# Agent Note：Session 导出收进页头的更多操作菜单

Status: implemented

[English](2026-12-22-session-header-more-actions-menu.md) | 中文

## Problem

Session 页头只有一个导出入口：一个 111×32 的「Session 日志」胶囊，用来下载 Session ZIP。Owner 希望把两个日常导出——把对话以 Markdown 复制到剪贴板、把 Session id 复制到剪贴板——放到同一处而不撑大页头，并希望页头的控件是一组统一的小图标按钮，而不是一个胶囊挨着一个图标按钮。

## Decision

页头尾部的控件是两个 8px 圆角的 28×28 图标按钮：既有的工作台按钮（`ui-workspace`）和更多操作触发器（`ui-conversation`）。后者是共享上下文菜单套件的 `contextMenu.button`，针对新的目标类型 `sessionHeader`（`{ sessionId }`）渲染，标签为“更多操作”，并带一个页头作用域的类，把套件的小胶囊改造成方形图标按钮。把这一对控件变成胶囊的手机规则已移除；两种按钮在所有形态下保持一致。套件只在其目标类型有已注册贡献时渲染触发器，因此没有任何 `sessionHeader` 菜单的组合不会出现触发器。

`session-log-export` 不再渲染自己的页头控件。它贡献一个菜单 `session-log-download.export`（目标 `sessionHeader`，order 100），三项分别是“复制会话为 Markdown”“下载 Session 日志”“复制 Session ID”。触发器与菜单项分属两个插件，因此菜单内容随组合而定：移除导出插件后，页头只剩工作台按钮。

- **复制会话为 Markdown** 经由新的载具端点 `GET /api/session.markdown?sessionId=…`（`harniverse.observe`）读取 Session，并把响应体写入剪贴板。Markdown 在 Host 侧渲染（`apiproxy` 的 `formatSessionMarkdown`）：最新的 `session/title` 事件作为标题；用户与助手文本、工具调用、工具结果按日志顺序排列；推理块、注入的上下文、请求头、运行时记录与替换事件一律省略；响应为 `text/markdown; charset=utf-8`，带 `dsh-session-<id>.md` 的 disposition，因此该端点也可作为普通链接目标。缺少 `session-query` service 或已存储日志不可读时返回 500，浏览器将其报告为准备失败。
- **复制 Session ID** 原样写入 Session id。
- **下载 Session 日志** 即原来的胶囊：`HEAD /api/session.export` 预检与流式 ZIP，仍通过同一个对话框汇报（一个根级 `shell.overlay` 条目，排在任何已打开的覆盖层之后）。

两条复制路径都经由一个浏览器控制器（`copy-controller.ts`），由它负责读取、写剪贴板与生命周期：剪贴板写入被拒（权限、API 不支持）时弹出剪贴板权限提示，Session 不可读时弹出准备失败提示，成功时弹出确认提示；提示是第二个 `shell.overlay` 条目，会自行消失。`docs/api-catalog.json` 通过既有的目录生成器登记新路由。`ui-conversation` 与 `session-log-export` 新增 `ui-context-menu` 插件作为 peer 与 dev 依赖（导出插件还需 `ui-layout`，用于覆盖层条目）。

## Alternatives considered

- **页头放三个胶囊按钮。** Owner 否决：页头是 chrome，三个带文字的胶囊在手机以上的任何宽度都会挤占标题。
- **在浏览器里根据事件窗口渲染 Markdown。** 重复了 Host 为 ZIP 导出已经拥有的日志读取与排序规则，并且依赖活动窗口而非已提交日志；Host 端点只保留一个读取者，并为远程浏览器提供与链接相同的字节。
- **为导出保留专用页头 slot。** 上下文菜单套件已经提供已注册目标、本地化、图标与键盘打开；为单个菜单再开一条页头组合路径会形成并行机制。

## Consequences

收益：一个菜单容纳所有 Session 导出，日后的新导出（另一种格式、另一个去向）只是多一个菜单项，而不是又一个页头控件；页头呈现为一排同等的图标按钮；Markdown 导出是一个普通的认证 URL。代价：导出菜单项与触发器相隔两个插件，而触发器跟随其目标类型的注册而非菜单项，因此某插件只注册 `sessionHeader` 而不提供菜单项时会出现空菜单；Markdown 渲染是 Host 侧的投影，必须跟随 `tool/result` 与内容块的事件形状变化；捕获页头的 e2e golden 从 `button "Session log"` 变为 `button "More actions"`。

## Testing

`packages/host/apiproxy` 的 spec 覆盖转换器（标题、角色、工具调用与结果、被省略的块、文件名）以及经 fetch 载具的路由（查询解析、能力拒绝、内容类型与 disposition）。`session-log-export` 的 spec 覆盖复制控制器（读取、写入、权限与准备失败、释放）、提示、贡献的菜单项与顺序，以及对话框排队。`ui-conversation` 的骨架 spec 覆盖触发器的目标、标签与页头类。Grant 认证的浏览器 e2e（`apps/web/tests/navigation-panes.e2e.ts`）固定触发器在页头行内的 28×28 几何，并经由菜单项以一个对话框下载 ZIP，与 `/export` 斜杠命令并列；e2e 通道中所有捕获页头的 golden 都在原胶囊的位置显示更多操作触发器。
