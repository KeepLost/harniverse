# Agent Note: Tool diet — `session_search` absorbs session discovery and compaction rounds, `context_compact` gains an outline, and `ralph` leaves the Agent presets

Status: implemented

[English](2026-12-11-tool-diet-session-search-and-compaction-outline.md) | 中文

## Problem

对 Agent 预设默认挂载的工具做了一次审计，逐个 schema 衡量模型单靠它能做什么。有四个工具物非所值。`compaction_history_inspect` 用一份 schema 和十一个参数去读一个摘要 DAG，而会话查询工具已经能搜索和定位它，只差列出各轮次、以及在不带重复原始输出的前提下读取单份摘要。`session_find` 把 `session_search` 的六个过滤器逐字重复了一遍，只是为了搜索标题而非内容。`ralph` 是一段固定的 `workflow` 脚本，它自己的使用说明还在复述这条界线。`context_compact` 的可选 `from`/`to` 跨度以已结束回合的消息位置寻址，却没有任何途径把这些位置展示给模型，因此显式跨度无从瞄准。

同一次审计还把“`session_search` 搜不到东西”的报告追到了三种常见情形。多词查询按事件取 AND，所以一个没有任何单个事件能完全满足的长查询只会返回空页。全文索引按词切分，所以像 `renderLoginPage` 这样的驼峰标识符是一个 token，`render` 和 `LoginPage` 都够不到它。跨会话的内容搜索按设计省略调用方会话，所以模型在自己的对话里找早先的内容时，读到的是“No prior session matches found”，却没有任何提示告诉它答案只差一个 `session_ids` 条目。

## Decision

- **`session_search` 是唯一的搜索工具。** [`tool-session-query`](../../../../packages/session-query/tool-session-query/README.md) 只注册 `session_search` 和 `session_inspect`。`session_search` 有三种读取形态。带 `query` 时跨会话搜索内容。`session_ids` 恰好一个条目时列出该会话的全部匹配事件，字面量 `current` 指调用方会话，其列出止于活动步骤之前。带 `title`，或两种词都不带时，按当前标题、创建时间、原始事件活动时间和元数据列出会话，也就是原先 `session_find` 做的事。`query` 与 `title` 互斥，`title` 也不能与单个 session id 组合。
- **压缩轮次通过会话查询工具列出和读取。** 不带 `query` 时，单会话列出按时间顺序保留通过类型、序列和时间过滤器的事件。每个 `compaction/summary` 行给出其轮次覆盖的跨度、token 数、并入的更早轮次，以及是否已提交。这些事实来自引擎新增的一次读取 [`readCompactionRounds`](../../../../packages/session-query/session-query/src/index.ts)，它从原始日志推导出每一轮：当紧随摘要之后的事件是以第二位来源引用该摘要的检查点替换时，该轮即已提交，而该检查点是后来替换它的轮次的父链接。`session_inspect` 把单独读取的摘要渲染为摘要文本和轮次事实；其他任何事件以及任何上下文窗口都保持完整的原始 JSON。
- **一无所获的多词查询回退到按排序的部分匹配。** [相关性排序决策](../bug-fix/2026-12-25-session-search-relevance-recall.md) 取代了这一遍：每个查询都是一次相关性请求，`match` 只接受 `'all'`。 两遍搜索都在同一个工具超时之内。严格那一遍保持不变；当它在调用方会话之外没有找到任何事件、且查询有多个词时，以 `match: 'any'` 再跑一遍——这是两种搜索请求上的新选项，用 OR 连接各词，并按事件包含的不同词数排序。结果会说明没有任何事件包含全部词。单词查询不跑这一遍，调用方会话已经持有全部匹配时也不跑。
- **标识符的大小写转折在搜索索引的两侧同样折叠。** [`session-query-sqlite`](../../../../packages/session-query/session-query-sqlite/src/query.ts) 中的 `ngramFtsText` 在索引侧和查询侧做同样的切分：ASCII 小写字母或数字紧跟大写字母处，以及缩略词串后接待大写词处。`render` 和 `LoginPage` 都能命中 `renderLoginPage`，整个标识符则作为其各部分的短语命中。折叠后的索引文本变了，因此派生 schema 版本升到 12，已部署的搜索索引会从会话日志重建一次。
- **调用方会话可以被指名，其独占的匹配会被报告。** 当跨会话的内容搜索只在调用方会话里找到匹配时，结果会说明这一点并点名 `session_ids: ["current"]`，而不是报告没有结果。
- **`context_compact` 先列出位置，模型再选跨度。** [`tool-compaction`](../../../../packages/compaction/tool-compaction/README.md) 接受 `outline: true`，它不压缩任何内容，而是按“每段从一条 user 角色消息开始”列出已结束回合的位置，并引用该消息的开头文字；工具结果或 assistant 消息并入它之前的那一段。只有在压缩时才需要 `reason`。显式跨度会回报它实际压缩的位置，并说明位置在压缩后会变化。提示可以使用该工具的上下文通知把两步都写了出来。
- **Agent 预设不再挂载 `ralph`。** 该包保留给 base 与 standalone headless 组合以及自定义预设。[`workflow`](../../../../packages/workflow/tool-workflow/README.md) 的使用说明把 Ralph 循环列为编写 workflow 的一个理由，并说明其形态：每轮以同一个目标启用一个全新的 `agent()`，唯一的交接是上一轮的报告，worker 不再起循环。

