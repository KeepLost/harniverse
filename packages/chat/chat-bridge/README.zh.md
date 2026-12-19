# `@deepseek-ai/dsh-chat-bridge`

[English](README.md) | 中文

聊天桥核心。它消费 `ctx.chatAdapters`（[适配器契约](../chat-adapter/README.md)）和 `ctx.harniverseClient`（[`/api` 客户端](../chat-harniverse-client/README.md)），把状态保存在一个 storage domain 中，并让 owner 和白名单内的 IM 成员通过私聊驱动 Harniverse 会话。`/api` 仍是单用户的本机 API：桥只是一个 operator 客户端，成员白名单只存在于本包内部，owner 是 Host 的 owner 身份记录所绑定的平台用户。它是函数插件（`name`、`inject`、`Config`、`apply`），不监听任何端口。`dsh chat` profile 把它作为一行挂载；宿主插件也可以用 `embedded` 把它挂载进自己的进程（web Host 的 `chat-manager` 就是这样做的），并通过 `ctx.chatBridge` 管理它，详见“嵌入与管理服务”。

安全依赖若干固定规则。准入默认拒绝，且只接纳私聊。命令表是闭合的。审批交给 owner。`danger-full-access` 不可达，因为没有任何命令能修改权限或绑定。成员之间的隔离取决于其配置的 Agent Profile 或远端运行时所提供的能力。

## 配置

部署选项是经过校验的 `Config`；命令词表和上述规则固定在代码中。`validateConfig` 在插件挂载时运行，遇到重复的成员 id 或身份，或不是小写 v4 UUID 的 `dshRemoteHost` 时失败。owner 不在此配置：绑定由 Host 持有。

| 键 | 默认值 | 说明 |
|---|---|---|
| `members[]` | `[]` | `id`、`platform`，可选 `userId`、`commands`、`agentProfile`、`dshRemoteHost`、`answerOwnApprovals`（默认 `false`）。没有 `userId` 的成员通过配对码加入。 |
| `imRoot` | `~/HarniverseIM` | 既不使用机器人默认工作区、也未用 `/ws` 选择工作区的会话的工作目录：owner 用 `owner/`，成员用 `members/<id>/`。 |
| `pairing.memberCodeTtlMs` | 24 小时 | `/invite` 签发的成员配对码的有效期。owner 配对码由 Host 签发。 |
| `approvalTimeoutMs`、`questionTimeoutMs` | 10 分钟、30 分钟 | 超时后请求被拒绝或取消。 |
| `inbound` | 5 个文件，每个 20 MiB，4 MiB 以内图片内联 | 更大的图片和其他文件经 `attachment/upload` 上传。 |
| `outbound.maxFileBytes` | 20 MiB | 同时受平台 `maxFileBytes` 限制。 |
| `streamIntervalMs`、`seenLimit` | 800、2000 | 编辑合并间隔；保留的入站消息 id 数。 |
| `embedded` | `false` | 桥运行在宿主进程内时由宿主插件设置。此时轮询冲突只会更新适配器状态；桥不会读取 `appExit`，也不会请求进程退出。 |

## 准入与配对

- 只有 `route.kind` 为 `direct` 的消息才会被处理。适配器仍会上报群路由和 `addressed`；桥在去重、排队和任何 Host 调用之前丢弃所有其他消息。
- 发送者只有在 Host 把它绑定为 owner 时，或者在它是带静态 `userId` 的成员或已持久化的成员配对时才能行动。owner 绑定经 `chatBots/snapshot` 读取并缓存 30 秒：配对成功后立即重读，缓存未命中且发送者未知时也重读，因此别处建立的绑定会被拾取；读取失败时保留已读取的绑定。未配对的发送者不会收到配对提示：`/id`、`/help`、`/whoami`、`/status` 和 `/pair <code>` 会得到回答，其余一切（包括机器人的消息）都被静默丢弃。
- `/id` 回复发送者自己的平台和平台用户 id。桥回答它时不调用 Host，它也从不写入会话日志。
- `/pair <code>` 先在本地兑换 `/invite` 签发的成员配对码。其他任何配对码都以 `chatBots/redeemOwnerCode` 交给 Host，附带发送者的平台、平台用户 id 和可选的显示名（一行，至多 256 个字符）；Host 记录 owner 绑定，未知、已使用或已过期的配对码回答 `That pairing code is not valid or has expired.` 成员配对码是取自系统 CSPRNG 的十位 Crockford base32 字符；只存其 SHA-256，兑换即删除，并带有自身过期时间。`/revoke` 解除成员的绑定。owner 绑定在设置页撤销；没有任何聊天命令能列出或删除它们。
- 每个入站消息 id 都会被记住；重复投递被忽略。同一会话（`botId:kind:chatId[:threadId]`）的消息严格逐条执行。

## 命令

