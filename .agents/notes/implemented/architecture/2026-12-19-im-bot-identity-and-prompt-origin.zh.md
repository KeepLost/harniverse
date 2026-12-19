# Agent Note: IM 机器人身份是 Host 记录，提示词记录其来源

Status: implemented

[English](2026-12-19-im-bot-identity-and-prompt-origin.md) | 中文

## Problem

聊天桥把 owner 身份保存在自己的私有状态里：`dsh chat` 配置中的静态 `owners`，以及运行中的桥自己的存储域里的配对行（[聊天桥 Agent Note](2026-10-06-im-chat-bridge.md)、[内嵌桥 Agent Note](2026-10-08-im-settings-embedded-bridge.md)）。由此产生两个后果。内嵌桥和独立的 `dsh chat` 各持有一份配对存储，经其中一方配对的 owner 对另一方来说是陌生人；设置页只能在内嵌桥运行时列出或撤销 owner，因此一次 owner 相关的调用会在任何机器人存在之前按需启动桥。

准入对消息来自何处一无所知。任何已配对的发送者都可以绑定群聊，一条每小时一次的提示邀请未配对的发送者配对，而模型唯一能看到的发送者身份，是由显示名拼出来的群聊前缀。显示名不是身份：owner 随时可以改，两个人也可以同名。会话日志不记录一条提示词来自浏览器、终端还是机器人，事后无法区分机器人提示词和手动输入的提示词，也无法安全地告诉模型它在和谁对话。

2026-12-19 的 IM 机器人身份决策记录定下了原则：owner 是一整条认证过程，而不是一串号码；模型只能得知平台的唯一 id；非私聊不处理；Web 与 bot 两侧的凭据绝不混用；每条提示词的来源都落盘，但只在面向 bot 的工作区里展示给模型；只有桥的 Grant 可以声明 bot 来源。

## Decision

- **Host 上唯一一份 owner 身份记录。** `chat-manager` 拥有存储域 `chat_owner_identity`：表 `bindings`（每个 `platform:userId` 一行）和表 `codes`。内嵌桥和 `dsh chat` 通过 `chatBots/snapshot` 读取它，通过 `chatBots/redeemOwnerCode` 写入它。桥自己的域不声明任何 owner 行，并在打开时删除版本 1 存下的 owner 行和配对码，因此经任一部署绑定的平台用户对两者都是 owner。
- **配对码即权限。** 配对码是十位 Crockford base32 字符（50 位），只能使用一次，有效期为十五分钟，并且只以 SHA-256 哈希存储。设置页在 Web 认证下签发它；机器人通过桥的 Grant 兑换它，并带上发送者的平台用户 id。`redeemOwnerCode` 只要求 `harniverse.operate`，因为持有配对码就是全部权限，这也是成员配对一直遵循的规则。撤销仍只在设置页进行：桥的 Grant 只持有 observe 和 operate，无法进行管理。
- **只接纳私聊，不提示配对。** 桥在去重、排队和任何 Host 调用之前丢弃 `route.kind` 不是 `direct` 的消息；适配器仍上报群路由和 `addressed`，留待以后的决策。每小时一次的配对提示、`/pair-group`、`/unpair-group` 和群聊发送者前缀已移除。未配对的发送者只会得到 `/id`、`/help`、`/whoami`、`/status` 和 `/pair <code>` 的回答；`/id` 回复发送者自己的平台和平台用户 id，不调用 Host，也不进入任何会话日志。
- **owner 从 Host 读取。** 桥把绑定缓存 30 秒，兑换成功后立即刷新，遇到未知的发送者而缓存未命中时重新读取；读取失败时保留已读取的绑定。切换工作区和会话（`/ws`、`/sessions`、`/session`）仅 owner 可用，并在 Host 的数据上运行（`workspace.list`、`session.list`），因此在 Web UI 中创建的工作区或会话可以从聊天到达。
- **每条提示词记录其来源。** `session.prompt` 增加了可选的载荷字段 `origin`（`PromptOrigin`：`web`、`cli`，或带 `platform` 和 `platformUserId` 的 `bot`）。Web 客户端发送 `web`，headless runner 为其消息声明 `cli`，桥发送带发送者平台用户 id 的 `bot`；ACP、subagent 和 `commands/execute` 不声明来源。Host 校验形状并询问 `llm/prompt-origin` waterfall，其最内层的解析把 `web` 和 `cli` 记录，并以 `origin-not-allowed` 拒绝 `bot`。`chat-manager` 只为内嵌桥的 Grant，或名为 `chat-bridge`、`chat-bridge-<timestamp>` 的 API 客户端 Grant 接受 `bot`，并拒绝其他所有 Grant、`bypass` 主体和没有主体的调用方。
- **面向 bot 的工作区规则。** 对被接受的 bot 来源，当会话的工作目录是至少一个机器人的默认工作区时，管理器设置 `modelVisible: true`；两个路径都存在时按 realpath 比较，否则按字符串比较。该决定只在准入时作出一次。解析得到的 `DurablePromptOrigin` 以只增的持久 JSON 记录在用户消息的 source 上：`SESSION_FORMAT_VERSION` 保持为 `0`，`user/message` 的载荷文本不变。
- **标识。** 由 `chat-manager` 注册的 `user/message` 消息投影，让带 `modelVisible` 的 bot 提示词的第一个文本块以 `[User <platformUserId> from <Platform>]\n` 开头，平台以其适配器描述符的标题命名；没有文本块的消息得到一个末尾的文本块。标识放在第一个文本块的开头而不是自成一个块，是因为 `image/offload` 投影按持久的块位置定位图片。原始的已记录消息不变，来源本身从不作为字段到达模型。

