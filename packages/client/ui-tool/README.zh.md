# @deepseek-ai/dsh-client-ui-tool

[English](README.md) | 中文

Client 工具展示插件。`ui-conversation` 通过 `conversation.chat.node` 的匹配 key 分发每个已排序的 `tool-call` Conversation Node；本包渲染其中的 root 及其 Code Dispatch 子调用，并把每个原子调用通过 keyed slot `tool.call.toolview` 分发。没有注册的工具名称使用通用卡片。

业务 UI 包只注册 wire 工具名称和原子视图，不配对会话事件、不重建 transcript（文本记录），也不拥有 root/subcall 拓扑。运行时仍对 call/result 配对、生命周期和递归 `subCalls` 投影拥有最终决定权；conversation view 仍对 ChatFlow 位置拥有最终决定权。

## 渲染约定

`ToolCallTree` 接收一个已经包含递归 `subCalls` 的 root `ToolCallBlock`、selection 状态、会话 `cwd`，以及用于打开文件和检查调用的 Host 回调。它递归遍历标准调用块，让 root 与任意深度的 child 经过同一条原子分发路径，不订阅独立的 parent-to-children map。

每个 root 和 child 包装层都保留 `data-chat-anchor-key="call:<id>"` 与 `data-chat-call-id` DOM 约定，供分页和 selection 使用。

工具属于 `code` 行变体的调用（`run_code`）渲染为一个程序行：一个头部行，位于程序自身的源码行及其子调用行之上。头部行的标题和图标取自其直接子调用共同所属的那一种活动——`sub-call-activity.ts` 中一张硬编码表为每个拥有活动的第一方工具命名了活动：读取文件、查找文本、编辑文件、运行命令、联网、子智能体、计划、提问、管理任务、管理会话、加载技能、交付文件、管理插件和工作流。子调用分属不同活动、某个子调用的工具不在表内，或程序没有描述时，都回退到通用的 `tool.title.generic` 标题。子调用多于一个时，标题后跟它们的数量（`×3`），再跟描述；第一个子调用出现之前，描述本身就是标题。描述取自调用的 `description` 参数，并经会话的文本掩码绘制。该行默认展开，点击、Enter 或空格可从头部行收起，再次展开时重新列出各行；这一选择属于该行自身，随所在 Turn 重新挂载而重置。头部行下方的源码行不再重复描述，仍可展开程序及其输出，失败程序的错误也在那里读取。头部行保留失败或中断程序的描述，收起时的红色或琥珀色状态点与其他每一行一致。

子调用多于 24 个（`SUB_CALL_LIST_LIMIT`）的调用先列出前 20 个，其后是一个说明隐藏了多少个省略行（`data-subcalls-omitted`）。每次激活该行，列出的数量翻倍，直到列出全部子调用。已列出数量属于该列表自身，因此收起再展开程序行会重新列出前 20 个。

本包还通过 `ToolDetails` 填充 `conversation.details.tool`。行 renderer 与详情 renderer 共用同一组面向 `terminal`、`read`、`diff`、`search` 和 `web` render intent 的纯 card model。未知的 intent 标签和格式错误的 wire card 数据都会回退为压平的工具结果文本。已完结结果中的图片块从不并入该文本：它们以模型侧视图内联渲染在行的下方（聊天）与详情面板中——由 owner 提供的 `loadModelImage` loader 经会话授权的附件路由解析投影后的请求字节，共享附件图库负责尺寸与灯箱。行、卡片与详情正文绘制的每个字符串都先经过会话的文本掩码:调用树与详情 renderer 经各自注入的 `hooks` 区绑定 `sentUserText.mask`(`useTextMask`),调用树把绑定的掩码以 `maskText` 交给每个 keyed 视图,纯 card model 则把显示规则识别出的凭证隐藏在命令行、输出、卡片文本、摘要与压平的结果里——绝不会隐藏路径或 URL,因为打开动作也使用它们。视图收到的冻结 `block` 永不被掩码:它正是工具执行、模型读到的那个调用。详情面板中的图库经 `conversation.details.tool.images` 渲染——该席位由本包的详情条目声明，内置模型侧图库以优先级 100 占用；更低优先级的注册只替换详情呈现，注销后恢复。聊天行内的图库位于各 keyed toolview 条目自己的布局内，保持直接图库。

