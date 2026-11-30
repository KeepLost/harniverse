# Agent Note: 会话投影 seam 上的可选过时列表 todo 提醒

Status: implemented

[English](2026-11-30-todo-update-reminder.md) | 中文

## 问题

`todo_write` 的描述要求模型随工作进展更新任务状态，但这条指令只存在于工具描述中。模型可以持续使用其他工具并产生许多条 assistant 消息，却不校准一份未完成的列表，于是持久化的列表与实际进度脱节：它对模型的规划价值和对读者的进度价值都会衰减。

提醒必须能察觉这种漂移，同时不让 todo 更新成为琐碎工作的强制项，不在会话日志之外复制权威的任务状态，也不改动通用的 agent loop。它的节奏必须经得起恢复与压缩，不得指示 agent 调用其 scope 工具策略隐藏的工具，并且在部署方选择启用之前不得进入随附组合。

## 决策

提醒策略是把上游 DeepSeek Harness 提交 `ad9c7144d2`（“feat(todo): remind agents to reconcile stale task lists”，pin `841f76d3c5`）移植到 [`@deepseek-ai/dsh-tool-todo`](../../../../packages/todo/tool-todo/README.md)，放在可选的 `reminder` 配置块之后：`enabled`（默认 `false`）、`intervalSteps`（默认 `64`）与 `maxReminderChars`（默认 `16384`）。随附组合不设置它——base bundle 的 tool-todo 行（[`cordis.patch.yml`](../../../../packages/bundle/base/cordis.patch.yml)）保持提醒关闭——下游扩展的轮次末自动续轮 `autoContinueIncomplete` 不变；两项策略只共用同一个包。

当 `reminder.enabled` 为 `false` 时，插件不为提醒注册任何内容：没有投影单元、没有 listener、没有 token。当它为 `true` 时，插件向当前工具视图暴露 `todo_write` 的每个 agent 给出建议。它不创建列表、不更改 todo 状态、不阻止模型步骤、不拒绝最终回答，也不推断任务完成。

### 调度权威

原始的 Session 事件日志是唯一的调度权威。插件在 `ctx.sessionProjections` 上注册一个 `todoReminder` 单元，折叠三类记录：未完成的 `todo/write` 存入该事件的列表并重置计数；已完成或为空的 `todo/write` 清除它并重置计数；其后每条 `assistant/message` 在存在未完成工作时让计数加一。source kind 为 `todo-reminder` 的 `user/message` 重置同一个计数。

获准的 `agent/pre-step` 在计数达到 `intervalSteps` 且 `todo_write` 对调用 agent 仍然可见时追加一条提醒。该 listener 被前置并先委托，因此被拒绝的决策或已中止的信号不会追加任何内容，提醒落在下游 listener 产出的上下文之后。只有当 loop 追加了返回的消息，一条提醒才成为下一个节奏锚点。

该单元是对不可变事件数据的派生索引，而不是第二份权威 todo 存储。重新打开的 Session、经过压缩的对话（压缩只追加并保留来源事件）以及从检查点恢复的 Session，都从原始事件重建或推进调度。提醒刻意不读取面向客户端的 `todos` 投影：它跟随写入方记录的最新列表，而不管 UI 投影显示什么。

### 模型上下文

每条提醒作为一条持久的 user 角色 `<system-reminder>` 进入获准的当前步骤消息批次，点名 `todo_write`，说明整表替换与三种状态，允许重建或清除过时的跟踪，并要求模型不要向用户提及这条维护消息。source 为 `{ kind: 'todo-reminder', form: 'snapshot', sections: [{ name: 'todo-reminder', text }] }`，在 [reminder.ts](../../../../packages/todo/tool-todo/src/reminder.ts) 中声明为 `TodoReminderSource` 并在此合并进 `MessageSourceMap`；包根重导出该类型，因此加载包根即加载该合并。

