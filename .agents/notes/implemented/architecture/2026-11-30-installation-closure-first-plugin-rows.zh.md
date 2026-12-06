# Agent Note: 内置插件行先从安装加载，而非 profile 本地副本

Status: implemented

[English](2026-11-30-installation-closure-first-plugin-rows.md) | 中文

## Problem

Loader 的 `baseUrl` 是 profile 目录，所以 Node 查找裸插件名时最先看的是 profile 自己的 `node_modules`。dsh 维护的后备目录 `$DSH_HOME/profiles/node_modules` 在父目录遍历中排在其后，于是 profile 自己以内置名称装进来的包（例如另一个版本的 `@deepseek-ai/dsh-tool-fs`）会悄悄遮蔽随发行版交付的副本，且对所有同名行生效，基础组合包的行也不例外：某个组合包的行可能加载一份它并未选择的副本。官方树在 #8476 中遇到了同样的形态，并在其拦截层内以组合包绑定表作答。wave-9 复核发现本树目前没有已发生的故障，因为 owner 的树外组合包都把 DSH 包声明为 peer，且 `autoInstallPeers` 处于关闭状态；复核因此建议采用下面这个更小的守卫，而不是移植拦截层。

## Decision

- `installationClosure(installAnchor)` 是“安装自带哪些包”的唯一定义：即 `healProfilesModuleFallback` 早已走过的、从应用 manifest 出发对 `dependencies` 与 `peerDependencies` 的 BFS，现在改为共用。每个条目记录包目录，以及其声明到达该包的那个 manifest。该遍历在进程生命周期内按安装锚点记忆化。
- `boot` 与 `mountRootInclude` 接受 `installAnchor`。在没有 `bareModuleBaseUrl` 时，根 Include 对裸名称位于闭包内的行，先按配置项目的方式解析，若结果已是安装副本则沿用这一解析；落到另一份副本的行则以“到达该包的那个 manifest 所发起的 import”导入，因此加载的正是闭包解析到的那个副本。其余裸名称保留配置项目自身的解析。相对、绝对与 `cordis:` specifier 不受影响。只从 manifest 导入，会让 `pnpm dsh` 源码启动的行从 `lib/` 加载，而导入它们的包从 `src/` 加载；[后续修复](../bug-fix/2026-12-04-in-box-rows-share-the-importers-module-plane.md)记录了该缺陷以及关闭它的解析检查。
- 封装打包的运行时（`bareModuleBaseUrl`）契约不变：宿主拥有完整的插件集合。
- CLI 为独占组合传入 `INSTALL_ANCHOR`；共享组合仍像以前一样把锚点作为 `bareModuleBaseUrl` 传入。

## Alternatives considered

- **移植官方的组合包绑定表与解析路由器** —— 否决：它回答的是本树并不存在的 profile 布局问题（profile 作用域包优先级、链接根、组合包冲突告警）。本树已经维护的闭包就说明了安装自带哪些名称。
- **以“能否从安装锚点解析出该名称”判定成员资格** —— 否决：恰好躺在安装的 `node_modules` 里、却不属于依赖闭包的包会被当作自带；而在源码检出中，每个工作区包都能从锚点解析出来。
- **只依赖后备符号链接** —— 否决：父目录遍历先到达 profile 本地副本；链接表达不了优先级。
- **让共享启动对未知名称回退到 profile** —— 未纳入：这会顺带解决共享模式的 `ponytail`，但在 owner 没有要求的情况下构成第二项行为变更。

## Consequences

- 名称属于内置插件的行会加载安装副本，即使 profile 装了该包的另一个版本。把内置包的另一个版本装进 profile 不再能覆盖随发行版交付的插件；覆盖需要通过组合包或树外名称。
- 树外插件不受影响，包括其子路径导出，以及它们从各自真实目录进行的依赖解析。
- 闭包在每次启动时从磁盘上的 manifest 读取一次；已声明但未安装的依赖会被跳过，与后备链接的行为一致。
- 共享模式的限制依旧存在：共享的树外裸插件仍须能从已安装宿主解析。

## Testing

`packages/boot/app-boot/tests/app-boot.spec.ts` 启动一棵真实的 Loader 树，其 profile 遮蔽了一个内置包和一个带 scope 的内置包：传入锚点时，普通行与子路径行都加载安装副本，而树外插件和相对路径插件保留 profile 的解析；不传锚点时像以前一样加载 profile 副本。`profile.spec.ts` 在共用的闭包上保留后备链接测试集。`index.ts` 与 `profile.ts` 保持 100%。
