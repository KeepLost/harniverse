# Agent Note: 一次步骤内的压缩会在它派发的请求之前恢复持久上下文

Status: implemented

[English](2026-12-16-in-step-compaction-keeps-durable-context.md) | 中文

- Date: 2026-12-16
- Scope: `@deepseek-ai/dsh-agent-instructions`、`@deepseek-ai/dsh-tool-skill`、`@deepseek-ai/dsh-context-snapshot`；组装层覆盖位于 `@deepseek-ai/dsh-compaction-basic`
- PR: pending (this note ships with the fix)

本注记扩展了[保留 TODO 可见性并恢复模型上下文压力](../feature/2026-08-27-todo-and-context-recovery.md)：其中请求边界压缩的决定继续有效，本注记记录那次压缩欠持久上下文插件的东西。

## Problem

有三个插件把面向模型的上下文发布为持久的 `user/message` 历史，并在压缩遮蔽它之后恢复：工作区指令基线（[`dsh-agent-instructions`](../../../../packages/context/agent-instructions/README.md)）、skill 目录（[`dsh-tool-skill`](../../../../packages/skill/tool-skill/README.md)）与运行时上下文快照（[`dsh-context-snapshot`](../../../../packages/context/context-snapshot/README.md)）。恢复只在下一次进入的 `agent/pre-step` 进行。

压缩也可能在某个步骤内部完成，而在请求发出之前不再有步骤边界：`agent/request` 上针对当前输入的压力、路由适配缩减，以及重试之前的上下文溢出恢复。这时压缩会遮蔽基线与目录，而请求在没有它们的情况下被派发。模型回答压缩后的第一个请求——通常正是携带新用户提示的那一个——时既没有项目的 `AGENTS.md`，也没有 skill 目录，要到下一次 pre-step 才会把它们追加进来。运行时上下文快照已经在请求边界恢复，但仅当它的监听器恰好位于执行压缩的监听器之外时才如此。

## Decision

每个插件自己在请求边界负责恢复。`dsh-agent-instructions` 与 `dsh-tool-skill` 注册一个 `agent/request` 监听器，在瀑布返回之后检查自己发布过的记录：当会话曾经发布过基线或目录、而表层上已看不到它时，监听器按下一次 pre-step 的方式组合当前记录并持久追加。只要日志在瀑布内部增长，agent loop 本来就会重建请求历史，因此该请求及其任何重试都会携带恢复后的上下文，无需再走一步。从未发布过的会话在这里无需补发；它第一次进入的 pre-step 仍会组合记录。不完整的 skill 快照保留最后一次的模型视图，把目录留给下一次 pre-step。

三个恢复监听器都以 `{ prepend: true }` 注册，各自成为最外层的请求监听器：无论组合的加载顺序如何，它都会在任意内层监听器完成压缩之后恢复执行。`dsh-context-snapshot` 既有的恢复采用同样的注册；此前它只有在先于压缩引擎加载时才能观察到压缩。

步间压力压缩保持不变。它在 pre-step 瀑布内部完成，既有的 pre-step 恢复本来就会落在同一步。

## Alternatives considered

- **改为在 pre-step 瀑布之前压缩**——请求边界压缩需要路由模型的上下文窗口与当前输入，两者只有在请求边界才知道；提前它会重新引入该项检查本要防止的溢出。
- **让基线与目录不被压缩遮蔽**——压缩将被迫保留两份它无法为其保留预算定价的记录，而且文件已变化的基线也无法再被当前基线替换。
- **依赖组合顺序**——出厂 base 先加载上下文插件，再由 agent preset 挂载其压缩引擎，恢复在那里确实可行；但先加载引擎的组合会悄无声息地失去恢复。`prepend` 让顺序不再重要。

## Consequences

- 任何步骤内压缩之后的第一个请求都携带当前的指令基线与 skill 目录，溢出恢复之后的重试请求同样如此。
- 恢复追加在压缩检查点之后，每次压缩花费一次它自身的历史 token；检查点已经重启了可复用前缀。
- 三个监听器在每个请求上扫描会话表层——pre-step 本来就在做同样的扫描——只有在记录缺失时才读取指令文件或 skill 注册表。
- 步骤已领取的批次不会被改写：该步骤已经记录的上下文消息保持持久，像任何其他消息一样被压缩遮蔽或保留。

## Testing

`packages/compaction/compaction-basic/tests/compaction-context-recovery.spec.ts` 用真实的 agent loop 驱动真实的指令 loader、目录、运行时上下文快照、token meter 与压缩引擎。它固定了：会话的第一个请求携带两份记录；请求边界压缩把两者保留在它派发的请求里；步间压缩把两者保留在它开启的步骤里。后两条在改动之前为红。各包测试套件固定了：压缩监听器注册在插件之前与之后的恢复、不追加任何内容的可见与从未发布情形、不完整快照、工具被限制时的 tombstone、溢出重试，以及快照恢复的最外层注册。
