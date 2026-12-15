# @deepseek-ai/dsh-context-nudge

[English](README.md) | 中文

基于非唤醒 [`agent.inject()`](../../core/agent/README.md) 收件箱的阈值门控上下文压力提醒。当会话保留历史跨越绝对 token 阈值时,插件排入一条面向模型的提醒,建议调用 `context_compact`;增长超过可配置增量后再投递下一条。空闲驱动让提醒保持待定,直到下一条用户提示或 steering 到来;运行中的驱动在最近的步边界领取——提醒永不唤醒已停止的 agent。

触发刻意只用 token 数:巨大窗口的模型获得主动回收引导;小窗口模型永远够不到阈值,维持自动压力压缩与人类 `/compact` 命令。工具目录中没有 `context_compact` 的 agent(例如 Code preset)不会收到提醒。

## 契约

- **首次提醒**在测量保留占用达到 `thresholdTokens` 时触发。
- **间隔**要求距上次投递或上次已提交的压缩至少增长 `refireDeltaTokens`，且绝不会早于 `thresholdTokens`。
- **压缩**即最新的提醒基准：已提交的 `compaction/end` 把间隔重新锚定在压缩留下的占用上，撤回所有仍排队、且测量的是被移除历史的提醒，并且绝不会自己报告缩小后的会话。驱动已为压缩落地的那一步边界领取的提醒，会在该步记录之前被撤回。失败的压缩不改变任何状态。
- **迟滞**在压缩之外、占用落回 `lastFireTokens − refireDeltaTokens` 及以下时重新武装首次规则。
- 测量在持久 surface 边界(`user/message`、`assistant/message`、`tool/result`、已提交的 `compaction/end`)搭乘共享 token meter；替换检查点只是该边界的前一半，要等它的 `compaction/end`；插件自身待定提醒被排除,投递不会自我再触发。
- **窗口容量**读自最新的 `request/context` 事件：提醒会写明路由通告的 `contextWindow`；路由未通告容量时，明确写出“未知”，而不是静默省略。
- 每条提醒在其消息 source 上记录 `measuredTokens` 与 `thresholdTokens`;包不变量拒绝任何记录测量低于阈值的自有提醒。

配置来自插件组合 config,运行时覆盖走 `compaction` 设置命名空间(`nudgeEnabled`、`nudgeThresholdTokens`、`nudgeRefireDeltaTokens`,在 Web 设置压缩卡上暴露)。非法覆盖——增量不小于阈值或非正数值——上报一次后被忽略,回退组合默认值。

## 组合

```yaml
- name: '@deepseek-ai/dsh-context-nudge'
  config:
    thresholdTokens: 120000
    refireDeltaTokens: 20000
```

与注册了 `context_compact` 的组合挂载在一起(base 组合已如此)。

## 模型体验

### 上下文压力提醒

#### 模型所见

一条 user 角色 system 注入：它声明自己是系统通知而非用户消息，把当前占用与路由通告的上下文上限并列写出，使剩余余裕一目了然，并把 `context_compact` 作为可选项提出——不必立刻压缩。路由未通告容量时，中间的分句改为 `; the context window limit of this model is not known here`。它随其后自然到来的请求进入——空闲会话在用户下一条提示之后,运行中会话在下一步边界。

##### 通知模板

```markdown
Context notice from the system, not a user message: the conversation is ~<measuredTokens> tokens and this model's context window holds at most <contextWindow> tokens. When older spans are no longer needed verbatim, you can call context_compact to reclaim context: outline: true lists the positions and from/to compacts one span; there is no need to compact right away.
```

#### Token 效应

每条提醒花费其自身短文本。提醒按构造稀少:每次阈值跨越一条,加上每次配置增量一条;压缩落地的那一刻没有提醒。

#### KV 缓存效应

被领取的提醒追加在对话尾部;其前缀保持可复用。

## 已知限制与后续工作

- **无 provider 认定用量**——占用是共享 meter 的估算,非 provider 账目;两者可能随分词器漂移。
- **仅绝对阈值**——窗口相对阈值已被设计否决:绝对阈值同时充当模型级门槛(见上游 Agent Note)。
- **无按 agent 覆盖**——策略全局;按 profile 调优保留为组合事务,直到出现消费者需要。
