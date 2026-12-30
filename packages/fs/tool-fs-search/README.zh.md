# @deepseek-ai/dsh-tool-fs-search

[English](README.md) | 中文

**面向模型的文件系统发现工具**（`glob`、`grep`）由 **打包的 ripgrep 二进制**（`@vscode/ripgrep`）支持，而不是由 `ctx.fs` 提供方方法或系统 `rg` 安装支持。注册是无条件的：二进制随 NPM 依赖一起交付，因此没有加载期可用性探针。每次调用都通过 `ctx.subprocess` seam 以固定 argv 向量 spawn 该二进制（前缀 `--no-config`，使宿主的 `RIPGREP_CONFIG_PATH` 无法向不受约束的 spawn 注入 `--pre` 预处理器；模型控制的值是普通 argv 元素——不存在 shell 层，因此不涉及 shell 引号处理），在原始 `rg` stdout 到达时将其流式解析为记录，并返回相对于工作目录的规范值。两个工具默认都搜索隐藏文件并应用项目的忽略规则（`.gitignore`、`.ignore` 等）。本包注入 `tools`、`systemPrompt` 和 `subprocess`，有意**不**注入 `fs`；格式化结果 spill 为可选功能，因此机会性读取 `ctx.spillStore`，调用方式为 `ctx.get()`。

```ts ignore-check
// A deployment chooses how over-cap glob pages are selected.
await ctx.plugin(LocalSubprocessRuntime)                     // @deepseek-ai/dsh-subprocess-local
await ctx.plugin(ToolFsSearch, { sampleOverCapGlobResults: false })
// Optional: a spill backend makes capped results fully recoverable.
await ctx.plugin(LocalSpillStore)                           // @deepseek-ai/dsh-spill-local
```

采用 spawn 支持的原因：本地工作区发现天然是由进程支持的 `rg` 工作流；如果把搜索放到 `ctx.fs` 上，就会迫使每个文件系统后端扩展搜索 API。subprocess seam 负责 spawn 执行、进程树终止、环境清理和 stderr 捕获；本包负责 schema、参数校验、argv 构造、stdout 管道及其字节上限、记录解析、保留、格式化结果 spill 和超时声明。工具绝不暴露后台任务——只有在 `rg` 退出、被搜索预算或协作式超时停止、被中止或失败后，调用才会返回。

## 部署要求：无需宿主 rg，但工作目录与文件系统需共置

二进制随包交付，覆盖所有受支持平台（macOS/Linux/Windows，x64/arm64），因此无需宿主 `rg` 安装，工具在每个部署上都注册。返回路径会相对于解析后的工作目录显示（调用方 agent（智能体）有会话 cwd 时使用该 cwd，否则使用 `process.cwd()`；当挂载的 subprocess 提供方声明 `locality: 'remote'` 时，缺少会话 cwd 的调用会以 `SEARCH_FAILED` 失败，因为宿主的进程目录在那个世界里不存在）；只有该工作目录与文件系统根目录是同一工作区时，才能用 `read` 继续读取。这项共置要求不附带运行时跨服务校验；远程或虚拟文件系统搜索需等待共享工作区约定或特定提供方的搜索后端。

## 配置

`sampleOverCapGlobResults` 是必填项且没有回退值；部署必须显式选择超过上限时的排序约定。其余配置键是可选的搜索上限，默认值如下。

