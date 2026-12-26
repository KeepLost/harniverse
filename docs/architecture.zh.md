# Harniverse 架构

[English](architecture.md) | 中文

Harniverse 保留本文所述的 DeepSeek Harness 插件架构。改动 `packages/` 下的任何内容之前，请先阅读本文；[包参考](../packages/README.md)与[子系统参考](subsystems/README.md)负责详细约定，[Agent Notes](../.agents/notes/README.md)负责决策与所需验证。本文假定你已了解 Cordis；如果尚未了解，请先阅读[入门](cordis-primer.md)或[教程](cordis-tutorial/index.md)。

## Cordis

[Cordis](cordis-primer.md) 是 dsh 底层的框架：插件向共享上下文贡献服务、类型化事件和可逆的副作用。产品的每一部分都是插件，包括模型适配器、工具注册表、会话日志，以及 agent loop（智能体循环）本身，因此每一部分都可以从配置替换。

不存在需要打补丁的特权内核：扩展 dsh 的方式是把插件挂载到其他插件旁边，而各项注册都是副作用，会在其插件卸载时撤销。

## Profile 与组合包

运行中的 `dsh` 是一棵插件树，由启动时按序叠加的各层组合而成。

**profile** 是存放在 Harness home 中的具名组装。它列出自己叠放的组合包，存放自己安装的树外插件，并保存用户自己的 `cordis.patch.yml`。`web`、`headless` 和 `auth` 作为模板随发行版交付。

**组合包**是 Cordis 配置项及其挂载代码的分发格式，因此它插入的内容始终可被其上各层 patch。

两者都在各自的 `package.json` 中通过 `dsh` 字段声明自己：`dsh.profile` 列出一个 profile 的组合包，`dsh.bundle` 指向一个组合包的 patch 文件。

[`dsh-base`](../packages/bundle/base/README.md) 是每个 agent profile 的第一层：模型适配器、工具、持久化、沙箱与审批策略、设置、凭据、遥测。[`dsh-web-app`](../packages/bundle/web-app/README.md) 增加浏览器应用；[`dsh-headless`](../packages/bundle/headless/README.md) 增加不带服务器的一次性运行器；[`dsh-auth-app`](../packages/bundle/auth-app/README.md) 是不含 agent 或网络服务的独立一次性认证管理 profile。

各层按此顺序应用在空条目列表之上：先按 profile 列出的顺序应用每个组合包，然后是 profile 的 `cordis.patch.yml`，然后是 home 级的那份，最后是任意 `--patch` overlay。一条 patch 按 id 定位某个条目并替换其整个 config，或插入新条目。

要查看你的机器实际启动的配置树：

```sh
dsh --profile web --dump-config
```

它打印出的任何条目，都可以由你自己的 patch 替换。`dsh --profile web --dump-config-schema` 将同一组合（始终包含用户层）打印为一份 JSON Schema 2020-12 文档——条目与 overlay 结构，以及每个发现的插件的 `Config` schema——诊断写入 stderr，并带有显式的完整性标记（`x-cordis.complete`），不完整时退出码为 1。

