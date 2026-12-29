# @deepseek-ai/dsh-tool-subagent

[English](README.md) | 中文

基于一个已配置 `ctx.subagents` 提供方、面向模型的委派工具。更换提供方只会改变传输，不会改变执行约定。

## 提供方选择与生命周期

每个插件实例把一个 `provider` 绑定到一个 `toolName`；模型不会收到提供方选择器。如需公开另一种传输，请加载另一个名称不同的实例。工具只在其提供方存在时注册，从而避免对同级加载顺序和提供方重新加载的依赖。工具描述遵循 `provider.inheritsParentContext`：新建子 agent（智能体）需要独立提示词，而 fork 子 agent 已能看到父级已完成轮次。

`sync` 会让执行信号贯穿可继续 child 的准入，并等待初始 Activation 结果。只有 `completed` 会返回规范值 `{ mode: 'sync', invocationId, sessionId, output: JsonValue[] }`；中止、拒绝、token 上限和其他失败都会变成出错的工具结果。其消息会把可选的提供方撰写 `SubagentResult.diagnostic` 放在单独的 `Diagnostic:` 行下，再于另一标题后附加保留下来的部分 assistant 文本，因此两类文本都不会成为成功的 assistant 输出，被截断的回答也绝不会被悄悄丢弃。初始 Activation 结算后，持久化 child Session 仍可接受后续轮次。

`mode: sync|async` 只决定等待策略，不决定生命周期。在当前配置下，两种模式都通过统一 Invocation 服务建立持久化可继续 child Session：`sync` 等待初始 Activation 结果，`async` 在接受初始 child 轮次后返回。两种模式都会渲染持久化 child Session id；已交付的 `subagent_message` 与 `subagent_interrupt` 负责管理它，`session_inspect` 负责读取它。每当该 child 的 Activation 结束，继续执行服务会投递一条结算通知。已弃用的 `backgroundMode: one-shot` 逃生口是唯一例外：省略或显式指定 `sync` 时走旧的一次性提供方路径，显式 `async` 仍使用 Invocation。