| 配置键 | 默认值 | 含义 |
|---|---|---|
| `sampleOverCapGlobResults` | 无（必填） | `true` 会在顶层条目之间对超过上限的 `glob` 页面采样；`false` 保留列表的前部。格式化 spill 成功时，两种模式都会在该产物中保留完整列表。 |
| `globMaxResults` | `100` | 一次 `glob` 调用内联展示的最大路径数（与 Claude Code 的 `GlobTool` 上限相同）。未超过上限的结果保持完整，顺序为 ripgrep 的列出顺序。 |
| `grepMaxMatches` | `250` | 一次 `grep` 调用内联保留的最大平铺匹配数（与 Claude Code 的 `GrepTool` `head_limit` 相同）；后续匹配写入格式化 spill 产物。 |
| `grepMaxLineBytes` | `2000` | 每条匹配行预览在生产端的字节上限。ripgrep 会在 stdout 捕获前限制超长行并标记省略的尾部；Native 渲染保留 UTF-8 边界，并将其内联截断标记为 `(line truncated)`。 |
| `rawOutputMaxBytes` | `20000000` | 一次搜索的每个 ripgrep 进程可产生的原始 `rg` stdout 上限（与 Claude Code 的 ripgrep 原始 buffer 相同）。排空过程在数据到达时计字节，一旦超过上限就立即停止进程；搜索随后以 `SEARCH_RAW_OUTPUT_OVERFLOW` 失败。 |
| `timeoutMs` | `30000` | 附加到两个工具定义上的协作式工具调用预算，由 `@deepseek-ai/dsh-tool-call-timeout-policy` 通过 `exec.signal` 强制执行。搜索自身的预算——`timeoutMs` 减去终止宽限和结果收尾余量，留给搜索的部分不低于 `timeoutMs` 的一半——用尽时仍在运行的搜索会被停止并报告为不完整结果，而不是超时后一无所获。 |
| `graceMs` | `3000` | subprocess seam 在一次终止之后、强杀进程树之前授予的终止升级宽限期，须为正值；该宽限期不得大于 [`MAX_TIMER_DELAY_MS`](../../util/timeout/README.md)。 |
| `stderrMaxBytes` | `65536` | `rg` stderr 的诊断尾部预算，经 subprocess seam 的 collect 形态捕获；lossy 读取只保留尾部（标记 `[stderr truncated]`）。 |
| `diagnostics` | `false` | 每次搜索通过 `ctx.logger.info` 记录一行不含内容的诊断：各阶段耗时、原始字节数与记录数，以及结果状态。绝不包含路径、pattern、匹配文本或命令行。 |

## 工具

| 工具 | 参数 | 行为 |
|---|---|---|
| `glob` | `pattern`、`path?`、`sort?`、`respectIgnore?` | 运行 `rg --files --hidden`，附 pattern 的 `--glob`，并排除 VCS 元数据（`.git`、`.svn`、`.hg`、`.bzr`、`.jj`、`.sl`）。`path` 是可选的**目录**搜索根；省略时使用解析后的工作目录。每行返回一个**文件**路径；`rg --files` 从不输出目录条目。pattern 保留 ripgrep 语义：不含 `/` 时匹配任意深度的基名，因此 `*` 匹配整棵树。`sort` 取 `modified-asc` 或 `modified-desc`（ripgrep 的单线程时间戳排序），省略时以最快方式列出、顺序不作保证；超过上限时的呈现方式遵循 `sampleOverCapGlobResults`。 |
| `grep` | `pattern`、`path?`、`include?`、`respectIgnore?` | 使用以 NUL 分隔路径和行号字段的逐行 ripgrep 输出（不会产生冒号或换行歧义），带 `--hidden`，并通过 `--max-columns` / `--max-columns-preview` 在生产端限制匹配行。`pattern` 是 ripgrep 正则表达式；`path` 是可选的**文件或目录**目标（显式点名的文件无论忽略规则如何都会搜索）；`include` 是一个正向 glob 过滤器，前置拒绝逗号分隔列表或否定值（`!…`），但允许 `*.{ts,tsx}` 等花括号交替；恰好为空的值视为省略。返回按文件分组、形如 `Line N: <preview>` 的匹配。 |

### 忽略规则与候选枚举

