# `@deepseek-ai/dsh-chat-app`

[English](README.md) | 中文

这是独立的 IM 聊天桥接组合包。`dsh chat` 启动该 profile；它不挂载 Web 服务、认证 Provider 或 Agent，也不监听端口。桥接器是运行中 Harniverse 的客户端：只通过一个操作员 Grant 访问本地 `/api`，因此 Telegram 和飞书消息与浏览器使用同一个经过认证的接口。

`chat-startup` 解析其余参数并发布 `chatStartup`。裸 `dsh chat` 与 `dsh chat run` 会挂载桥接行（`chat-adapters`、`chat-client`、`chat-telegram`、`chat-feishu`、`chat-bridge`）并持续运行直到停止。四个维护操作随后通过 `ctx.appExit` 请求有界退出：`init`、`status` 和 `rotate-key` 只挂载存储、凭据和 `chat-runner` 行；`bindings` 还会挂载 `chat-client`，并经它访问 Host。

- `dsh chat init` 创建 P-256 签名密钥，注册仅含 `harniverse.observe` 与 `harniverse.operate` 的 `chat-bridge` Grant，把密钥和 Grant id 存为凭据；若 `$DSH_HOME/profiles/chat/patch.yml` 尚不存在则写入配置模板，并打印 owner 的配对方式：在 Harniverse 设置页生成一次性配对码，在私聊中向机器人发送 `/pair <code>`。Harniverse 必须已有 owner 设备，否则会提示先完成浏览器登录。
- `dsh chat status` 只读：报告密钥、Grant 及其是否仍然有效、Harniverse 在 `--origin`（默认 `http://127.0.0.1:3080`）是否应答，以及桥接状态中的身份和会话数量。
- `dsh chat bindings` 只读：经 `chatBots/snapshot` 列出 Harniverse 主机记录的 owner 绑定，每条绑定一行，包含平台、平台用户 id、显示名和配对时间。它不打印签名密钥、令牌或 Grant id。它不能绑定或解绑：解绑只能在设置页进行，因为桥的 Grant 只持有 observe 和 operate。
- `dsh chat rotate-key` 替换密钥、注册新 Grant，并撤销旧 Grant。

平台令牌、Grant id 和签名密钥保存在 `$DSH_HOME/chat-bridge/credentials.yaml`（权限 0600）；桥接状态保存在 `$DSH_HOME/chat-bridge/storage`。两者都与 Web 组合的存储分开。通过 profile patch 编辑桥接行和平台行；patch 会替换该行的整个 config。模板只配置 `members` 和 `imRoot`：owner 在聊天中用设置页签发的配对码绑定，没有工作区别名。

web Host 也可以改为在进程内运行桥，机器人从设置分区“IM 机器人”添加（[`chat-manager`](../../chat/chat-manager/README.md)）。该内嵌桥有自己的凭据和存储，但读取 Host 上同一份 owner 绑定；两个进程轮询同一个机器人会冲突，所以同一个机器人只在两者之一中运行。

仅运行时的行使用 Loader 的 `disabled` 键，它在创建行时只求值一次，看不到兄弟插件稍后发布的服务。因此随附的 patch 读取启动器的 `cmdlineArgs` 快照，仅在无参数或参数为 `run` 时启用它们；`chat-client` 行另外还为 `bindings` 启用。对应的默认运行规则位于 `src/startup.ts`，两处必须保持一致。

其 manifest（元数据清单）声明 `dsh.bundle.homeOwnership: "shared"`，因此 Web 持有 home 租约时，`init`、`status`、`bindings` 和 `rotate-key` 仍然可用（参见 [profile 所有权](../../boot/app-boot/README.md#profiles)）。

## Model Experience

None, as this bundle only relays chat text to a Harniverse session and never creates an Agent or contributes model context itself.

#### KV Cache effect

None; the bundle performs no model request.

## Known Limitations and Deferred Work

- Telegram 和飞书目前只用 mock 测试过。接入真实平台需要把 bot token（Telegram）或应用 id 与 secret（飞书）存为凭据，并在 profile patch 中配置对应的行。
- 桥接器需要一个运行中的 Harniverse。它会重试，`status` 会显示可达性，但不会自行启动 Web。
- `dsh chat run --help` 以及 `run` 之外的参数形式只会打印帮助或错误，不会挂载桥接器。
