# Agent Note：聊天适配器注册表的 QQ 提供方

Status: implemented

[English](2026-11-30-qq-chat-adapter.md) | 中文

## 问题

聊天桥通过一个与平台无关的适配器约定接入两个平台：Telegram 和飞书。wave-9 吸纳评审把 QQ 适配器列为一个产品选择：官方 harness 在其实验性 IM 产品线里自带一个（位于 `vendor/im/adapter-qq`、由 Satori 派生的 vendored 适配器），评审还记录了该平台的三条事实，它们决定了任何移植的形态。QQ 官方机器人只经一个出站 WebSocket 网关接收事件，因此不需要公网入口；一条回复只有在携带它所应答消息的 id（`msg_id`）、且处于一个窗口和回复预算之内时，才能不占主动消息配额地被接受；而且该平台根本没有消息更新。评审点名的唯一约定缺口是：桥的发送路径不携带被动回复 id——桥从不设置 `replyToMessageId`，单聊也不例外（在仍接纳群聊时，也只有群聊回复的第一个分块携带它）。

## 决策

- 新包 `packages/chat/chat-adapter-qq`（`@deepseek-ai/dsh-chat-adapter-qq`）在不修改既有约定的前提下实现它：一个函数插件，注入 `chatAdapters` 与 `credentials`，注册 `qq` 平台描述符，并为每个已配置的应用挂载一个适配器。各组合包把它挂在飞书与 Telegram 行的旁边（CLI 的 `chat-app`；`web-app` 以 `apps: []` 挂载，让设置页能经通用描述符路径列出并挂载 QQ 机器人）。
- 被动回复的缺口在适配器内部解决。`PassiveReplies` 记住每个会话最新一条入站消息，以及已针对每条被记住消息预订的回复次数。一次发送先针对桥指定的消息索取票据，否则针对该会话最新的消息，须处于平台窗口（群聊五分钟、单聊六十分钟，提前两秒关闭）与预算（五条与四条）之内，并为每条回复编号 `msg_seq`。没有可索取的票据时，消息以主动方式发出，受平台配额约束，桥看到的是平台应答的任何拒绝。未授予主动消息配额的会话会以 `40034105` 拒绝主动发送；该失败为 `send-failed` 且 `published: 'no'`，并通过 `PassiveReplies.explain` 写明情形——回复没有应答本会话收到的入站事件，或所应答事件的窗口或回复预算已用尽（见 [wave-10 修复批次](../bug-fix/2026-12-07-wave10-upstream-fix-batch.md)）。
- 范围遵循平台提供什么、桥能用什么。双向文本与文件传输已实现：单聊消息、群聊 @ 提及，以及全量模式的 `GROUP_MESSAGE_CREATE`（只有提及机器人才被寻址）成为 `message`；文件以 base64 经按会话作用域的上传路由上传，再以媒体消息发出。未实现的部分，或因平台没有对应 API，或因桥没有消费者：消息编辑（桥已经退化为只发最终输出）、键盘（按钮依附于 markdown 消息且需要平台权限；提示以文本到达）、输入提示、回应表情、撤回、流式输出、入站的编辑与撤回。能力块声明的正是这些，桥不需要任何 QQ 分支。
- 附件只经 https、从平台自己的下载主机（`qpic.cn`、`qq.com`、`qq.com.cn`）、不跟随重定向、并在大小上限之内被接纳。附件 id 就是下载 URL，`fetchAttachment` 会重新校验它，因此被篡改或外来的 id 永远无法把桥的下载变成对任意地址的请求。这维护了评审的既定立场——桥绝不获取取自消息的 URL：这里的 URL 是平台为其托管的文件签发的，且被限定在平台主机之内。
- 入口只导出 Loader 读取的内容（`name`、`inject`、`Config`、`apply`）以及 `Config` 类型；描述符、传输层和适配器类位于 `src/platform.ts`、`src/adapter.ts` 及其同级文件，测试通过相对导入访问它们。两个同级适配器把这些从入口导出属于已基线化的债务；新包遵循规则，而不是扩大基线。
- token 以单飞刷新的方式缓存，在过期前一分钟刷新，并在每次获取时重新从凭据存储读取，因此轮换后的 AppSecret 无需重启即可生效。token 失败被标记为 `token` 且 `published: 'no'`：尚未发出任何消息请求。`classify` 把 token 拒绝、重复的 401 以及网关关闭码 4004、4012、4013映射为 `auth-failed`；HTTP 429 与平台配额代码映射为带 `Retry-After` 提示的 `rate-limited`；HTTP 413 与超限文件映射为 `file-too-large`；其余在连接或下载期间映射为 `network`，在发送期间映射为 `send-failed`，并由事实设置 `published`。
- `apps[].appId` 接受数字，因为 YAML 会把未加引号的 AppID 读成数字；加引号或不加引号的 AppID 都能工作。