`respectIgnore` 默认为 `true`：两个工具都传入 `--no-require-git`，因此 `.gitignore` 在 git 仓库内外都生效，与 `.ignore`、`.rgignore` 一并应用。正向 `--glob` 是覆盖这些规则的白名单，因此应用规则的搜索不能依赖 pattern 自身的 `--glob`：`glob` 会并发运行第二个 `rg --files`，列出规则放行的全部文件；`grep` 带 `include` 过滤器时也这样做。只有在该列表中出现的路径（或匹配所在文件）才会保留，因此结果恰好是"匹配 pattern 且未被忽略"。两个过程共享搜索预算与原始字节上限。`respectIgnore: false` 时单次 `--no-ignore` 搜索即是精确结果，不再运行第二个过程；无论哪种情况，VCS 元数据目录始终排除。

常规预算不进入面向模型的 schema（没有 `head_limit`/`offset`/`case_insensitive`/输出模式）：模型需要周边上下文时，用 `read` 读取匹配文件。对于截断行，以报告的行号作为 `offset`，再沿同一行的 `line_byte_offset` 游标继续读取；需要后续结果时，遵循返回的 spill locator 检索提示。

## 两类预算、两类产物

原始 `rg` stdout 与 stderr 是内部传输细节。每个 ripgrep 进程获得一条由工具自行排空的 stdout 管道和 `stderrMaxBytes` 的 collect 诊断尾部——两条流都不产生 spill 文件（工具从不读取原始 spill 路径）。排空过程跨块边界解码 UTF-8，在文本到达时交给记录解析器，至少每 256 KiB 向事件循环让出一次，并按 `rawOutputMaxBytes` 统计原始字节；超过上限的输出会立即停止进程树，搜索以 `SEARCH_RAW_OUTPUT_OVERFLOW` 失败。格式错误的记录以同样方式停止进程，并以 `SEARCH_FAILED` 失败。grep 还会把 `grepMaxLineBytes` 作为 `--max-columns` 传给 ripgrep，并启用 `--max-columns-preview`；由于 ripgrep 在 JSON 模式下忽略列数上限，本工具不使用 JSON 模式。每条 grep 记录因此在捕获前就受到预览上限、固定省略标记、由操作系统限制的路径及数字框架的约束。lossy stderr 读取只把诊断摘录标记为 `[stderr truncated]`。成功的 `glob` 在 `{ root, paths }` 中保留所显示的搜索根及所有已取得路径；启用采样时，借助 `root`，Native 渲染器能以显式的相对或绝对搜索路径为根，按该根下的条目分组，而不是按其工作目录前缀分组。`grep` 在 `{ matches }` 中保留所有已取得的 `{ path, lineNumber, line }`；对于超长行，`line` 是生产端限制后的预览与省略标记，而不是完整行。内联条目保留和最终保持 UTF-8 安全的预览处理应用于 Native 渲染器，且只针对保留页面。直接接口调用的逻辑结果超过内联上限时，后置策略会尽力通过 `ctx.spillStore.saveText()` 保存完整格式化结果（只在保存可以进行时才格式化），并只把呈现替换为配置指定的页面与 locator。嵌套 Code 分派会跳过 spill，因为其完整规范值不会进入模型上下文。spill 缺失/失败时保留内联页面，并报告完整结果无法保存，绝不会成为 `isError`。

## 不完整结果

搜索预算在 ripgrep 完成之前用尽时，每个进程树都会被终止，此前产生的记录作为下界报告。直接接口调用返回一个带 `incomplete: { reason: 'timeout' }` 的成功值——`glob` 为 `{ root, paths, incomplete }`，`grep` 为 `{ matches, incomplete }`——其文本以 `Search incomplete` 开头，说明在已搜索部分找到了什么，并声明路径缺席不构成不存在的证明；超过上限的不完整结果把已观察到的行保存为产物。该值不携带搜索卡片，因此 UI 以通用结果形式展示这段文本。嵌套 Code 分派则以 `SEARCH_INCOMPLETE` 失败：读取 `matches` 或 `paths` 的程序绝不能把部分列表误当作完整结果。调用方取消永远不是不完整结果——它保持为 `SEARCH_ABORTED`——而在预算触发时已正常退出的进程报告完整结果。

