# Agent Note: 应用快捷键与只读快捷键速查

Status: implemented

[English](2026-12-29-application-shortcuts.md) | 中文

## Problem

Web 客户端的二十九个常用操作——新建会话、侧栏搜索、工作台、终端、设置、仪表盘、视图标签、重命名、分叉、归档会话——只能通过指针控件完成，学会一个按键的人也无处查阅其余按键。已有的键盘行为是局部且未成文的：Enter 发送、Shift+Enter 换行、Ctrl/Cmd+Enter 插话或排队、连按两次 Esc 停止、`/` 与 `@` 打开输入框菜单、Mod-s 在编辑器中保存，每一项都住在自己的组件里，没有统一的列表。上游用可配置的快捷键服务解决（按配置档案声明默认值、持久化覆盖、录制、冲突界面、Desktop 原生拦截、菜单字形）；Harniverse 的决定固定了更小的范围：二十九个操作绑定默认键位、一个只读速查表，不做改键。

## Decision

[`dsh-client-shortcuts`](../../../../packages/client/shortcuts/README.md) 提供 `ctx.shortcuts`：一个窗口内的注册表，每个所属插件用它注册自己拥有的命令及各平台默认键位，另有窗口上唯一一个 `keydown` 分发器。[`dsh-client-ui-shortcuts`](../../../../packages/client/ui-shortcuts/README.md) 在一个可搜索的只读模态框中列出实际生效的目录，该模态框由自己的命令打开。[快捷键子系统页面](../../../../docs/subsystems/shortcuts.md)承载类型契约、分发规则与命令清单；本注记记录键位表以及每个键位之所以如此的理由。

### 应用组合键是 Alt+Shift，而不是 Ctrl+Alt

产品表格为 Windows Web 建议了 Ctrl+Alt+字母。Windows 上的 Chromium 只要 Ctrl 与 Alt 同时按下就报告 AltGraph 修饰符，而在众多带 AltGr 键的键盘布局上该组合会产生字符（`@`、`€`、`²`）。上游适配器把 AltGraph 输入当作输入法输入直接放行，因此 Ctrl+Alt 绑定要么永不触发，要么与字符输入竞争。Harniverse 因此把字母操作绑定到 **Windows 与 Linux 的 Alt+Shift 以及 macOS 的 Cmd+Option**，其分发器把 AltGraph 与组合中输入交给键盘布局。Web 与 Desktop 的每个默认键位都相同：Desktop 走同一条 Chromium DOM 路径，没有任何原生拦截。

### 最终键位表

键位是物理键（`KeyboardEvent.code`）加精确的修饰键集合。Windows 与 Linux 两列在每一行都相同。

| 操作 | 命令 id | Windows / Linux | macOS |
|---|---|---|---|
| 新建会话 | `session.new` | Alt+Shift+N | ⌘⌥N |
| 搜索会话 | `session.search` | Alt+Shift+K | ⌘⌥K |
| 开关左侧会话栏 | `sidebar.left.toggle` | Alt+Shift+B | ⌘⌥B |
| 开关右侧工作台 | `workbench.toggle` | Alt+Shift+W | ⌘⌥W |
| 工作区文件浏览器 | `workspace.files` | Alt+Shift+P | ⌘⌥P |
| 打开或收起终端（复用，没有时才新建） | `terminal.toggle` | Ctrl+` | Ctrl+` |
| 新建终端标签页（始终新建） | `terminal.new` | Ctrl+Shift+` | Ctrl+Shift+` |
| 打开设置 | `settings.open` | Alt+Shift+, | ⌘⌥, |
| 打开只读快捷键速查 | `shortcuts.open` | Ctrl+/ | ⌘/ |
| 聚焦消息输入框 | `conversation.focusInput` | Alt+Shift+I | ⌘⌥I |
| 开关后台任务面板 | `jobs.toggle` | Alt+Shift+J | ⌘⌥J |
| 打开仪表盘 | `dashboard.open` | Alt+Shift+D | ⌘⌥⇧D |
| 收起或展开待处理事项 | `conversation.pendingToggle` | Alt+Shift+E | ⌘⌥E |
| 对话 / 轨迹 / 统计视图 | `conversation.view.chat` / `.trajectory` / `.stats` | Alt+Shift+1 / 2 / 3 | ⌘⌥1 / 2 / 3 |
| 滚动到最新消息 | `conversation.scrollToLatest` | Ctrl+End | ⌘↓ |
| 上一个 / 下一个会话 | `session.previous` / `session.next` | Alt+↑ / Alt+↓ | ⌥↑ / ⌥↓ |
| 重命名当前会话 | `session.rename` | Alt+Shift+R | ⌘⌥R |
| 从当前会话创建分支 | `session.fork` | Alt+Shift+F | ⌘⌥F |
| 归档当前会话 | `session.archive` | Alt+Shift+A | ⌘⌥A |
| 切换已读或未读 | `session.toggleRead` | Alt+Shift+U | ⌘⌥U |
| 添加工作区 | `workspace.add` | Alt+Shift+O | ⌘⌥O |
| 新建浏览器标签页 | `browser.newTab` | Alt+Shift+T | ⌘⌥T |
| 打开模型选择器 | `model.open` | Alt+Shift+M | ⌘⌥⇧M |
| 打开 Agent 预设选择器 | `agentPreset.open` | Alt+Shift+G | ⌘⌥G |
| 打开定时任务管理页 | `schedule.open` | Alt+Shift+S | ⌘⌥S |
| 复制最后一条助手回复 | `conversation.copyReply` | Alt+Shift+C | ⌘⌥C |

