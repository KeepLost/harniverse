# Agent Note: dependabot 清扫——六条安全底线、三个兼容升级、tar 8 暂缓

Status: implemented

[English](2026-12-06-dependabot-sweep-security-floors.md) | 中文

日期：2026-12-06。范围：`pnpm-workspace.yaml`（安全 override 与 `minimumReleaseAgeExclude`）、`pnpm-lock.yaml`、直接声明 `ws`、`cross-spawn`、`@modelcontextprotocol/sdk` 与 `smol-toml` 的清单，以及运行 `actions/setup-python` 的三个 workflow。一个清扫分支收下本仓库能接受的每一条有修复的告警与兼容的 dependabot 升级，并记录其余为何维持原状。

## 问题

六个包上开放着三十一条 dependabot 告警——`tar` 二十一条、`cross-spawn` 三条、`glob`、`dompurify`、`minimatch` 各两条、`ws` 一条——同时九个 dependabot PR（#315–#319、#332、#352、#354、#359）停在过时的基线上：两个安全 PR（#354、#359）的 CI 因其重新 rebase 的锁文件触发供应链发布龄违规而变红，其余败在对时序敏感的道上。其中三个包从出厂代码可达：`cross-spawn` 经 `subagent-oar` 内嵌的 OAR 运行时与 pi agents，`ws` 是 `client/connection`、`remote-hosts`、聊天适配器与 `browser-controller` 的传输层，`minimatch` 11 经 `subagent-oar` 下的 `@earendil-works/pi-coding-agent`。`glob` 14 与 `dompurify` 位于测试与文档链，`tar` 位于构建工具链。

## 决策

- **传递依赖的底线留在 override，直接依赖在各自清单里移动。** 带范围的 override 把受影响区间内的每一次解析都钉到修复版本：`'cross-spawn@>=7.0.0 <7.1.2': '7.1.2'`（GHSA-ghv9-86vm-4v8m、GHSA-m6qr-m48x-3xhh、GHSA-w3gc-668g-rf8f）、`'tar@>=7.0.0 <7.5.24': '7.5.24'`（GHSA-ph3c-p786-j4rp）、`'glob@>=9.0.0 <=14.0.5': '14.0.6'`（GHSA-qxr8-q827-836c、GHSA-c6wh-w8c3-cv3g）、`'minimatch@>=7.0.0 <=11.0.7': '11.0.8'`（GHSA-cf2h-pxjq-68xw、GHSA-c859-jr93-m5j4）、`'ws@>=8.0.0 <8.23.1': '8.23.1'`（GHSA-37g9-w4hg-h9qr——可选后端 `@google/genai` 以 peer 形式解析 `ws`，上界使其与清单保持同一份副本），以及 `dompurify: '3.5.0'`（GHSA-qm7q-q8h9-jg8q、GHSA-hrxw-jjj6-2g2j）。`subagent-oar` 声明 `cross-spawn` `^7.1.2`，六个清单声明 `ws` `^8.23.0`；`minimumReleaseAgeExclude` 跟随每一处移动过的钉版。
- **cross-spawn 落在 7.1.2，而非最低修复版 7.1.1。** 7.1.2 还恢复了批处理文件在 `%~dp0` 下看到自己所在目录的能力——7.1.0 对 `PATH` 上找到的 shim（例如 Gradle 的）破坏了这一点，一个在 Windows 上派生命令 shim 的 agent 会继承这个回归。
- **tar 留在 7 线。** 二十一条 tar 告警里有二十条只在 8.x 修复，而 tar 8 是一套新 API——回调与 Node.js 流被移除，`Parser`、`Pack`、`Unpack` 不再是流——仅有的两个消费者却仍声明 `^7`：`node-gyp` 12.4.0 在发版说明所记载的源码安装过程中解压 Node 头文件，`app-builder-lib` 26.15.7 在桌面打包内部解压；两者最新的发布（`node-gyp` 13.1.0、`app-builder-lib` 26.18.0）也是如此。本次清扫取 7.5.24——它关闭 GHSA-ph3c-p786-j4rp——其余二十条保持开放，直到某个消费者的发布接受 tar 8。
- **三个兼容的 dependabot 升级落地：**`@modelcontextprotocol/sdk` 1.32.0 → 1.32.2，落在 `mcp-client`、`ssh` 与钉版（#316）；`smol-toml` 1.9.0 → 1.9.1，落在根清单与钉版（#317）；`actions/setup-python` 6.3.0 → 7.1.0，落在 `ci.yml`、`build-exe-for-python-sdk.yml` 与 `python-release.yml`（#332）。
- **MCP SDK 的升级移除三处类型断言。** 1.32.2 用 `| undefined` 为传输层的可选回调标注类型，客户端传输工厂与两个服务器 fixture 此前为 `exactOptionalPropertyTypes` 不匹配而保留的 `as Transport` 断言随之删除；全仓库的类型感知 lint 现在会拒绝它们。
- **三个大版本暂缓，无一因为缺陷：**`immer` 10 → 11.2.9（#319）重写了终结流程，并在客户端 store 里默认开启宽松迭代；`@anthropic-ai/sdk` 0.93 → 1.5.0（#315）跨过 Claude Code 提供方的 0.x 边界，需要真实提供方验证；`@openai/codex` 0.147 → 0.166（#318）移动了适配器对话的 Codex app-server，需要原生 Codex 测试。三者都不带告警，因此各自属于一次单独的、经充分验证的改动，而不是候选版清扫。

