# Agent Note: 会话中可变的事实走 runtime context

Status: implemented

[English](2026-12-14-session-mutable-facts-ride-the-runtime-context.md) | 中文

Scope: `packages/core/system-prompt`、`packages/preset/environment`、`packages/mcp`

## 问题

一个会话有两块提示词平面。系统提示词按每次请求组装，并作为该会话的 request header 记入日志，因此它一旦变化，缓存前缀就从第一个变化的 token 起被替换。runtime-context 平面把事实发布为持久的 user 角色快照，事实变化时，正在运行的会话会在下一步收到更新。有两类会话中可变的事实放错了平面。

environment 区块以 `This session started in {{cwd}}; the working directory can change during the session.` 结尾，而 `working-directory:current` 上下文已经在每份快照里说明当前目录。同一个目录被说了两遍，而变化之后只有快照会跟着更新。

MCP 服务器 instructions（`mcp:<owner>`）和可达服务器列表（`mcp-resource-servers`）是提示词区块。会话首次请求之后才连上的服务器会改写该会话的系统提示词，而 instructions（每台服务器最多 32 KiB）则占在每次请求的前缀里。

## 决策

**会话内保持不变的内容进系统提示词；可能变化的内容走 runtime context。**

**environment 区块只说明机器。** `environment:facts` 的文本是 `You are working on the machine <machine> (<os>[ with a <userland> userland]).`，不引用任何 prompt 变量。工作目录只由 `working-directory:current` 说明一次；`{{cwd}}` 变量继续注册，供 persona 模板使用。

**MCP instructions 与服务器列表是上下文。** `registerServerContext` 注册 `mcp:<owner>`，`dsh-mcp-resources` 注册 `mcp-resource-servers`，都经由 `systemPrompt.context()`，沿用它们作为区块时的顺序 60。两者都随会话当前的 runtime-context 快照送达；instructions 到达、变化或消失，都在下一步发布。

**`PromptContext` 上的 `interpolate: false`。** 外部文本在上下文平面上像在区块平面上一样逐字保留花括号：该标记随 `AssembledContext` 传递，`renderContextSections` 只跳过带标记的上下文。

本决定收窄了 [MCP runtime —— 资源、服务器 instructions、作用域可见性](../feature/2026-09-20-mcp-resources-instructions.md) 与 [作为静态 system-prompt 区块的环境事实](../feature/2026-09-26-environment-facts-section.md)：其中的检测、资源、可见性与上界都不变，移动的只是承载 instructions、服务器名称和工作目录的平面。

## 考虑过的替代方案

- *目录那句两处都保留。* 同一个事实的两处表述在目录变化后会互相矛盾；快照才是跟着变化的那一个。否决。
- *MCP 留在系统提示词里。* 按步组装本来就会把迟到的连接带进下一次请求，所以什么都不会丢——但每次迟到的连接、带着新 instructions 的重连或排除都会改写缓存前缀，而 instructions 作为前缀 token 在每次请求中都要付出。否决。
- *给 instructions 文本转义花括号，而不是给上下文加 `interpolate`。* 提示词没有转义语法，也无法要求外部服务器使用一种。否决。
- *现在就为可变的工作目录与 MCP 集合搭建会话绑定机制。* 两块平面都是按步求值的，变化无需新的状态持有者就能到达正在运行的会话。在有消费者特意于会话中途切换它们之前，什么都不建。

## 后果

迟到的连接、带着不同 instructions 的重连或被排除的服务器，都会在下一步以快照更新的形式到达正在运行的会话，而系统提示词在整个变化前后逐字节相同。目录只说明一次。已交付的区块不再使用 `interpolate: false`；该标记仍留在 `PromptSection` 上，供透传文本使用。

`includeRuntimeContext: false` 现在会把 MCP instructions 与服务器名称连同其他上下文一起隐藏；关掉 runtime context 的部署会失去它们。只要贡献方的名称集合变化——首次出现的 instruction、某台服务器离开——快照更新就是完整重发，因此迟到的服务器要付出一整条 runtime-context 消息；只有文本原地变化才是部分更新。没有 keyless 快照场景配置 MCP 服务器，所以 MCP 这一半由包测试钉住，而不是快照套件。

## 测试

`packages/core/system-prompt/tests/system-prompt.spec.ts` 展示带标记的上下文在一个被插值的上下文旁边逐字透传。`packages/mcp/mcp-client/tests/server-context.spec.ts` 跑一个真实的 agent loop：服务器列表出现在首份完整快照里，会话中途出现的 instructions 在下一步重新发布快照，变化的 instructions 以部分更新到达，三次请求的系统提示词完全相同。`packages/mcp/mcp-user-config/tests/generation-composition.spec.ts` 与 `packages/mcp/mcp-client/tests/resources.spec.ts` 经由已交付的 row 和一台真实的 stdio 服务器，把 instructions 与服务器名称放在 runtime context 里、系统提示词之外。`packages/preset/environment/tests/environment.spec.ts` 在没有注册任何变量的情况下渲染该区块；keyless、Web 与 headless 快照带着缩短后的系统提示词。
