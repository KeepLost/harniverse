# @deepseek-ai/dsh-client-shortcuts

[English](README.md) | 中文

Web 客户端窗口内的应用快捷键注册表。功能插件通过 `ctx.shortcuts`（`Shortcuts`）注册命令，并为每个平台声明默认键位；注册表在注册时拒绝重复的 id 与相互重叠的默认键位，把实际生效的键帽目录发布为两个可观察源，并持有窗口上唯一一个把已绑定按键分发给对应命令的 `keydown` 监听器。[子系统页面](../../../docs/subsystems/shortcuts.md)承载类型契约与分发语义；[应用快捷键 Agent Note](../../../.agents/notes/implemented/feature/2026-12-29-application-shortcuts.md)记录键位表及其背后的冲突决策。

## 命令

一个 `ShortcutCommand` 命名一个操作：它的 `id`、速查分组 `group`、两种语言的 `label`、从平台到一个物理键加精确修饰键集合的 `defaults` 映射、它服务的聚焦区域 `regions`，以及一个同步捕获业务目标的 `resolve(context)`。即使注册表并未运行在某个平台上，为该平台声明的 `defaults` 条目仍参与冲突检测，因此两个命令在任何平台上都不能占用同一个组合。每个默认键位至少命名一个 Shift 以外的修饰键：裸键或仅 Shift 的键会抢走正常输入。`register` 在 id 重复、默认键位重叠或默认键位缺少修饰键时抛出，并返回该注册的 dispose（资源释放）函数；每个消费方对 shortcuts 的依赖都是可选边，经 `ctx.inject(['shortcuts'], …)` 接入，因此未组合此插件的组合保留自身功能，只是没有快捷键。

`registerFixed` 列出一个只读的局部操作——输入框、编辑器或菜单已经拥有的按键——键帽由其所属插件提供。固定行不预留绑定：它们的按键仍归消费该键的控件所有，速查表只做列出。

## 分发

window 冒泡阶段唯一的 `keydown` 监听器在每个聚焦控件自己的处理器之后运行。只有以下条件全部成立，按键才会到达命令：事件未被 `defaultPrevented`（聚焦的编辑器、终端或菜单已消费它）、不是重复按键、不是输入法组合（`isComposing` 或旧式 keyCode 229）、不是 AltGraph 输入；聚焦区域——`.xterm` 内为 `terminal`，input、textarea 或 contenteditable 内为 `editable`，否则为 `page`——属于命令声明的区域；并且没有模态对话框或菜单占据前台，除非命令设置了 `inDialog`。匹配以 `KeyboardEvent.code` 加修饰键集合精确进行，因此 Ctrl+K 与 Ctrl+Shift+K 是不同的键，也不做任何逻辑修饰键展开：默认键位在每个平台上直接命名它所指的物理修饰键。`handled` 的解析在运行前先消费按键（`preventDefault`）；`pass` 的解析把按键留给聚焦控件。

## 目录

`catalog` 与 `fixedCatalog` 是由 JSON 兼容行组成的 `ObservableSnapshot` 源：id、分组、顺序、当前语言的 `label` 加两种语言的 `names`、当前平台的键帽（`keys`，命令在此平台没有默认键位时为空）以及规范化后的 `binding`。行按分组、声明顺序、注册顺序排序。每当语言版本变化，服务就重新标注目录，因此切换语言无需重新注册即可刷新速查表。Desktop 壳的预加载桥存在时 `runtime` 报告 `desktop`，否则报告 `web`；两者之间没有任何默认键位不同，因为 Desktop 走同一条 Chromium DOM 路径，没有原生按键拦截。

## 模型体验

无；本包只在浏览器窗口内路由键盘输入，不触碰任何提示词、schema、流或工具结果。

#### KV Cache effect

独立；注册表不产生任何请求内容，因此从不改变可复用前缀。

## 已知限制与暂缓事项

- **不支持改键、录制或冲突界面** —— 默认键位在代码中声明，目录只读，两个命令之间的冲突是注册时错误而不是用户可见的状态。
- **不与菜单联动** —— `MenuAction` 的 `commandId` 与命令的 id 互不关联，因此菜单不显示键位图标，菜单选择也从不分发命令。
- **没有 Desktop 原生拦截** —— Desktop 与 Web 依赖同一个 DOM 监听器，因此浏览器或操作系统在页面看到之前就预留的按键（例如窗口管理组合键）不能作为应用快捷键。