只存在这些命令。任何其他以 `/` 开头的文本，包括形似路径的文本，都会得到未知命令提示，且永远不会到达模型。没有通用的 `/api` 透传，也没有修改权限、上下文或导出的命令。

| 适用者 | 命令 |
|---|---|
| 所有人 | `/id`、`/help`、`/whoami`、`/status` |
| 未配对者另有 | `/pair <code>` |
| 获得授权的成员与 owner | `/new [profile]`、`/ask`、`/stop`、`/steer`、`/queue`、`/unqueue`、`/model`、`/title`、`/compact`、`/plan`；普通消息等同隐式 `/ask` |
| 已配对者，按待处理请求 | `/approve`、`/reject`、`/answer` |
| 仅 owner | `/sessions`、`/session <n>`、`/ws [n]`、`/reset`、`/invite`、`/members`、`/revoke` |

`/whoami` 和 `/status` 只报告发送者自己的状态：角色、连接状态，对 owner 还有该对话的工作区和会话。`/stop` 取消会话正在运行的回合，仅允许发起该回合的人或 owner 使用。`/steer` 和 `/stop` 作用于该对话所绑定的会话。`/compact`、`/plan` 和 `/reset` 经 `commands/execute` 作为 Harniverse 命令运行，命令行由固定名称组成。

## 会话、工作区与隔离

会话中的第一条 prompt 会创建会话。桥先写入会话记录，再以预分配的 `chat-<uuid>` id 调用 `session.create`，因此中途崩溃后可用同一 id 重放。新对话从机器人的默认工作区开始（见“嵌入与管理服务”中的机器人默认值）。`/ws` 列出 Host 已注册的工作区，数据取自 `workspace.list`，带序号和标题，并标出当前工作区；`/ws <n>` 把该对话绑定到其中一个，此后 `/new` 以 `{ sessionId, workspaceId, agentProfile? }` 创建会话。未选择工作区时，会话以 `{ sessionId, cwd, agentProfile? }` 创建。Agent Preset 取机器人的默认值。`/sessions` 列出当前工作区所登记的会话，用 `session.list` 补全并跳过空白会话；`/session <n>` 把该对话绑定到其中一个，并为桥并非自己创建的会话补建会话记录。`/ws`、`/sessions` 和 `/session` 仅 owner 可用。

桥自身不增加任何隔离。把成员的 `agentProfile` 指向 SSH 执行 Profile，会让会话的文件、进程和沙箱落在受信的 SSH 主机上。设置 `dshRemoteHost` 会把该成员的所有 HTTP 和事件流流量转发到远端运行时；桥为每个主机各保留一条事件流和一组游标。

## 审批与提问

- 审批卡片会发到每位 owner 的私聊。只有 `answerOwnApprovals` 为 `true` 时，成员才会额外收到卡片，否则成员只会看到请求已转交。按钮回答 `allowed-once` 或 `rejected`；没有按钮的平台使用 `/approve <id>` 和 `/reject <id>`。这些 id 仅在当前进程内唯一，所以旧卡片无法回答新请求。“yes”之类的词永远不会被当作批准。
- 没有可联系的 owner 时请求立即被拒绝。`approvalTimeoutMs` 之后请求被拒绝，卡片标记为过期。在 web UI 中作出的回答会使卡片置为已完成。Host 重启会使所有待处理项过期。
- 提问会发到发起回合的聊天：单个单选题用按钮，否则用文本并通过 `/answer <id> <answer 1> ; <answer 2>` 回答。只有提问对象或 owner 能回答；`questionTimeoutMs` 之后提问被取消。

## 渲染与文件

从聊天发起的回合先渲染为占位消息，按平台节奏原位编辑，最后以完整文本收尾，并按平台上限拆分。不能编辑的平台只收到最终文本。推理不显示，工具活动只显示工具名。限流会按平台提示暂停编辑；编辑失败时回退为发送新消息。平台拒绝的分片之后会补发一次 `Sending failed, try again later.`；适配器报告平台可能已持有该分片时不发送任何内容，聊天里因此不会在已送达的回复旁出现失败通知。

模型呈现的文件仅当真实路径位于会话工作目录内、是普通文件而非符号链接且符合大小上限时才会发送。远端主机上的会话不投递文件。内联上限以内的入站图片随 prompt 发送；其他附件先上传。

## 状态

一个 storage domain（`chat_bridge`，版本 2）保存成员配对、成员配对码哈希、对话绑定、会话、保留的消息 id 和每条流的续传游标。它不声明群，也不保存 owner 身份。该 domain 打开时，版本 1 留在 `members` 和 `codes` 中的 owner 行与 owner 配对码会被删除，因此没有人能凭 Host 不认识的记录继续充当 owner。只有运行中的桥写入它；`dsh chat status` 读取它。等待回合的 prompt 和进行中的回复不会持久化，因此重启会丢失进行中的回复。

## 嵌入与管理服务

