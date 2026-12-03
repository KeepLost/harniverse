# Agent Note: 产物文件链接打开工作台文档视图

Status: implemented

[English](2026-12-03-produced-file-links-document-view.md) | 中文

## Problem

完成的一轮会以它产出的文件收尾——既有标签项，也有可点击的行内代码提及——而这些链接无一例外把路径交给 Host 的操作系统：文件在运行 Harniverse 的那台机器上以默认应用打开。这只服务于坐在那台机器前的读者。经由网络访问 Host 的浏览器——正是 Web UI 存在的意义所在的远程场景——点击一个产物文件，要么什么都看不到，要么是遥远的桌面上弹出一个应用。与此同时，工作台早已通过经过认证的 API 读取工作区内的每一个文本、图片和 PDF 文件，并渲染在文档视图（点击树行时出现的中心视图）里；只有会话自身的链接没有用上它。

## Decision

**产物文件链接先进文档视图，被拒绝时由 Host 打开器接手。** 产物行的标签项与收尾正文中的提及——`ui-deliverables` 拥有的两个交互面——在工具行的 `openFile` 之前先询问可选的 `chatDocumentOpener` service。契约声明在 `ui-conversation` 中，与 `chatFileMentions` 并列——后者是其“由消费者声明”的先例，且该包是另外两个插件都已依赖的：`open(sessionId, path, fallback)` 返回文档视图是否接下请求，并对无法展示的文件运行 `fallback`。`TurnTailOwnerProps` 增加收尾的 `sessionId`，即该 service 需要的地址。工具行的 `ChatNodeOwnerProps.openFile` 保持不变：它们的原生打开选择——HTML 产物用真实浏览器打开，具备完整的页面能力——属于[工具行决策](2026-07-28-tool-call-file-open-in-os.md)，而不属于本决策。

**工作台经由它的树提供该 service。** `ui-workspace` 把路径（绝对路径，或相对于 Session cwd）对照为该 Session 记账的 Workspace（先看成员关系，再看其 cwd，即所有工作台交互面通过 `accountingWorkspace` 共享的解析规则）解析成树自身的写法（`documentPath`）。Session 不是当前会话、没有 Workspace 为其记账、路径是 Workspace 根目录本身、或文件位于工作区之外时，它拒绝。被接下的请求经由树条目 `hooks` 区中的注册者私有源传递（`documentRequest`，与重命名请求同一模式），树像处理树行点击一样打开它：同一个标签、同一次读取、同一个中心视图。由于框架只在右侧区域显示工作台时才渲染树，树上报自身在场（`setTreePresent`），树不在场时 service 打开工作台；已在场的树不受打扰，收起的栏保持收起。

**会话请求的文档只在读取完成后才显示。** 树行点击在加载中的标签上就显示视图；被请求的文档在读取成功后才显示，读取失败则关闭挂起的标签，并通过请求携带的 `fallback` 把文件交还，而不是打开一个报错的标签。差别在于回退的形态：预览接下它能渲染的一切，其余——既非文本也非白名单图片／PDF 的二进制内容、缺失的文件、超限的文件——的行为与本决策之前完全一致。

**service 在点击时读取。** 产物行的 inject 面与提及解析器每次点击都调用 `ctx.get('chatDocumentOpener')`，因此组合或移除工作台即时生效；service 缺席时所有链接仍走 Host 打开器。

## Alternatives considered

- **修改 chat 视图的 `openFile`，让会话中的每个文件链接都走文档视图。** 工具行、标签项和提及共用一个接缝，但它顺带反转了工具行决策——HTML 产物会在沙箱预览而非该决策所测量的真实浏览器中打开——而且业主要求的是产物文件链接。该契约仍可为那次反转作为独立决策所用。
- **让 `ui-deliverables` 对 `ui-workspace` 建立仅类型的依赖，由提供方声明 service。** 这是 `contextMenus` 的模式，原则上归属也更清晰；但为着一个回调要付出一条包边、一个 tsconfig 引用和一行清单记录。`ui-conversation` 契约中已有的“由消费者声明的可选 service”无需新增依赖边即可作答，而 `ui-workspace` 本就依赖该契约。
- **在 apply 世界里打开文档，在树的 `openFile` 之外另写标签并发起读取。** 不需要挂载的树，但把树的读取、错误和请求围栏逻辑复制到了第二处。请求通道复用树的唯一实现，正如重命名请求那样。
- **总是显示视图，并在报错的标签上提供原生打开。** 行为统一，但在本机 loopback 桌面上原本以关联应用打开的二进制交付物会落到一个读取错误上，离原处多了一次点击。推迟显示并交还文件，让每个无法渲染的文件保持原有路径，也不会闪现一个空视图。
- **请求前先用一次读取探测文件。** 不动 `openFile` 即可得到同样的结果，代价是每个文件读两遍以及一条异步的点击路径；树的既有流程里的一次读取就能回答同一个问题。
- **经由 HTTP 提供工作区文件。** [2026-07-31 的决策](2026-07-31-web-workspace-file-links.md)已带着安全测量拒绝了它，当时并不存在预览能力；如今文档视图通过经过认证的 `workspace.files.*` API 读取，这里没有任何内容重开那个问题。

## Consequences

收获：产物文件在读者所在之处打开——文档视图在远程浏览器里渲染 Markdown、HTML、代码、文本、CSV/TSV、图片和 PDF，Host 上无需任何应用，且打开的文档紧邻能打开其兄弟文件的树；一个可选 service 即可组合或移除这条路线。代价：文档视图是完整的中心视图，因此跟随链接会覆盖对话，直到视图被收起（阅读位置保留）；cwd 位于所有已注册工作区之外的 Session 仍走 Host 打开器；视图无法渲染的文件对远程读者依旧保持未打开，一如从前；工作台栏在没有显示树时（details 模式）会打开，且仅在此情形。工具行仍通过 Host 打开。

## Testing

`packages/client/ui-conversation` 的 spec 固定了收尾 `sessionId`：既在 turn-tail chain 的 owner 上，也在正文的 owner 上。`packages/client/ui-workspace` 的 spec 覆盖路径算术（`documentPath`：根目录下的 cwd 相对路径与绝对路径，无论 cwd 位于何处；Windows 风格的大小写与分隔符折叠；各类拒绝）以及 Workspace 解析；apply spec 通过真实注册表驱动该 service——请求通道、在场上报、树不在场时挂载工作台、每一种拒绝、机器切换，以及卸载时收回 service；树的 spec 覆盖挂载时已在等待的请求、推迟显示、读取失败与 Workspace 切换时的交还、复用已打开的文档，以及 drawer 只在文档显示时让位。`packages/client/ui-deliverables` 的 spec 覆盖标签项与提及的路线——被拒绝时以及视图无法展示文件时的回退——点击时读取 service，以及 service 缺席。浏览器 E2E（`apps/web/tests/produced-files.e2e.ts`、`produced-file-mentions.e2e.ts`）种下一轮写入，把 Session 的 cwd 注册为 Workspace，并针对真实 Host 点击一个标签项和一处提及：文档视图显示写入的内容，且 `host.openPath` 从未被调用。