## 错误

搜索失败会携带由本包定义的 `SearchError`（`HarnessError` 子类），并以 `{ name, code }` 的形式呈现在 `isError` 结果上：`SEARCH_INVALID_PATTERN`（ripgrep 拒绝正则/glob）、`SEARCH_FAILED`（`rg` 启动失败、目标不可访问、信号终止、输出格式错误、stdout 管道失败）、`SEARCH_RAW_OUTPUT_OVERFLOW`（原始输出超过 `rawOutputMaxBytes`）、`SEARCH_ABORTED`（协作式工具超时或调用方取消）和 `SEARCH_INCOMPLETE`（嵌套 Code 搜索被其预算停止）。ripgrep 的退出语义由工具负责处理：退出 0 表示成功且有结果，退出 1 表示成功的空搜索（`No files found` / `No matches found`），只有其他退出值表示失败。模型参数错误（空白 pattern、列表值 `include`）仍是普通工具参数错误。

## 模型体验

### 系统提示词

#### 模型看到的内容

该插件注册作用域内的每个请求都包含下方独立注册的 glob 与 grep 指导。agent 作用域的工具限制可以隐藏任一 schema，而不移除其提示词段。

##### 启用 `sampleOverCapGlobResults: true` 时的 Glob 指导

```markdown
Use the glob tool — not shell find — to discover files by path pattern. A pattern with no "/" matches basenames at any depth, so "*" matches every file in the tree rather than its top level. Results are files only, never directories, and include hidden files; files and directories the project ignores (.gitignore, .ignore) are skipped unless respectIgnore is false (VCS metadata directories are always excluded). The order is unspecified unless sort is set: a result that fits comes back whole, while a larger one is sampled across top-level entries, so it spans the tree instead of one subtree. A result headed "Search incomplete" was cut by the time budget and lists only what it found: it never proves that a file is absent.
```

##### 启用 `sampleOverCapGlobResults: false` 时的 Glob 指导

```markdown
Use the glob tool — not shell find — to discover files by path pattern. A pattern with no "/" matches basenames at any depth, so "*" matches every file in the tree rather than its top level. Results are files only, never directories, and include hidden files; files and directories the project ignores (.gitignore, .ignore) are skipped unless respectIgnore is false (VCS metadata directories are always excluded). The order is unspecified unless sort is set: a result that fits comes back whole, while a larger one keeps the head of the listing. A result headed "Search incomplete" was cut by the time budget and lists only what it found: it never proves that a file is absent.
```

##### Grep 指导

```markdown
Use the grep tool — not shell grep or rg — to search file contents. Use read on a matched file when you need surrounding context. If a matching line is truncated, read that path with its line number as offset; continue the same line with line_byte_offset when needed. Hidden files are searched; files the project ignores (.gitignore, .ignore) are skipped unless respectIgnore is false. A result headed "Search incomplete" was cut by the time budget and lists only what it found: it never proves that a match is absent.
```

#### Token 影响

工具注册期间每个请求有固定的指导成本；必填的采样选择决定采用哪一个 glob 变体。

#### KV Cache 影响

插件作用域、采样选择与指导文本不变时前缀稳定。激活、dispose（资源释放）或改变选择可能使该提示词段的复用失效。

### 工具 schema

#### 模型看到的内容

glob 描述声明了配置的超过上限排序方式；两个 schema 都暴露 `respectIgnore`，glob 还暴露 `sort`（`none`、`modified-asc`、`modified-desc`）并说明时间戳排序的代价。生成的 [`glob` 和 `grep` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-fs-search) 使用 `sampleOverCapGlobResults: true`；工具无条件注册。

#### Token 影响

工具可见时每个请求有固定的 schema 成本。

#### KV Cache 影响

工具可见性与定义不变时前缀稳定。注册生命周期或作用域限制可能从第一个改变的 schema token 起使复用失效。

### 结果与 spill 提示

#### 模型看到的内容