桥所在的行挂载期间会提供 `ctx.chatBridge`（`ChatBridgeService`），该行被销毁时撤回。该服务不含 owner 管理：桥从 Host 读取 owner，并通过 `chatBots/redeemOwnerCode` 完成 owner 配对。

| 方法 | 行为 |
|---|---|
| `adapterState(platform, botId)` | 已挂载适配器的 `{ state, message? }`；没有挂载时为 `undefined`。`state` 为 `running`、`reconnecting`、`credential-rejected`、`conflict` 或 `stopped`（适配器的 `run` 未被中止就结束）。`message` 是 `/status` 对 `reconnecting`、`credential-rejected`、`conflict` 显示的那句话。 |
| `useBotSettings(provider)` | 注册按机器人的默认值，返回这次注册的销毁函数。 |

### 机器人默认值

`provider(platform, botId)` 为收到消息的机器人返回 `ChatBotSettings`（`workspace`、`agentProfile`、`model`），没有则返回 `undefined`；最先注册且给出答案的提供方生效。默认值只在为 **owner** 创建新会话时应用。成员保持自己的授权、目录和 Profile，永远不读取它们。

- `workspace` 必须是绝对路径，相对路径会被忽略并记录警告。未用 `/ws` 选择工作区的对话在这里创建会话；机器人未设置时则使用 `imRoot/owner`。
- `agentProfile` 是每个新建 owner 会话的 Agent Preset，用于 `session.create` 和会话记录。`/new <profile>` 只接受这个 Preset。
- `model` 在 `session.create` 成功之后立即通过 `session.selectModelTarget` 选定，只作用于这个新会话；Host 的共享默认模型不会改变。失败只记录日志，不会使会话失败。`/model` 命令仍使用 `session.selectModel`。
- 默认值只影响之后创建的会话。owner 继续使用该对话已绑定的会话，无论它使用哪个 Preset，包括按更早的默认值创建的会话或用 `/session` 选择的会话；`/new` 才会按当前默认值创建新会话。

## 导出

`apply`、`name`、`inject`、`Config`、`validateConfig`、`GRANTABLE_COMMANDS`、配对辅助函数（`generateCode`、`hashCode`、`issueCode`、`redeemCode`）、`bridgeDomainSpec`、`parseInput`、`COMMAND_TABLE` 与 `splitMessageText`。服务类型为 `ChatBridgeService`、`ChatBotSettings`、`BotSettingsProvider`、`AdapterRunState` 与 `AdapterStatus`。`chat-app` 为 `dsh chat status` 打开状态规格。

## Model Experience

### Prompt origin

#### What the model sees

桥不向文本中写入任何内容。桥发送的每个 `session.prompt` 都声明 `origin: { channel: 'bot', platform, platformUserId }`，带的是发送者的平台用户 id，从不使用显示名。Host 把该来源记录在用户消息的 source 上；它不作为字段对模型可见，而在面向 bot 的工作区里，[chat-manager](../chat-manager/README.md#model-experience) 会以 `[User <platformUserId> from <Platform>]` 开启这条提示词。

#### Token effect

桥不增加任何 token。chat-manager 派生的标识会增加它自己的 token：平台用户 id、平台标题和方括号框架。

#### KV Cache effect

中性：来源随新追加的用户消息一起记录，不改变更早的请求 token。

### Bot defaults

#### What the model sees

Nothing the bridge writes. A bot's default Agent Preset and model apply to a new owner session before its first prompt, and to that session only; the Preset and the model own everything the model sees.

#### Token effect

None from the bridge. The chosen Preset's prompt sections and tools determine the request size.

#### KV Cache effect

Neutral: the selection happens before the first request, so no earlier tokens exist to invalidate. A later change of the defaults affects only sessions created afterwards.

## Known Limitations and Deferred Work

- 等待回合的 prompt 和进行中的回复保存在内存里；桥重启会丢弃它们，游标重放也不会重新投递其 prompt 已丢失的回复。
- 整个应用关闭时 storage domain 与桥会并发销毁，因此最后一秒的游标进度可能未写入；它会被无害地重放。
- 表情回应、语音、位置、消息编辑和删除都被忽略。被编辑的消息不会重新运行已发送的 prompt。
- `imRoot` 由实际运行会话的主机解释；桥无法检查远端路径是否存在。
- 发送者不为人所知的每条消息都要付出一次 `chatBots/snapshot` 调用；被撤销的 owner 在桥重新读取绑定之前仍保留 owner 命令，这段时间至多 30 秒。
- Host 拒绝含有空白、方括号或控制字符，或长度超过 256 个字符的 `platformUserId`；桥原样发送平台的 id，因此这类发送者的提示词会被拒绝。
- 使用 SQLite 后端时，版本 1 的 `groups` 表会残留且不可达；`dsh chat status` 会把版本 1 的 owner 行计为已配对身份，直到桥运行过一次并将其删除。
- owner 继续使用该对话已绑定的会话，无论它使用哪个 Preset；`/new` 会按当前机器人默认值创建会话。
