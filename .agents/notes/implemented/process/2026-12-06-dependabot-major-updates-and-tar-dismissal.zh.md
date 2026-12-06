# Agent Note: dependabot 跟进——三个大版本落地，构建期告警 dismiss

Status: implemented

[English](2026-12-06-dependabot-major-updates-and-tar-dismissal.md) | 中文

日期：2026-12-06。范围：`pnpm-workspace.yaml`（`minimatch` override 及其发布龄豁免）、`pnpm-lock.yaml`、`packages/client/store/package.json`、`packages/subagent/subagent-claude-code/package.json`、`packages/subagent/subagent-codex`（清单、测试、README）、[Claude Code 与 Codex 后端笔记](../feature/2026-08-04-claude-code-and-codex-subagent-backends.md)，以及本仓库的 Dependabot 告警状态。它收尾[同日清扫](2026-12-06-dependabot-sweep-security-floors.md)遗留的事项。

## 问题

清扫之后仍有二十二条告警开放：`tar` 二十条、`glob` GHSA-c6wh-w8c3-cv3g（其范围没有下界，而 `glob` 7.2.3 仍留在桌面打包链里），以及当天上午发布的 minimatch 通告 GHSA-3924-r96c-gp9w。三个 Dependabot PR 也仍然开放——`immer` 10 → 11（#319）、`@anthropic-ai/sdk` 0.93 → 1.x（#315）、`@openai/codex` 0.147 → 0.167（#318）——清扫时因缺少验证而暂缓。

## 决策

- **minimatch 底线移到 11.0.10**（GHSA-3924-r96c-gp9w：`__proto__` 选项键的计分等同于没有选项，从而污染模块级匹配器缓存、影响后续调用方）；override 的范围扩大到 `<= 11.0.9`，`minimumReleaseAgeExclude` 跟随。
- **三个大版本落在 Dependabot 提议的版本上**，它们也是其三十天冷却期所允许的最新发布：`client/store` 的 `immer` `^11.2.9`（锁定在 11.2.9，而不是冷却期内的五个发布之一）、`subagent-claude-code` 的 `@anthropic-ai/sdk` 精确 `1.6.0`（`claude-agent-sdk` 0.3.220 的 peer 范围 `>=0.93.0` 接受它），以及 `subagent-codex` 的 `@openai/codex` `0.167.0`。
- **Codex 0.167.0 是经过验证的协议基线。** 包的 README 写明升级必须重跑什么，每一项都针对真实二进制跑过：无密钥真实产品测试中的握手、精确答案选择、无副作用的无人值守审批，以及让整棵进程树静止的取消；单元套件；以及经生产提供方与真实模型走通带密钥随机数的路径——经由本地 OpenAI 兼容网关而非 DeepSeek 端点，因为本环境没有 DeepSeek 凭据。测试、wire 文档、README 与后端笔记中的版本事实随之更新。部署不受影响：部署环境仍通过 `PATH` 提供 `codex`，该 npm 包仍只是测试依赖。
- **`tar` 的二十条通告与 `glob` GHSA-c6wh-w8c3-cv3g 按“可容忍风险”dismiss**，每条都留有指向本记录的评论。二者在其消费者接受的依赖线上都没有修复：修复只存在于 `tar` 8（一套重写的 API）和 `glob` 14（`@electron/asar` 与 `rimraf` 2 无法调用其无回调 API）。曾尝试把 `tar` 8 强加给 `node-gyp` 12.4.0，结果破坏了源码安装：`node-gyp install` 解压头文件时以 `TypeError: extract needs input or file` 失败。两个消费者都只在构建期运行，而 `node-gyp` 解压的归档是经 HTTPS 取得的官方 Node 头文件包，并对照 `SHASUMS256.txt` 校验。

## 备选方案

**让二十一条通告开着，等上游移动。** 否决：没有任何消费者发布接受 `tar` 8（`node-gyp` 13.1.0 与 `app-builder-lib` 26.18.0 仍声明 `^7`），列表会无限期红着；写明重开条件的 dismiss 记录的是同一事实，同时让开放列表保持信号价值。

**强推 `tar` 8，不经 dismiss 清空列表。** 依据证据否决：文档记载的源码安装依赖 `node-gyp` 的流式 `tar.extract`，而 `tar` 8 不再返回流。

**取最新发布而非 Dependabot 的目标**（`immer` 11.2.14、`@anthropic-ai/sdk` 1.17.0、`@openai/codex` 0.174.0）。否决：仓库的 Dependabot 冷却期是三十天，而 Dependabot 的分支正是其 CI 已经跑过的版本。

**继续暂缓三个 PR。** 否决：既已要求清空积压，而 Codex README 早已写明升级所需的证据；这些证据在这里可以产出。

## 后果

在本改动合并之前仍有一条告警开放——minimatch GHSA-3924-r96c-gp9w——它随锁文件关闭；此后开放列表为空。Dependabot #315、#318、#319 作为“经此处落地”关闭。当 `node-gyp`、`app-builder-lib` 或 electron-builder 链迁移到 `tar` 8 或 `glob` 14 时，由人工重开这些已 dismiss 的通告，override 随之移动。`client/store` 现在运行的是 immer 基于回调的终结流程，并默认开启宽松迭代；其自身套件、三个直接消费者（36 个文件、449 个测试）以及各 web 道对其进行了检验。带密钥的 Claude Code 路径（`real-deepseek.e2e.ts`）需要 Anthropic 兼容端点，未在此运行。

## 测试

`subagent-codex`：单元套件与无密钥真实产品测试（2 个文件、56 个测试），以及两个提供方的 loader 组合 e2e 文件；经网关的带密钥随机数运行。`subagent-claude-code` 与 `client/store` 套件（合计 4 个文件、48 个测试）。`client/runtime`、`ui-slots`、`ui-context-menu`（36 个文件、449 个测试）。`typecheck`、改动文件上的类型感知 lint，以及 `pnpm run build`。锁文件恰好替换四个条目（`@anthropic-ai/sdk`、`@openai/codex` 及其平台包、`immer`、`minimatch`）。CI 负责穷尽的道。

## 相关

[同日清扫](2026-12-06-dependabot-sweep-security-floors.md) 掌管 override 体制与最初十条告警；这些工作所供的候选版遵循[发版策略](../../../../docs/release-policy.md)。
