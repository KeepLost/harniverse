# Agent Note: 平台可能已持有的聊天回复不再触发失败通知

Status: implemented

[English](2026-11-30-chat-send-unknown-outcome-keeps-quiet.md) | 中文

## Problem

桥对每一个发送失败的回复分片都做同样的处理：记录失败，然后发送 `Sending failed, try again later.` 只要平台根本没有应答，这条通知就是错的。连接丢失、超时或无法读取的响应体，都说明不了消息是否已经发布；平台可能已经持有它，于是聊天里出现一条已送达的回复，旁边却跟着一条发送失败的通知。两个适配器其实早就知道这一区别，因为 API 客户端会用 `transport` 标记没有得到可用应答的调用；但 `classify` 把“平台拒绝”和“结果未知”折叠成了同一个 `send-failed` code，桥没有任何可据以分流的依据。wave-9 复核对照官方 IM 线记录了这一缺口，官方的发送回执把 `failed` 与 `uncertain` 分开。

## Decision

- `ChatAdapterError` 对 `send-failed` 与 `edit-failed` 携带 `published`：平台以拒绝作答，或适配器在发送前拒绝时为 `'no'`；调用没有得到可用应答时为 `'unknown'`。飞书与 Telegram 适配器从 API 错误的 `transport` 事实设置它；Telegram 的过长按钮 id 以 `'no'` 拒绝。其余 code 均不带该字段。
- 桥的 `Messenger` 只在错误没有报告 `'unknown'` 时才发送失败通知。结果未知时以 `warn` 记录日志，回复到此为止；此前的分片保持已送达，`reply` 返回它们中的第一个引用。
- 不是 `ChatAdapterError` 的错误仍会触发通知。适配器契约本来就要求分类；违反契约的适配器保持原有行为。

## Alternatives considered

- **新增 `uncertain` 作为错误 code** —— 否决：code 说明桥如何处理连接，结果说明它可以向用户宣称什么。分作两个维度可以让 `rate-limited`、`auth-failed`、`file-too-large` 不受影响，拒绝也得以保留各自的 code。
- **把未分类的错误视为未知并保持沉默** —— 否决：这会让所有抛出普通错误的适配器都收不到通知，属于缺陷之外的行为变更。
- **结果未知时重试发送** —— 否决：重试可能把同一段文本发布两次；平台的沉默不是送达回执。
- **结果未知时也停止编辑回退** —— 维持原状：回退会把最终文本作为新消息发出，猜错的代价是一条重复消息，而不是一条缺失的回复。

## Consequences

- 用户可见：平台可能已持有某条回复时，聊天里不再在其旁显示失败通知。平台持续沉默时，用户要么看到回复，要么什么都看不到，日志里仍然保留这次失败。
- 平台拒绝（错误应答、过长按钮 id）仍会触发一次通知。
- 结果未知的编辑仍会回退为新消息，可能造成文本重复。

## Testing

`packages/chat/chat-bridge/tests/messenger.spec.ts`（拒绝后有通知、结果未知时沉默、未分类错误有通知、拆分回复在被拒绝或结果未知的分片处结束），`packages/chat/chat-adapter-feishu/tests/adapter.spec.ts` 与 `packages/chat/chat-adapter-telegram/tests/adapter.spec.ts`（被拒绝、传输丢失、被中止、应答不可读各类情形下的 `published`；`network` 与 `rate-limited` 不带该字段）。改动的四个源文件保持 100%。