## 备选方案

**把 tar override 到 8.0.x，清空全部告警。** 否决：两个消费者都按 7 的 API 使用（`require('tar')`、流式 `extract`），override 会弄坏文档记载的源码安装与桌面打包。用坏掉的原生构建换一份更短的告警列表，是更差的交易。

**原样采用 dependabot 分支。** 否决：每个分支都带着对无关 `@aws-sdk/*` 条目的重新解析，它们比 pnpm 的一天 `minimumReleaseAge` 更新，这正是其 CI 变红的原因。清扫在当前基线上施加同样的清单改动，锁文件差异因此是每个包一次版本替换。

**把 cross-spawn 钉在最低修复版 7.1.1。** 否决：7.1.2 带有上文所述的 `%~dp0` 修复；多出的这个发布没有其他改动。

**把 `glob` 7.2.3 强制到 14.0.6。** 否决：`@electron/asar` 与 `rimraf` 2 使用 10.x 已移除的回调 API；为一条在 7 线没有修复的通告，override 会弄坏桌面打包链。

## 后果

十条告警随锁文件关闭：`cross-spawn` ×3、`dompurify` ×2、`minimatch` ×2、`ws`、`tar` GHSA-ph3c-p786-j4rp，以及 `glob` GHSA-qxr8-q827-836c。GHSA-c6wh-w8c3-cv3g 发布的范围是 `<= 14.0.5` 且无下界，因此 `glob` 7.2.3——在桌面打包链里只被 `@electron/asar` 与 `rimraf` 2 解析——可能让这一条继续开放；它从出厂代码不可达。dependabot #316、#317、#332、#352、#354、#359 作为“经此处落地”关闭；#315、#318、#319 作为“暂缓”关闭，理由同上。同日的[跟进笔记](2026-12-06-dependabot-major-updates-and-tar-dismissal.md)随后让三个暂缓的大版本落地、再移一次 minimatch 底线，并把 tar 与 glob 的通告按“仅构建期”dismiss。CI 负责穷尽的道，包括实际运行 tar 7.5.24 的桌面打包与原生构建。

## 测试

锁文件恰好替换八个条目，别无其他（`@modelcontextprotocol/sdk`、`cross-spawn`、`dompurify`、`glob`、`minimatch`、`smol-toml`、`tar`、`ws`）。对解析到被移动依赖的九个包，加上发版与声明清单脚本，跑聚焦 vitest：97 个文件、1523 个测试；唯一的失败——`remote-hosts` 的 `continuity.spec.ts`，在两个并行 worker 下的一次八秒重连轮询——单独运行三次三次通过，随所在包在单 worker 下（20 个文件、97 个测试）通过。`verify-third-party-notices`、`verify-mermaid`（经 mermaid 的 dompurify）、`verify-package-invariants`、`verify-dsh-package-licenses`、`typecheck` 与 `build:lib:host` 均为绿；构建出的 `subagent-oar` bundle 解析到 `cross-spawn` 7.1.2；`node-gyp install` 经 tar 7.5.24 下载并解压 Node 24.14.0 头文件。移除断言后重跑 `mcp-client` 与 `ssh`：23 个文件、359 个测试，三个被改动的文件通过类型感知 lint。

## 相关

override 体制的历史见 `pnpm-workspace.yaml` 注释；上一轮清扫见 [hono 底线笔记](2026-11-14-dependabot-sweep-hono-override.md)；本次清扫遗留的事项由[同日跟进](2026-12-06-dependabot-major-updates-and-tar-dismissal.md)收尾；它所供的候选版遵循[发版策略](../../../../docs/release-policy.md)。
