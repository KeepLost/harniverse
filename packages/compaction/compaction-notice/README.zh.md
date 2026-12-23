# @deepseek-ai/dsh-compaction-notice

[English](README.md) | 中文

每次已提交的压缩之后给模型的一条告知，无论压缩由什么触发：自动压力、上下文溢出恢复、模型自己调用 `context_compact`，还是用户敲 `/compact` 命令。告知只陈述一个事实和三个数字——会话刚被压缩、压缩后上下文的 token 数、路由通告的上下文窗口上限，以及目前已用占该窗口的比例。它不提出任何建议，也不点名任何动作。它唯一的目的，是让模型知道发生了压缩、还剩多少余地。

## 契约

- **每次已提交的压缩一条告知。**不带 `error` 的 `compaction/end` 在会话 surface 上记录一条告知。失败的压缩不记录；前一条告知仍在等待时又发生压缩，后一条取代前一条。
- **落位。**告知紧随压缩落地，因此其后的第一个请求就带上它，先于运行时上下文快照以及系统随后重新加入的其他内容。唯一的例外是在工具调用内部运行的压缩：任何内容都不能插在工具调用与它的结果之间，所以这条告知紧随该步的 `step/end` 落地，仍先于下一个请求。空闲的 agent 永不会被唤醒。
- **数字。**上下文大小是 [`token meter`](../../llm/token-meter/README.md) 在压缩提交时测得的占用：最近一次完整模型请求的 provider 用量，加上此后 surface 的变化；没有可用用量时取启发式估算。窗口取自最新 `request/context` 的 `contextWindow`；路由未通告时写出 `Context window limit: not known.`，不给比例。比例是大小除以窗口，保留一位小数。
- **来源。**告知是一条 `user` 角色消息，source 为 `{ kind: 'plugin', plugin: '@deepseek-ai/dsh-compaction-notice', form: 'system-injection', usedTokens, contextWindow? }`。包不变量拒绝这样的自有告知：数字不是整数计数、之前没有任何已提交的压缩（从窗口恢复的日志视为已压缩），或者落在仍欠工具结果的步骤里。

## 组合

```yaml
- name: '@deepseek-ai/dsh-compaction-notice'
```

无配置。与压缩后端和 token meter 挂在一起（base 组合已如此）。

## 模型体验

### 压缩后告知

#### 模型所见

一条 user 角色的 system 注入：它声明自己是系统通知而非用户消息，陈述会话刚被压缩，并给出压缩后的上下文大小、上下文窗口上限，以及已用比例。大小在压缩提交时测得，先于系统此后注入的任何内容，文本也写明了这一点。路由未通告窗口时，以 `Context window limit: not known.` 代替上限与比例。

##### 告知模板

```markdown
System notice, not a user message, injected automatically by the system: this conversation was just compacted. Context after compaction: ~<usedTokens> tokens, excluding what the system injects after this message. Context window limit: <contextWindow> tokens, <share>% used.
```

#### Token 效应

每条告知花费其自身的一段短文本，每次已提交的压缩一次。

#### KV 缓存效应

只追加：告知在压缩的替换之后并入对话尾部，其前缀保持可复用。

## 已知限制与后续工作

- **大小是估算值**——它锚定在最近一次模型请求的 provider 用量上，并以启发式方式为 surface 重新计价，因此分词器不一致会让数字和比例一起漂移。
- **此后的上下文不在计数内**——运行时上下文快照以及系统在告知之后加入的其他内容，按设计被排除在外；下一个请求比所述大小恰好多出这些内容。
- **告知永不重放**——它在压缩于本进程提交时写入，因此若会话在一次没有留下告知的压缩之后被重新打开，即两次写入之间发生崩溃，就不会有告知。
