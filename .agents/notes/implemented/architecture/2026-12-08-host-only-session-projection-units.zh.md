# Agent Note：host-only 会话投影单元

Status: implemented

[English](2026-12-08-host-only-session-projection-units.md) | 中文

## Problem

[`SessionProjectionRegistry`](../../../../packages/session/session-projection/src/index.ts) 发布每一个已注册的 key：单元的 `view` 经 schema 校验后进入每个快照与摘要行，并喂给每个变更监听器，载体再把它们铸成 `session/projection` 帧。于是有三块 host 侧状态只能另寻路径到达各自的读者。goal 工具每次调用都扫描开放轮次的事件，以找出人类直接输入与 goal 轮次。压缩后端在摘要时反向扫描会话日志，寻找最后一次应答的路由——这是[wave-8 修复批次](../bug-fix/2026-11-24-wave8-upstream-fix-batch.md)记录的偏差。todo 提醒用常量 `undefined` 视图加 `summary: false` 注册其调度，于是该 key 以 `undefined` 到达每个客户端，而状态要经会克隆它的 `checkpoint()` 读回——这是 [todo 提醒注记](../feature/2026-11-30-todo-update-reminder.md)记录的偏差。官方仓库把其中两块保持为 host-only 投影（`0ed83eadf9`、`77e491f9b0`），本树当时无法移植。

## Decision

**没有客户端视图的单元是 host-only 单元。** `registerHost(definition)` 接受一个 [`HostProjectionDefinition`](../../../../docs/subsystems/session-projection.md)——key、`init`、`apply` 与 `stateVersion`，没有 `SessionProjectionMap` 条目——并返回一个 `HostProjection`，其 `stateOf(session)` 读取状态，`dispose()` 释放注册。注册表像驱动任何单元一样驱动、惰性折叠、写检查点、恢复并 hydrate 这样的单元，其行也计入 `restoreFloor()`。`snapshot()`、`summaryKeys()`、变更流、`viewCheckpoint()` 以及 `restore()` 的客户端值都跳过它。官方的形状——一个带可选 `wire` 块的 `register`，返回需 await 的句柄——没有被采纳：本树的 `register` 是同步的并返回处置器，且每个注册方都在顶层声明 `schema`、`view` 与 `summary`。第二个方法让它们全部保持不动。

**host 侧读取发生在 Session 的当前游标。** 在 SessionStore 之外追加的 Session 不发布 `session/event`，即时驱动永远不会推进它的 cell；`stateOf()` 会先折叠越过 cell 水位线的事件再读取。

**三个消费方改为读取 host-only 单元。**

- [`tool-goal`](../../../../packages/goal/tool-goal/README.md) 注册 `goalToolTurn`：在 `turn/start` 重置、在 `turn/end` 清空，记录开放轮次内是否提交过 `user` 来源的消息以及提交过哪些 goal 轮次。`goalToolExecution` 接受该状态的一个读取器，给出与之前相同的拒绝；本包注入 `sessionProjections`，与官方提交一致。
- [`compaction-basic`](../../../../packages/compaction/compaction-basic/README.md) 注册 `compactionAnsweredRoute`——最新 `assistant/message` 的提供方与模型——并在原先反向扫描之处读取它。摘要路由的次序不变。
- [`tool-todo`](../../../../packages/todo/tool-todo/README.md) 通过 `registerHost()` 注册 `todoReminder` 并通过读取面读取调度；调度在使用前仍会校验，因此损坏的检查点行照旧解除提醒。

**三个组合随新的注入而变。** `compaction-basic` 注入 `sessionProjections`；`examples/jsonrpc-agent/cordis.yml` 原先挂载引擎而不挂载注册表，现在两者都挂载。[`agent-spine-demo`](../../../../packages/examples/agent-spine-demo/README.md) bundle 在代码里挂载 goal 工具，现在把注册表挂载在它们旁边。[`compaction-lossless`](../../../../packages/compaction/compaction-lossless/README.md) 在自己的 `inject` 列表下挂载该引擎的一个子类，该列表同样点名了这个服务。

## Alternatives considered

**让注册表对压缩引擎可选，并保留反向扫描作为回退。** 否决：同一个事实有两个读者，并且未挂载注册表的引擎会悄悄失去最后一次应答的路由。其他每个挂载该引擎的组合都已挂载注册表。

**保留提醒的 `undefined` 视图。** 否决：该 key 仍到达每个客户端，且每次 pre-step 读取都经 `checkpoint()` 克隆状态。

**在 tsconfig 里把每个传递依赖列为引用，而不是提供读取面。** 不适用：这三个单元是新的状态，而不是把已有单元改成 host-only。

## Consequences

- host-only 的 key 绝不与客户端单元共享注册；这种尝试会 throw，与 `stateVersion` 不匹配一样。
- 持久化缓存会存储 host-only 单元的行。在单元存在之前写入的缓存会把 `restoreFloor()` 拉到 `0` 一次，下一次写入即存下该行。
- `HostProjectionDefinition` 与 `HostProjection` 是[会话投影子系统页面](../../../../docs/subsystems/session-projection.md)上的链接类型。

## Testing

[`registry.spec.ts`](../../../../packages/session/session-projection/tests/registry.spec.ts) 用真实注册表驱动一个 host-only 单元：通过读取面读取，且不出现在快照、摘要行与变更流中；首次惰性折叠而客户端读取不折叠；检查点、恢复下限、restore、`viewCheckpoint()` 与 hydrate 都不带客户端值；在无驱动观察的 Session 的当前游标处读取；注册方之间共享且读取随最后一个注册方结束；两个方向上拒绝与客户端单元共享；`stateVersion` 校验；随所属 fiber 移除。[`projection.spec.ts`](../../../../packages/goal/tool-goal/tests/projection.spec.ts) 固定 `goalToolTurn` 的折叠及其检查点往返，`tool-goal.spec.ts` 在挂载注册表的情况下运行读取它的工具。[`answered-route.spec.ts`](../../../../packages/compaction/compaction-basic/tests/answered-route.spec.ts) 固定应答路由的折叠，压缩相关套件在挂载注册表的情况下运行引擎，包括带新行的真实 Loader 组合。todo 套件原样通过：提醒的 host-only 行为此前已被固定。

## Related

- [会话投影](../../../../docs/subsystems/session-projection.md)——单元契约、读取面与注册表。
- [面向模型的 goal 工具](../feature/2026-07-19-model-facing-goal-tools.md)——投影所服务的权限划分。
- [Todo 更新提醒](../feature/2026-11-30-todo-update-reminder.md)与 [wave-8 修复批次](../bug-fix/2026-11-24-wave8-upstream-fix-batch.md)——本次撤销的两处偏差。
