# @deepseek-ai/dsh-client-ui-deliverables

[English](README.md) | 中文

产出文件、声明交付物与可点击文件引用功能的属主。Node 侧向系统提示词 registry 注册最终回复指引；浏览器侧把已完成轮次末尾的交付文件行注册到 chat 视图的 `conversation.chat.turnTail` slot，并将收尾正文中匹配的行内代码引用转换为链接。正式提供的组合中只有 Web patch 加载本包；从 cordis.yml 中删去这一项会同时移除提示词、文件行与正文链接。

`deliverablesDefinition` 把每个轮次中成功的修改调用折叠进引擎发布的 `DeliverablesTurnData`；`producedForClosing` 结合收尾 Assistant 的 seq 读取这份数据。依据的是修改工具自身附带的 `locations`，而不是收尾正文：无论模型是否记得点名，产出文件都会被列出。修改操作按渲染意图而非工具名识别：diff 卡片，或 `kind` 为 `edit` 的通用卡片（即 `str_replace_editor` 的 insert 操作所呈现的形态）；因此新的修改工具只需声明自身行为即可加入。读取、删除和失败的调用不贡献任何条目；同一路径在一个轮次内按首见顺序只出现一次。Conversation Location 索引负责维护轮次归属关系，因此一个轮次即使先修改文件、随后没有正文内容就结束，也不会溢进下一个轮次的行里。

同一折叠还承载 [`present` 工具](../../deliverables/tool-present)的声明：`deliverables/presented` 事件先通过结构化 wire 检查（`isPresentedData`）再进入轮次数据，因此损坏的持久化数据退化为被忽略的事件，而不是渲染出残缺的行。`presentedForClosing` 在收尾 seq 之前按路径保留最新声明、按首次声明顺序排列——它是产出词表的声明式对应面：模型明确交接的文件即使没有修改调用记录也会显示。

`ProducedFiles` 在收尾消息正文与其 IconActions 之间渲染该行：一个低调的标签和一条经过测量的单行文件 lane。它展示能够放下的最大前缀（至多六个标签项；文本为文件名，完整路径作为 `title`），并为本地化后的精确 `+ N 个文件` 宽度预留空间，因此剩余计数始终可见，既不换行也不横向滚动。被声明的交付物在同一打开器下渲染为第二条可换行的 lane——每个标签项在 `title` 中把描述附在路径旁；只声明文件的轮次会完全省略产出 lane。每个标签项在工作台的文档视图中打开——即点击树行时出现的预览，远程浏览器也能阅读——经由可选的 `chatDocumentOpener` service（契约由 `ui-conversation` 声明，由 `ui-workspace` 提供）：路径（绝对路径或相对于 Session cwd）在为该 Session 记账的 Workspace 内解析，读取完成后文档显示在中心视图。Session 没有 Workspace 记账或文件位于工作区之外时视图拒绝，无法读取的文件也会被交还；两种情况都由属主提供的 `openFile`——与工具行相同的 Host 打开器——接手。service 缺席时所有标签项仍走 Host 打开器。决策记录：[产物文件链接 Agent Note](../../../.agents/notes/implemented/feature/2026-12-03-produced-file-links-document-view.md)。存在隐藏文件时，第二行的**在文件夹中显示**也经由同一属主路径打开会话 workspace；它只在页面使用 loopback 且当前 Host 握手报告 `canOpenPath` 时出现，直接远程 Web 与 headless／容器 Linux Host 默认均省略该操作。设计原理：[workspace 文件链接 Agent Note](../../../.agents/notes/implemented/feature/2026-07-31-web-workspace-file-links.md)。

`TurnEdits` 在这些 lane 之下把文件背后的编辑渲染为一个折叠摘要——`编辑 N 次 · M 个文件`——展开后每个产出路径一行：文件标签项、编辑次数，以及按结算顺序排列的编号按钮，每个按钮对应一次成功的修改。文件与单文件的编辑分批到达（六个文件、十次编辑；**更多**追加下一批），因此一轮里数百次编辑也只挂载有界的列表，直到读者要求更多。各行只携带路径、次数和每次编辑的工具 `callId`，不构造任何 diff。点击按钮把该 `callId` 交给 owner 提供的 `revealCall`，由它把 chat 视图滚动到对应工具行并短暂高亮，工具行自身的展开状态保持读者原样；视图挂载不了该行时读者留在原地并看到状态提示。`turn/start` 位于已加载窗口之外的轮次没有任何完整的计数——折叠对它一无所知——因此轮次末尾以不完整提示取代所有 lane，提及词表同样为空。决策记录：[按轮定位文件编辑 Agent Note](../../../.agents/notes/implemented/feature/2026-12-29-turn-edit-navigation.md)。

