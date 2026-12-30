# dsh-sandbox-policy：沙箱策略归属位置（`ctx.sandboxPolicy`）

[English](README.md) | 中文

`ctx.sandboxPolicy.limitWrites()` 将整个实例后续的策略解析结果限制在 `workspace-write` 以内，包括显式覆盖；`limitMode(mode)` 把上限设为任意一个模式，同时生效时取最严格者。现有模式或请求模式更严格时保持不变。释放注册或卸载调用方只移除该次限制，不改变会话事件和已经运行的进程。

沙箱策略解析的唯一归属位置：部署默认 [`SandboxMode`](../sandbox/README.md) 与回退根目录，加上每个会话的持久模式覆盖与作为其工作区根的有效工作目录。每项负责强制执行的能力在每次调用时都会收到一项解析完成的模式与根目录策略；模型在每次请求前会收到当前策略，而不会另收一份能力清单。

## 为何需要共享归属位置

文件系统工具、一次性 bash 命令和终端会话可以用不同组合强制执行同一套模式词汇。如果各自解析 `mode` + `workspaceRoot`，就可能漂移成分裂世界，正是[沙箱 Agent Note](../../../.agents/notes/implemented/feature/2026-07-06-sandbox.md)所警告的情况。每个强制执行后端都会消费归属方解析出的完整策略，而当前上下文只说明该策略对于任何受 DSH 文件沙箱强制执行的可用操作有何含义。[跨家族 fs 沙箱 Agent Note](../../../.agents/notes/implemented/feature/2026-07-14-cross-family-fs-sandbox.md)记录了共享策略决策。

## 配置

- `mode`：部署默认 `SandboxMode`（`read-only`／`workspace-write`／`danger-full-access`），加载时验证。默认为 `read-only`（故障安全）。
- `workspaceRoot`：无 agent（智能体）的调用或没有 cwd 的会话在 `workspace-write` 下可写入的回退目录。默认为 `process.cwd()`；无论显式配置还是采用默认值，都会解析为其绝对文件系统标识。普通 agent 调用改用其会话的有效工作目录——会话最近记录的 `working-directory/change`，否则为 header `cwd`——因此可写边界随已提交的目录变更移动。在远端执行世界里（挂载的 subprocess 提供方声明 `locality: 'remote'`）不存在主机根目录，因此缺少会话 cwd 的调用会直接失败，而不是回退到配置的根目录。

## 接口

- `ctx.sandboxPolicy.resolve({ session?, mode?, parent? })`：解析一项完整的逐调用策略。显式批准的模式优先于外层执行已注册的提权（`parent`），后者又优先于会话最后一条 `sandbox/mode` 事件，再优先于 `defaultMode`；生效中的实例上限会对结果封顶；会话不可变的 `cwd` 会先按文件系统语义规范化，再成为 `workspaceRoot`，否则使用配置的回退值。规范化先于词法归一化，因此 `symlink/..` 与进程工作目录解析保持一致。
- `ctx.sandboxPolicy.defaultMode`／`ctx.sandboxPolicy.workspaceRoot`：`resolve()` 使用的部署默认值与回退根目录。
- `ctx.sandboxPolicy.registerExecutionMode(token, mode)`：把一次已批准的沙箱提权限定在一个外层执行之内：其嵌套调用以该 token 作为 `parent` 传入，无需再次询问即可解析到已批准的模式。该授权只存在于运行时，从不改变会话常设策略，绝不会到达其他会话、后续执行或子代理；调用方执行返回的释放函数即告结束，并始终受 `limitMode` 封顶。`run_code` 在提权程序运行期间注册它；bash、pwsh、write 与 edit 转发各自的 `parent` token。
- `sandbox:policy`：直接派生自 `resolve({ session })` 的请求时缓存安全上下文贡献。它说明该模式中与具体能力无关的文件操作约定，以及 `workspace-write` 下规范化的会话工作区；工具归属方仍负责特定于操作的拒绝与升权引导。
- `effectiveSandboxMode(events)`：会话 `sandbox/mode` 事件的纯 fold（最后一次切换胜出，没有则为 `undefined`），在 `resolve()` 内使用。
- `setSandboxMode(session, mode)`：逐会话覆盖的唯一写入路径：恰好追加一条 `sandbox/mode` 事件。切换本身就是事件；不会在带外修改模式。
- `SANDBOX_MODES`：所有模式，用于选项展示与运行时验证。