## 考虑过的替代方案

- **让被动回复 id 穿过桥的约定** — 否决：桥将为一个适配器学习一条平台规则，而适配器本就看到每一条入站消息，这已满足全部簿记所需。
- **移植官方 IM 宿主** — 否决，如评审所记：桥已经拥有准入、配对、会话与渲染，而官方宿主“先入库再 ACK”的去重与桥基于平台消息 id 的 `seen` 表所做的事情重复。
- **为交互提示实现键盘** — 暂缓：桥写下的标签（"Approve once"）超过平台十个字符的标签上限，键盘需要 markdown 消息和一项平台权限，而一张被拒绝的卡片会让审批无法触达。文本提示今天就能工作。
- **从事件携带的任意 https URL 获取附件** — 否决：附件 id 经桥的事件路径到达适配器，且日志行会打印它；主机允许列表把获取限定在平台之内。
- **像同级包那样从包入口导出描述符与适配器** — 否决：`verify-plugin-entry-exports` 把这些导出视为门禁之前的债务，新增基线行需要领域负责人的确认。

## 后果

- 家庭网络里的 QQ 机器人无需端口转发或 webhook URL 即可工作；网关会话经 `RESUME` 在桥的重连之间存活，失效的会话会重新 identify。
- 每条消息消耗其所应答消息的一次被动回复。一条在 2,000 字处切分的回复、一个文件和一条提示，可能耗尽一条消息授予的五次（群聊）或四次（单聊）回复；其余部分以受配额约束的主动消息发出，或以平台的拒绝失败。
- 桥只接纳私聊，因此适配器规范化的群事件不会到达模型，桥也只在单聊中回复（见[机器人身份 Agent Note](../architecture/2026-12-19-im-bot-identity-and-prompt-origin.md)）。
- 同一 AppID 上的两个实例会争夺网关会话。适配器在 `INVALID_SESSION` 时重新 identify 而不是报告冲突，因此“每个应用一个实例”是运行规则，而非强制规则。
- 设置页通过描述符列出 QQ，并带有一句 QQ 专属的空状态文案；除 `ui-settings-im` 之外没有任何客户端包改动。
- 平台的文本长度与文件大小上限未公布；2,000 字符与 10 MiB 是低于已知拒绝报告的选择。
- 尚未使用真实的 QQ 应用；适配器针对伪造平台、按真实形状录制的夹具，以及一次真实 Loader 组合进行验证。

## 测试

`packages/chat/chat-adapter-qq/tests/token.spec.ts`（缓存、刷新窗口、单飞刷新、每一种失败）、`api.spec.ts`（请求头、唯一一次 401 重试、应答与错误解码、四条路由）、`gateway.spec.ts`（identify 与 resume、心跳存活性、分发交接顺序、每一种结束方式）、`normalize.spec.ts`（三种消息事件、提及处理、附件接纳、时间戳）、`passive.spec.ts`（窗口、预算、最新消息回退、边界）、`adapter.spec.ts`（运行循环、被动与主动发送、文件、下载、分类）、`descriptor.spec.ts`（字段、探测、挂载、轮换、释放），以及 `loader-composition.spec.ts`（一次真实 Loader 组合，由替身宿主探测并挂载一个托管应用）。每个源文件保持 100 % 覆盖率。`packages/bundle/web-app/tests/web-app.spec.ts` 固定描述符行；`packages/client/ui-settings-im/tests/channel-panel.client.spec.tsx` 固定空状态文案。
