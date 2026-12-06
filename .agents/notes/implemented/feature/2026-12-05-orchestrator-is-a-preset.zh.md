# Agent Note: 编排者是一个 preset，不是一套 team 基底

Status: implemented

[English](2026-12-05-orchestrator-is-a-preset.md) | 中文

## 问题

一个协调多个工作者的 agent 需要三样它原先没有的东西：无法亲自做开发、能做开发的工作者，以及去委派而不是动手编辑的理由。仅凭一段提示词被告知“只协调”的模型仍然握着 Shell 与编辑器，早晚会用上它们。上游 Agent Teams 的答案——持久的 lead 与 teammate 名册、共享任务板、树内邮箱和会话 team 模式——在这里被否决，因为它是一套为已有子代理工具早已表达的东西另起的基底：`subagent` 启动工作者，结算通知在其中一个完成时唤醒父级，`session_message` 恢复已完成的工作者，`todo_write` 保存拆解。

有两个事实挡住了更小的答案。子 agent 通过 `composeFrom` 加入父方的常驻组装，所以由不含开发工具的组装构成的协调者，起的工作者也没有这些工具。而 `tool-fs` 把 `read`、`write` 与 `edit` 一同注册，所以只读的组装连 `read` 也一并放弃了。

## 决策

**`orchestrator` preset，加上委派上的一个字段。**

- [`tool-fs`](../../../../packages/fs/tool-fs/README.md) 获得 `readOnly`：该行只注册 `read` 与 `read_image`，不构建沙箱控制器，并拒绝与 `applyPatch` 并用。名册的组装目录认识这个开关：改动型成员在它之下不可见，已存储的成员选择也能编译回它。
- [`dsh-subagent`](../../../../packages/subagent/subagent/README.md) 接受 `SubagentStartRequest.preset`，即可继续 child 要运行的 agent preset。继续执行管理器在 child 的创建窗口之前 await `standingKeyFor(preset)`，因为加入是同步的，而 child 不能在仍在挂载的组装上发布；随后 `applyChildComposition()` 在窗口内调用 `AgentPresets.joinStanding(agentCtx, key)`。`childSessionMeta()` 把该 preset 记在 child 的 header 上，可继续描述符携带它（版本 4；版本 3 的记录读作运行在父方组装上的 child），冷恢复时重新加入同一个 preset。一次性启动、被种入父方历史的 child，以及同时携带 `preset` 与 `childProfile` 的请求都会拒绝它。
- [`tool-subagent`](../../../../packages/subagent/tool-subagent/README.md) 获得 `childPreset`，为一个实例的每次委派设置该字段。它在加载时拒绝已弃用的一次性生命周期、未组装 roster 的宿主，以及其 child 继承父方上下文的提供方。
- 随附的 `orchestrator` preset 是去掉开发行的 `standard`——没有 Shell、编辑器、补丁、worktree、MCP server、后台作业控件或 hooks——加上处于 `readOnly` 的 `tool-fs`，以及一个配置了 `childPreset: standard` 的 `tool-subagent` 实例。它的 persona 承载工作方法：理解、用 `todo_write` 计划、委派自足的任务书、只剩下等待时结束回合、通过另一个子代理验收，并汇报谁做了什么、如何验收。`autoContinueIncomplete` 保持关闭，好让编排者在工作者运行时得以停下。

没有新增工具名、服务、持久化任务板或收件箱。协调者是一个目录里没有干活工具的 agent；工作者是 `standard` 上一个普通的 agent。

## 考虑过的替代方案

**上游的 Agent Teams 基底。** 按既有结论否决：名册、任务板、树内邮箱、team 工具和会话模式——1,373 行源码加一套 UI——承载的是 `subagent`、结算通知、`session_message` 与 `todo_write` 对任何 agent 都已做到的事。

**只在 `standard` 的副本上改提示词。** 零代码，而且工作者立即可用，因为它们加入同一份组装。作为答案被否决：协调者仍握着 Shell 与编辑器，所以“不亲自开发”只是对模型的请求，而不是关于它所发请求的事实。它仍是在采用该 preset 之前试用这套方法的途径。

