# Agent Note: 子代理的直接委派参数与策略准入

Status: implemented

[English](2026-12-29-subagent-delegation-parameters.md) | 中文

## 问题

Child Profile 曾是塑造子级的唯一方式，一次性的委派也得先定义一个具名 Profile，而 `subagent` 工具只接受描述、提示词、等待模式和 Profile id。Profile 在定义时就冻结目录，且必须留在父级 cwd 之内，不认识沙箱模式，也只复制父级的显式沙箱覆盖——父级按部署默认值以 `read-only` 运行时，子级什么都不记录，之后在哪种默认值下运行就跟随哪种。目录权限只有词法层面的约束：没有任何规则把子级的模式和目录与委派父级所持有的权限挂钩。

## 决策

**统一输入。** `ChildDelegationParams` 列出适合单次委派的八个 Profile 字段：`workspaceCwd`、`sandboxMode`、`tools`、`skills`、`mcpServerIds`、`supervisionMode`、`maxDepth` 与 `maxTokens`。`subagent` 工具以 Profile 自己的参数名接受它们，且只对声明 `supportsChildProfile` 的提供方开放，因此外部 agent 提供方的 schema 保持不变。模型路由、子 Profile 授权和调度优先级仍只在 Profile 中；按次选择模型继续被[控制工具决定](../architecture/2026-12-13-subagent-control-tools-and-the-session-split.md)否决。

**委派时逐字段解析。** `resolveChildDelegation(parent, profile, params)` 对每个字段依次取本次调用的值、具名 Profile 的值、父级自身的值。只传参数而未指定 Profile 的调用得到按次生成的 `adhoc` Profile，它由父级的 grant 构造：配置的提供方与父级的模型路由。默认 grant 镜像父级——它可见的工具、经 `skills.snapshot({ scope: parent })` 得到的 Skill、由其工具名派生的 MCP 服务器，以及它的有效目录——因此省略的字段是继承，而不是一无所授。

**对照父级当前策略的准入。** `assertChildAdmission` 在服务的两个入口 `start` 与 `startContinuable` 都会运行，任何调用方都绕不过。只读父级只能委派只读子级。`workspace-write` 父级可在自身解析出的根之内委派 `workspace-write` 子级，或在任意目录委派只读子级。`danger-full-access` 父级可委派任何模式与目录。只读子级可在任何目录工作，因为它在哪里都不能写。目录必须存在且可进入。准入只在创建时运行：续跑和恢复从不重新准入，这正是把子级权限固定在创建时刻的含义。

**有效模式继承。** `captureDelegatedPolicyOverrides` 为子级写入 Profile 请求的模式，否则写入父级的有效模式——它的覆盖，或它运行所处的部署默认值——因此子级日志始终拥有这份快照。这扩展了[策略继承决定](2026-07-25-subagent-policy-inheritance.md)，后者只复制显式覆盖。子级的 header cwd 是 Profile 的目录，否则是父级的有效目录。

**Profile。** `sandbox_mode` 加入 `subagent_profile_define`；`workspace_cwd` 接受绝对路径或相对父级有效目录的路径，落点由准入判定。省略的模式在已存储的 Profile 上保持缺省，在每次委派时决定，因此父级之后的切换会在它下一次委派时得到尊重。

## 考虑过的替代方案

**在 `childProfile` 之外再加一条请求通道。** 续跑、持久 descriptor、冷恢复和子级 setup 都要各自长出第二条路径。合并为一份 Profile 则全部复用。

**继续只复制显式覆盖。** 父级按部署默认值以 `read-only` 运行时子级什么都不记录；方案要求的是有效值。否决。

**只在 Profile 定义时枚举父级的 Skill 与 MCP 服务器。** 父级的词表可能在定义与委派之间变化；grant 对每个父级绑定一次，每次解析在其上收窄。否决。

**只做词法的目录校验。**「任意可用目录」必须存在。否决。

**把按次 Profile 注册进父级命名空间。** 会让 `subagent_profile_list` 充斥模型从未命名的条目。否决。

## 后果

支持 Profile 的提供方——spawn 与 fork——的 `subagent` schema 多出八个可选参数；ACP 和其他外部 agent 提供方不变。省略 `skills` 或 `mcp_server_ids` 的已存储 Profile 现在继承父级的集合，而此前什么都不授予，这一放宽仅限启用了 Profile 工具的组合。在已组合沙箱策略的环境里，每个子级现在都会记录一条 `source: 'delegation'` 的 `sandbox/mode` 事件，未切换父级的子级也包括在内，因此无密钥快照已刷新。子级的模式在委派时固定，即使它恰好等于当时的部署默认值；之后对该默认值的修改不会触及已恢复的子级。

## 测试

`packages/subagent/subagent/tests/profile.spec.ts` 钉住每种父级模式下的准入规则、无策略时 grant 根的约束、对具名 Profile 与 `adhoc` Profile 的逐字段合并，以及目录必须存在的要求。`packages/subagent/tool-subagent/tests/delegation-params.spec.ts` 驱动真实工具：按提供方公布的 schema、交给提供方的已解析 Profile、对具名 Profile 的合并、每一条准入拒绝都在任何子级启动之前发生，以及参数校验。`continuation-inheritance.spec.ts` 与进程内驱动套件钉住未切换父级的 spawn 与 fork 子级所写入的 `sandbox/mode` 事件。`examples/headless-agent/tests/subagent-inheritance.snapshot.ts` 与 ACP 子级 schema 场景钉住装配后的行为。
