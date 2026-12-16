# Agent Note: 上下文提醒绝不描述一段已被压缩缩小的对话

Status: implemented

[English](2026-12-16-context-notice-rebases-at-compaction.md) | 中文

- Date: 2026-12-16
- Scope: `@deepseek-ai/dsh-context-nudge`
- PR: pending (this note ships with the fix)

本注记扩展了[上下文管理套件](../feature/2026-09-16-context-management-suite.md)的投递规则；其中阈值、非唤醒收件箱与工具门的决定继续有效。

## Problem

[`dsh-context-nudge`](../../../../packages/context/context-nudge/README.md) 通过非唤醒收件箱排入上下文压力提醒，并按增长间隔下一条。有两条路径会把一条提醒放到一次压缩之后，而这条提醒测量的是那次压缩所移除的历史。

步间压力压缩落在 pre-step 瀑布内部，此时驱动已经为该步骤领取了排队的提醒。于是该步骤在检查点正上方记录了一条写着 `~180000 tokens` 的提醒，而检查点替换掉的正是它所测量的内容；模型把它读成一段刚刚缩小的对话的现状。

在 `compaction/end` 处，迟滞会重新武装首次提醒，于是仍高于阈值的对话在压缩的那一刻又被报告一次。由于 meter 的估算一直锚定在上一个请求的 provider 用量上，这个数字可能远高于真实占用。

## Decision

一次已提交的 `compaction/end` 就是最新的提醒基准。`lastFireTokens` 取压缩留下的占用，因此下一条提醒要等到它之后增长 `refireDeltaTokens`，并且绝不会早于 `thresholdTokens`。到期规则是一个表达式：`current ≥ max(thresholdTokens, lastFireTokens + refireDeltaTokens)`，首次提醒在 `lastFireTokens = undefined` 时处于武装状态；迟滞下限在压缩之外仍会重新武装，失败的压缩（`error`）不改变任何状态。

当对话小于某条提醒所报告的占用时，这条提醒就是过期的，过期提醒会被撤回。仍在排队的提醒在 `compaction/end` 处于一个微任务中撤回：inbox 的 splice 会追加一条持久事件，而会话观察者在事件发布期间无法写入。已被领取的提醒由插件自己的 `agent/pre-step` 监听器撤回，该监听器以 `{ prepend: true }` 注册，因此在该步骤记录它们之前，它能看到落在瀑布任意位置的压缩。

替换检查点不是测量边界。`compaction/end` 在其后一个事件处闭合它，依据的是压缩留下的占用。

## Alternatives considered

- **在压缩处继续重新武装，让下一个事件触发**——会报告一段模型刚刚压缩过的对话，招致同一轮里的第二次压缩。
- **按创建顺序撤回，为每条提醒记录它测量时所对应的压缩 seq**——需要一个没有其他消费者的逐提醒状态；每条提醒已经记录的 `measuredTokens` 足以判定是否过期。
- **改写已被领取的过期提醒里的数字**——提醒是持久的系统消息；替换它的数字等于凭空捏造一次无人做过的测量。

## Consequences

- 不会有提醒带着压缩之前测得的数字落在压缩之后；压缩后仍高于阈值的对话，只会在配置的增长之后才被报告。
- 恰好在压缩之前排队的提醒会被撤回，待再次到期时重新投递，而不是被算作已投递。
- pre-step 检查只在步骤领取了本插件的提醒时测量一次；其他步骤不付出任何代价。

## Testing

`packages/context/context-nudge/tests/context-nudge.spec.ts` 固定了以压缩留下的占用为间隔、撤回排队与已领取的过期提醒、不触碰仍然新鲜与未领取的步骤、对替换检查点保持沉默，以及失败的压缩。`packages/compaction/compaction-basic/tests/compaction-context-recovery.spec.ts` 驱动真实的 loop、meter、nudge 与压缩引擎：四个很大的工具结果在压力压缩落地的步边界排入一条提醒，压缩之后没有任何提醒。
