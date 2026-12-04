# Agent Note: 内置插件行加载到与其导入方相同的模块平面

Status: implemented

[English](2026-12-04-in-box-rows-share-the-importers-module-plane.md) | 中文

## Problem

[安装优先的行导入](../architecture/2026-11-30-installation-closure-first-plugin-rows.md)把裸名称属于安装的行解析为“声明该包的 manifest”——一个 `package.json` URL。在已构建的启动器下，这个 URL 把每个内置行解析到其 `lib/` 文件，导入它的包加载的也是这个文件。在 `pnpm dsh`（`node --import tsx/esm apps/cli/src/bin.ts`）下则不然：对于代码文件或配置文件这样的父 URL，`tsx` 会通过 `tsconfig.base.json` 的 `paths` 把 workspace 名称映射到其 TypeScript 源码，而对 `package.json` 父 URL 只做普通的 Node 解析。因此从 2026-11-30 起，根组合中的每个内置行都从 `lib/` 加载，而同样的包——作为依赖被导入，或由 agent 预设挂载（其行从组合的基准 URL 解析）——却从 `src/` 加载。每个核心包都存在两份，两份副本不共享符号：`agent-loop` 用其 `src/` 副本的符号读取 `ctx.tools[TOOL_RUNTIME_SCHEDULER]`，而 `tools` 服务来自 `lib/`，于是源码启动中的每次工具调用都以 `Cannot read properties of undefined (reading 'prepare')` 结束回合。已构建启动、vitest 下的进程内启动（没有 `tsx`）以及 `built-bin` 测试集都不加载源码平面，所以没有任何门禁发现它。

## Decision

- 裸名称属于安装闭包的行，先按配置自身的方式（Include 的基准 URL）解析。该解析落在安装副本之内时，行沿用这一解析。只有落在另一份副本时——profile 以内置名称装入的包、仍指向另一安装的后备链接，或配置根本解析不了的名称——该行才从安装锚点导入。
- 这项检查询问的是 Include 导入时所用的 Node loader（Node 24.12 起为 `resolveSync`，之前为 `resolve`），因此 `tsx` 源码启动得到 TypeScript 源码并保住同一个模块实例，已构建启动得到 `lib/` 文件。比较基于真实路径，所以 dsh 维护的后备链接算作安装副本。
- 锚点导入保留为回退路径，并保持其 2026-11-30 的含义：随发行版交付的插件胜过同名的 profile 本地包。

## Alternatives considered

- **重新让每一行都从配置目录解析** —— 否决：这会恢复源码启动，却重新引入 2026-11-30 决策已经关闭的遮蔽问题。
- **借一个代码式父 URL 从锚点导入**（manifest 旁一个虚构的 `.js` 路径）—— 否决：这将依赖 `tsx` 关于哪些父 URL 适用其 `paths` 映射的规则，而那是本包并不拥有的开发工具的规则。
- **用普通 Node 从锚点解析出该行的文件再导入该 URL** —— 否决：在 `tsx` 下该行会从 `lib/` 加载，而它自己的导入仍映射到 `src/`，只是换了个名字的两份实例。
- **在 `tsconfig.base.json` 中映射每个 workspace 包**，使没有任何东西从 `lib/` 加载 —— 保持原状：未映射的包按设计只走构建产物，而这一错配从来与哪些名称被映射无关。

## Consequences

- 源码启动重新把每个内置行与导入它的每个包加载为同一个模块实例；其工具调用可以运行。
- 锚点导入不再承担常见情形。它恰在配置的解析落不到安装时才运行——这正是引入它的目的。
- 启动时每个内置行多一次解析。解析到文件系统之外的模块（由 hook 提供的虚拟模块）的名称算作另一份副本，从锚点加载。
- 根 `dsh` 向量有了一道会话级门禁。`apps/cli/tests/source-launch.e2e.ts` 通过 `node --import tsx/esm apps/cli/src/bin.ts` 运行一个 headless 任务，模型的回答调用 `bash`，并断言已执行工具的输出回到了模型。它与已构建启动器测试集（只覆盖 `lib/bin.js`）一起在 `built-bin-smoke` 门禁中运行。

## Testing

`packages/boot/app-boot/tests/app-boot.spec.ts` 启动真实的 Loader 树，并记录每次行导入的基准 URL。后备链接指向安装副本的 profile，对每一行都保留配置的解析，Node 24 与 Node 22 两种 loader 形态均如此；遮蔽了内置名称或无法解析该名称的 profile，从安装锚点加载该行，而树外行与相对路径行保留 profile 的解析；不传锚点时像以前一样加载 profile 副本。上面的源码启动 e2e 是组装层面的证明：缺陷存在于未改动的源码上时为红，本决策之后为绿。
