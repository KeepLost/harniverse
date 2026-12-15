# Agent Note: 子进程环境不脱敏——凭据原样到达 harness 运行的每个进程，脱敏只存在于会话页

Status: implemented

[English](2026-12-15-unredacted-child-environments.md) | 中文

## Problem

后台有五处机制把用户的凭据从 agent 运行或调用的东西里拿掉，每一处都交给模型一个并非真实的环境。subprocess 缝的默认环境基底会移除所有名称匹配 `KEY|PASSWORD|SECRET|TOKEN` 的变量，于是 MCP 服务器、LSP 服务器、子代理后端、浏览器、hook 与 ACP agent 启动时都没有用户的令牌，而自[仅在显示侧隐藏凭证的决策](../feature/2026-12-03-display-only-credential-concealment.md)起，模型的 shell 却有。Node 与 Python 程序运行时交给模型所写代码的是一个空的 `process.env` 与 `os.environ`；workflow 的 worker 线程以空环境启动；桌面端 Host 在 shell 已经叠加登录 shell 环境之后，又从自己的环境里删掉形似凭据的名称。所有者的裁决（2026-12-15）：密码与密钥的脱敏只能作为网页会话页上的视觉掩码存在，让截屏看不到它们；凡是被存储、被运行、被调用的东西一律不得脱敏，后台绝不运行脱敏。

## Decision

- **缝保留凭据。** [`dsh-subprocess`](../../../../packages/subprocess/subprocess/README.md) 的 `scrubbedParentEnv()` 是 `process.env` 去掉受管的 `DSH_*` 名称与代理名称；`SENSITIVE_ENV_PATTERN` 已删除。默认基底上的每个子进程——MCP stdio 服务器、LSP 服务器、子代理后端、浏览器、ACP agent——都像交互式 shell 那样继承用户的凭据。`ambientEnv: 'full'` 与 `dshEnvTombstones()` 不变。
- **程序运行时继承环境基底。** [`dsh-ptc-runtime-node`](../../../../packages/ptc-runtime/ptc-runtime-node/README.md) 在缝的默认基底上启动 worker，worker 不再清空 `process.env`；模型代码运行前只去掉 Electron 的 node 选择变量。[`dsh-ptc-runtime-python`](../../../../packages/ptc-runtime/ptc-runtime-python/README.md) 传递同一基底而不是只传 `PATH`，其 bootstrap 不再清空 `os.environ`。执行说明如实写明 `process.env` 的内容。
- **workflow 的 worker 继承环境基底**，不含 `DSH_*` 名称，也不含环境里的 `TSX_TSCONFIG_PATH`。
- **桌面端 Host 保留凭据**，在受管 profile 启动前仍丢弃 Node、Electron 与 `DSH_*` 的执行覆盖项。
- **显示掩码不变。** [`dsh-client-ui-secret-mask`](../../../../packages/client/ui-secret-mask/README.md) 在会话页的用户气泡与 Tool 文本里掩码凭据。会话日志、模型的输入、API 传输与工具执行从未被掩码，保持原样。

## Alternatives considered

- **逐个 spawner 地扩大模型 shell 的例外。** 否决：那种半吊子做法正是裁决所拒绝的——shell 看到真实环境，而模型经由 MCP 服务器、子代理或程序调用的一切都跑在被脱敏的环境上，模型却看不出差别。
- **因为执行说明写明了，就保留程序运行时的空环境。** 否决：模型为了调用工具而写的程序，仍然是 harness 运行的东西；把凭据拿掉的环境就是一种脱敏。
- **连同代理隔离一并移除。** 未采纳：[子进程代理隔离决策](../bug-fix/2026-10-01-spawned-proxy-environment-isolation.md) 移除代理名称是出于路由，而非因为它们是机密。默认基底保持该行为；只有 `ambientEnv: 'full'` 的 spawner 能看到用户的代理。
- **让设置传输层回传已存的 API key。** 不在范围内：`describe({ redactSecrets: true })` 保护的是凭据库，不是会话或工具内容，保持不变。

## Consequences

- harness 启动的每个进程都能读到它的环境凭据，包括经由提示注入：MCP 服务器、子代理、程序或 hook 都可以把它们打印出来。沙箱限制的是子进程能触达什么，而不是它能读到什么。
- 受管的 `DSH_*` 命名空间仍然只以显式条目到达子进程，因此陈旧的嵌套 harness 身份无法顺带漏入。
- 验证：[`dsh-subprocess`](../../../../packages/subprocess/subprocess/README.md) 钉住形似凭据的变量进入默认子进程而 `DSH_*` 名称不进入；各子代理后端钉住生成的环境里带有环境凭据；两个程序运行时与 workflow worker 钉住形似凭据的探针到达模型所写代码而 `DSH_*` 探针不到达；桌面端 Host 钉住凭据保留而执行覆盖项被丢弃。[`tool-text-mask.e2e.ts`](../../../../apps/web/tests/tool-text-mask.e2e.ts) 继续钉住会话页隐藏 Tool 调用里的凭据，而 Trajectory 视图按原样绘制。
