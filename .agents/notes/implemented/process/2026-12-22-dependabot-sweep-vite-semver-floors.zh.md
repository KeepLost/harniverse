# Agent Note: dependabot 清扫——vite 与 semver 底线、四个兼容升级、plist 暂缓

Status: implemented

[English](2026-12-22-dependabot-sweep-vite-semver-floors.md) | 中文

日期：2026-12-22。范围：`pnpm-workspace.yaml`（安全 override 与 `minimumReleaseAgeExclude`）、`pnpm-lock.yaml`、直接声明 `vite`、`katex`、`@codemirror/view`、`fast-check` 与 `oxlint-tsgolint` 的 manifest，以及 `ui-workspace-editor` 的 README 配对。一个清扫分支接下本仓库能接受的每一条修复、兼容的 dependabot 升级，并处置七个开着的 dependabot PR；不授予发版。

## 问题

四个包上开放着六条 dependabot 告警——`vite` ×2（critical，GHSA-p4f5-76q4-ffq7：暴露在网络上的开发服务器允许远程代码执行，修复于 6.4.6 与 8.1.7）、`semver` ×3（medium，GHSA-rfgr-cjwv-66j6：区间解析中的正则表达式拒绝服务，各线分别修复于 5.7.3、6.3.2、7.8.6）、`plist` ×1（high，GHSA-rwwr-mcmf-whxp：二进制属性列表解析器的无控递归，修复于 5.0.1）——同时七个 dependabot PR 停在 master 上（#365 jscpd、#366 `@codemirror/view`、#367 `oxlint-tsgolint`、#368 `katex`、#369 `fast-check`、#386 `semver`、#388 `vite`）。没有一个能按现状合并：#388 与 #386 的每个作业都红，因为 dependabot 重新生成的 lockfile 带进了发布不满 pnpm 一天 `minimumReleaseAge` 的 `@aws-sdk/*` 条目；#365 触发重复率门禁；#366、#367、#369 红在时序 flake；只有 #368 是绿的。critical vite 告警背后的那份拷贝是本仓库自己的 override——vitest 链的 `'vite@8': '8.1.6'`——任何 dependabot PR 都动不了它。

## 决策

- **vite 两条线一起动。** `apps/web` 与 `website` 声明 `^6.4.6`；vitepress 链的钉版跟到同一份拷贝，网站配置继续共用一份 vite 6（`'vitepress>vite': '6.4.6'`）；vitest 链的 8 线从 8.1.6 移到 8.1.7，仍停在钉版所防的 8.3.0–8.3.2 launch-editor 区间之前。`vite@8.1.6` 条目从 `minimumReleaseAgeExclude` 移除：8.1.7 发布于 2026-11-09，不需要豁免。
- **semver 得到三条按线限定的底线。** `'semver@>=5.0.0 <5.7.3': '5.7.3'`、`'semver@>=6.0.0 <6.3.2': '6.3.2'`、`'semver@>=7.0.0 <7.8.6': '7.8.6'` 让全部十六个依赖方留在各自的 API 线上——`tiny-async-pool` 在 5 线；`@babel/core`、`@babel/helper-compilation-targets` 与 `@electron/get` 3 在 6 线；pi coding agent、sharp、node-gyp、tsdown、app-builder-lib 及另外七个在 7 线——并把三份 7.x 拷贝合并为一份。Dependabot 的 #386 只动 5.7.2，会留下两条告警。
- **四个兼容的 dependabot 升级落地：**`katex` 0.18.2 → 0.19.1，落在 `ui-primitives` 与合并钉版，mermaid 链的 0.16 线随之跟进（#368）；`@codemirror/view` 6.43.13 → 6.43.15，落在 `ui-workspace-editor` 及其 README 配对（#366）；`oxlint-tsgolint` 7.0.2001 → 7.0.2006（#367）；`fast-check` 4.8.0 → 4.10.2（#369）。
- **fast-check 落在 dependabot 的目标版，而非区间内最新的发布。** pnpm 会把 `^4.10.2` 解析到 4.11.1——发布于 2026-12-17，落在本仓库三十天的 dependabot 冷却期内，而且没有任何 CI 跑过它。lockfile 在 caret 声明下钉住 4.10.2。
- **`@codemirror/view` 保持单份拷贝。** 同组的 CodeMirror 包把 `@codemirror/view` 声明为依赖，只动直接钉版时 pnpm 会保留它们锁定的 6.43.13——依赖树分裂成两份 `EditorView` 拷贝。lockfile 按 dependabot #366 的做法把八个同组包一起移到 6.43.15。
- **jscpd 留在 5.0.12（#365，暂缓）。** 5.4.2 把同一棵树判为超出重复率阈值（`jscpd found too many duplicates (0.5%) over threshold (0.5%)`）；重新校准检测器是一项独立决定，不该搭在安全清扫的车上。
- **plist 保持开放（#237），不加 override。** 它的三个消费者——`@electron/osx-sign` 1.3.3、`@electron/universal` 2.0.3、`app-builder-lib` 26.15.7，即桌面打包与签名链——都声明 `^3`，它们的最新发布（2.7.2、3.0.6、26.18.0）也是如此；修复版隔着两个大版本且纯 ESM（`type: module`），override 会为一个只在构建期读取仓库自身文件的二进制解析器上的告警打断桌面打包。

