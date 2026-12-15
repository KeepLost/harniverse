# Agent Note: 仅在显示侧隐藏凭证——模型的 shell 运行在真实环境上，会话页隐藏工具文本

Status: implemented

[English](2026-12-03-display-only-credential-concealment.md) | 中文

## Problem

有两处替模型决定了什么算“密码”。[环境继承决策](../architecture/2026-09-22-ambient-env-inheritance.md)让每个子进程都从清除过凭据的基底起步，除非其模式已经带有完全信任，于是一条受限的 bash 调用会丢掉 `GITHUB_TOKEN`、`NODE_AUTH_TOKEN`，以及任何名称命中 `KEY|PASSWORD|SECRET|TOKEN` 的变量：实际执行的命令不再是模型下达的那条。[已发送用户文本掩码决策](2026-10-26-user-text-credential-masking.md)只在用户自己的气泡里隐藏凭证，而同一个地址出现在 agent 的命令行里时，就在下一行以明文绘制。所有者的裁决（2026-12-03）：对工具调用的任何改动都是对 agent 运行本身的改动。隐藏只能存在于用户在会话页看到的内容里；模型读到的与实际运行的保持同一份，轨迹视图与存储的日志一律保持原样。

## Decision

- **面向模型的 shell 在任何沙箱模式下都继承 harness 完整的环境基底。** `dsh-bash-local`、`dsh-pwsh-local` 以及 `dsh-terminal-bash` 面向模型的 PTY 无条件标记 `ambientEnv: 'full'`（完全访问授权与用户终端本就如此），因此受限命令看到的用户凭据、代理与工具链变量与交互式 shell 中的完全一致。它们都首先合并 `dshEnvTombstones()`——`dsh-subprocess` 新增的助手，把环境中的每个 `DSH_*` 名称列为墓碑——因此受管命名空间仍只携带有意提供的事实，陈旧的嵌套 harness 身份无法漏入。清除规则本身（`SENSITIVE_ENV_PATTERN`）对其他所有子进程保持不变：MCP 与 LSP 服务器、子代理后端、浏览器、worker 线程。
- **已发送用户文本注册表长出文本掩码，会话页经由它绘制工具文本。** `ctx.conversation.sentUserText.mask` 是一个可观察量，承载各规则合并后的字符串掩码：匹配的 `data` 若携带 `masked` 写法（内置 secret 规则的契约）即被替换；只做装饰的规则不隐藏任何内容，扫描在其区间内继续。`ui-tool` 在它的两个注册上都经注入的 `hooks` 区绑定该掩码（`useTextMask`），再通过 owner 载荷把绑定后的 `maskText` 交给每个 keyed 视图，并贯穿各纯 card model：终端的命令行、描述与输出；行的摘要、请求体与压平的输出；read、diff、search、web 卡片的文本；详情面板的输入（由 `ui-conversation` 绘制）及其无 renderer 时的 fallback。路径与 URL 永不被掩码——它们同时也是打开动作使用的值——视图收到的冻结 `block` 也永不被掩码：它正是工具执行、模型读到的那个调用。轨迹视图（`ui-trajectory`）按日志读取请求，凭证按原样绘制。

## Alternatives considered

- **在所有地方移除凭据清除（一条启发式，零个使用者）。** 本次改动拒绝：裁决点名的是命令行。MCP 服务器、LSP 服务器、子代理后端与浏览器各有自己的信任叙事和已记录的边界；它们是否跟进由所有者下一步决定，已记录在 `dsh-subprocess-local` 的 README 中。
- **第三种环境模式（`'user'`：完整环境减去 `DSH_*`）。** 拒绝：`ambientEnv` 会为一个 spec 已经表达的区分长出一套词汇——显式的 `undefined` 墓碑即可移除一个普通的继承条目——因此改由各 spawner 在 `'full'` 之上合并 `dshEnvTombstones()`。
- **像完全访问模式已有做法那样逐字继承环境中的 `DSH_*`。** 拒绝：bash 的集成测试钉死了陈旧的外层 `DSH_SESSION_JSONL` 不得到达首轮的 shell；墓碑同时为完全访问模式补上了这个缺口。
- **在把冻结 block 交给视图之前先掩码。** 拒绝：视图要依据 block 作答——要打开的路径、要提交的问题选项——对它掩码会把被隐藏过的字符串喂回模型，恰恰是本次改动要消除的那种损坏。只有绘制的字符串经过掩码。
- **在 Host 侧的 render intent 内掩码（`presentCall`/`presentResult`）。** 拒绝：隐藏会随事件帧传递，无法跟随运行时组合进来的规则；浏览器侧的显示事实归属于绘制它的那个页面。
- **为工具文本提供逐值的显示控件。** 暂缓：轨迹视图已能读回原文；在流式输出上做显示控件需要各 primitive 并不携带的按次状态；被掩码卡片的复制动作复制的是掩码后的字符串。
- **把掩码限定在已发送的用户文本。** 裁决拒绝：agent 的命令行正是凭证实际出现的地方。

## Consequences

- 受限命令如今能读到 harness 环境中的凭据（`echo $SOME_TOKEN` 会打印出值），包括提示注入诱使模型打印出的任何内容；沙箱限制的是子进程能触达什么，而不是它能读到什么。放弃清除规则这一部分的保护，是所有者的明确选择。
- `ambientEnv: 'full'` 不再只为完全信任保留；`dsh-subprocess` 的 JSDoc 与子系统页面已如实说明，[环境继承决策](../architecture/2026-09-22-ambient-env-inheritance.md)在 `'full'` 与 `'scrubbed'` 之间保留 `DSH_*`／代理的区分。
- 会话页上的工具文本只按格式隐藏，没有显示控件；助手正文、输入框草稿、轨迹视图与存储的日志均未改变。
- 验证：`dsh-bash-local`、`dsh-bash-sandbox`、`dsh-pwsh-local` 与 `dsh-terminal-bash` 以形似凭据的探针断言受限与完全访问两种模式下的环境继承；`dsh-tool-bash` 的集成测试钉住 `DSH_*` 墓碑；`dsh-subprocess` 覆盖 `dshEnvTombstones`；`ui-conversation` 覆盖注册表掩码（替换、装饰透传、响应性）与详情输入；`ui-tool` 覆盖每个 model 与视图经掩码的行为以及真实注册路径——在会话中注册的规则触达已挂载的聊天行；`ui-secret-mask` 覆盖其规则经注册表掩码生效；浏览器 e2e `tool-text-mask.e2e.ts` 种入一条命令行经带密码的地址克隆仓库的 bash 调用，并断言会话页把它隐藏着绘制，而轨迹视图按原样绘制。
- 本决策保留在其他所有子进程上的环境清除，已由[子进程环境不脱敏的决策](../architecture/2026-12-15-unredacted-child-environments.md)移除。