`toolFilter` 会改变子 agent 的全局工具层，但不是从父级派生的权限上限。见 [agent 作用域的安全非目标](../../../.agents/notes/implemented/architecture/2026-07-08-agent-scope-contexts.md#security-and-authority-are-non-goals)。

`childPreset` 让每个 child 都跑在该 agent preset 上，而不是加入调用方 agent 自己的组装。没有开发工具的 agent 正是这样把工作交给拥有这些工具的 child：随附的 `orchestrator` preset 点名 `standard`。该键需要可继续生命周期、组装了 agent-presets roster 的宿主，以及其 child 从全新上下文启动的提供方；其他任何组合都在加载时失败。roster 不提供的 id 会在第一次使用它的委派上失败，并点名可用的 id。

启用可选的 Profile 管理面后，`subagent_profile_define` 和 `subagent_profile_list` 只操作调用方 Agent 的私有内存命名空间。`subagent_profile_list` 会在已有 revision 旁返回可用 grant；省略能力数组表示继承该 grant，显式空数组表示不授予该类能力。这个 grant 就是该父级的 child 所运行的组合：配置了 `childPreset` 时是那个预设的组合，否则是父级自己的组合。委派工具接受 `subagent_profile_id`；Host 会在启动前解析其 immutable snapshot、模型路由、深度/token 上限、工作区和工具边界。除该 id 之外，且仅对能强制执行 Child Profile 的提供方，工具还接受所有适合单次委派的 Profile 字段——`workspace_cwd`、`sandbox_mode`、`tools`、`skills`、`mcp_server_ids`、`supervision_mode`、`max_depth`、`max_tokens`——并逐字段解析：取本次调用的值，否则取具名 Profile 的值，否则取父级自身的值；默认 grant 镜像父级的工具、Skill、MCP 服务器与有效目录。只传参数而未指定 Profile 的调用得到按次生成的 `adhoc` Profile。Host 会在启动前对照父级当前的沙箱策略，为准入判定解析后的模式与目录（[决策](../../../.agents/notes/implemented/feature/2026-12-29-subagent-delegation-parameters.md)）。Profile 在 child 所运行的任何组合之上收窄，因此跑在指定预设上的 child 保留该预设，只看到 Profile 从中授予的部分。Profile 缺失或未授权时直接报错，不会回退到父级默认路由；父级注册表消失后，每个已启动 child 仍持久保留其 resolved snapshot。

## 配置

| 键 | 含义 |
|---|---|
| `provider`（必填） | 提供方名称（`spawn`、`fork`、`acp` 等）。 |
| `toolName` | 面向模型的名称，默认 `subagent`；每个已加载实例必须不同。 |
| `enableRunInBackground` | 允许 `mode: async`，默认 `true`；禁用时 `mode` 的枚举里不再有 `async`，这样的调用会在执行前因参数校验失败。 |
| `backgroundMode` | **已弃用。** 显式 `one-shot` 会让省略的 mode 默认为 `sync`，并把同步调用路由到旧的一次性提供方路径；显式 `async` 仍可继续。当前 Session 生命周期应省略该键。 |
| `agentOptions` | 传给具体提供方的子 agent `provider`、`model` 和正整数 `maxTokens`；进程内提供方会用显式值覆盖继承的父级选项。 |
| `persona` | 每个子 agent 独立的 persona；要求提供方具备 `persona` 能力。 |
| `toolFilter` | 每个子 agent 独立的全局工具限制；要求提供方具备 `toolFilter` 能力。 |
| `maxDepth` | 绝对委派深度上限，默认 `3`（`0` 禁止委派）；数值上限要求 `depthLimit` 能力，缺失时挂载失败。对于预算由子 harness 拥有的进程外提供方，`'provider-managed'` 不发送上限。工具在达到上限时仍然可见；每次尝试启动都会检查调用 agent 的当前深度，被拒绝时返回出错的工具结果。 |
| `childPreset` | 每个 child 要运行的 agent preset id，取代加入调用方 agent 自己的组装。要求可继续生命周期、agent-presets roster，以及其 child 从全新上下文启动的提供方。 |
| `enableChildProfileDefine` | 公开 `subagent_profile_define`，默认 `false`；Host 必须先绑定父级 grant 和模型路由，模型才能定义可用 Profile。 |
| `enableChildProfileList` | 公开 `subagent_profile_list`，默认 `false`；列表会投影当前父级的精确 grant 与私有修订。 |

## 并发

前台调用和异步调用均并发安全：同一条 assistant 消息中的同级委派会在循环的滚动池（`maxParallelToolCalls`）下重叠执行，结果仍按模型顺序提交。子 agent 在各自的会话中工作，一次运行绝不变更父会话；异步调用通过 subagent runtime 获得持久 child Session 和 Invocation id，绝不使用通用 job id。协调同级工作区效果由模型负责。见 [并行 subagent Agent Note](../../../.agents/notes/implemented/feature/2026-08-09-parallel-subagent-delegations.md) 和 [并行工具调用 Agent Note](../../../.agents/notes/implemented/feature/2026-07-10-parallel-tool-call-execution.md)。

## 模型体验

### 工具 schema

#### 模型看到的内容

当提供方存在时，以当前实例配置的名称公开已生成的交付版 [`subagent` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-subagent)。schema 公开 `mode: sync|async`、支持 Profile 的提供方的直接委派参数以及可选的 `subagent_profile_id`，但不会接受原始命令、endpoint、凭据、Profile 路径或模型路由。启用 Profile 管理后，模型还会看到父级私有的 define/list 工具及可用 grant。当工具在本次组装的作用域中可见时，一个 `tool:<toolName>` 系统提示词 section 会说明异步默认策略，把 `subagent_message`、`subagent_interrupt` 与 `session_inspect` 指定为控制与读取入口，并要求仅在下一步动作依赖初始结果时选择 `mode: sync`。配置了 `childPreset` 的实例公开同一份 schema：child 跑在哪份组装上由部署方决定，不是面向模型的参数。

#### Token 影响

每个父级请求都会产生固定的 schema token 开销；每个提供方实例增加一个 schema，每个启用异步调用的实例还会增加一个简短的系统提示词 section。

#### KV Cache 影响

只要提供方实例、名称、描述和 schema 不变，前缀就保持稳定。提供方注册生命周期可能从首个变化的工具定义开始，使父级复用失效。

### 前台结果

#### 模型看到的内容

调用会保留描述和提示词。成功时会标识持久化的可继续 child Session 与 Invocation，说明可以使用 `subagent_message` 向该 Session 发送后续消息，然后包含初始轮次的最终文本。其他结果变为 `Error: <message>`，可选的安全提供方详情会放在单独的 `Diagnostic:` 行中，并位于任何部分 assistant 输出之前。子 agent 中间步骤不会进入父级。

#### Token 影响

提示词和结果会留在父级历史中，直到上下文压缩（context compaction）；子 agent 工作上下文留在子 agent 中。

#### KV Cache 影响

仅追加；新增可见内容位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

### 后台结果

#### 模型看到的内容

异步调用会在 child 完成前同时渲染持久化 child Session id 与 Invocation id；同步调用会随最终结果渲染相同的身份。异步 child 的结算会以[服务负责的通知](../subagent/README.md#settlement-notice)到达父级。已交付的 `subagent_message` 工具负责直属 child 的消息，`subagent_interrupt` 停止 child 当前这一轮，`session_inspect` 则按 Session id 读取 child transcript。`job_output`、`job_list` 和 `job_kill` 不适用于这条 Session 生命周期。

#### Token 影响

确认消息会被保留；同步初始结果会在收集时进入父级历史，而异步 child 的输出留在其自身 Session 中，结算通知独立于任何工具结果到达。

#### KV Cache 影响

仅追加；新增可见内容位于可复用请求前缀之后，不会使现有 KV Cache 条目失效。

## 已知限制与暂缓事项

- **异步运行不通过本工具公开结果**：child 的输出留在其自身会话中，按 Session id 读取。结算通知会说明该 child 如何结束，并携带可能存在的最终 assistant 消息，但它不是本次调用的返回值，也无法在此等待。
- **等待中的实例较晚才发现重复名称**（`TODO(subagent-dup-toolname)`）：若要阻止等待中的实例回滚提供方注册，仍需要一份预期名称注册表。
- **模型、persona、工具过滤器和 preset 在每个实例内固定**：直接委派参数覆盖目录、沙箱模式、工具/Skill/MCP 范围、监督模式、深度和 token；换用其他模型、persona、工具过滤器或 preset 需要另一个名称不同的工具。
- **未知的 `childPreset` 在第一次委派时才失败，而不是加载时**：roster 异步解析 id，因此加载时只检查是否组装了 roster；委派错误会点名可用的 id。
- **Skill/MCP member 和 route fallback 仍由 Host 负责**：Profile 当前已执行主模型路由、工作区、工具和深度/token 边界；原生 Skill/MCP 投影以及多路由 fallback/scheduler 尚未由此 Consumer 暴露。
