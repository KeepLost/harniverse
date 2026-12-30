# @deepseek-ai/dsh-session-resume

[English](README.md) | 中文

Host 重启后的会话级续跑。用户在每个会话中用 `/resume off`（默认）、`/resume ask` 或 `/resume on` 选择 Host 重启中断该会话最新一轮工作后的行为。该选择记录为持久化的 `resume/mode` 事件，没有全局设置。Host 启动时，插件恢复每个带有运行标记且最新一轮被重启中断的会话：模式 `on` 发送有日志记录的继续指令，模式 `ask` 记录一个问题，由浏览器以「继续」或「不继续」作答，模式 `off` 不做任何事。子代理会话永远不会被续跑。

## 模式

| 模式 | 重启中断会话最新一轮工作之后 |
|---|---|
| `off`（默认；未显式选择的会话均为此模式） | 不做任何事。用户打开会话后手动继续。 |
| `ask` | Host 在会话日志中记录一个 `resume/asked` 问题。对话中的卡片询问是否继续；「继续」和「不继续」都记录一条 `resume/decided` 答复，只有「继续」会发送继续指令。 |
| `on` | Host 不经询问直接发送继续指令。 |

`/resume` 回复当前模式，`/resume <mode>` 记录模式（最后一条事件生效），未知模式在本地被拒绝。`/resume continue` 和 `/resume dismiss` 回答一个待处理的问题，它们正是浏览器卡片提交的命令行。Web 客户端包 [`@deepseek-ai/dsh-client-ui-session-resume`](../../client/ui-session-resume/README.md) 在单独输入 `/resume` 时提供选择器，并在输入框上方显示问题卡片；两者都通过命令写入，因此每一项决定都由本包负责。

## 运行标记与启动扫描

`session_resume` 存储域为每个最新一轮开启时模式为 `ask` 或 `on` 的普通会话保存一个 `running` 标记。除 Agent 被释放之外的任何原因产生的 `turn/end` 都会移除标记；某一轮尚未结束时把模式改为 `ask` 或 `on` 会写入标记。插件启动时在后台运行的扫描只读取标记，从不读取日志。

对每个标记，扫描解析该会话：复用已有的 Agent，冷会话则在 `ctx.agents.withoutInitiator` 中通过 `ctx.agents.resume` 按其记录的 Agent Profile 和模型恢复。随后由最新一轮的边界决定结果。尚未结束的一轮、以 `interrupted` 结束的一轮（会话加载时由持久化修复补记），或因 Agent 被释放而取消（`aborted`）的一轮视为中断；已完成、失败、受阻或被用户停止的一轮不算，其标记被丢弃且不发送消息。已经在运行的会话保留标记且不会收到任何消息。恢复最多同时处理两个会话；单个会话的失败只记录日志，不影响其他会话；被另一个 Host 进程占用的会话保留标记；已不存在的会话的标记被丢弃。

`resume` 会话投影向浏览器传递 `{ mode, pending }`：从 `resume/asked` 起到 `resume/decided` 答复或下一次 `turn/start` 之前，`pending` 为 true，因此未作答的问题会在后续重启后保留，并在用户开始新一轮后消失。

## Model Experience

### 继续指令

#### 模型看到什么

Host 续跑的每个会话在持久化修复结束中断的一轮并为其未完成的工具调用补齐结果之后，收到一条来源为 `{ kind: 'session-resume' }` 的 `user/message`。

##### 继续消息

```markdown
The Harness was restarted while you were working in this session. The user wants you to continue the previous work. Review the conversation, check the outcome of any interrupted tool calls before repeating them, and continue from where you stopped. Subagents that were running were interrupted too and will not reply on their own; continue them or delegate again if you still need their results.
```

#### Token 影响

该消息为被续跑的会话增加约 80 个输入 token，并开启新的一轮，其请求与其他轮次一样发送完整保留的历史。

#### KV 缓存影响

该消息追加在现有历史之后，因此前缀仍可复用；当配置发生变化时，被续跑的 Agent 的系统提示词和工具可能与中断的进程不同，这会从该点起使复用失效。

## Known Limitations and Deferred Work

- **标记滞后** — 崩溃前片刻才开始的一轮可能尚无持久化标记，因此不会被续跑。恢复失败不会重试。
- **写者归属检测** — 只有当恢复本身需要会话的写入租约时，才能检测到另一个 Host 进程持有的写者；在后续写入时才暴露的租约占用会把标记留给该轮自身的事件处理。
- **不回收冷会话** — 扫描冷恢复的会话在其续跑一轮结束后仍保留在 Agent 注册表中。
- **Headless 组合** — 该插件仅由 Web 配置挂载；没有它的组合中的会话没有模式，也永远不会被续跑。
