# @deepseek-ai/dsh-client-ui-settings-general

[English](README.md) | 中文

设置外壳、无特定功能归属文案与持久化产品引导 namespace。它以触发控件和模态设置面板占用 `sidebar.settings`，把 `settings.section` 账本投影成导航、把 `settings.onboarding` 账本投影成每次只挂载一个步骤的引导流程，并在设置页面上注册所有不属于单一功能的内容：触发器、标题栏与关闭控件内容、本地配置文件操作，「通用」分区及其 `settings.general.item` slot——包括该分区唯一的内置行，即由客户端构建期 `DSH_CLIENT_VERSION` 定义渲染的当前版本标签（不含该定义的部分构建不渲染此行）——以及 `settings` 字典。它渲染进的那些 slot 类型归 ui-settings——设置领域底座——所有；只有外壳自身的契约类型放在这里，因为它们引用 ui-sidebar 的 slot 类型，而底座不得依赖任何 `ui-*` 包。归具体功能所有的行（「权限」、「语言」、「外观」）、分区（「模型」）和条件式首次使用引导步骤仍由各自的功能包提供。

外壳不自带引导文案：所有文本都来自注册方。导航 label 可以是跟随语言的 thunk，因此导航投影经 `resolveSlotLabel` 解析，并在分区账本更新或 locale revision 变化时重新渲染；`locale` 是声明的服务依赖，因为本包也持有外壳字典。每个导航行通过带键的 `settings.nav.icon` slot 绘制自己的图标（在此声明，类型位于 ui-settings），按分区 id 分发：分区的持有方注册自己的 16px 图标，未提供图标的分区——包括「通用」页——显示设置齿轮。首次使用引导记录按升序投影，每次只挂载一个步骤；可见步骤自行持有弹窗框架和应用根节点 `inert` 生命周期。已挂载但仍在判定私有事实的步骤渲染 null，因此判定期间不绘制也不阻塞任何内容。当前注册方会收到该条目的 id、`complete()` 和 `openSection(id)` 回调；完成或跳过当前步骤后，所有权转交给下一项。持久化完成状态、能力就绪状态、文案、变更操作以及可见包装均由注册方持有，因此独立注册的流程无法堆叠，外壳也不会成为第二个配置事实来源。

在框架的 `phone` 形态下（见[Web 样式](../../../docs/web-styling.md)），面板是整屏铺满的 sheet，而不是被视口裁掉的 800px 卡片：导航导轨变成可横向滚动的标签条，头部装饰与关闭控件锚在 sheet 角上，贡献行占满整个内容列。

回环浏览器从共享且经过授权的 `settings.describe` 镜像派生提供方的 `hasDocument` 能力，且只有在 Host 确认可准备好一份由提供方持有的本地文档时才渲染**打开配置文件**。该操作发送无路径参数的 `settings.openDocument` 请求；Host 会再次解析提供方路径、在文档缺失时将其创建出来，并交给原生文本编辑器（macOS 上使用 `open -t`，绕过浏览器文件关联；Linux 和 Windows 上使用桌面文件关联；WSL 上经 `wslpath -w` 转换后使用 Windows 文件关联）。打开失败时该操作仍可使用，并渲染本地化错误。镜像失效通知与 principal 转换会刷新或同步清空可用性。远程浏览器仍为普通 Settings 消费方使用同一份授权描述，但本包不会为它们注册原生文档操作。

宿主端在用户设置 seam 中注册 `ui-onboarding`。`ui-settings-models` 提供的欢迎步骤通过既有公开 settings 边界读写其中的 `welcomeNoticeVersion`；外壳本身仍不持有产品策略。

## 键盘快捷键

经可选的 `shortcuts` 边（[dsh-client-shortcuts](../shortcuts/README.md)），外壳把 `settings.open`（Alt+Shift+,；macOS 为 Cmd+Option+,）绑定到设置触发按钮。触发按钮带有 `data-shortcut-target="settings.open"`，命令像指针一样按下它，因此面板在两种形态下都经自己的状态打开；触发按钮未挂载时按键放行。[应用快捷键 Agent Note](../../../.agents/notes/implemented/feature/2026-12-29-application-shortcuts.md)记录了键位。

## 模型体验

无。该插件渲染浏览器设置 UI；这里没有任何内容进入模型请求。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

## 已知限制与暂缓事项

- 「通用」分区唯一的内置行是当前版本行（客户端构建嵌入 `DSH_CLIENT_VERSION` 时渲染）；其余每一行仅在其所属功能插件挂载时出现。
