# Agent Note: plugin citations from the composer @ menu

Status: implemented

[English](2026-12-01-plugin-citations.md) | 中文

## Problem

官方 `@` 菜单列出已安装的 bundle，并允许消息把其中一个作为来源引用，于是模型在处理关于某个插件的请求之前就能知道它挂载了哪些行。这半边依附于 plugin-manager——本树的既定拒绝——而我们的树发行的是另一份清单：插件设置页背后的只读 Loader 投影，没有 bundle 概念、版本、标题或包目录。我们的 `ui-reference` 来源只提供文件与会话。

## Decision

`plugin-reference`（`ctx.pluginReferenceResolver`）是不带管理器的最小半边：

- **语法。** 引用形如 `@[label](dsh-plugin:<package>)`，以裸 npm 包名为载荷；载荷不是包名的提及只是普通文本，仅有 scheme 本身从不构成引用。
- **花名册。** `candidates` 列出 Loader 挂载的每个包名形态的模块名，各一次，按标签排序，第二行是条目 id；`candidateLimit`（20）限定一次查询。该投影与 `host-plugin-inventory` 展示的是同一份。
- **展开。** 前置的 `agent/pre-step` 监听器在下游决定之后运行：拒绝原样透传；带引用的用户消息在其前面获得一条只读上下文消息——被引用包的 Loader 行（`entryId`、`enabled`、`fiberPhase`；每包最多 12 行）的标签安全 JSON，或 `not loaded in this composition`——其文本保留可读的 `@label` 片段。`maxReferences`（8）限定引用数；其余在上下文中计数。持久化的 `plugin-reference` 来源记录引用，因此模型可见的上下文可从日志重建。
- **菜单。** `ui-reference` 在文件与会话之后增加第三个领域：插件选择把规范提及作为原子引用插入；带引号的路径查询不进入该流程，各领域独立降级。

## Alternatives considered

- **吸收 plugin-manager 的半边。** 运行时安装、启用与配置和稳定的预设组合相矛盾；既定拒绝维持不变。
- **像上游那样列出 bundle。** 本树的清单认识的是 Loader 行而非 bundle；为了列出它而专门造一层 bundle 不值得。
- **像上游那样把上下文追加在用户消息之后并原样保留提及文本。** 我们的 `session-reference` 把提及改写成可读片段并前置上下文；在树内保持一种约定胜过对上游的忠实。
- **加入包目录与 README 路径。** Loader 不向插件暴露包解析；上下文止于包名及其行。

## Consequences

用户可以按名字引用任何已加载的插件；模型看到它挂载了哪些行以及它们是否启用、是否活跃，不含配置值与包文件。条目 id 带 include 路径（`include:<行 id>`），与插件页展示的一致。客户端 `ui-reference` 包现在为候选类型与 Remote 依赖 `plugin-reference`。

## Testing

先对语法、花名册、截断、pre-step 展开（准入、拒绝、非用户消息、非文本块、引用上限）与菜单领域写出 RED，再转 GREEN：`plugin-reference` 2 个文件 / 13 个测试，跑在真实 Loader 组合上（resolver 行、哑插件行、一个组、agent 注册表），外加一个覆盖生成的 Typert 产物的 built-exports e2e；`ui-reference` 12 个；两个包改动源文件逐文件 100% 覆盖并以 100% 阈值约束；全仓 typecheck、build、改动文件 lint、knip，以及每一项文档与静态门禁逐个运行，包括 cordis 目录、client 目录，以及新子系统页的 type-equiv 清单。
