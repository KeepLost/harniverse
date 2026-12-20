# bundle/ — profile 插件组合包

[English](README.md) | 中文

Profile 组合包：在 manifest（元数据清单）中声明 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }` 的 npm 包，因此可作为 patch 层安装进 `dsh --profile` 组合（[profile 约定](../boot/app-boot/README.md#profiles)）。组合包的实体是它的 patch 列表；有些组合包还附带由其 patch 挂载的运行时粘合插件。

| 包 | 职责 | ctx key |
|---|---|---|
| [`base/`](base/README.md) | 每个 profile 最先应用的共享 dsh 核心 | —（仅 patch） |
| [`auth-app/`](auth-app/README.md) | 不挂载网络服务的一次性本地设备和 API client Grant 管理 | 挂载 `auth-runner` |
| [`chat-app/`](chat-app/README.md) | IM 聊天桥接：通过一个操作员 Grant 把 Telegram 和飞书接到本地 Harniverse，并提供 `init`、`status`、`bindings`、`rotate-key` 维护操作 | 挂载 `chat-runner`、`chat-bridge` |
| [`network-app/`](network-app/README.md) | 网络维护：对 home 的网络权威执行一次性的 `status`、`create`、`topology`、`hand-over`、`resolve`、`follow` 与 `endpoint` 操作，各打印一个 JSON 文档 | 挂载 `network-authority`、`network-runner` |
| [`web-app/`](web-app/README.md) | 浏览器表层：web patch 层 + 运行时粘合插件 | 挂载多条配置行 |
| [`headless/`](headless/README.md) | 直接运行在 base 之上的一次性任务模式，不含 Host 或 Web 层 | 挂载 `headless-runner` |

内置组合包从 dsh 安装目录解析；树外（out-of-tree）组合包通过 `dsh plugin --profile <name> add <package>` 安装进 profile。