**在协调者自己的 agent 作用域里装一份工具白名单，底下是 `standard` 的完整副本。** 子 agent 不导入父 agent 的工具限制，所以工作者会保留整个目录。否决：又多一个包，其名单要么是 `standard` 一改名就坏的白名单，要么是默认放行每个新增改动工具的黑名单；而且组装文件不再陈述 agent 的目录。

**以 `subagent-dsh-sdk` 把工作者跑成进程外的 Harness 运行时。** 不改缝，因为这样的 child 自行组装。否决：每个工作者一个 Harness 进程，而进程内 child 与协调者共用一个进程。

**按 preset id 而不是按常驻 key 加入。** 实现期间否决：在调用方 `await standingKeyFor()` 与它的同步窗口之间，另一个会话可能启动同一 preset 的下一个代际，按 id 查找那时找不到已结算的挂载，会让一个调用方完全没做错的 child 失败。key 指名调用方确保过的那一个代际。

## 后果

名册多一个同步方法，子代理缝多一个可选请求字段和一次描述符版本升级，`tool-fs` 多一个开关，`tool-subagent` 多一个键。编排者无法运行命令或改动文件，它启动的工作者不会缺少这两样。代价列在 [dsh-subagent § Known Limitations](../../../../packages/subagent/subagent/README.md#known-limitations-and-deferred-work) 与[用户指南](../../../../docs/user/guide/orchestrator.md)之下：并行工作者共用一个工作目录，范围只靠任务书分开；工作者在委派时固定的沙箱内行动，提不了审批，由编排者转告限制；“已验收”总是指名跑过检查的那个子代理；preset 事后被删除的工作者继续运行，但无法恢复。未知的 `childPreset` 在第一次委派时才失败而不是加载时，因为 roster 异步解析 id。为 preset 存储的成员选择会编译回 `readOnly`，所以运营者一旦让只读行的一个改动型成员可见，就解除了该开关，其余仍隐藏的成员交给 adapter 的限制处理。

## 必需的验证

所触及的 `src` 逐文件 100% 覆盖。[`read-only.spec.ts`](../../../../packages/fs/tool-fs/tests/read-only.spec.ts) 在有与没有受限文件系统两种情形下，以 `readOnly` 驱动 `tool-fs`。[`mount.spec.ts`](../../../../packages/preset/agent-presets/tests/mount.spec.ts) 让 child 加入被点名的常驻挂载，并拒绝其余所有 key；[`composition.spec.ts`](../../../../packages/preset/agent-presets/tests/composition.spec.ts) 列出 `readOnly` 之下的改动型成员，并把已存储的选择编译回该开关。[`continuation-preset.spec.ts`](../../../../packages/subagent/subagent/tests/continuation-preset.spec.ts) 在两个夹具 preset 上运行继续执行栈：child 的请求携带被点名 preset 的工具，它的 header 与描述符记录该 preset，冷恢复重新加入它，而每一次拒绝都发生在 child 存在之前；[`profile.spec.ts`](../../../../packages/subagent/subagent/tests/profile.spec.ts) 读取版本 3 的记录，并拒绝点名了 preset 的版本 3 记录。[`child-preset.spec.ts`](../../../../packages/subagent/tool-subagent/tests/child-preset.spec.ts) 驱动真实工具以及加载时的每一项拒绝。[`web-agent-presets.e2e.ts`](../../../../apps/cli/tests/web-agent-presets.e2e.ts) 启动随附的 Web 组装：编排者的目录被钉为不含任何开发工具，其做法逐字钉住，而一次真实的 `subagent` 调用把 `bash`、`edit` 与 `write` 在 `standard` 上交给 child。在随附的 Web 组合上接真实模型开一个会话，是端到端证据：面对一个因缺少一个函数而测试失败的临时仓库，编排者按它的做法行事——只用 `glob`、`read`、`subagent`、`todo_write` 与 `present` 完成搜索、阅读、写入 `todo_write` 的计划、委派和汇报；`standard` 上的一个工作者用 `bash` 复现失败、用 `edit` 加上函数并看着套件通过；第二个工作者把检查再跑了一遍；套件最终通过。
