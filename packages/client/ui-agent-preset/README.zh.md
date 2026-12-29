# dsh-client-ui-agent-preset

[English](README.md) | 中文

agent preset 的各个表层：General 设置中的一行，用于选择新建会话据以组装的 [preset](../../preset/agent-presets/README.md)；新建会话界面上的一枚 chip，用于选择**下一个会话**的 preset；会话标题旁的一个只读标签；以及一个设置页分区，用于管理名单——复制、删除、默认值，以及通往 preset 自身文件的入口。该分区还以分区 id `agent-presets` 把自己的导航图标注册到带键的 `settings.nav.icon` slot。

## 为什么它是"新建会话"的偏好设置

会话的 preset 在创建时即固定——宿主拒绝以不同 preset 接管已存在的会话，因为该会话的历史是在最初那份 preset 的工具下产生的。因此本行不可能是实时切换，它也如实说明了这一点：更改只对此后开启的会话生效，而运行中的会话保持它们开始时的组装。

## 新建会话 chip

第二个表层，位于新建会话界面上、工作区选择器旁边。它落在这里而非 composer，是因为这里才是选择仍然成立的地方：一个大部分时间处于禁用状态的控件，属于它仍然可用的那个界面。

chip 以部署默认值打开。选择另一个 Profile 会通过 `session.create({ workspaceId, agentProfile })` 开启独立 Session；工作区复用空白 Session 时只接受 Profile 相同的 Session。暂存 id 会保持显示，直到新建 Session 成为当前项，随后下一次新会话流程重新以默认值打开。

chip 从不修改当前 Session，无论它空白还是已经开始。Profile 身份从 Session 创建起即不可变。

## 预设提出的选项

有些预设需要一个超出其 id 的回答 —— ACP 模式，它要问会话运行哪个外部 agent。在这样的预设上选择并不会启动会话：chip 向宿主询问该预设要什么（`agentPreset.choices`），把第一个尚未回答的选项以菜单形式开在同一枚 chip 上，并在最后一个选项得到回答后，通过 `session.create({ workspaceId, agentProfile, choices })` 启动会话。带选择的请求总是创建独立的 Session：空白 Session 可能站在该请求未指明的选择上，而线路上没有任何内容说明是哪些。

每个取值显示其标签，以及它需要什么才能工作；本机无法启动的取值仍然可见但不能选，并用宿主的原话说明原因。对于随附的 `acp` 预设，选项的标题与四个随附 agent 的提示来自当前 locale；个人复制的预设保留其行给出的文字。被拒绝的启动带着宿主的原因回到选项，**重新检测** 会重读提供了什么，对应此后才安装的启动程序。离开选项 —— 点 chip、点**返回**，或关闭菜单 —— 不会启动任何东西。

两个默认值设置表层都不会写入这样的预设：General 行与管理分区的默认操作会答复说该预设还要再问一个问题，不能设为默认，因为普通的新建会话入口没有地方问它。

## 会话标题旁的标签

第三个表层，位于会话标题旁：**本 Session** 所运行的 Profile，作为静态装饰呈现。它从 Session 摘要读取不可变的 `agentProfile`，并在 General 行所读的同一份名单上解析显示名称。预设的各行还可以维护 `presetDetail` 投影 —— 一小段限定语，例如 ACP 会话运行的外部 agent —— 标签在预设名之后读取它。名单读取落地之前，标签不渲染任何内容，而不是闪现原始 preset id；已完成的名单确实不含该会话的 preset（部署漂移）时，以记录在案的 id 作为诚实名称。

## 它读什么、写什么

选项与当前默认值都来自同一次 `agentPreset.list` 调用。名单本身已经报告了"未显式选择的会话会得到哪个 id"，因此本行无需对 settings schema 做内省；写入目标是 `agent-presets` settings 命名空间的 `default` 字段，也正是宿主在创建时解析的那个字段。

本地创作的 preset 的权限恰好等于它所引用的插件，因此列表会标注 `user` 行，而不是把每个 preset 都呈现为随附且已审核的。

preset 文件提供一套未国际化的 `name` 与 `description`，Web 将其用于所有 `user` 行和未知的 `system` 行。对于五个随附 id（`standard`、`code`、`minimal`、`cordis` 与 `acp`），只有名单将该行标记为 `system` 时，Web 才会从当前 locale 解析这两个字段；同名的 `user` preset 仍使用其文件元数据。

本行会在自身 namespace 的 `settings/document-updated` 时重新读取。独立转发的 `agent-presets/change` 会直接刷新每一个已经加载的名单消费方，包括 General 行、管理分区、新会话 chip 与标题标签目录；它不会强制刷新 Settings describe。认证身份转换更强：每个表面都会先同步清空前一 principal 的名单、viewer、已显示路径、复制草稿、确认对话框和暂存 Profile，再为新 principal 重新读取。每个名单、读取、复制、打开、删除及设置结算都携带共享 principal fence；验收失败会停止本地发布及所有后续操作。

## 管理分区

第四个表层，独立的设置页（`settings.section`，id 为 `agent-presets`，排在「模型」之后——选模型是日常操作，而组装 agent 是它背后那件塑造部署形态的事）：名单以卡片呈现，复制对话框是创建 preset 的唯一入口，随附组装则在只读查看器中展示。

