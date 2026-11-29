# Agent Note: 同一身份的重连保留已授权的客户端状态

Status: implemented

[English](2026-11-29-same-principal-reconnect-keeps-client-state.md) | 中文

## 问题

Host 会在接纳某条下行流的浏览器会话过期时关闭这条流（`websocket-downlink.ts` 在 principal 的 `expiresAt` 关闭 socket；会话寿命为 `accessTokenTtlMs`，默认十分钟）。浏览器在半衰期续期 Cookie，因此重连会立刻成功，但每次重连都会经过 `onStateChange('reconnecting')`，`ctx.connection` 在这里撤回 `authentication` 与 `hostDescription`。`SettingsDescribeMirror` 把被撤回的身份读作一次 principal 转换：它清空已授权的描述，所有派生的设置 scope 都按默认值重新推导，直到重新读取落地。在真实 Chromium 对隔离实例的实测中，每个周期约有 27,000 个像素（整个内容区）变化两次，约 1.4 秒后页面才恢复；在此期间皮肤覆盖层（强调色、表面不透明度、玻璃材质）回落为默认值。按默认寿命，这每十分钟出现一次，且恰逢一次 Cookie 续期，所以看起来像是重新认证时的闪变；在壁纸或浅色皮肤下，内容区看起来像变白了。

## 决策

- `ctx.connection` 不再在传输重连时撤回身份或主机描述。两者保持发布，直到下一次就绪握手将其替换。显式 stop、目标切换、`validate()` 发现外来身份，以及要求重新认证，仍会清空它们。校验出的身份与已发布身份相同的 generation，不会向身份监听方发布任何内容。
- `ui-settings` 在 `connection/reset` 时重新读取共享描述而不清空它，因此 generation 断线期间错过的转发失效通知仍会被补上。principal 转换仍会在新读取开始前清空视图及所有派生 scope。
- Host 不变：下行流过期与半衰期续期保持原样。

## 考虑过的替代方案

- **在设置镜像里加宽限计时器** —— 保留撤回，推迟清空以观察同一身份是否回来。否决：它保留了一个误导性的信号（把传输断开发布成授权丢失），需要一个时间阈值，而且所有 `hostDescription` 消费方仍会在每次重连时清空。
- **续期时重建下行流，使其不会在会话中途过期** —— 未采纳：它仍然会重连，只是换了一个时刻，而且需要 Host 侧改动，把已接纳流的过期绑定到续期后的会话上。
- **只保留皮肤层** —— 把 `ui-skin` 对壁纸的保留扩展到所有设置。否决：它只修补了某个消费方，而这个信号是所有设置消费方都会收到的。

## 影响

- 除了连接状态图标与输入框的禁用状态，重连不再可见。在同一复现中，相邻两帧之间的最大变化从约 27,000 个像素降到 500 以内。
- 已授权状态在确认身份已变时才清空，而不是在 socket 断开的那一刻。如果页面空闲时 grant 被撤销，最后一份已授权视图会留在屏幕上，直到下一次握手拒绝该流（最多一个 `streamOpenTimeoutMs`，即三秒），随后认证阶段转为 `required`。
- 重连期间发起的 unary 调用会携带保留的身份作为发起 principal。Host 仍对每个变更调用强制校验 `expectedPrincipal`，因此身份已变时会在那里被拒绝。

## 测试

- `client/connection/tests/client-apply.client.spec.ts`：重连期间身份与描述保持发布，下一个 generation 重新发布描述，同一身份回来时身份监听方收不到任何通知。外来身份与要求重新认证两条路径仍然清空，由既有测试钉住。
- `client/ui-settings/tests/plugin.client.spec.ts`：`connection/reset` 重新读取描述，而共享视图保持 `ready`。
- 真实 Chromium 对隔离实例，会话寿命 30 秒：三次重连，相邻两帧最大变化 496 个像素。按默认寿命：十分钟时一次重连，结果相同。

## 相关

- [线路消费层](../../../../packages/client/connection/README.md) 与[设置域基础层](../../../../packages/client/ui-settings/README.md)。
- [认证](../../../../docs/subsystems/authentication.md) 拥有浏览器会话寿命与半衰期续期。
