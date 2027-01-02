# dsh-agent-tool-presentation

[English](README.md) | 中文

[agent preset](../../preset/agent-presets/README.md) 用来声明「模型看到的工具是哪一种形态」的那一行：`native`（全部 schema）、`code`（只有 `run_code` 加一份生成的 TypeScript SDK）或 `both`。

## 为什么是一行插件，而不是把注册表搬下来

开发方案列出已启用的方法名，包含已挂载的配额、终端控制和 Cordis。方案预先声明 `tools.skills.load`，模型可以直接加载匹配的 skill，无需先查阅函数。按需调用要求本会话的成功请求已携带完整声明。

工具注册表搬不进 preset。它的消费者全在宿主平面——[`dsh-agent-loop`](../agent-loop/README.md) 读它的调度器，[`dsh-apiproxy`](../../host/apiproxy/README.md) 读它的 presenter 来渲染工具卡，每个工具插件都往里注册——而一个服务只有在**所有**消费者一起下沉时才能下沉。

preset 能拥有的是这份注册表的**呈现方式**。`ctx.tools.presentAs()` 只为正在挂载的那个 agent 声明，于是一个 PTC 会话可以和多个 native 会话同进程并存，各自看到各自的清单。[`dsh-tools`](../tools/README.md) 那一行上的 `mode` 仍然是默认值，供未作声明的 agent 使用。

## 它做什么

`native` 立即生效。PTC 则等待 `ctx.ptcRuntime`——这是一个宿主平面服务（[`dsh-ptc-runtime-node`](../../ptc-runtime/ptc-runtime-node/README.md)）：若某个 preset 在未组装运行时的部署上选择 PTC，本行就停在 pending，`dsh-agent-presets` 会指名此 id 拒绝挂载。另一种做法——先乐观应用——会把失败推迟到该会话的第一次请求，那时操作者对 preset 和组装都已无从下手。

`mode` 是必填而非有默认值：不带这一行的 preset 本来就会拿到部署默认值，省略它等于这一行白组装了。

一个 agent 只声明一次呈现方式。同一份组装里的第二次声明会被拒绝而不是合并：对「模型看到哪种形态」给出两个答案是矛盾，不是覆盖。

`future` 是会话自有形态。开发方案将 `context_compact` 设为仅直调，其他启用的成员经 `run_code` 调用。该行立即声明出厂工具方案模板 `development`（默认），把每个 Agent 的选择投影为 `tools` SDK（`tools:sdk` 系统段落与 `tools:sdk-navigation` 运行时上下文），并在组合了 Agent 预设名册时把方案作为创建选项 `toolPlan` 提供。模板是本包的 `./plans` 数据入口（`PLAN_TEMPLATES`），不是插件入口上的值，因为 Headless 组合通过 `--tool-plan` 提供同一份模板而不挂载本行。本行还注册 `toolPlan` 投影——会话 `tools/plan` 记录中的模板与已提交修订号——因此会话标题对冷会话与活会话读到的方案同样真实。它不等待 `ptcRuntime`：该行之下的作用域从第一刻起就在方案上，因此没有受限运行时的部署会让 Agent 没有任何可达工具，而启用工具的出厂模板在 `agent/created` 处拒绝会话。

## 模型体验

间接生效，取决于它在 `dsh-tools` 中选择的投影：`code` 呈现 `run_code`、一份生成的 SDK 段，以及「只有 `run_code` 可被直接调用」这条规则，`native` 呈现每个工具的 schema。该选择同时决定了**什么可以执行**：在 `code` 下，注册表会把模型直呼其他任何工具名解析为 `UNKNOWN_TOOL`，因此这一行正是让「通告面」与「可调用面」对每个被它覆盖的 agent 保持一致的东西（[执行器塌缩 note](../../../.agents/notes/implemented/bug-fix/2026-08-07-code-mode-executor-collapse.md)）。

#### KV Cache effect

没有直接的失效影响；呈现方式在 agent 组装时即固定，因此其请求前缀在该会话的整个生命周期内保持稳定。

## 已知限制与暂缓事项

- **运行时仍在宿主平面** —— preset 可以选择 PTC，却无法自带它所需的运行时；未组装运行时的部署也就无法组装任何 PTC preset。
- **`future` 为可选，由名册提供** — 会话从默认模板、创建选项或（Headless）`--tool-plan` 开始；运行中的会话通过 `tools.plan` / `tools.applyPlan` 与 `dsh-client-ui-agent-preset` 的 Web 编辑器更改方案。把新会话切换到 `future` 要等待该界面稳定以及长会话门禁。在方案上，外部 MCP 工具只能通过 SDK 到达，未声明 SDK 模块的提供方位于 `tools` 根下。
