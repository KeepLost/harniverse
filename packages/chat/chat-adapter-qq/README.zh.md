# `@deepseek-ai/dsh-chat-adapter-qq`

[English](README.md) | 中文

统一聊天适配器注册表（[契约](../chat-adapter/README.md)）的 QQ 提供方。它是一个函数插件（`name`、`inject`、`Config`、`apply`，无默认导出），注入 `chatAdapters` 和 `credentials`，注册 QQ 平台描述符，并为每个已配置的应用注册一个适配器。事件经平台的 WebSocket 网关到达，回复经其 REST API 发出，因此不需要公网入口：只要能建立一个出站连接，家庭网络里的机器人也能工作。

## 配置

| 键 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `apps[].appId` | 字符串或数字 | — | 机器人 AppID，五到二十位数字。接受数字是因为 YAML 会把未加引号的 AppID 读成数字。它成为适配器的 `botId`。必填。 |
| `apps[].secretRef` | string | — | 保存 AppSecret 的凭据引用。必填。 |
| `apps[].sandbox` | boolean | `false` | 改为访问 `https://sandbox.api.sgroup.qq.com` 而不是正式 API。 |

`apps: []` 是合法的，只注册平台描述符。挂载时拒绝畸形的 AppID 或未设置的密钥。密钥在每次获取 token 时重新解析，因此轮换后的密钥会在下一次 token 刷新时生效（token 有效两小时），无需重启。

## 平台描述符

`qqDescriptor`（`platform: qq`，标签 `QQ`）在插件行挂载时通过 `ctx.chatAdapters.registerPlatform` 注册，宿主因此无需 `apps` 条目就能列出、校验并挂载 QQ 应用。它声明三个字段：

| 字段 | 密钥 | 说明 |
|---|---|---|
| `appId` | 否 | 必填。五到二十位数字；它成为 `botId`。 |
| `appSecret` | 是 | 必填。 |
| `sandbox` | 否 | 可选，在 `production`（正式环境，留空时的默认值）与 `sandbox`（沙箱环境）之间选择。 |

`probe` 在发出任何请求之前，以 `auth-failed` 拒绝畸形的 AppID 或空白的密钥，以 `network` 拒绝未知的环境。随后它用输入的密钥获取 access token，并读取 `GET /users/@me`——适配器连接时会发起的那次调用——因此那里的拒绝会在探测时浮现，而不是等到第一次连接。它把 `botId` 解析为 AppID，`displayName` 解析为机器人的 `username`，没有则用 AppID。

`mount` 是 `apps` 列表按应用执行的主体。密钥从 `secretRefs.appSecret` 指名的凭据解析，失败情形与上面相同，另加缺少 `secretRefs.appSecret`。

## 行为