`maxReminderChars` 覆盖完整的模型可见文本。需要截断时，渲染器保留一段以已完成工作与首个未完成项的交界为中心的连续片段——先是该项，再是紧邻其前的已完成项，然后是其后的工作，最后用剩余字符容纳更早的已完成项——并用一条精确的省略标记替换其余部分。schema 拒绝低于固定指引加该标记长度的上限。

### 与上游的偏差

每一项偏差都源于本树持有而上游没有的约定，或是对本树没有对应机制的上游产物的省略。

- **经恒定视图实现的仅限宿主单元。** 本树的 [`SessionProjectionRegistry`](../../../../packages/session/session-projection/src/index.ts) 没有仅限宿主的单元种类：每个单元都声明一个 `SessionProjectionMap` 键和一个 `view`，注册表把每个变化的视图发布到 `session/projection` 推送帧。因此该单元在 [types.ts](../../../../packages/todo/tool-todo/src/types.ts) 中声明 `todoReminder: undefined`，让 `view` 返回常量 `undefined`（注册表针对仅内部状态变化的稳定引用规则），并退出摘要行。没有任何帧携带该键，序列化后的投影块省略它，客户端把它读作能力缺席。listener 通过注册表的 `checkpoint` 面读回折叠后的状态。当注册表获得上游的仅限宿主单元与 `handle.stateOf` 时，该键、wire schema 与 checkpoint 读取都收敛为那一形态。
- **经校验的持久化调度。** 本树的注册表在恢复持久化检查点行时不做校验，而上游在恢复时用 `stateSchema` 校验。listener 在使用前按调度 schema 校验该行；不可读的行会解除提醒，直到下一次 `todo/write` 替换它，因为提醒只是建议，绝不能让步骤失败。
- **可选 seam。** 上游把 `sessionProjections` 作为必需注入；本树保持 `inject = ['tools']`，并像 `todos` 单元已经做的那样，在 `ctx.inject(['sessionProjections', 'tools'])` 下挂载提醒，因此没有注册表的组合即使启用提醒也不会为它注册任何内容。
- **显式的 source 类型。** 上游把该 source 类型定为 `{ kind: 'todo-reminder' } & ContextFormed`；本树用独立接口及其具体形式为每个 source 命名，因此 `TodoReminderSource` 声明 `form: 'snapshot'` 与 `sections`。
- **测试 harness。** 本树没有 `dsh-tool-registry-native` 或 `dsh-tool-testkit`，其 `agent/pre-step` 载荷不含 `modelSelection`，其 `assistant/message` 事件不含 `stream` 字段；移植后的测试驱动原生 `ToolRuntime`、一个 `defineTool` 探针以及 store 拥有的会话。
- **以替代方式覆盖。** 上游的无 key 会话快照（`snapshots/session/todo-update-reminder`）是录制下来的会话，需要模型 key；本树改用 [`apps/cli/tests/todo-reminder.snapshot.ts`](../../../../apps/cli/tests/todo-reminder.snapshot.ts) 固定组装后的提醒：它在启用与不启用 overlay 两种情况下启动随发行版交付的基础组合，并在一个预置会话上运行 `agent/pre-step` waterfall，不调用模型。上游的 `docs/persistence-changes` 记录在本树没有对应机制。

## 考虑过的替代方案

**单独发布一个默认启用的 `@deepseek-ai/dsh-todo-reminder` 包。** 否决：提醒策略与 `dsh-tool-todo` 共用 todo 领域、`tools` 与 `sessionProjections` 注入，为一项功能新增包只会增加 manifest 与 bundle 接线，而默认开启与可选立场相悖。放在同一个包里并以 `reminder.enabled: false` 关闭，让采用者先试用再启用。

**把提醒放进全局 system prompt。** 否决：它会给每个请求增加 token，包括没有列表的会话，且无法携带当前列表或依赖状态的节奏。

**只在 `todo_write` 结果中附加指引。** 否决：即时反馈能强化一次写入，但过时状态只在此后工作继续而没有再次写入之后才出现。

