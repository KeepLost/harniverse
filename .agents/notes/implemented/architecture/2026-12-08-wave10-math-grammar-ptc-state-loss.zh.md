# Agent Note: Wave-10 第三批（自有 Markdown 数学语法、PTC 状态丢失提醒）

Status: implemented

[English](2026-12-08-wave10-math-grammar-ptc-state-loss.md) | 中文

## 问题

Owner 在 2026-12-08 选了 wave-10 菜单里两条按设计移植的行——第 18 行（自有数学语法）与第 5a 行（PTC 状态丢失提醒）。每一项上游提交都只在冻结的 pin `da0d984253`（dsh 0.2.3-alpha.4）上为被移植的文件打开。

1. **定稿 Markdown 语法经由两个依赖和一层兼容层读取 TeX**——`micromark-extension-math`、`mdast-util-math` 以及 349 行的 `mathCompatibility.ts`——其规则与模型书写公式的方式不符：显示公式在遇到第一个结束定界符时即告结束，无论它位于何处；`$5 and $10` 这样的金额与 shell 变量可能开启一个公式；KaTeX 无法解析的公式会渲染成错误（官方 `f254f57694` 至 `d34d590d4f`，笔记 `self-owned-math-grammar`）。
2. **模型从未被告知它保留的 `run_code` 环境已经没了。** worker 退出或被强制终止之后、沙箱变化之后、fork 或冷恢复之后，下一个程序只会遇到引用错误，此前没有任何提示说明变量需要重建；上一条结果里的 `; retained variables were cleared` 后缀是唯一的信号（官方 `aa8992196b` 至 `9d6a6ff4ca`，指南 `ptc-state-loss`）。

## 决策

- **数学语法**（`client/ui-primitives`）：`math.ts` 是官方文件的原样拷贝——一个 micromark 扩展及其 mdast 编译器。显示公式（`$$…$$`、`\[…\]`）起于行首，在取走任何行之前先在源文本中向前读取它的第一个结束定界符，并像围栏代码块一样容纳换行与空行；段落内的 `$…$`、`$$…$$` 与 `\(…\)` 是行内公式；紧邻字母、数字、反引号或反斜杠的 `$` 保持为文本，因此金额与 shell 变量仍是普通文字；没有结束定界符的起始定界符，以及 KaTeX 无法解析的公式，保持为文本。`parse.ts` 把源文本传给 `math(text)`，并从同一文件取得 `mathFromMarkdown`；`render.tsx` 从它取得 `math` 与 `inlineMath` 两种节点类型。`mathCompatibility.ts`、`mdast-util-math` 与 `micromark-extension-math` 被删除；lockfile 少了四个包，Web 的 vendor 列表与第三方声明随之更新。
- **报告丢失**（`ptc-runtime`、`ptc-runtime-node`）：`PtcRuntime.reportStateLoss(owner)` 发出 `ptc-runtime/state-lost`，携带提供方实例与确切的 owner。Node 运行时在一个已就绪的保留 worker 关闭、不再接受执行时报告一次——进程退出、未被确认的停止之后的强制终止、策略失效、释放。沙箱模式或工作区根目录变化现在会退役原 worker 并启动全新环境，而这棵树原先会拒绝该次运行；来自另一个 Session 的复用在释放前仍被拒绝。
- **提醒**（`core/tools`）：注册表在 Agent 自身上按提供方实例各保留一条保留程序记录。Agent 运行过的提供方报告丢失时，该 Agent 的下一步被标记为待提醒。注册表在构造时注册自己的 `agent/pre-step` 监听器：当步骤进入、Agent 当前能调用 `run_code` 且运行时保留状态时，提议一条 `<system-reminder>` 用户消息（来源类型 `ptc-mode`）；被拒绝的步骤让它保持待定，`session/event` 监听器在最新提议的消息写入 Session 历史后清除它。进程启动时 Session 已有事件的 Agent——恢复或 fork 的 Session——在第一个提供该程序的步骤收到提醒，因为它的新状态所有者从空开始；fork 会多读一句话。