- **连接。** 一次 `run` 读取机器人身份，用 `GET /gateway` 发现 WebSocket 网关，并服务一个套接字。收到 `HELLO` 后，它进行 identify（`QQBot <token>`、群聊与单聊事件的 intents、分片 `[0, 1]`），或恢复上一个套接字留下的会话，按平台宣布的间隔发送心跳，并把平台始终不确认的心跳视为断线。会话 id 与序号保存在适配器上，因此桥接的运行循环按自己的退避重连后，下一个套接字会 resume；`INVALID_SESSION` 丢弃会话，下一个套接字重新 identify。关闭码 4004、4012、4013 使运行以 `auth-failed` 结束。
- **入站。** `C2C_MESSAGE_CREATE` 与 `GROUP_AT_MESSAGE_CREATE` 成为已寻址的 `message`；`GROUP_MESSAGE_CREATE`——在机器人主人开启接收全部群消息后到达——只有在其正文提及机器人时才被寻址。提及在文本中显示为 `@<openid>`，机器人自身的那条提及从 `controlText` 中移除。附件只经 https、从平台的下载主机（`qpic.cn`、`qq.com`、`qq.com.cn`）到达桥接，以下载 URL 作为附件 id；语音附件从其 WAV 副本获取。其余事件一律忽略。桥接按平台消息 id 去重，平台可能多次投递同一条消息。
- **出站。** 每条文本都是纯文本消息（`msg_type 0`）。回复在能携带所应答消息的 id 时是被动的：桥接指定的那条消息，否则是该会话最新一条入站消息，窗口为群聊五分钟、单聊六十分钟（提前两秒关闭），预算分别为五条和四条。每条回复都带一个 `msg_seq` 编号，平台据此去重。窗口或预算之外，消息以主动消息发出，受平台的主动消息配额约束。未授予该配额的会话会以 `40034105` 拒绝；该失败报告为 `send-failed` 且 `published: 'no'`，并写明回复不得不以主动消息发出的原因——它没有应答本会话收到的任何入站事件，或所应答事件的窗口或回复预算已用尽——因为平台自己的回答只说权限缺失。文件以 base64 上传（按媒体类型选择 `file_type`：图片、MP4 视频、SILK 语音，其余为文件），再以 `msg_type 7` 媒体消息发出。文本在 2,000 字处切分，文件上限 10 MiB。
- **不支持。** QQ 没有消息更新、没有输入提示、没有回应表情，因此桥接在这里不做流式输出，交互提示以文本渲染。

## 错误

| 情形 | 代码 |
|---|---|
| token 端点拒绝该应用，或 API 在一次 token 刷新后仍应答 401 | `auth-failed` |
| 网关以 4004、4012 或 4013 关闭 | `auth-failed` |
| HTTP 429，或平台代码 22009、40034100 或某个 `304…` 配额代码 | `rate-limited`，带 `Retry-After` 提示 |
| HTTP 413，或超过 10 MiB 的文件 | `file-too-large` |
| 连接、发现网关、读取身份或下载期间的任何其他失败 | `network` |
| 发送期间的其他失败 | `send-failed` |

`send-failed` 带 `published`：请求没有产生可用应答（连接丢失、超时、无法读取或缺少 id 的应答、5xx）时为 `'unknown'`，QQ 以拒绝应答、或适配器在发送前拒绝时为 `'no'`。

`probe` 的分类方式与连接相同。畸形 AppID 与空白密钥为 `auth-failed`。

## 测试状态

适配器与描述符只针对一个伪造平台（token 端点、REST API、网关套接字与附件下载）、按真实事件形状录制的夹具，以及一次真实 Loader 组合（由替身宿主探测并挂载一个托管应用）进行验证。尚未使用真实的 QQ 应用。要点亮它，请在 QQ 开放平台（`q.qq.com`）创建机器人，为其开启单聊与群聊消息能力，把 AppSecret 存为凭据，再加入带 AppID 与凭据引用的那一行。

## Model Experience

None, as this provider moves text between QQ and the bridge and registers no model context.

#### KV Cache effect

None; the adapter performs no model request.

## Known Limitations and Deferred Work

- 平台没有消息更新，因此桥接只发送最终输出，无法撤回或结算提示；交互按钮（依附于 markdown 消息且需要平台权限的键盘）未实现，提示以文本到达。
- 每条消息消耗其所应答消息的一次被动回复：在 2,000 字处切分的长回复可能耗尽一条消息授予的五次（群聊）或四次（单聊）回复，其余部分以受配额约束的主动消息发出。
- 来自允许列表之外主机的附件会被静默丢弃，而附件 id 就是平台的签名下载 URL，下载失败时桥接会把它写进日志。
- 同一 AppID 上的两个实例会争夺网关会话；本适配器在 `INVALID_SESSION` 时重新 identify 而不是报告冲突，因此每个应用只运行一个实例。
- 平台没有公布文本长度上限；2,000 字符与 10 MiB 是远低于已知拒绝报告的选择。
- markdown 消息、流式输出（`stream_messages`）、消息撤回、入站的编辑与撤回、回应表情均未实现。