`glob` 每行返回一个路径；`grep` 在每个路径下分组展示 `Line <line>: <preview>` 匹配。超长匹配行携带有界预览/省略标记，仍可通过 `read` 从报告的行号恢复。空搜索返回 `No files found` 或 `No matches found`。达到上限的结果以省略计数结尾，并附 spill locator 与后端检索提示，或说明完整结果无法保存。启用 `sampleOverCapGlobResults: true` 时，超过上限的 `glob` 页面按实际搜索根正下方的条目轮转取路径，页脚说明采样依据及其覆盖的顶层条目数；无法覆盖全部条目时，页脚提示模型收窄 `path`。`false` 时页面是列表的前部，并保留普通的上限结果页脚。未超过上限的结果原样呈现；扁平采样的结果也保留普通页脚，因为其采样等于列表前部。glob spill 产物持有按列出顺序排列的完整列表；grep spill 保留所有匹配，但超长行只保留生产端有界预览。不完整结果以 `Search incomplete` 开头，说明在已搜索部分找到的下界，并以收窄建议结尾。

#### Token 影响

内联路径与匹配受 `globMaxResults`、`grepMaxMatches` 与 `grepMaxLineBytes` 约束；调用及其保留结果在压缩（compaction）前留在历史中。

#### KV Cache 影响

仅追加；新可见内容跟在可复用请求前缀之后，不会使既有 KV Cache 条目失效。

### 工具错误

#### 模型看到的内容

失败被规范化为 `Error: <message>`，并携带结构化 `SEARCH_INVALID_PATTERN`、`SEARCH_FAILED`、`SEARCH_RAW_OUTPUT_OVERFLOW`、`SEARCH_ABORTED` 或 `SEARCH_INCOMPLETE` 元数据供调用方使用。

#### Token 影响

只有失败的调用会增加这些保留 token。

#### KV Cache 影响

仅追加；新可见内容跟在可复用请求前缀之后，不会使既有 KV Cache 条目失效。

## 已知限制与暂缓事项

- **搜索与文件访问没有共享工作区证明**——只有当工作目录与文件系统根目录指向同一工作区时，返回路径才可继续读取；本包不执行运行时跨服务校验。
- **打包二进制固定在依赖版本上**——`@vscode/ripgrep` 覆盖其随附的平台（macOS/Linux/Windows，x64/arm64）；不支持的平台或损坏的安装会以 `SEARCH_FAILED` 使调用失败。远程或虚拟文件系统需要共置的工作区或另一个搜索消费方。
- **schema 只暴露一个有界页面**——偏移分页、大小写开关、路径排序、替代输出模式与提供方支撑的发现仍不在本包范围内；达到上限的完整输出需要 spill 后端。
- **应用忽略规则的搜索运行两个 ripgrep 进程，而匹配所有名称的 pattern 仍会遍历被忽略的目录**——pattern 的 `--glob` 在 ripgrep 中是白名单，因此 `glob("*")` 的 pattern 过程会枚举被忽略的树，依靠候选过程把它们剔除；候选列表本身也受 `rawOutputMaxBytes` 约束，因此未被忽略的文件数超过该上限的树会让每次 `glob` 调用失败。在宿主侧对候选列表应用 pattern 匹配器可以消除这两项成本，该项工作延后到选定具备 ripgrep glob 语义的匹配器时再进行。
- **没有实时进度**——长时间搜索运行期间不显示记录数；不含内容的诊断行只在搜索结束时写入一次。
- **大结果在一个同步块中收尾**——工具注册表在事件循环的一轮内对规范值做快照、校验和冻结（在参考机器上，10 万条 grep 匹配约需 0.6 秒）；其他会话需等待该块结束。
- **启用采样时仅按搜索根正下方的第一段路径分组**——超过上限的 `glob` 页面在这些顶层条目之间平衡，因此集中在更深处的结果（一棵均匀树里某个繁忙目录）在该层级之下仍会呈现不均；递归平衡被延期。