本决定收窄了前述两份 Agent Note：桥保留其闭合的命令表、审批路由和回环 Grant 部署；变动的是 owner 存放的位置、接纳哪些聊天，以及日志为一条提示词记录什么。[推理链丢弃 Agent Note](../feature/2026-12-19-reasoning-drop-visibility.md) 在同一天扩展了同一份日志；两者只共享只增不改的策略。

## Alternatives considered

**把 owner 绑定留在各自的桥存储中并同步。** 否决：两份存储需要在彼此不知情的进程之间有一套同步协议，而且设置页列出或撤销 owner 时仍要依赖运行中的桥。Host 上一份记录，经已有的 `chatBots` Remote 读取，同时消除了这两点。

**让 `dsh chat` 也能绑定和解绑 owner。** 否决：解绑是对 Host 信任的管理，而桥的 Grant 只持有 observe 和 operate；给它 administer 能力会让一个聊天进程能够存储凭据。绑定是决策记录允许从 bot 一侧执行的唯一操作，而且它只需要配对码。

**仅按 Grant 名称识别桥的 `bot` 来源。** 否决：owner 可以重命名内嵌 Grant，因此那一个按 id 识别；名称约定覆盖的是 `dsh chat init` 登记的 Grant，Host 并不知道它的 id。

**只为 bot 提示词记录来源。** 否决：只记录一种渠道的日志事后无法区分另外两种，而 Web 和 CLI 客户端声明自己的渠道没有任何代价。三渠道的联合类型让这个字段对每条提示词都有意义。

**让调用方发送 `modelVisible`。** 否决：能设置它的调用方就能在 Web 或 CLI 提示词里伪造发送者标识。该字段由 Host 在准入时决定，请求 schema 会丢弃任何这样的字段。

**在文本之前放一个独立的标识块。** 否决：前置的块会让之后每个块的位置发生偏移，而 `image/offload` 投影按持久位置定位图片，图片会在错误的位置被卸载。打开第一个文本块则让每个位置保持不变。

**由桥从消息正文渲染标识。** 否决：发送者可以在提示词里输入任何内容。标识由 Host 校验过的来源和适配器描述符的标题派生，因此显示名或手打的一行 `[User …]` 无法冒充别的发送者。

**保留 owner 配对后的群聊。** 决策记录否决：授权按谁发消息判断，而不是按消息所在的聊天判断。三个已接入的平台都提供私聊字段，因此非私聊消息被丢弃，而不是去解读它。

## Consequences