组装机制见 [app-boot](../packages/boot/app-boot/README.md#profiles)；配置字段见生成的[配置目录](config-catalog.md)。

## 核心包

以下是向 Cordis 树贡献内容的部分核心包。

| 包 | 职责 | `ctx` 键 |
|---|---|---|
| [`core/session`](subsystems/session.md) | 仅追加的 `SessionEvent` 日志和内存存储 | `ctx.sessions` |
| [`core/system-prompt`](subsystems/system-prompt.md) | 提示词片段与工具 schema 的组装 | `ctx.systemPrompt` |
| [`core/tools`](subsystems/tools.md) | 作用域化的工具注册表和带把关的执行流水线 | `ctx.tools` |
| [`core/agent`](subsystems/core.md) | `Agent` 接口、agent 机器与步骤驱动器注册表、活跃 agent 注册表和 `agent/*` 事件 | `ctx.agents` |
| [`core/agent-loop`](subsystems/core.md) | 生命周期拥有者与默认步骤驱动器（模型循环） | `ctx.agentLoop` |
| [`core/scope`](subsystems/scope.md) | 按 agent 划分作用域的注册原语 | 库，无 ctx 键 |
| [`llm/llm`](subsystems/llm-streaming.md) | 消息与流式词汇表，以及适配器 seam | `ctx.llm` |

<a id="events"></a>

## 事件

事件就是扩展点，而选对事件域是大多数改动的第一个决定。

- **会话事件**是追加到日志并通过 `session/event` 广播的持久事实。当某个事实必须在重新加载后仍然存在时，使用它。
- **Agent 事件**（`agent/*`）携带活跃 `Agent`：inbox、步骤、状态、请求、验证、续跑。要观察或拦截进行中的工作时，使用它。
- **能力事件**无需导入循环即可向某个 seam（`fs/*`、`tools/*`、`telemetry/*`）附加策略和适配器。

[事件映射](event-producer-consumer.md)列出每个事件的生产方与消费方。

<a id="turn-flow"></a>

## 轮次流程

一个**步骤**是一次模型请求加上它调用的工具。一个**轮次**包含零个或多个步骤：它在领取首条输入之前打开，并在不再欠下任何工作时关闭。拥有这两者的机器位于 `core/agent`；步骤内部发生的事是一个[步骤驱动器](subsystems/core.md#step-drivers)。模型循环是默认驱动器，预设可以贡献另一种，例如面向外部 agent 的 [`acp/agent-acp`](../packages/acp/agent-acp/README.md)。

```text
turn/start
  claim next-step input plus one queued message
  assemble prompt sections + tool schemas
  -> agent/pre-step                   reject | enter(messages)
     reject, or a first enter rewritten empty -> close the turn with no step
     step/start
     append entered messages as user/message
     derive model history from the log
      agent/request -> llm/project-request -> llm/stream -> llm/wire-attempt + llm/reasoning-drop* + assistant/chunk* -> assistant/message
     a reply cut off at the output cap -> agent/max-tokens   inject | continue | fail
        inject queues the continuation notice as next-step input
     tool/call* -> tools/pre-execute -> tools/execute -> tools/post-execute -> tools/finalize-result -> tool/result*
     step/end
     tools owe another request, or next-step input arrived -> claim -> next step
  -> agent/turn-stopping
turn/end
```

`turn/*`、`step/*`、`user/message`、`assistant/*`、`tool/*`，以及只记日志的 `llm/wire-attempt` 和 `llm/reasoning-drop`，是持久会话事件；其余是分属三个事件域的实时扩展点。`agent/pre-step`、`agent/request`、`agent/max-tokens`、`llm/stream` 和四个可转换的 `tools/*` 事件是 waterfall（瀑布式事件），其监听器必须调用 `next()` 才能委托下去；`agent/turn-stopping` 是 serial 事件，没有 `next()`。

输入通过同一个 inbox 到达驱动器。有些消息会立即唤醒它；注入的上下文会留在 inbox 中，直到另一条消息将其唤醒。为某个从未开启的步骤领取的批次，会在轮次于 `step/start` 之前失败时回到 `next-turn` 队首；进程被中断而轮次仍打开时，恢复也会把它放回。它在下一次唤醒时运行。

提供方在单次请求的输出上限处截断回复时，只要连续被截断的步骤仍在 `agent-loop` 的续写预算内，轮次就不会关闭：循环排入一条系统提示，写明输出上限和已保留的输出 token 数，下一步接着写。压力不拦截这条提示：续写那一步与其他任何步骤走同一个请求边界，所以压缩插件照旧在阈值处压缩，在超出上下文窗口时照旧恢复或失败。`agent/max-tokens` 让 listener 整体接管这一决定。预算之外的截断步骤会让轮次以 `max-tokens` 结束。

`agent/pre-step` 决定模型看到什么。监听器可以改写已领取的消息，也可以直接拒绝它们；首次领取被拒绝或被改写为空时，仍会关闭一个不含步骤的持久轮次，因此日志会记录这次尝试。每个步骤读取插件注册的提示词片段和工具 schema；`dsh-context-snapshot` 会在这一步将到期的运行时上下文快照 prepend 到已领取的输入之前。 在步骤内部完成的压缩（`agent/request`、溢出恢复）会遮蔽这些持久记录；发布它们的插件会在请求发出之前于请求边界恢复它们。

Agent teardown 由 AgentLoop 的单一完全停稳边界持有。它依次拒绝新准入、取消并排空 driver、撤销 Agent scope、在确切 Session 仍附加时 flush，随后 detach Agent 和 Session。消费方通过 `AgentHandle.dispose()` 或 `ctx.agents.close(id)` 保留的工厂自有能力关闭；`ctx.agents.closeIfIdle(id)` 只会从 inbox 为空的真实 idle 状态原子预留 teardown，并把 maintenance 视为 busy。直接移除 SessionStore 条目绝不构成 Agent teardown。

驱动器在发布活跃 Agent 前执行通过 `ctx.agents.registerAdmission()` 注册的策略。策略归插件所有；归档导入通过此注册在创建、恢复和 fork 入口拒绝执行导入的历史。

详情见[时序图](agent-lifecycle.md)、[工具流水线](tool-execution-pipeline.md)和[取消与错误恢复](subsystems/core.md#the-agent-handle)。

## 会话日志

会话日志是模型所见上下文的来源。`deriveMessages()` 从中投影出模型历史，原始 `assistant/chunk` 事件则保证回放和 UI 保真。fork、恢复、transcript（文本记录）、遥测和持久化都派生自该事件流。非 surface 的 `llm/wire-attempt` 事件补充适配器传输事实，但不复制对话内容。非 surface 的 `llm/reasoning-drop` 事件记录路由无法回放或提供方移除的每一条推理链；提供方丢弃之后，agent loop 的下一次请求会以一条派生且不记入日志的说明作为最后一条消息，让模型得知记录并不完整（见 [Sessions](subsystems/session.md#the-reasoning-drop-event-llmreasoning-drop)）。窗口化恢复保留绝对事件标识和请求边界；检查点恢复归持久化和投影插件所有，不归 agent loop 所有。

恢复长会话的开销不随其历史增长。`zstd` JSONL 日志在每个完整回合处记录一份派生检查点，冷恢复只加载最近一份之后的窗口；更早的事件留在磁盘上，通过 [session.md](subsystems/session.md) 中的访问器按需读取。在线路径——代理循环、审批、沙箱与监管模式、标题、计划、todo、目标、钩子与压缩——都通过这些访问器读取已存事实，只有导出、完整重放、搜索建索引这类用户明确发起的操作才会物化完整日志（[决策记录](../.agents/notes/implemented/feature/2026-12-26-session-restore-on-demand.md)）。

**模型可见即已记录。** 抵达模型请求的一切都必须能从日志重建，并由一项运行时不变量断言这一点。因此，新增一项模型可见输入就需要新增一个会话事件：扩展 `SessionEventMap` 并从日志渲染。

## 能力 seam

一个 **seam** 是一项可替换能力，包含三种角色：声明接口的 **Service Definition**、实现它的 **Service Provider**，以及使用它的 **Consumer**（通常是面向模型的工具）。一个包可以合并承担多个角色，但单一角色本身不是 seam；添加一项能力意味着把三者一并设计（[能力图](capability-seams.md)）。

seam 正是替换一个提供方就能改变整个产品的原因。文件系统与进程提供方共享同一个执行世界，因此把它们指向远程沙箱，也就把 Bash、PTY 和 LSP 一并搬了过去，无需提供方专用 fork。[subagent 提供方](subsystems/subagent.md)在同一个接口之后同样千差万别，从新建一个子 agent，到把一个轮次委派给另一个产品。

## 新行为的归属位置

新行为附加到已有文档记录的扩展点。改动循环本身时，本映射随之更新。

| 目标 | 机制 |
|---|---|
| 添加模型提供方 | 在 `ctx.llm` 上注册其适配器 |
| 添加面向模型的能力 | 在 `ctx.tools` 上注册；其 schema 加入提示词组装 |
| 改变未来会话的能力集合 | 编辑 Agent Profile 组装；配方 plan 把选择、不可修改定义的成员可见性和 owner 声明配置编译到下一个 generation |
| 添加 shell 执行 | 注册 `ctx.shell` 后端；本地后端通过 `ctx.subprocess` spawn 进程 |
| 添加持久化终端执行 | 注册 `ctx.terminals` 后端和 `dsh-tool-terminal` |
| 添加用户命令 | 在 `ctx.commands` 上注册；它无需模型轮次即可分派 |
| 添加后台工作 | 在 `ctx.jobs` 上注册；`job_*` 工具负责收集或停止 |
| 添加文件系统访问或策略 | 注册 `ctx.fs` 提供方，或监听 `fs/*` 事件 |
| 限制所启动的进程 | 使用 `ctx.sandbox` 后端；消费方在启动进程前包装 argv |
| 拦截请求、工具或轮次 | 使用相应的 `agent/*` 或 `tools/*` 事件；`agent/turn-stopping` 会停止轮次 |
| 添加模型可见上下文 | 调用 `agent.inject()`；它会落到下一次获准的请求中 |
| 重新发布当前运行时上下文 | 由 `dsh-context-snapshot` 持有：在步骤、请求和压缩边界追加持久快照，而非注入 inbox |
| 添加 UI 或编辑器集成 | 驱动 `ctx.agents` 并从 `session/event` 渲染 |
| 添加 Web Client Chat 节点 | 注册 `ConversationNodeDefinition` + keyed renderer |
| 添加持久会话状态 | 扩展 `SessionEventMap`；从日志渲染和回放 |
| 从请求中投影移除已保留的图片 | 注册 Session 消息投影，并通过 `llm/project-request` 持久记录省略结果 |
| 判定 `session.prompt` 声明的来源 | 监听 `llm/prompt-origin`；[chat-manager](../packages/chat/chat-manager/README.md#prompt-origin) 为桥的 Grant 接受 `bot` 渠道，并标记面向 bot 的提示词 |
| 限制活跃 Agent 准入 | 通过 `ctx.agents.registerAdmission()` 注册策略 |
| 用外部引擎驱动 agent | 从预设行通过 `ctx.agents.registerDriver()` 贡献一个[步骤驱动器](subsystems/core.md#step-drivers)；[`acp/agent-acp`](../packages/acp/agent-acp/README.md) 就是为 ACP agent 这样做的 |
| 生成会话标题 | 注册唯一的 `ctx.sessionTitle` 提供方 |
| 管理同会话目标 | 使用 `ctx.goals`；通过 `agent/*` 续跑 |
| fork 活跃会话 | `ctx.sessions.fork(source, boundary?, childSessionId?)` |
| 将注册项限定到单个 agent | 使用该 agent 的 `agent.ctx` |

[扩展实操手册](cookbook/extension-cookbook.md)将功能映射到能力，并索引[包](cookbook/adding-a-package.md)、[工具](cookbook/adding-a-tool.md)、[LLM（大语言模型）适配器](cookbook/adding-an-llm-adapter.md)和 [Chat 节点](cookbook/adding-a-conversation-node.md)的分步指南。