## Alternatives considered

- **在 `session_inspect` 上加一个 `compactions` 视图，而不是给 `session_search` 的行加注** — 那会多出第三种需要解释的读取方式，而且在模型能读到摘要之前多一次调用。列出应与找到摘要事件的搜索放在一起，读取应与已经负责渲染单个事件的工具放在一起。
- **所有查询都用 OR 语义** — 每次调用都给排过序的部分匹配，会在严格答案存在的地方也用精度换召回。第二遍只在严格那一遍一无所获时运行，所以确切的答案从不改变。
- **为标识符建前缀或子串索引** — 前缀查询够得到 `renderLoginPage` 里的 `render`，却够不到 `LoginPage`，而任意子串会让短片段的误匹配成倍增加。在两侧折叠大小写转折，用现有索引就覆盖了每个部分和整个标识符。
- **用轮次编号或消息 seq 取代位置** — 一旦注入的通知各自开启回合，轮次编号就有歧义；seq 又是模型在自己的上下文里从来看不到的原始日志坐标。位置保持原样，提纲负责让它们可观察。
- **用一个 skill 承载固定的 Ralph 脚本** — 它能保住那份经过评审的轮次提示词，代价是要在三个预设里维护一个 skill，并在每次请求里多一行目录。这个循环被点名的频率足够低，workflow 指引里的一句话足以说明其形态。
- **把 `session_create`、`session_message` 和 `session_unload` 也砍掉** — 它们创建和续写普通会话，没有别的工具做这件事：`subagent` 启动子代理，却不能续写它们。它们保留。

## Consequences

- standard、code 和 Cordis 预设每次请求少发约 2,600 字符的工具 schema，并少两个提示章节；orchestrator 预设少约 1,800 字符的 schema 和一个章节。`session_search` 和 `context_compact` 变大了，以承载被砍工具原有的能力。
- 派生 schema 版本升高后，已部署的搜索索引会在升级后的第一次搜索时重建一次。该索引是一次性的，从会话日志重建。
- 同时传 `query` 和 `title`，或把 `title` 与单个 session id 一起传的模型，现在得到的是错误，而不是两种读取之一。按名字使用 `session_find` 的模型得到的是未知工具。
- 单独读取的摘要不再显示事件的 `rawOutput`、用量或来源列表。history 视图和带窗口的读取仍返回完整事件，在检查点 seq 上用 `session_inspect` 的 `view: lineage` 会列出一轮覆盖的每个事件。
- 原先 `locate` 的读取，对“已写出但尚未提交”的轮次没有精确的等价物：行和摘要会说明该轮尚未提交，lineage 把该事件显示为尚未被替换。
- 页面可能包含只含若干词中一个词的事件；由相关性排序对其排序，见[相关性排序决策](../bug-fix/2026-12-25-session-search-relevance-recall.md)。
- 全小写的标识符是一个 token：`renderloginpage` 够不到 `renderLoginPage`，session-query 的 README 写明了这一点。
- `ralph` 保留它在引擎上的两个启动字段，以及面向仍然挂载它的组合的测试。

## Testing

- 单元测试，每个新用例在其改动之前都是红的。SQLite provider 能从索引两侧命中驼峰标识符的各个部分，并让全小写的标识符够不到它；默认要求包含全部词，在 `match: 'any'` 下按不同词数给部分匹配排序，两种作用域都如此，并拒绝其他取值。`readSessionCompactionRounds` 读出每一轮及其替换的跨度、检查点和并入的轮次，并在下一个事件不是其检查点时把该轮留为未提交。`session_search` 按过滤器列出单个会话的事件并带上每一轮，在到达上限时停止列出，通过 `current` 指名调用方会话，在两种作用域里回退到部分匹配而对单词查询不回退，在只有调用方会话匹配时指回去，并在任何 provider 调用之前拒绝两种互相矛盾的词组合。`session_inspect` 把单独的摘要渲染为文本和事实，覆盖没有父轮次、有多个父轮次、未提交和空摘要四种情形，并让窗口保持原始形态。`context_compact` 按开头消息列出位置，把过长的开头引用到八十个字符，读取空的 assistant 消息，指名压缩检查点，在没有已结束回合时报告提纲，拒绝指名跨度的提纲，并回报显式跨度实际压缩的位置。
- 在各包自己的测试下，改动的十三个源文件的语句、分支、函数和行覆盖率均为 100%：78 个文件，1,205 个用例。
- 在该工具包的集成套件里通过真实的 SQLite provider，`session_search` 能命中标识符的一个转折部分而命中不了它的全小写形式，通过 `current` 列出调用方会话的轮次，回退到部分匹配，在跨会话搜索里指名调用方独占的匹配，`session_inspect` 把该轮渲染为文本和事实。
- 真实组合，无密钥。`web-agent-presets` 挂载每个预设，并针对出厂组合钉住其完整工具目录：38 个用例。无密钥快照套件刷新了 41 个期望文件，回放通过：13 个文件，121 个用例，其中对负载敏感的 `dsh-badge` 用例在单独运行时通过。十个 Web 场景在只读回放下针对已构建的应用通过，共 52 个用例，其中包括系统提示 golden 去掉了 compaction-history 和 Ralph 章节的那次往返。