## 备选方案

**合并 dependabot 分支。** 否决：#388 与 #386 在本仓库无法安装的 lockfile 上过不了供应链策略，而且每个 PR 的基线都是已经前进过的 master。清扫在当前的 `dev` 上施加同样的版本变更，lockfile 差异就是每个包预期的那一次替换。

**采用 fast-check 4.11.1，caret 区间允许的最新发布。** 否决：它五天前才发布，落在三十天冷却期内，没有任何 CI 跑过。Dependabot 的分支是其 CI 已经跑过的发布——十二月跟进对三个大版本适用的正是这条规则。

**把 plist override 到 5.0.1 并关掉告警。** 依据 registry 证据否决：plist 5 纯 ESM，而三个消费者都是钉在 `^3` 的 CommonJS 包，override 会为一个没有可达输入的构建期告警打断 macOS 签名与打包路径。等某个消费者的发布接受 plist 5 时再移动。

**同一次变更里升级 jscpd 并放宽阈值。** 否决：检测器的变化与阈值是两项决定；把它们捆进安全清扫会掩盖一次无人要求的校准。

## 后果

五条告警随 lockfile 进 master 后关闭：`vite` ×2 与 `semver` ×3。`plist` GHSA-rwwr-mcmf-whxp 保持开放，直到 owner 像处理 tar 家族那样把它按可容忍的构建期风险驳回，或者某个消费者的发布接受 plist 5。vite 6.4.6 带来 rolldown 1.1.8 及其十五个 binding 包；fast-check 4.10.2 让 `commander` 8.3.0 退出 lockfile。工作区留在 `1.0.0-rc.4`：不授予发版。清扫合并后，dependabot #386、#388、#366、#367、#368、#369 以已落地关闭，#365 以暂缓关闭。

## 测试

lockfile 恰好替换了预期的条目——`vite` 6.4.5 → 6.4.6 与 8.1.6 → 8.1.7；`semver` 5.7.2、6.3.1、7.7.4、7.8.4、7.8.5 → 5.7.3、6.3.2、7.8.6；`katex`、`fast-check`、`@codemirror/view`；`oxlint-tsgolint` 及其六个平台包——再加上 vite 6.4.6 所要求的（`rolldown` 1.1.5 → 1.1.8 及其十五个 binding、wasm binding 的 `@napi-rs/wasm-runtime` 快照）与 fast-check 4.10.2 所去掉的（`commander` 8.3.0）。`pnpm install --frozen-lockfile` 接受它，供应链检查在它的 1452 个条目上通过。一条工具链备注：pnpm 的乐观重复安装对只有传递依赖改动的 lockfile 会回答 `Already up to date`，本地应用这类改动需要 `--config.optimisticRepeatInstall=false`。

对 fast-check 的使用方（`core/session`、`llm/llm`、`core/tools`、`core/agent-loop`）以及 katex 与 CodeMirror 所在包（`ui-primitives`、`ui-workspace-editor`）的定向 vitest：149 个文件、3292 条测试，全绿。针对重新构建的 client bundle 回放 Web e2e——`math-rendering`、`markdown-cjk-strong` 及其 `-open` 姊妹篇、`workspace-file-edit`、`workspace-workbench`：5 个文件、7 条测试，golden 全部不变。在 vite 8.1.7 下做覆盖率抽查（`context/agent-instructions`、`ssh/remote-hosts`、`ui-primitives`、`ui-workspace-editor`），逐文件 100% 报告器没有输出任何内容；其中唯一的失败——`agent-instructions.spec.ts` 期望一个用 `chmod` 变成不可读的文件让读取失败——是这台机器的 root 用户产物，与依赖无关。

门禁：第三方声明无需重新生成即为最新；378 个 DSH 包的许可证；package invariants；constraints；可选依赖导入；运行时闭包；release verify（377 个成员，`1.0.0-rc.4`）；typecheck；在 `oxlint-tsgolint` 7.0.2006 下的全仓库类型感知 lint；vitepress 链在 vite 6.4.6 上的文档站构建（2768 个片段可解析）；verify-mermaid（20 个代码块）。

## 相关

[十二月清扫](2026-12-06-dependabot-sweep-security-floors.md)确立了本次沿用的 override 体制；[其跟进笔记](2026-12-06-dependabot-major-updates-and-tar-dismissal.md)记录了 `plist` 可参照的构建期驳回先例；override 的历史见 `pnpm-workspace.yaml` 注释。