可选的 `./invariant` 配套组件会拒绝伪造的持久 `sandbox/mode` 事件，只要其值不在该封闭词汇中；Session 与其配套组件负责相关存储与核心执行封闭规则。[`dsh-context-snapshot`](../../context/context-snapshot/README.md) 会将组装后的运行时上下文快照记录为一条带来源的 `user/message`，因此无需内存中的「上次告知」镜像，也能重建确切的策略输入。

## 逐会话存储

运行时切换是在对应会话日志中追加的一条 `sandbox/mode` 事件。`effective = explicit grant ?? fold(events) ?? deployment default`，因此覆盖会通过回放跨重启保留，两个会话也绝不会看到彼此状态。工作区标识无需自己的事件：根是会话的有效工作目录，每次解析时从已组合的 [`working-directory`](../../session/working-directory/README.md) service 读取，未组合时取 header `cwd`（[决策](../../../.agents/notes/implemented/architecture/2026-12-29-write-root-follows-effective-directory.md)）。该事件仍只进入日志；在下一次请求前，归属方会将当前事实贡献给运行时上下文快照。

## 注册会话的可写目录

插件通过自己的持有上下文调用 `ctx.sandboxPolicy.registerWritableRoot(session, directory)`，把一个物理绝对目录加入该存活会话的 `workspace-write` 权限。方法返回确切的 Cordis effect disposer；插件卸载或显式释放只移除该次注册。重复注册与已配置的授权彼此独立。把会话级插件挂到 Agent 的上下文之下，其 effect 也会随 Agent 一并结束。授权前先在执行主机上准备好目录；与已配置根目录相同的路径检查会逐一生效。

注册与释放只影响后续的策略解析和下一个模型请求记录的上下文。其他会话与无会话调用不会得到该授权。授权不随会话历史保存或继承；恢复或分叉出的会话需要重新注册。已解析的操作与常驻进程保留其原有权限，包括注册已被移除的目录。要使用当前授权需启动新进程。`read-only` 保持只读，且在 Windows 上额外目录只经 fs `write`/`edit` 工具检查生效——进程提供者拒绝额外根目录，也不改动任何按目录的 SID 或 ACL 条目。

## 模型体验

### 当前文件沙箱策略

#### 模型看到的内容

每个 agent 会话的当前运行时上下文快照中都有一项 `sandbox:policy` 贡献。它不枚举已装载的能力。工具插件继续负责操作与升权引导，批准策略单独贡献给同一份快照，计划引导仍由 `dsh-plan-mode` 的系统段落管理。

##### 只读

```markdown
Current DSH file policy: read-only. Any available operation enforced by the DSH file sandbox cannot modify files in the standing mode. Do not refuse a required modification from this policy alone: try an available tool normally and follow any denial and escalation guidance it returns.
```

##### 工作区写入

```markdown
Current DSH file policy: workspace-write. Any available operation enforced by the DSH file sandbox may modify files under the session workspace: "<workspace root>". Some platform temporary areas may also be writable.
```

##### 完全访问

```markdown
Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations.
```

#### Token 影响

首次请求和有效策略每次变化时增加一条简洁的持久上下文消息；未变化的请求不增加内容。`workspace-write` 只携带规范化的会话工作区路径；平台特定的临时路径会以摘要表述，不会加入依赖主机的字节。

#### KV Cache 影响

模式切换时，稳定的系统提示词仍逐字节相同。变化后的上下文快照（完整或部分）会追加到保留的历史之后，从而保留此前已缓存的前缀；后续未变化的请求会复用该保留快照。

## 已知限制与暂缓事项

- **每个会话只有一个主要工作区根目录**：策略解析会话的有效工作目录；额外可写目录经 `additionalWritableRoots` 携带，绝无第二个工作区根。
- **仅限文件操作模式**：`SandboxMode` 管控文件操作；网络和进程策略不在其词汇中，因此这里没有限制它们的旋钮。
- **有意概述临时区域**：强制执行后端会授予不同的平台临时区域，这些区域在策略解析后才会选定，因此无法在当前上下文中如实枚举。