## 考虑过的替代方案

**在官方语法旁边保留兼容层。** 否决：官方文件拥有整套语法，这一层只是为了修补依赖的规则而存在；同一个事件上叠两套语法，会在公式起始处产生分歧。

**照旧通过工具结果传递提醒。** 否决：后缀在丢失之后的下一步才到达模型，对恢复或 fork 的 Session 的第一个程序此前毫无提示；官方提醒是写入 Session 的模型可见输入，在需要它的那一步出现。

**在 `workspace-root/change` 到达且没有调用在进行时释放保留环境**（官方 `2d4fe593c3`）。未移植：这棵树里没有任何包写出该事件。下一次运行时的退役覆盖了策略变化的情形，提醒跟随它所报告的丢失。

**在首次构建 `run_code` 传输时注册提醒监听器。** 被它自己的测试否决：传输由呈现视图惰性构建，因此尚未调用过 `run_code` 的恢复 Agent 永远不会收到提醒。

**只在 Agent 作用域上监听提醒被写入**，与官方注册表一致。被这棵树的分发机制否决：session store 通过 session 的 carrier 分发 `session/event`，它只接纳未打标签的监听器以及 Session 创建时所在的作用域；Agent 的 Session 由 agent 循环在 Agent 作用域之外创建。监听器以 `global: true` 注册在 Agent 作用域上，因此随 Agent 离开，仍能看到该事件。

## 后果

- 提醒是模型可见且被记录的。其文本固定为：`This session has a fresh persistent PTC environment for `run_code`. Recreate variables and object handles before using them. Check files and completed external actions before repeating work.`，fork 时追加 ` The parent session has its own environment.`。
- 每个恢复或 fork 的 Session 在每次进程启动时，于第一个提供 `run_code` 的步骤收到一次提醒，无论模型此前是否用过保留状态，与官方一致。
- 显示公式在 TeX 源中保留自身的首尾空白；KaTeX 无法解析的公式保持为文本而不是错误分支，错误分支仍服务于 `math` 围栏。
- 两个 Markdown DOM fixture 因这两处变化而重录。

## 测试

`client/ui-primitives`：移植了官方语法 spec（164 个用例）与官方渲染测试；包内套件共 936 个测试。`ptc-runtime-node`：协作式停止的用例断言没有丢失，强制停止的用例断言以 owner 报告一次丢失，空闲进程失败与清理失败以 owner 报告一次，模式或根目录变化会退役 worker 并从空开始；`ptc-runtime`：服务接缝断言事件经服务代理携带提供方与 owner。`core/tools`：丢失只为拥有它的提供方与 Agent 投递一次，并经受住另一个提供方的丢失、另一个 owner 的丢失、无关事件、被拒绝的步骤以及更早的提议；恢复与 fork 的 Agent 在第一个提供程序的步骤收到提醒；Agent 看不到 `run_code` 或运行时不保留状态时，提醒等待。经由真实 agent 循环（`core/agent-loop`：脚本化的模型、`code` 模式的注册表、保留状态的运行时，以及恢复场景所需的已持久化 Session），丢失在下一步被告知并以自己的来源类型记录一次，新 Session 不会收到提醒，恢复的 Agent 在第一步收到提醒。官方的解析工作量上限从每组 3 秒放宽到 10 秒：覆盖率插桩在这里把最重的一组推到 3.5 秒，较慢的 macOS runner 上到 2.9 秒，而按起始定界符重扫全文的解析器需要数分钟。`typecheck`、改动文件上的类型感知 lint，以及改动源文件逐文件 100 % 的覆盖率。穷尽性的 lane 由 CI 负责。

## 相关

[wave-10 第二批](../bug-fix/2026-12-07-wave10-dispatch-runtime-ci-batch.md)移植了 PTC 异步失败的子进程侧兜底；[增量渲染器笔记](2026-08-06-web-markdown-incremental-ast-renderer.md)拥有两套 Markdown 语法；[assistant Markdown 笔记](../feature/2026-07-23-web-assistant-markdown.md)拥有定稿数学渲染。
