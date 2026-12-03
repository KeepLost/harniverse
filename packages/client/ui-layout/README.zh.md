# @deepseek-ai/dsh-client-ui-layout

[English](README.md) | 中文

 外壳插件：三轨 AppFrame（拖动手柄与让步链）加 `ctx.layout` 面板几何服务；它注册到运行时拥有的 `root` slot，并声明 `sidebar`、`conversation`、根作用域 `center.view`、Session 作用域 `details`、根作用域 `workbench`、工作台的 `workbench.section.tab`/`workbench.section.panel` 区段槽、`shell.overlay` 以及 `shell.backdrop`。Details 与 workbench 是同一个物理右侧区域中彼此互斥的占用项，拥有独立的宽度范围、中心让步、drawer 断点和双击宽度重置。关闭的侧边栏仍保留 56px 控制栏，右侧区域则关闭到零宽度。AppFrame 把自身宽度归类为一种形态（`phone`、`compact`、`regular`），并作为 `data-viewport` 发布在框架元素上；该属性是客户端唯一的断点刻度，因此功能 CSS 依据它选择，而不是各自声明媒体查询。在 `phone` 形态下侧边栏完全不占轨道：收起时整体消失，仅剩框架自有的浮动入口按钮停驻在预留的左上角（唯一入口；隐藏子树保持挂载但 inert 并移出可访问树），展开时在夹取后的宽度上覆盖会话栏，其下方的收起遮罩同样支持 Escape 关闭——两种状态下会话栏都保有全部宽度。抽屉排在 `shell.overlay` 层之下，因此从抽屉打开的全屏面板会盖住抽屉；打开中心视图也会收起抽屉。该包还提供主题呈现器：它消费解析后的 `ctx.theme` 快照，并将其投影到 document（用 `html { color-scheme }` 驱动原生 UA 控件，依据当前配色方案设置 `body[data-ds-dark-theme]`，并将主题的别名 token 设为 body 上的内联变量，发布正文字号轴 `--dsw-content-font-size`（dispose 时收回），同时拥有一个 `<meta name="theme-color">`，其内容随计算后的 body 背景色更新）。在应用调色板和 token 后进行测量，可确保渲染后的背景成为唯一的颜色依据；呈现器在 dispose（资源释放）时会移除其自有的元数据节点，并一并清除其写入的其他全局状态。

AppFrame 始终挂载会话栏和物理右侧栏；当前 Session（包括 blank 会话）可以显示任一右侧占用项。关闭且宽度为零的右侧占用项进入 inert 状态，并从可访问性树隐藏。侧边栏与窄屏覆盖状态是临时的。`ctx.layout.setCenterView(id)` 指名一个 `center.view` 注册项覆盖中心栏——会话栏保持挂载于其下并进入 inert，切换到其他 Session 会自动清除该视图（`clearCenterView` 显式返回）。center.view 条目在占用期间收到 `active: true` 与 `workbenchOpen`（工作台栏是否显示）；框架只渲染被指名的条目，并且中栏自成层叠上下文，因此框架的拖动手柄在视图之下仍可触及。工作台栏在内置导航区段（文件、搜索、变更）下以 360px 显示，在贡献区段（浏览器、终端）下以 760px 显示，范围 280–1040px：拖动对所有区段生效，手柄重置回到按区段的默认值，而未拖动过的已存储宽度——包括早期版本的默认值——随所显示的区段而定。低于 1040px（侧边栏、中栏下限与该最小宽度不再能同时容纳）时，该栏成为抽屉。投影后的 `localStorage` 记录只持久化每个当前 Workspace 的右侧模式、打开状态以及 details／workbench 宽度；活动记账保持临时，Workspace 基线就绪后会裁剪已删除的 Workspace 记账，未入账 Session 则使用浏览器本地记账。该基线解析前，面板操作使用不持久化的 Session 临时记账，并在解析后迁移到对应 Workspace 或浏览器本地记账。显式成员关系优先解析，cwd 匹配负责接住尚未到达的记账帧。低于当前模式断点，或让步求解器无法保留该模式的最小停靠宽度时，右侧占用项会成为模态全框 drawer，但不会重写其偏好宽度；它会让被覆盖的外壳进入 inert 状态，约束并恢复焦点，并在按下 Escape 时关闭。右侧占用项停靠期间，侧边栏拖动手柄的上限收窄到仍能容纳中心栏下限与右侧最小宽度的最宽侧边栏（若该值更宽则取契约上限），因此拖动侧边栏绝不会把停靠的占用项变成 drawer——只有窗口窄于断点时才会。会话与 details owner share 为空；侧边栏接收 `collapsed` 和 `width`，工作台接收 `drawer` 以及当前选中的 `section`、`select` 动词和打开方携带的 `request`，每个 `shell.overlay` 条目接收通用的 `rightMode`、`rightOpen` 和 `rightDrawer` 占用事实。工作台区段槽把同一组事实传给贡献区段：每个标签对照 `current`/`select` 自我标识，每个主体仅在其区段显示时渲染（`ctx.layout.openWorkbenchSection(section, request?)` 一步完成打开与选择）。AppFrame 把实际渲染的轨道宽度发布为 `--dsh-frame-sidebar-width` 和 `--dsh-frame-right-width`，使全框 surface 无需读取布局状态或接收呈现几何组件数据即可留在对话栏内并与右侧占用项对齐。注册方通过标准钩子获取业务数据，并从各自的 inject 接口获取操作。

`shell.backdrop` 是根作用域的列表 slot，owner props 为空，用于在各列之后绘制整框装饰（例如壁纸或渐变底色）。框架只在至少有一个条目占用该 slot 时才挂载它：作为框架的第一个子元素，放在一个铺满框架、裁剪溢出、忽略指针事件且带 `aria-hidden` 的包装元素里，此时框架携带 `data-backdrop`。没有贡献方时框架 DOM 不变。停靠状态的框架、侧边栏与 details 的填充读取 ui-theme 的 `--dsw-surface-pane` 与 `--dsw-surface-sidebar` 换肤接缝 token，因此半透明的 surface 可以透出 backdrop。侧边栏与 details 包装层是绘制各自 surface 的唯一一层，其占用项保持透明，使 surface 的 alpha 只叠加一次。手机侧边栏抽屉、全框 details 抽屉以及中心视图层会覆盖其他内容，保留不透明填充。存在 backdrop 时框架自成层叠上下文，每个停靠的侧边栏与 details 列把 `--dsw-material-panel-filter` 放在其内容之后的 `::before` 衬板上，而不是列本身，因此列不会成为其 `position: fixed` 后代（tooltip）的包含块。

`/client` 导出表层包含插件主体（`apply`／`inject`）、`LayoutController`、`ILayout` 和 owner-share 接口。AppFrame、面板 store 与让步求解器仍属于包内部。

## 模型体验

无。布局外壳管理浏览器查看状态；这里没有任何内容进入模型请求。

#### KV Cache 影响

无；该包既不组装也不发送提供方请求。

## 已知限制与暂缓事项

- **侧边栏几何信息是瞬时状态**：重新加载会恢复其默认值；只有逐 Workspace 的右侧区域偏好会持久化。
- **让步与 drawer 模式通过推导零轨道实现，不会改动偏好宽度**：空间恢复后面板会自行恢复；消费方禁止把 store 中的右侧宽度当作实际渲染状态。
- **挤压重排期间不提供滚动锚定**：布局变化可能移动读者的 viewport。