收尾正文承载同一份词表。本插件提供供 chat 视图按收尾消息查询的 `chatFileMentions` 服务：`deliverablesFileMentions` 按精确路径解析行内代码 token，或当 token 恰好等于本轮“产出＋声明”词表中某条路径的 basename，且这样的路径仅有一条时解析——两条路径共享同一 basename 时，文本保持不可点击而不作猜测，因此提及链接永远不会打开错误的文件，也不会导致 404。解析成功的提及保留代码标签，并采用 Markdown 样式表的链接样式：静止时为链接蓝色，悬停/聚焦时显示点状下划线，与 URL 提升的行内代码完全一致——完整路径作为其 `title`；提及绝不会渲染在链接内部或流式文本中。打开提及与标签项走同一条路：先进文档视图，被拒绝或视图无法展示时走 Host 打开器。决策记录：[行内文件提及 Agent Note](../../../.agents/notes/implemented/feature/2026-08-07-web-inline-file-mentions.md)。

Node 侧注册静态系统提示词段落 `ui:deliverable-file-references`。它要求模型点名成功创建或修改的主要文件，并将这些文件以及正文中提到的其他本轮变更文件写成 Markdown 行内代码：使用文件工具采用的精确路径，或仅在 basename 能唯一指代本轮文件时使用 basename。该提示词只向模型说明渲染器接受的语法；它不约束无关的路径讨论，也不会扩大渲染器的成功修改词表。

## 模型体验

### 可点击文件引用指引

#### 模型看到的内容

一段固定提示词要求模型在最终回复中点名成功创建或修改的主要文件，并将这些文件以及正文中提到的其他本轮变更文件写成采用精确路径或唯一 basename 的 Markdown 行内代码，例如 `out/report.html`。

#### Token 影响

加载本包时增加一段固定提示词；不增加工具 schema、工具结果或按 Turn 变化的上下文。

#### KV Cache 影响

顺序为 99 的静态段落紧跟文件引用指引（如有），位于工具说明之前。它留在可跨 Turn 复用的提示词前缀中。

## 已知限制与暂缓事项

- **提及匹配只认精确路径或唯一 basename。**后缀式提及（`out/index.html` 写作 `index.html` 可解析；`deep/out/index.html` 写作 `out/index.html` 则不行）保持不可点击；等真实的收尾消息形态产生需求后再放宽匹配规则。
- **终端命令间接创建的文件仍不在匹配词表内。**除非某个成功修改位置也记录了该路径，否则在行内代码中点名这类文件不会使其可点击——通过 [`present` 工具](../../deliverables/tool-present)声明它是进入词表的声明式途径。
- **声明 lane 采用换行而非测量截断。**被声明的交付物渲染为可换行的标签项，描述折叠进 `title`；适配测量截断（`+ N 个文件`）只适用于产出 lane，因为模型明确作出的声明不应被静默省略。
- **编辑摘要只统计已加载窗口折叠过的内容。**起点位于已加载历史之外的轮次显示不完整提示而非文件列表；加载更早的历史后即完整。嵌套在 program 行下的子调用从不进入摘要，与其派生自的产出词表一致。
- **文档视图只展示它读得了的内容。**视图无法渲染的产物文件——既非文本也非白名单图片／PDF 的二进制内容、超出读取上限的文件——交还 Host 打开器：本机 loopback 桌面上它以关联应用打开，远程浏览器下则保持未打开，与文档视图这条路出现之前的所有文件一致。
- **原生文件夹交接以 Host 桌面为目标。**经非 loopback 权威访问的浏览器会省略该操作，报告没有原生打开器的部署也一样。若 SSH 转发让远端 Host 看似处于本机 loopback，部署必须为网关设置 `nativeOpen: false`；无界面的 macOS／Windows Host、Windows interop 不可用的 WSL，或 display／opener 探测误报的 Linux 桌面也必须这样配置。识别操作者实际可见的桌面仍属于部署策略。