已有的局部按键保持原样，速查表只读列出：Enter 发送、Shift+Enter 换行、Ctrl/Cmd+Enter 插话或排队、Esc Esc 停止、`/` 打开命令菜单、`@` 打开引用、Ctrl/Cmd+S 在编辑器中保存。

### 冲突决策

- **Ctrl+Shift**（Ctrl+Alt 的编辑器风格替代）落选：Chrome 预留 N、T、W、Q，Firefox 还预留 P，而书签（B、O、D）、开发者工具（I、J、C、K）、强制刷新（R）、再次查找（G）、纯文本粘贴（V）与重做（Z）让二十六个字母操作剩下的可用字母太少。
- **Ctrl+Shift+B**（书签栏）与 **Ctrl+Alt+T**（Linux 系统终端）因组合键的选择而避开；**Ctrl+Alt+1/2/3**（GNOME 与 KDE 的桌面切换）改为 Alt+Shift+1/2/3。
- **Windows 的 Alt+Shift** 作为输入语言热键，只在两个键都释放且期间没有其他按键时才切换，因此与字母的组合不影响键盘布局。
- **macOS 苹果菜单加速键**予以保留：⌘⌥D 切换 Dock 自动隐藏，⌘⌥M 最小化所有窗口，因此仪表盘与模型选择器加上 Shift；待处理事项的切换使用 E，从不绑定 ⌘⌥H（隐藏其他）。
- **可覆盖的浏览器加速键**在应用窗口聚焦期间让位于应用：Alt+Shift+I（Chrome 的反馈表单）保留输入框的助记，⌘⌥I、⌘⌥J、⌘⌥C（Chrome 与 Safari 的开发者工具）亦然。需要开发者工具切换的用户可通过浏览器菜单进入。
- **Ctrl+End** 仍是编辑器的转到末尾与终端自己的按键：滚动到最新消息只声明 page 区域，聚焦的 CodeMirror 会在分发器之前消费它。macOS 使用 ⌘↓，因为苹果键盘没有 End 键。
- **Alt+↑/↓** 仍是 CodeMirror 的移动行：上一个 / 下一个会话只声明 page 区域，编辑器先消费该键。
- **Ctrl+/** 在任何浏览器中都不是地址栏按键（那是 Ctrl+L 与 Ctrl+K）；CodeMirror 的切换注释会在编辑器内消费它，因此速查表从页面、输入框或终端打开。
- **Ctrl+` 与 Ctrl+Shift+`** 在 xterm.js 中不产生任何按键（`evaluateKeyboardEvent` 对带 Ctrl 或 Ctrl+Shift 的 Backquote 不返回结果），因此两个终端命令在终端聚焦时同样可用。

### 分发优先级

注册表在 window 冒泡阶段安装一个 `keydown` 监听器。聚焦的编辑器、终端或菜单先消费自己的按键；分发器在 `defaultPrevented`、重复按键、输入法组合（`isComposing` 或 keyCode 229）以及 AltGraph 时直接返回。聚焦区域（`terminal`、`editable`、`page`）必须是命令声明的区域，并且模态对话框或菜单会阻止除速查表自身切换以外的所有命令。`handled` 的解析在动作前执行 `preventDefault`；`pass` 的解析把按键留给控件。双击 Esc 停止快捷键保留其捕获阶段监听器与自己的模态守卫，不做改动。

### 所属者注册；注册表不认识任何动作

每个消费方经 `ctx.inject(['shortcuts'], …)` 接入 `shortcuts`，因此没有注册表的组合保留自身功能。每个注册都是一个 Cordis effect，并配有 HMR 安全测试。动作已是服务动词的地方，命令直接调用它（`ctx.workspaces.startSession`、`ctx.layout.openWorkbenchSection`、`ctx.sessions.fork`）；动作属于组件局部状态的地方，命令按下界面已经渲染的控件，因此组件保留自己的对话框与焦点回归：设置触发按钮、模型与 Agent 预设芯片、对话视图标签、待处理卡片的收起或展开按钮（`data-pending-toggle`）、最后一条回复的复制按钮以及输入框 textarea 都带有 `data-*` 标记，命令在当前会话的 `[data-conversation-session]` 内查询它们。侧栏是唯一的请求通道：它的对话框需要已渲染的行，因此 [`ui-workspace`](../../../../packages/client/ui-workspace/README.md) 通过一个 `browserRequest` 源消费聚焦搜索、添加工作区、重命名、归档与相邻会话。三处原本不存在的小动词被补上：`ctx.layout.toggleWorkbench()`、终端控制器的 `reveal(forceNew)`（绑定当前会话，等待列表，复用活动终端或创建第一个），以及仪表盘响应其中央视图请求——选中指定标签并在手动点击标签时释放该请求。

### 暂缓事项

改键、录制、移除与恢复；覆盖项的持久化（浏览器或设备）；冲突界面（重叠是注册时错误）；菜单联动（`MenuAction.commandId` 与菜单字形——[右键菜单吸收](../architecture/2026-11-10-wave6-ui-context-menu-absorption.md)让该线保持开放）；Desktop 原生按键拦截；以及快捷键设置页。

## Alternatives considered

**完整移植上游的可配置服务**（偏好文档、存储适配器、`describeBinding`、`edit`、录制）。否决：持久化、录制与冲突界面已由产品决定暂缓，无人使用却一并交付会带来两个存储适配器、一个校验模块与一套编辑协议。

**保留 Ctrl+Alt 并依赖 AltGraph 守卫。** 否决：在 Windows Chromium 上该守卫会把每一个 Ctrl+Alt 组合放行给键盘布局，绑定恰好在表格所指之处失效。

**以 Ctrl+Shift 作为应用组合键。** 因上文列出的浏览器预留而否决；它还会与终端内 xterm 的 Ctrl+Shift+C/V 冲突。

**像上游那样按平台展开的逻辑 `primary` 修饰键。** 否决：Harniverse 的组合键在各类平台上的差异是种类上的（Alt+Shift 对 Cmd+Option），而非某一个修饰键，因此默认键位直接命名物理修饰键，注册表不背任何默认值都用不上的展开规则。

**像停止快捷键那样由每个所属包各装一个 keydown 监听器。** 否决：监听器之间的优先级取决于注册顺序，冲突不可见，速查表也没有可列出的目录。

**上下文持有的待处理卡片切换器注册表**（每张卡片经 effect 注册自己的切换）。否决：从组件注册需要每张卡片一个 effect，还要两个包向 `ui-conversation` 提供跨包接口；通过 `data-pending-toggle` 标记按下卡片自己的按钮，让切换留在唯一拥有它的组件里。

**每个消费方硬依赖 `shortcuts`。** 否决：`ui-layout`、`ui-terminal` 与各功能插件会在缺少注册表的组合中无法激活；可选边让注册表保持可叠加。

## Consequences

二十九个操作可以用一个一致的组合键从键盘到达，速查表是用户查阅键位的唯一去处；代价是组合键不如 Ctrl+字母熟悉，以及应用聚焦期间接管了一小批可覆盖的浏览器加速键。每个值得拥有按键的新动作在其所属包注册一条命令与一个语言标签；注册表在注册时的冲突检查防止两个包占用同一组合。DOM 激活类命令耦合到渲染组件拥有的 `data-*` 标记；重命名标记会破坏对应快捷键，浏览器 e2e 场景能捕获这一点。Desktop 用户得到同样的键位而没有原生拦截，因此操作系统在页面看到之前就预留的组合键在原生拦截落地之前仍不可用。

## Verification

单元测试覆盖按键规范与各平台的呈现、注册表的注册（重复 id、任何平台上的默认键位重叠、缺少修饰键的默认键位）、目录发布与语言重新标注、分发（精确匹配、区域、对话框闸门、handled 与 pass）以及 dispose；插件规格通过 window 监听器驱动真实的 `KeyboardEvent`，覆盖先消费的局部处理器、输入法组合、keyCode 229、AltGraph、重复按键、聚焦的终端与打开的对话框。每个所属包都有一份注册规格，断言其命令的键位、标签、运行的动词以及随 fiber 撤回。速查表的搜索对两种语言的名称以及带与不带分隔符的键帽做了单元测试，其组件规格覆盖分组、过滤、设备行与关闭行为。浏览器 e2e 场景 `apps/web/tests/shortcuts.e2e.ts` 打开速查表、按名称与按键搜索，并通过回放组合演练新建会话、侧栏开关、搜索聚焦、终端开关与待处理卡片切换，黄金文件位于 `apps/web/tests/snapshots/shortcuts/`。