浏览器不再编辑任何组装文本。在网页文本域里编 YAML 是弱功能（无补全、无高亮、无 diff），因此新 preset 是宿主端对既有 preset 的一次复制——对话框只收集一个 id（它将成为目录名，所以必须当场取好、事后无法更改）与一个可选显示名，跨越传输层的只有 `{ from, id, name? }`。其余一切——描述、组装、skills——都在 preset 自己的文件里编辑，而本页的另一职责正是把用户送到那些文件面前：复制以打开新目录作为收尾，每张自定义卡片也保有一个位置操作。宿主没有桌面打开器时（名单上的 `hasDocument: false`；远程与容器部署），同样的操作改为把目录以文本显示在卡片上，而不是提供一个点了没反应的按钮。

preset 自行发布描述，长度不限，而网格让每一行卡片等高——因此不加约束的描述会决定整份名单的高度。卡片把描述截断为四行，其余内容由 tooltip 承载，且仅在文本确实被裁切时才挂载。截断由 CSS 完成，因此无论卡片显示多少，完整描述始终留在无障碍树中。

随附 preset 在只读查看器中打开。它是副本据以出发的已知良好组装，因此能读到它正是意义所在；它不提供位置也不提供删除——它的安装目录会被升级覆盖，不归用户管理。开篇引导语承担了从前创建按钮所暗示的信息：复制一份既有预设改成自己的，或用「创造模式」让 Agent 帮你创建。

复制旁边是对话式入口：名单携带自指的 `cordis` Profile 时，一张虚线添加卡会用它开启独立 Session 并关闭设置面板。seat 会防止晚到的名单加载回退显示：暂存选择优先，其次是当前 Session 携带的 Profile，最后才是部署默认值。

对话框复刻宿主自身的约束规则（`[a-z0-9][a-z0-9-]*`），并拒绝已被占用的名称——复制从不覆写。这两项检查只是便利：宿主会重新校验，失败时对话框报告的正是宿主的答复。

删除会移除整个 preset 目录。已据其组装的会话继续运行——组装在会话创建时挂载一次，此后没有任何东西会重新读取该文件。

名单行携带 `broken`（宿主的形状检查发现组装缺失或不可加载）时渲染为标记卡片：红色边框、「加载失败」徽记（discovery 观察到的事实，而非断言文件已损坏——常见起因是用户刚编辑或删除了组装文件）、原样展示的原因、卡片主体禁用——它不能成为默认——复制也禁用，因为损坏 preset 的副本只是又一个损坏的 preset。损坏的自定义行保留位置与删除动作：文件正是修复它的地方，而删除正是清掉幽灵目录（组装文件被手动删除、目录仍占着 id）的方式；损坏的内置行连查看器也不提供——没有可读的组装可展示。两个选择器（通用设置行与新会话 chip）则完全不列出损坏的 preset：它们选的是下一个会话的组装，列出无法组装的选项只会把失败推迟到会话启动。

设置默认值写入的是 `agent-presets` settings 命名空间，宿主需将其暴露给配置客户端（[`dsh-apiproxy`](../../host/apiproxy/README.md) 维护一份显式白名单——不在其中的命名空间会让选择器动一下然后悄悄忘记）。

`agentPreset.read`、`copy`、`openDocument` 与 `remove` 被固定在环回地址（见 [`dsh-client-connection`](../connection/README.md)）：组装指明了一个会话所运行的插件，因此读取它是侦察，其余几个则管理名单并驱动宿主桌面。`agentPreset.list` 不在其中——它携带 id、信任级别与两个不含路径的能力标志，而局域网客户端的选择器需要它。

## 何时不显示这些表层

未组装任何 preset 的部署返回空名单，本行、chip、标签与分区都不渲染任何内容——此时每个会话共用宿主组装，也就无从选择或管理。未配置可写根目录的部署返回 `authorable: false`，分区随之退化为只读浏览：随附组装仍可在查看器中打开，但每个复制操作都被禁用并以原因作提示，而不是给出一个创建必然失败的对话框。

## 键盘快捷键

经可选的 `shortcuts` 边（[dsh-client-shortcuts](../shortcuts/README.md)），hero 芯片把 `agentPreset.open`（Alt+Shift+G；macOS 为 Cmd+Option+G）绑定到自身。芯片带有 `data-shortcut-target="agentPreset.open"`；命令在它挂载且空闲时按下它，忙碌或缺席时放行按键。[应用快捷键 Agent Note](../../../.agents/notes/implemented/feature/2026-12-29-application-shortcuts.md)记录了键位。

## 模型体验

Indirectly, through the preset a later session is composed from; [`dsh-agent-presets`](../../preset/agent-presets/README.md) owns what that composition puts in front of the model.

#### KV Cache effect

没有直接的失效影响。更改默认值绝不触及运行中会话的前缀；此后创建的会话依据它自己的组装建立自己的前缀。

## 已知限制与暂缓事项

- **没有元数据的 preset 按 id 列出** —— 展示文本是可选的，未取名的副本刻意回退到目录名，而不是与其来源呈现得一模一样。
- **展示的路径是文本，不是链接** —— 宿主没有桌面打开器时，卡片显示目录供手工复制；浏览器自身无法打开宿主文件系统上的位置。
- **不可用的原因是宿主自己的句子** —— 选择器用当前 locale 加上前缀，其余部分按宿主的原话显示。
- **只有随附的选项有翻译** —— 个人复制的预设对其选项标题与每个取值的提示显示其行的英文。
- **组装编辑没有文件系统 watcher** —— 下一次 Host 名单读取会对行元数据、健康状态与组装 stamp 取指纹，并在变化时发出 `agent-presets/change`；已加载消费方随后收敛，但外部编辑要等到某个消费方请求名单后才会被发现。
