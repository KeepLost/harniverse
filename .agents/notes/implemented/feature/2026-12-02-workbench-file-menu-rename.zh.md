# Agent Note：工作台树的文件上下文菜单——重命名与复制路径

Status: implemented

[English](2026-12-02-workbench-file-menu-rename.md) | 中文

## Problem

工作台的树能打开、新建与在外部显示文件，却不能重命名文件或把它的路径交给别的工具；重命名意味着去终端。上下文菜单插件已经交付了 `file` 目标族与文件操作插件的贡献，但没有任何界面发出 `file` 目标，菜单从未打开过。

## Decision

树中的每个文件行都是一个 `file` 目标：`ui-workspace` 把上下文菜单插件的根 seat（`useContextMenu().getTriggerProps`）绑定到行上，于是右键、菜单键或 Shift+F10 打开共享菜单，并把共享的 `contextMenu.button` 工厂渲染为外部打开按钮旁一个悬停显示的操作（触控与键盘入口）。插件自己的贡献（`workspace.file`，order 100）提供**重命名**、**复制相对路径**与**复制路径**：相对路径即树路径，绝对路径通过为该 Session 记账的 Workspace 解析，二者都经 `ui-primitives` 的 `writeClipboard`（含 execCommand 回退）写入并以菜单的成功通知确认；被拒绝的写入显示为该操作的失败标签。菜单能力是可选边（`ctx.inject(['contextMenus'], …)`），因此没有该插件的组合保留树而没有菜单。重命名经由 inject `hooks` 区中一个注册项私有源（`renameRequest`）交给树：菜单操作指名路径，树接管请求（`clearRenameRequest`）并在该行显示就地输入框，名称选中到扩展名之前；回车或值已改变时失焦提交，Esc 或值未变时失焦取消，Host 拒绝的原因显示在输入框下方，有未保存修改的文档保持原路径（编辑器按路径寻址其草稿）。Host 动词是 `harniverse.operate` 下的 `workspaceFileWrite.rename(workspaceId, path, newPath)`：源路径按编辑 Remote 的 canonical 规则解析，目标路径按独占创建规则解析（创建中间目录、任何既有对象以 `exists` 拒绝、指向源自身以 `path-invalid` 拒绝），移动经由 `ctx.fs.moveFile` 在 `createIfAbsent` 下完成，因此两条路径按 canonical 顺序加锁，并且只有在目标发布之后才移除源。重命名成功后，已打开的标签连同其模式与脏事实改键（`renameFileTab`），展开并重新列出目标目录链，重新列出源目录与 Git 视图，并把焦点移到重命名后的行；在操作者已转向别处之后才到达的应答仍以磁盘为准并被跟随，但绝不覆盖更新的草稿。

## Alternatives considered

- **像侧边栏的会话行那样用 `Menu` 原语搭一个行菜单。** 无需上下文菜单插件即可工作，但要重做手势处理、键盘入口与弹层定位，并且放弃文件操作插件在同一目标上的下载与保存项。
- **重命名对话框。** 为一个单字段编辑多加一层模态；资源管理器的惯例（就地、名称已选中）更快，且行保持可见。
- **在 Host 插件里直接 `fs.rename`。** 对二进制文件按字节保留，但绕过了本包赖以构建的 `ctx.fs` 接缝（锁、暂存、沙箱策略、`processPath`）；因此记为升级路径。

## Consequences

收益：在任何视口下都能从树重命名并复制两种路径，任何 `file` 贡献都可扩展；没有菜单插件时树照常工作。代价：重命名是一次文本移动，二进制文件以 `not-text` 拒绝；目录没有重命名（不存在 `directory` 贡献）；大小写不敏感的文件系统上仅改变大小写的重命名会撞上源自身并以 `exists` 拒绝；重命名不向 Agent 注入提示，之后向旧路径写入的 Agent 会把文件重新创建出来；脏文档守卫选择拒绝，而不是把草稿带到新路径。

## Testing

`packages/host/workspace-file-write/tests/rename.spec.ts` 覆盖重命名、移入新建的中间目录、带字节序标记的字节复现、模式保留、`exists` / 同一条目 / 包含范围 / 符号链接拒绝、无法解码的源、中止、无事件后置条件，以及脚本化的拒绝映射（每一种 `FsError` 码、非 Error 拒绝、目标已发布而源保留）。`packages/client/ui-workspace` 的 spec 覆盖行绑定（仅文件行响应右键与菜单键）、共享按钮及其目标与标签、没有插件时二者皆无、就地重命名（选区、提交、改键、重新列出、焦点）、相对路径移动与目录链展开、exists 与其他拒绝、脏文档拒绝、取消路径、忙碌守卫、Git 重新列出，以及迟到应答的围栏；apply spec 固定贡献的操作、重命名请求通道、剪贴板写入与可选边。Grant 认证的浏览器 E2E 经真实剪贴板复制两种路径，并经真实 Host 重命名一个文件（文件在磁盘上移动，树与打开的文档跟随，焦点落在重命名后的行）。