**读取 `todos` 投影或新增 Todo 服务。** 否决：服务或独立的持久化调度会复制日志拥有的状态，而客户端投影是 UI 读模型，不是提醒所需的调度输入。

**持久化一条提醒计数事件。** 否决：计数是对既有 `assistant/message`、`todo/write` 与提醒消息的确定性折叠；再添一个事件会复制可推导的状态并扩大持久化事件集合。

**列表未完成时阻止最终回答。** 否决：todo 状态是模型撰写的规划状态，不是用户任务未完成的证据，硬性否决会把一个启发式变成不可靠的完成权威。

**把调度作为客户端投影发布（`view` 为恒等）。** 否决：注册表的规则是仅内部的状态变化复用视图引用，而计数随每条 assistant 消息变化；每一步都推送一帧携带内部调度的 `session/projection` 是 wire 噪声，日后也要移除。

**不在注册表上注册，而在插件内保留私有折叠。** 否决：那会重新实现注册表的按会话水位、检查点与冷恢复处理，并偏离本树在下一次同步时要与之对齐的上游形态。

**用 `null` 而不是 `undefined` 作为 wire 值。** 否决：注册表的变更源以 `Object.is` 比较视图，单元的首次状态变化会为每个会话发布一帧 `null`；`undefined` 也正是客户端存储文档中的“能力缺席”。

## 后果

- 在配置 `reminder.enabled: true` 之前，部署保持当前行为；base bundle 与每个随附 preset 都保持关闭。
- 选择启用且存在未完成列表的部署会在工作继续期间收到有界、反复的维护建议，列表与节奏经得起重启与压缩而无需额外的会话事件。
- 正确性仍取决于模型的配合；提醒只建议，从不强制。
- 启用提醒后，每个获准的 pre-step 都会读取一次注册表 checkpoint（已注册单元状态的分离副本）来判定提醒是否到期。
- 客户端不会看到调度的新投影键或新帧；web 客户端通过通用的 `snapshot` 形式上下文行渲染提醒行，因此没有客户端包改动。
- `todoReminder` 调度像其他单元一样由投影缓存记录检查点并持久化，损坏的行只会让提醒沉默到下一次写入。
- `docs/config-catalog.md` 由 `Config` schema 生成，需要其所有者重新生成；`docs/` 不在本次改动范围内。

## 测试

[`todo-reminder.spec.ts`](../../../../packages/todo/tool-todo/tests/todo-reminder.spec.ts) 以脚本化的模型运行真实 AgentLoop，并在 store 拥有的会话上运行直接的注册表 harness：默认关闭的惰性（无提醒、无 `todoReminder` 检查点行）、绕过 schema 时的默认值、阈值时机及精确的提示文本与 source、重复节奏、todo 写入重置、已完成列表的抑制、从持久日志重建默认的 64 条消息节奏、检查点恢复加后缀 hydrate、五种截断形态（居中片段、过大的前驱项、无已完成交界、已完成项回填、仅最小提醒）、scope 工具限制、被拒绝与已中止的步骤、无效配置、仅限宿主约定（无变更源发布、无序列化 wire 值、无摘要行）、不可读的持久化行，以及插件 disposal。[`loader-composition.spec.ts`](../../../../packages/todo/tool-todo/tests/loader-composition.spec.ts) 通过真实 Loader 启动一份挂载了注册表的测试专用 `cordis.yml`：启用的提醒进入下一个获准的 pre-step 决策而从不进入收件箱，省略该块时不注册任何内容，`intervalSteps: 0` 在加载时失败。`src` 下的每个文件都达到按文件 100 % 的覆盖率标准。[`apps/cli/tests/todo-reminder.snapshot.ts`](../../../../apps/cli/tests/todo-reminder.snapshot.ts) 通过随发行版交付的基础组合固定组装后的提醒：默认情况下不注入任何内容；启用 overlay 后，提醒文本及其 source 进入下一个 pre-step 决策。
