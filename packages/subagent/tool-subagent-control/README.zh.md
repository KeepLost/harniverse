# @deepseek-ai/dsh-tool-subagent-control

[English](README.md) | 中文

全局具名的 `subagent_message` 与 `subagent_interrupt` 工具：`ctx.subagents` 之上的薄适配层。绑定提供方的 [`@deepseek-ai/dsh-tool-subagent`](../tool-subagent/README.md) 实例为每种传输各注册一个委派工具；本包单独加载，只注册一份共享的控制工具，因此多个委派工具不会注册出重复的全局控制。出厂的 standard、code、cordis 与 orchestrator 预设都把它挂在 `tool-subagent` 旁边。读子代理不是它的职责：模型用 `session_search`（`parent_session_ids: ["current"]`）列出自己的子代理，用 `session_inspect` 读其中一个。

这两个工具不做生命周期路由——驻留、冷恢复与打断授权都属于 subagent 服务。`subagent_message` 把 `exec.agent` 作为授权投递的那个精确的 live 直接父代理传入，并把消息来源记为 `{ kind: 'coordinator', senderSessionId: parent.id }`；服务保留这个来源，但从不把它当授权。工具转发自己的执行信号，该信号只管到收件箱接受为止。正在干活的子代理在下一步读到消息，因此消息可以改变它正在进行的那一轮；空闲的子代理则以它开始新的一轮。嵌套的后代会被拒绝。

`subagent_interrupt(subagent_id)` 把 `exec.agent` 作为 `ctx.subagents.interrupt()` 的精确 live 祖先授权传入：目标可以是直接子代理，也可以是更深的后代；由服务而不是本工具，按目标 Activation 记录的谱系核对调用方。只有目标当前这一轮停止（`keepInbox`）：已排队的消息保持停泊，直到之后的一次 `subagent_message`；它已发布的后代继续运行；这个子代理仍可用于后续消息。停止请求一经接受，调用就返回，不等目标静止；目标不存在或已经结束，视为一次被接受的空操作。

## 模型体验

### 工具 schema

#### 模型看到的内容

生成的 [schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-subagent-control)：`subagent_message` 接受 `subagent_id` 与 `message`，并说明正在干活的 subagent 会在下一步读到消息；`subagent_interrupt` 只接受 `subagent_id`，并说明只有当前这一轮停止。

#### Token 影响

父代理的每次请求承担固定的 schema 成本。

#### KV Cache 影响

前缀稳定；schema 不会在运行时变化。

### 消息结果

#### 模型看到的内容

接受时返回 `message delivered to subagent <subagent_id>`；规范化输出带上被接受的 `messageId`。失败——未授权或未知的子代理、嵌套的后代、无法恢复的缺少描述符的子代理，或准入被拒——是一个错误结果，消息**没有**被投递。

#### Token 影响

每次调用一条简短确认；子代理的回复从不经本调用返回，而是在子代理那一轮结束时作为通知到达父代理。

#### KV Cache 影响

只追加；新出现的内容跟在可复用的请求前缀之后，不会让已有的 KV cache 条目失效。

### 打断结果

#### 模型看到的内容

接受时返回 `interrupt requested for subagent <subagent_id>`。未授权的调用方——自己、兄弟、过期的或非祖先——会得到一条点明拒绝原因的错误结果；目标不存在或已结束时，仍然渲染这条接受行。

#### Token 影响

每次调用一条简短确认；被打断那一轮的中止只在子代理自己的记录里可见。

#### KV Cache 影响

只追加；每条结果都跟在可复用的请求前缀之后。

## 已知限制与暂缓事项

- **已投递的消息没有独立的结果** —— 接受只返回它的收件箱 `messageId`；子代理的工作落在持久的子会话里，从不经本工具回收。
- **消息只能到达直接子代理** —— `subagent_message` 拒绝嵌套的后代；只有 `subagent_interrupt` 能触达更深的 agent。
