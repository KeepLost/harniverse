# Agent Note: 工作台预览把 Markdown 文件的 YAML front matter 渲染为表格

Status: implemented

[English](2026-12-14-workbench-markdown-front-matter-table.md) | 中文

## Problem

在工作台的文件列表里选中一个 `SKILL.md`，打开的预览以一条分隔线和一个过大的标题开头。CommonMark 没有 front matter 的概念：开头的 `---` 是分隔线，各行 `key: value` 是一个段落，收尾的 `---` 又把该段落变成二级 setext 标题。每个 skill 都带的 `name` 与 `description`——读者打开文件想看的两条信息——成了整篇文档里最难读的部分。所有带 front matter 的 Markdown 文件预览起来都是这样。

## Decision

- **front matter 是正文上方的键值表，与 GitHub 文件视图的显示一致。** [工作区工作台](../feature/2026-08-28-workspace-workbench.md)的预览把以 `---` 行开头、在下一条 `---` 行闭合的文档拆开。该块解析为 YAML 映射时，渲染出的 Markdown 上方每个键占一行：键是行头，值在其旁。GitHub 渲染 `SKILL.md` 与 Jekyll 文档时就是这样——每个键一行 `<th>key</th><td>value</td>`——而它的评论渲染器给出的是分隔线加标题。
- **嵌套的映射与列表沿用 GitHub 的 YAML 形状。** 映射值是一张以各键为表头、下接一行值的表格；列表是一行单元的表格；标量是其文本，null 是空单元。该形状递归适用，所以映射的列表是一行各自为表的映射。
- **其余一律按 Markdown 处理。** 首行不是严格的 `---`、该块从未闭合、顶层是标量或序列，或者解析器拒绝该 YAML（重复键、制表符缩进、无法解析的别名），整份文档原样交给 Markdown 渲染器。只是以分隔线开头的文档预览如故。
- **拆分是 `ui-workspace` 里的纯辅助函数，解析在浏览器中用 `js-yaml` 完成。** `splitFrontMatter` 与预览格式辅助函数放在一起，该包因此有了第一个 YAML 依赖 `js-yaml`。该块按 JSON schema 解析：数字、布尔与 null 是有类型的，日期或版本号保持作者写下的文本（`2021-03-15`、`2.1.0`），GitHub 的表格也是这样显示的。
- **只有文件预览改变。** 聊天 Markdown 与其余每个 `MarkdownText` 使用方保持 CommonMark 语义；以 `---` 开头的助手消息照旧渲染。

## Alternatives considered

- **去掉该块，只渲染正文**——静态站点生成器的做法，也是 VS Code 预览的做法。否决：front matter 承载真实信息（skill 的触发描述、文档的标题与标签），而本次点名的参照 GitHub 一直把它显示出来。
- **把该块渲染成 `yaml` 代码块**——GitLab 的选择。出于同样的理由否决：它保留的是读者不需要的语法，而不是读者需要的那些事实。
- **用 `yaml`（eemeli）而非 `js-yaml`。** 两者都在依赖树里；skill 加载器在宿主侧用 `yaml` 解析 `SKILL.md`。在这个浏览器 bundle 里，`yaml` 让 `lib/client.js` 达到 594 KB，`js-yaml` 是 444 KB，而该包标记为 `startup: critical`；对于这些测试钉住的每一种 front matter 形状，两者结果一致。宿主保留 `yaml`；bundle 采用更小的解析器，其 schema 也不需要再给日期做格式化。
- **手写 front matter 解析器。** 否决：多行的 `>` 与 `|` 描述、嵌套的 `metadata` 映射、`allowed-tools` 列表是真实 `SKILL.md` 文件里的常见形状，子集解析器恰恰会在人们打开的文档上静默失败。
- **在宿主侧解析、把表格经线上传送。** 否决：这会把一个展示层面的选择变成 `workspace.files.*` 的契约变更，并让每个 Markdown 文件多读一次，而客户端手里已经有全文。

## Consequences

- `ui-workspace` 的客户端 bundle 从 342 KB 增至 444 KB 原始大小（gzip 从 72 KB 到 94 KB），`js-yaml` 进入客户端内联的第三方代码。
- front matter 畸形的文件仍按旧样预览为分隔线加标题；预览不会报告该块无效。skill 加载器会忽略这样的文件并给出自己的警告。
- 识别与 skill 加载器一样严格：四个连字符、前导空格，或以 `...` 收尾，都不算 front matter，文档按 Markdown 渲染。
- 字面量块标量（`|`）在表格里保留换行，折叠块标量（`>`）由解析器折叠。
- 数字会失去原来的写法（`2.0` 显示为 `2`）。

## Testing

- `packages/client/ui-workspace/tests/front-matter.client.spec.ts` 钉住拆分规则：映射与正文、CRLF 文档、第一条裸 `---` 行即闭合（字面量块内缩进的 `---` 不闭合），以及每一种拒绝情形——首行不是 `---`、未闭合的块、标量、序列、只有注释的块、重复键、制表符缩进、无法解析的别名。
- `packages/client/ui-workspace/tests/workbench-preview.client.spec.tsx` 经 `WorkbenchPreview` 渲染一个 `SKILL.md` 并读取表格：行头、折叠的描述、嵌套映射的表头加一行值、列表的一行、数字、布尔、null、空映射与空列表、映射的列表、列表的列表，以及表格之后正文的标题，且没有分隔线也没有二级标题。第二个用例表明六种非 front matter 的开头渲染为普通 Markdown，没有表格。
- `apps/web/tests/workspace-workbench.e2e.ts` 在真实浏览器中、Grant 认证与回放之下打开一个 `SKILL.md`，断言表格各行、它们位于正文上方的顺序，以及没有分隔线与二级标题。