- owner 只需配对一次，对内嵌桥和独立桥都是 owner；设置页列出和撤销绑定不再取决于是否有机器人在运行，owner 相关的调用也不再启动桥。兑换配对码仍然需要一个在线的机器人，因为人是通过和机器人对话来兑换的。
- 升级后 owner 需要重新配对：版本 1 的 owner 行在桥的域打开时被删除，没有人能凭 Host 不认识的记录继续充当 owner。
- 模型只在面向 bot 的工作区里得知 bot 发送者的平台用户 id。owner 发往其他任何工作区的提示词会记录其来源，但派生时不带标识。
- 发送者不为人所知的每条消息都要付出一次 `chatBots/snapshot` 调用，被撤销的 owner 会保留 owner 命令至多 30 秒。Host 拒绝含有空白、方括号或控制字符的平台用户 id，而桥原样发送它。
- `chat-manager` 加载时已在运行的会话保留旧投影，因此其中的 bot 提示词派生时不带标识。平台标题在派生消息时读取，因此在没有该平台描述符的环境里重新打开的会话会用平台 id 派生标识。
- 标识只到达 `deriveMessages()` 的返回值：Web 对话记录、朗读，以及 `token-meter` 和 `session-query` 的原始事件折叠读取的是已记录的消息，看不到标识。

## Testing

- `packages/chat/chat-manager/tests/identity.spec.ts` 钉住配对码的格式和有效期、只存哈希、并发下的单次使用、过期、绑定的替换和撤销、跨 Host 关闭的持久化，以及被拒绝的身份不消耗配对码。
- `packages/chat/chat-manager/tests/prompt-origin.spec.ts` 钉住监听器：内嵌 Grant 按 id 接受，`dsh chat` 的 Grant 按名称接受，其他所有主体被拒绝，`modelVisible` 按 realpath 和按字符串比较来决定。它还钉住标识投影：第一个文本块、平台标签、其他提示词不受影响、没有块被移动、无文本提示词的末尾标识、与 `image/offload` 的组合，以及请求重建不变量。
- `packages/chat/chat-manager/tests/service.spec.ts` 和 `lifecycle.spec.ts` 钉住 Remote 的能力（observe、operate、administer）、桥未运行时的 owner 操作，以及绑定跨 Host 重启保留并在桥停止时被列出。
- `packages/chat/chat-manager/tests/loader-composition.spec.ts` 启动真实的 Loader 组合：添加一个 Telegram 机器人，经真实 HTTP 路径绑定一位 owner，通过真实的桥和 HTTP 客户端转发 owner 的第一条带标识提示词，并让绑定在没有桥的重启之后保留。
- `packages/chat/chat-bridge/tests/admission.spec.ts` 和 `owners.spec.ts` 钉住只接纳私聊、不提示配对、`/id` 不调用 Host、经 Host 的 owner 配对、30 秒缓存、读取失败时保留先前的绑定，以及闭合的命令表；`sessions.spec.ts`、`bot-settings.spec.ts`、`service.spec.ts` 和 `lifecycle.spec.ts` 钉住提示词的来源、基于 Host 数据的 `/ws` `/sessions` `/session`、`/reset`、缩减后的 `/whoami` 和 `/status`、不含 owner 管理的服务，以及版本 1 的清理。
- `packages/chat/chat-bridge/tests/loader-composition.spec.ts` 和 `packages/bundle/chat-app/tests/chat-app.spec.ts` 通过真实的 Loader 运行随附的行：Host 接受的配对码可以配对 owner，`dsh chat init` 写入的模板既不含 owner 也不含别名，`dsh chat bindings` 列出绑定而不输出密钥、令牌或 Grant。
- `packages/host/apiproxy/tests/api-proxy-prompt-origin.spec.ts` 和 `rpc-schemas.spec.ts`、`packages/bundle/headless/tests/headless.spec.ts` 以及 `packages/client/runtime/tests/session.client.spec.ts` 钉住：来源 schema 让每个渠道恰好携带自己的字段；`bot` 来源对 Grant 和进程内调用方同样被拒绝；waterfall 收到 principal、会话和来源；三个错误码已注册；CLI 和 Web 客户端声明各自的渠道。
- `verify-session-contract-digest` 不因本决定而变化：`user/message` 的载荷文本不变，来源记录在其 source 上。
