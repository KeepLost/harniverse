# Agent Note：编码守则采纳官方核心守则的四条规则

Status: implemented

[English](2026-12-08-coding-guidelines.md) | 中文

## Problem

本仓库的代码规则分在三处、各有三个范围：根与包的 `AGENTS.md` 里的常设规则，[防御性模式](../../../../docs/defensive-patterns.md)里本项目实际发布过的缺陷类别，以及代码评审 skill 里的评审时检查。一条不论代码做什么都成立的规则——派生值如何保存、条件表达式如何可读、基础设施可以携带什么、布局何时归 CSS——没有归宿。官方的 `core-guidelines` 以固定编号收录这类规则；wave-10 调查记录了本树没有对应物，owner 于 2026-12-08 采纳其 G.4、G.5、G.6 与 F.1 作为候选。

## Decision

**[`docs/coding-guidelines.md`](../../../../docs/coding-guidelines.md) 是跨功能适用规则的唯一归宿。** 它沿用官方文档的体例——固定编号、理由、可编译的反例与正例——并保留官方编号，使同一个引用在两个仓库里指同一条规则；只列出采纳的四条。

- **G.4** 只存状态，派生值用函数计算；存储副本需要有测量过的成本，以及一个在其来源提交时点更新它的所有者。
- **G.5** 不嵌套条件表达式，并让其操作数停留在字面量层级。
- **G.6** 不把特定消费方的需要放进基础设施。该规则在能力 seam 上的具体形式——为所有当前消费方设计 Service Definition——仍留在 [`packages/AGENTS.md`](../../../../packages/AGENTS.md)，页面指向那里。
- **F.1** 先用 CSS 完成布局与动画，再用 JavaScript 测量，且只在值变化时写入测得的样式。[`ConversationRoot.tsx`](../../../../packages/client/ui-conversation/src/client/skeleton/ConversationRoot.tsx) 是页面点名的本地案例。

**由评审执行，没有脚本检查。** 页面在引言里如此说明。代码评审 skill 把该页面列入其事实来源，[贡献指南](../../../../CONTRIBUTING.md)在列举动手前该读什么时点名了它。根 [`AGENTS.md`](../../../../AGENTS.md) 带有指向该页面的常设规则：跨功能适用的规则遵循它，由评审判断每条是否适用。

## Alternatives considered

**把规则加进 `docs/defensive-patterns.md`。** 否决：该页是本项目实际发布过的缺陷类别，且已有 619 词，预算 640。

**把规则本身写进根 `AGENTS.md`。** 否决：文档标准把示例与理由放在被链接的归宿里，每条常设规则只占一到三行。根文件带有指针，经 owner 批准所示草稿。

**用 lint 规则强制 G.5。** 暂不：`no-nested-ternary` 在 `packages/`、`apps/`、`scripts/` 与 `examples/` 报出 524 处既有代码；强制它本身就是一次迁移。

**重新给规则编号。** 否决：官方编号让引用在两个仓库里都有效，并使下一次吸收成为两张清单的对比。

## Consequences

- 新的跨功能规则进入该页面；关于某个功能的规则留在其所有者那里。
- 页面的代码块经 `doc-typecheck` 编译，中英两页是一对有记录的配对。
- 根 `AGENTS.md` 以一条常设规则指向该页面，因此每个会话都加载根文件的 agent 无需先读贡献指南就会遇见该页面。

## Testing

`doc-typecheck` 编译了页面的十个代码块；`verify-md-links`、`verify-md-wrap` 与 `verify-translation-pairing` 在页面、贡献指南、skill 与根 `AGENTS.md` 上通过。每条规则的官方文本在冻结的 pin `da0d984253` 处只读了被移植的文件——`docs/core-guidelines/general.md` 与 `frontend.md`——别无其他。

## Related

- [文档标准](../../../../docs/AGENTS.md)——决定页面归属的层级分类。
- [防御性模式](../../../../docs/defensive-patterns.md)——与它相邻的缺陷类别规则。