通用行把已知工具名称归类为 search、read、shell、write、edit、code 或 generic 变体。运行中、成功、失败和中断状态只来自冻结的 call/result slice。只有流式命名 tool-call 增量可知的调用渲染为不可展开的准备行（`phase: "preparing"`）；文件变更与 shell 命令通过 `tool` 命名空间词典把流式参数前缀显示为整 KB 进度，随后的 `tool/call` 提升会用已派发的材料替换该行。只有用户调用 Host 打开文件回调时，文件路径才相对会话 `cwd` 解析；展示代码不读取会话服务。

## 原子工具视图

拥有该视图的业务包将其 wire 工具名称注册进 `tool.call.toolview`：

```ts ignore-check
ctx.slots.inject('tool.call.toolview', () =>
  ctx.slots.register({
    name: 'tool.call.toolview',
    key: '<wire tool name>',
  }, BusinessToolRow))
```

owner 载荷为 `ToolCallOwnerProps`：`callId`、`toolName`、冻结的 `block`、可选 `cwd`、普通的 `openFile`、`inspect` 回调，以及可选的 `maskText` 显示掩码——只把它用于视图绘制的文本,绝不用于据以作答的 `block`。交互式视图(问题的选项、计划的裁决)按原样的 block 提交。注册项会收到常规的会话 slot 运行时共享数据，但不会收到 React node、运行时服务或 root/subcall 知识。

本包当前拥有 generic fallback，以及 shell/pwsh、read、write/edit、grep/glob、web、todo、question 和 Code Dispatch 的内置展示。`ui-skill` 展示了业务包自行拥有的 `skill` 注册项。

各类卡片的上限与 fallback 规则仍由对应的 [terminal](../../../.agents/notes/implemented/feature/2026-07-28-web-terminal-card.md)、[diff](../../../.agents/notes/implemented/feature/2026-07-30-web-diff-card.md)、[read](../../../.agents/notes/implemented/feature/2026-07-30-web-read-card-frontend.md)、[search](../../../.agents/notes/implemented/feature/2026-07-30-web-search-card.md) 和 [web](../../../.agents/notes/implemented/feature/2026-07-30-web-result-card-frontend.md) Agent Note 负责。

## 模型体验

无，因为本包只渲染已经记录的工具调用和结果，不改变模型请求、工具执行或会话事件。

#### KV Cache 影响

无。本包只负责 Client 展示。

## 已知限制与后续工作

- Host 不把 `run_code` 暴露为 PTC 程序 binding，因此生产事件只产生一层分发；递归的运行时/UI 约定支持嵌套。
- 第一方工具视图集中在本包，可以通过 keyed slot 独立迁移到各自所属的业务包。
- 行标题是设计字面量，不属于任何 locale namespace。程序头部行的标题与准备文案位于本包的 `tool` namespace；其余工具文案复用 `ui-conversation` locale namespace。
- 子调用活动是一张硬编码表。表中没有命名的工具——插件或 MCP server 新增的，以及压缩、hook、worktree、artifact、peer、配额和 MCP 资源这几类工具——会让使用它的程序调用落到通用标题；工具无法注册活动，wire 名称可配置的工具（子智能体工具）只按配置后的名称匹配。
- 已收起的程序行下的子调用不在 DOM 中，跳转到它的 `data-chat-anchor-key` 不会滚动，直到该行被展开。
- 被掩码的工具文本没有显示控件，其复制动作复制的是掩码后的字符串；在轨迹视图中读回原文。`todo`、提问与计划视图按原样绘制其交互材料（见[仅显示侧隐藏 Agent Note](../../../.agents/notes/implemented/feature/2026-12-03-display-only-credential-concealment.md)）。
