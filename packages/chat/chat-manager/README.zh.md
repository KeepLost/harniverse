# `@deepseek-ai/dsh-chat-manager`

[English](README.md) | 中文

设置页“IM 机器人”背后的 Host 插件。它持有受管 IM 机器人的登记表、只写的密钥、所有者身份记录，以及运行在 Web Host 进程内的[聊天桥](../chat-bridge/README.md)的生命周期，提供设置页调用的 `chatBots` Typert Remote，并决定 `session.prompt` 为调用方声明的来源记录什么。服务是 `ctx.chatManager`，线上的命名空间是 `chatBots`。独立的 `dsh chat` 进程（[`chat-app`](../../bundle/chat-app/README.md)）是运行同一座桥的另一种方式，两者不能轮询同一个机器人。

## 组合

Web 组合挂载 `chat-adapters`、平台提供方行 `chat-telegram` 与 `chat-feishu`，以及 `chat-manager`。提供方行的 `bots` 或 `apps` 保持为空列表，因此只注册它们的[平台描述符](../chat-adapter/README.md#platform-descriptors)；机器人保存在下文的登记表中。组合中没有 `chat-harniverse-client` 或 `chat-bridge` 的行：需要时由管理器把两者作为子插件 fiber 挂载。服务注入 `chatAdapters`、`credentials`、`webServer`、`authentication`、`storageDomain` 与 `sessions`，因此在 Web 服务器开始监听之后才启动。

| 键 | 默认值 | 说明 |
|---|---|---|
| `dshHome` | `$DSH_HOME` 或 `~/.dsh` | 存放 `chat-bots.json` 的 Harness 主目录。它必须与认证提供方使用的主目录相同，因为管理器把 Grant 登记到该提供方的 Grant 登记表中。 |

## 登记表

`$DSH_HOME/chat-bots.json` 是经过模式校验的文档（`version: 1`，最多 32 个机器人），经独占临时文件、`fsync` 与原子重命名写入，权限为 `0600`。写入逐个执行，一次写入失败不会破坏之前的文档，也不影响之后的写入。文件缺失视为空登记表；符号链接、超大文件或校验失败的文档会使插件在启动时失败，错误信息指出文件路径，不包含其内容。

每个条目保存机器人 id（`bot_` 加八位十六进制数字）、平台、别名、平台报告的身份（`botId`、`displayName`）、非密钥字段的值、密钥字段的键、`enabled`、新建所有者会话的默认值（见下文“机器人默认值”）、`createdAt` 与 `checkedAt`。密钥的值从不写入登记表。

## 密钥

机器人的密钥字段以 `DSH_CHAT_BOT_<机器人 ID>_<字段>`（大写）为名存入凭据库，例如 `DSH_CHAT_BOT_BOT_AB12CD34_TOKEN`。密钥只写：任何响应、日志行、错误信息或登记表文件都不含密钥。密钥字段的视图是 `{ configured, tail }`，其中 `tail` 是长度不少于 16 个字符的密钥的最后四个字符，更短的密钥则为空。Remote 没有轮换凭据的调用；要更换凭据，先删除机器人再重新添加。

## 所有者身份

所有者身份记录是存储域 `chat_owner_identity`，包含 `bindings` 表（每个 `platform:userId` 一行）和保存未兑换配对码的 `codes` 表。内嵌桥和独立的 `dsh chat` 通过 `chatBots` Remote 读取同一份记录，因此经其中任何一方绑定的平台用户对两者都是所有者。每条绑定保存平台、平台用户 id、所有者配对时的显示名（可选）和配对时间。显示名从不参与身份。

配对码是取自系统 CSPRNG 的十位 Crockford base32 字符（50 位），格式为 `XXXXX-XXXXX`。它只显示一次、只能使用一次、有效期为十五分钟，并且只以规范形式的 SHA-256 存储；输入不区分大小写，`I` 和 `L` 读作 `1`，`O` 读作 `0`，空白和连字符被忽略。持有配对码就是绑定的全部权限：设置页在 Web 认证下签发它，机器人通过桥的 Grant 兑换它，而这只需要 `harniverse.operate` 能力。配对码不把任何 Web 凭据带到 bot 一侧；任何 Grant、绑定或平台 id 都不能用来登录 Web 一侧。

## Remote API

`snapshot` 要求 `harniverse.observe`。`redeemOwnerCode` 只要求 `harniverse.operate`，即桥的 Grant 所持有的能力。其余所有调用都要求 `harniverse.administer`，与 `credentials.set` 和远程主机登记表所用的能力相同：这些调用会存储凭据，并向 Host 打开一条入站控制通道。类型从 `@deepseek-ai/dsh-chat-manager/types` 导出。

| 调用 | 行为 |
|---|---|
| `snapshot()` | 可连接的平台及其字段、每个机器人及其实时状态、所有者绑定（最早的在前），以及桥的状态。读取时不等待正在运行的变更，无论桥是否运行都列出所有者。 |
| `addBot({ platform, alias?, values })` | 按平台描述符校验各值，用一次 `descriptor.probe` 调用验证（15 秒上限），拒绝平台与 `botId` 已登记的机器人，存储密钥，写入登记条目并启动机器人。别名默认取平台报告的显示名。登记表写入失败会再次删除已存的密钥。 |
| `updateBot({ id, alias?, enabled?, settings? })` | 重命名机器人、启用或停用它，或修改它的默认值。`settings` 中给出的值表示替换，`null` 表示清除，缺省的键表示保持不变。启用或停用只会挂载或卸载该机器人自己的适配器。 |
| `checkBot({ id })` | 用已存凭据探测平台，刷新显示名与 `checkedAt`，返回 `{ ok, message?, checkedAt }`。平台失败表现为 `ok: false` 加固定的中文消息，不会抛出错误。探测返回了另一个 `botId` 也算失败。 |
| `retryBot({ id })` | 重新卸载并挂载一个已启用的机器人，并再次尝试启动失败的桥。 |
| `removeBot({ id })` | 卸载机器人，删除它的凭据，并移除它的条目。先删凭据，因此删除失败时条目仍在，可以重试。 |
| `issueOwnerCode()` | 由所有者身份记录签发的一次性所有者配对码及其绝对过期时间。签发不会启动桥；兑换需要一个在线的机器人。 |
| `unpairOwner({ key })` | 撤销该键对应的所有者绑定；没有绑定使用该键时返回 `false`。 |
| `redeemOwnerCode({ code, platform, userId, displayName? })` | 绑定输入该配对码的平台用户并返回 `{ binding }`；同一平台用户的绑定会被替换。 |

输入校验会拒绝未知或缺失的字段、超过 4096 个字符或含控制字符的值、不在封闭选项列表内的值、长度不在 1 到 64 个字符之间的别名，以及键以 `Url` 结尾、却不是不含用户名和密码的 `http:` 或 `https:` 地址的非密钥字段。兑换时的 `platform`（1 到 64 个字符）、`userId`（1 到 256 个字符）和可选的 `displayName`（1 到 256 个字符）必须非空白且不含控制字符。

## 错误

机器人管理调用失败时是线上代码为已注册的 `chat-bot-failed` 的 `RemoteError`；稳定的原因在 `details.reason` 中，中文 `message` 不含密钥。载体的错误词汇是封闭的，管理器自定的原因会使客户端的响应解析失败。

| 原因 | 触发条件 |
|---|---|
| `invalid-input` | 平台未知，字段、别名或设置值无效，工作区路径是相对路径，机器人数量达到上限，重试已停用的机器人，或兑换时的平台、用户 id 或显示名格式错误。被拒绝的兑换不会消耗配对码。 |
| `invalid-credentials` | 探测以 `auth-failed` 失败。 |
| `unreachable` | 其他任何探测失败，包括超时。平台自己的文本从不回显。 |
| `duplicate-bot` | 同一平台与 `botId` 已登记。 |
| `not-found` | 没有该 id 的机器人。 |

被拒绝的配对码以各自已注册的线上代码报告，因为机器人要按该代码回答输入配对码的人：格式错误、未知或已使用的配对码为 `invalid-code`，超过有效期的为 `expired-code`。`bridge-unavailable` 仍留在导出的 `ChatBotErrorCode` 联合类型中；没有调用会抛出它。

被取消的请求会重新抛出其中止信号，而不是映射为错误码。存储失败按普通错误传播。

## 桥的生命周期

桥的基础设施依次是 `chat-harniverse-client` 插件和带 `embedded: true` 的 `chat-bridge` 插件，后者从不请求 Host 进程退出。它在 Host 启动时已有已启用机器人、添加或启用机器人时启动。所有者相关的调用不会启动它：这些调用只读写所有者身份记录，而人要向机器人发送 `/pair` 来兑换配对码，这需要一座带在线机器人的运行中的桥。每个已启用的机器人是另一个子插件 fiber，它用非密钥值和各密钥的凭据名调用 `descriptor.mount`，因此释放该 fiber 只会注销这个机器人的适配器。

最后一个已启用的机器人被停用或删除时，桥按先机器人、再桥、最后客户端的顺序停止。挂载抛出错误的机器人处于 `error` 状态并带固定消息，不影响其他机器人。桥启动失败时，所有已启用的机器人和桥本身都显示为 `error`；下一次变更或 `retryBot` 会再次尝试启动。所有资源随插件作用域一起释放。

客户端的 origin：HTTP 的 Web 服务器为 `http://127.0.0.1:<端口>`，端口取自监听器实际获得的端口；HTTPS 为 `https://localhost:<端口>`。桥无法登录以 `--dangerously-skip-authentication` 运行的实例；管理器会把这种情况报告为桥错误，且不创建 Grant。

### 桥的 Grant

首次启动时，管理器执行与 `dsh chat init` 相同的步骤：生成 P-256 签名密钥并存入凭据 `DSH_CHAT_BRIDGE_SIGNING`，登记一个名为 `chat-bridge`、只含 `harniverse.observe` 与 `harniverse.operate` 的 API 客户端 Grant，并把它的 id 存入 `DSH_CHAT_BRIDGE_GRANT_ID`。该 Grant 以此名称出现在用户的 Grant 列表中。登记过程幂等，并复用已有的凭据：已有密钥会保留；若某个 Grant 是该密钥的、仍有效且同时具备两项能力的 API 客户端 Grant，就复用它（按已存的 id 或按密钥查找，后者也能修复丢失的 id 凭据）；已撤销或不可用的 Grant 会被替换。持有别的密钥的同名 Grant 保持原样，新的 Grant 命名为 `chat-bridge-<时间戳>`；`dsh chat init` 写入的凭据位于 `dsh chat` 配置自己的凭据文件中，因此从未持有密钥的 Web Host 会生成自己的密钥。登记需要已存在所有者 Grant，因此尚未完成设备登录的实例会报告要求登录的桥错误。删除所有机器人后，密钥与 Grant 仍保留。

Grant 登记表是认证提供方监视的文件，因此第一次 `events.mux` 连接可能被拒绝一次，并在客户端的重连延迟之后重试。

### 机器人状态

| 状态 | 条件 |
|---|---|
| `disabled` | 机器人未启用。 |
| `starting` | 桥或机器人的挂载尚未完成，或桥还没有该适配器的状态。 |
| `online` | 桥报告 `running`。 |
| `reconnecting` | 桥报告 `reconnecting`：与平台的连接中断，正在重连。 |
| `error` | 桥报告 `credential-rejected`（凭据被平台拒绝，请更新后重试）、`conflict`（另一个程序正在使用这个机器人）或 `stopped`；挂载抛出了错误；平台提供方未挂载；或桥启动失败。 |

状态在每次 `snapshot` 时现算，因此客户端轮询即可，无需事件。

### 机器人默认值

每次桥启动时，管理器向 `ctx.chatBridge.useBotSettings` 注册一个提供者。它每次调用都读取登记表，并按平台与 `identity.botId` 匹配，所以 `updateBot` 的修改无需重启机器人就适用于下一个新建的所有者会话。桥只把 `workspace`、`agentProfile` 与 `model` 应用于所有者的新会话。工作区必须是绝对路径，但不要求存在。机器人的 `workspace` 同时决定哪个工作区面向 bot，见下文“提示词来源”。

## 提示词来源

`session.prompt` 接受可选的 `origin`，用来说明提示词从哪个渠道进入。Host 校验它的形状，然后询问 `llm/prompt-origin` waterfall。管理器的监听器只在调用方是 grant，且其 id 是内嵌桥的 Grant，或是名为 `chat-bridge` 或 `chat-bridge-<timestamp>` 的 API 客户端 Grant（即 `ensureBridgeGrant` 和 `dsh chat init` 登记的名称）时，才接受 `bot` 来源。其他任何 Grant、`bypass` 主体和没有主体的调用方都会被拒绝，提示词以 `origin-not-allowed` 失败。最内层的解析把 `web` 或 `cli` 来源按声明记录，因此这些渠道不需要监听器。

对被接受的 bot 来源，管理器在准入时决定一个字段，由 Host 随来源一起记录在用户消息的 source 上：当会话的工作目录是面向 bot 的工作区，即至少一个机器人配置的默认工作区（`settings.workspace`）时，`modelVisible: true`。两个路径在都存在时按 realpath 比较，否则按字符串比较。该决定在准入时固定：之后修改机器人的默认工作区不会改写已记录的消息。

管理器在会话存储上注册一个 `user/message` 消息投影。已记录来源是带 `modelVisible: true` 的 bot 来源的用户消息，派生时其第一个文本块以 `[User <platformUserId> from <Platform>]\n` 开头，例如 `[User 1001 from Telegram]\nhello`。平台标签取适配器描述符的显示标题，在派生消息时读取；没有注册描述符时取平台 id。没有文本块的消息会得到一个末尾的文本块。标识放在第一个文本块的开头而不是自成一块，是因为 `image/offload` 投影按持久位置定位图片。原始的已记录消息不变，来源本身从不作为字段到达模型；发往其他任何工作区（例如用 `/ws` 选择的工作区）的 bot 提示词会记录其来源，但派生时不带标识。

## 测试状态

单元测试在脚本化的平台、内存凭据以及桥和其客户端的替身之上运行真实的管理器，覆盖所有者身份记录、`llm/prompt-origin` 监听器和标识投影。Loader 组合测试运行真实的 Web 服务器、认证提供方、凭据、存储域、适配器注册表、Telegram 提供方、管理器、嵌入式桥与 HTTP 客户端；它对照脚本化的 Bot API 添加机器人，使其上线，经真实 HTTP 路径绑定一位所有者，并把所有者的第一条提示（作为 bot 提示词带标识）转发到脚本化的 `/api`，由后者用真实的质询验证所登记的 Grant。经真实网关的模型往返属于 Web 端到端测试。

## Model Experience

### Bot 发送者标识

#### What the model sees

在面向 bot 的工作区里，每条 bot 提示词的第一个文本块以 `[User <platformUserId> from <Platform>]\n` 开头，由管理器的 `user/message` 投影根据已记录的来源渲染：平台用户 id（从不使用显示名），以及适配器描述符中平台的显示标题。来自 Web 和 CLI 的提示词不带标识，发往其他任何工作区的 bot 提示词也不带。

#### Token effect

每条带标识的 bot 提示词增加标识自身的 token：方括号框架、平台用户 id 和平台标题。

#### KV Cache effect

仅追加：标识属于新追加的用户消息，不改变更早的请求 token。只要平台的描述符保持其标题不变，带标识的消息在每次构建时都派生相同的文本。

## Known Limitations and Deferred Work

- 凭据无法就地轮换：Remote 没有更新密钥的调用，需要删除机器人后重新添加。所有者绑定会保留，因为所有者身份记录按平台和用户记录它们。
- 两个进程轮询同一个机器人会冲突。桥会把该机器人报告为带冲突消息的 `error`，且不会停止 Host；要在 `dsh chat` 和 Web Host 中使用同一个机器人，必须停用其中之一。
- 撤销 `chat-bridge` Grant 会使正在运行的桥无法登录。下一次桥启动时会登记新的 Grant，停用后再启用最后一个已启用的机器人，或重启 Host，都会触发这一点。
- 桥要求 Web 实例以 Grant 认证运行并已完成所有者的设备登录；旁路模式的实例无法使用 IM 机器人。
- 管理器加载时已在运行的会话保留构造时的投影，因此其中的 bot 提示词派生时不带标识。
- 平台标题在派生消息时读取：在没有挂载该平台描述符的环境里重新打开会话，标识会使用平台 id 派生，从而改变该消息的 token。
- 没有文本块的 bot 提示词（例如一张照片）会在图片之后得到一个末尾的文本块作为标识。
- 标识只到达 `deriveMessages()` 的返回值；Web 对话记录、朗读，以及 `token-meter` 和 `session-query` 的原始事件折叠读取的是已记录的消息，看不到标识，就像它们看不到图片卸载桩一样。
- `ChatPlatformField` 在 `src/types.ts` 中重新声明，使面向客户端的类型不必引入适配器包的运行时依赖图；适配器的字段类型有变更时，这里需要同样的变更。
- 当 TLS 监听器的证书不包含 `localhost` 时，嵌入式客户端无法验证它，经桥转发的提示会失败；使用运行时的信任库，不支持自定义 CA。
- `Url` 字段按键的后缀识别，因为描述符的字段类型不带格式信息。
