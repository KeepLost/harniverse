# @deepseek-ai/dsh-tool-hooks

[English](README.md) | 中文

面向模型的三作用域 hook 管理:`hook_add`、`hook_remove`、`hook_list` 负责安装、移除、列出位于 `session`(仅本会话,保存在会话日志并被子代理继承)、`workspace`(此仓库内所有会话,保存在从会话目录向上到仓库根的最近一份项目 hook 文件)或 `global`(此用户所有会话)作用域的 hook——模型全程看不到文件路径或 Claude-Code 方言。

hook 是一条在生命周期节点(工具调用前后、每个提交的 prompt、会话启动、回合停止边界、子代理开启/关闭)自动运行的 shell 命令,可对智能体进行门控、增强或观察:拒绝或转人工审批一次调用、注入上下文,或仅做记录。任何作用域都自下一个匹配事件起生效——会话中途、无需重载。`pre_tool`、`post_tool`、`prompt_submit`、`stop` 处的运行以 `hook/invoked` + `hook/result` 落入会话日志;分离的生命周期节点不记录。

只有在 supervised 会话里才能增删 hook。执行器在每个挂点把会话层折出来并排在一切文件源之前(特异性序 `session → user → project → plugin → policy`)。unsupervised 会话里,hook 是用来约束智能体而不是为它服务的:`hook_add` 与 `hook_remove` 在其中拒绝所有作用域,并说明这是系统规则而非任何用户的决定,因此无人值守运行的会话无法重新武装、禁用或改写自己的门禁。会话级 hook 仍是持久会话状态(`hook/config` 快照事件,末事件胜)。

模型面不暴露方言:平实的事件名(`pre_tool`、`prompt_submit` 等)、可选的 `matcher`、命令本身,以及一个简单的 stdout 契约(`{"action":"deny"|"ask"|"allow","reason":…}`、`{"context":"文本"}`)。`matcher` 按工具名筛选 `pre_tool` 与 `post_tool`、按来源筛选 `session_start`:`bash` 或 `bash|pwsh` 这类平实名字按精确匹配,其余都是不锚定的正则表达式。内部实现上,每个受管条目把真实命令存放在 `run` 字段(会话条目经适配器 argv 内联传递),并经由唯一一个生成的适配器(`$DSH_HOME/hooks/tool-hooks-adapter.mjs`,按内容守护)执行——它在 stdin 上把平实事件名交给命令(`hook_event_name` 是 `pre_tool`,绝不是 `PreToolUse`),并把简单契约翻译成方言的 `hookSpecificOutput` 信封。以退出码 2 结束同样拦截,原因取 stderr;其余非零退出是非阻塞错误。同文件中的手写条目原样运行,以位置名(`pre_tool#1`)列出;每次重写都保留外来根键,写入是原子的(临时文件 + 改名)。

## 配置

```ts
import type { Config } from '@deepseek-ai/dsh-tool-hooks'
const config: Config = {
  maxHooks: 256,
}
```

## 组合

- 需要 `ctx.tools` 以及由 [`@deepseek-ai/dsh-hooks-claude-code`](../hooks-claude-code/README.md) 发布的 `ctx.hookExecutor`:这些工具会等待执行器,因此一个组合绝不会提供不会运行的 hook。每次调用都需要 agent 支撑会话,workspace 作用域还需要会话工作区目录。
- `hook_add`/`hook_remove` 为独占(重写一个存储);`hook_list` 并发安全。
- 由 `standard`、`cordis`、`code` 三个 agent 预设的 `hooks` 组与桥一起挂载,位于 `hookExecutor` 领域内。`maxHooks` 分别限制每个作用域存储保留的 hook 组总数——受管加手写——默认 256:会话折叠、工作区文件、全局文件各自计数。

## Model Experience

### Tool schemas

#### What the model sees

The model sees the [three generated hook schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-hooks): `hook_add`, `hook_remove`, and the read-only `hook_list` contract. An install carries a stable `name`, one of seven plain `event` values, a `scope` of `session` (the default), `workspace`, or `global`, an optional `matcher`, the `command`, and an optional `timeout_seconds`; no file paths or dialect terms appear anywhere. The schema text states that hooks change only in a supervised session.

#### Token effect

Three fixed schemas are sent on each request while the plugin is mounted.

#### KV Cache effect

Prefix-stable while tool visibility and definitions are unchanged.

### Tool results

#### What the model sees

Each call returns one JSON document. A session change reports the scope, the added or removed hook's view, and the effect note (`runs from the next matching event; an in-flight invocation is unaffected`). A workspace or global change adds `approved`: `true` when the file keeps running; `false` with a note when the file had changed since the user approved it, in which case none of its hooks run until the user runs `/hooks approve`. `hook_list` groups the hooks as `session` (with a `changeable` gate state), `workspace` (with its `approved` state), and `global`. A refusal is system-voiced and tells the model to report the wanted change to the user: `blocked by the system: hooks can be added or removed only in a supervised session …`.

#### Token effect

Results are small fixed-shape documents; `maxHooks` bounds how large each scope's listing can grow.

#### KV Cache effect

Append-only result text follows the reusable request prefix and does not invalidate earlier cache entries.

## Known Limitations and Deferred Work

- 受管条目经适配器为每次 hook 调用增加一个 `node` 进程;手写方言条目原样运行、零开销。
- 审批绑定整个文件——已审批文件中任何一处手工改动都会让其中所有 hook 失效,直到用户再次运行 `/hooks approve`。
- 子代理在启动时一次性继承;父级之后的变更不会传播到运行中的子代理,已带有任何 `hook/config` 事件的子代理绝不会被重新下种。
- hook 命令经宿主 shell 服务的引号规则运行;带内嵌双引号的路径仍然是病态的,对手写 hook 一直如此。
