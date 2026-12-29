# Agent Note: PTC 仅支持 TypeScript

Status: implemented

[English](2026-12-29-typescript-only-ptc.md) | 中文

## 问题

程序化工具调用（`run_code`）按所挂载的 `ctx.ptcRuntime` 呈现一种程序语言，注册表按 `PtcRuntime.language` 分发：[`dsh-tools`](../../../../packages/core/tools/README.md) 中的 `SDK_RENDERERS` 选择 `tools:sdk` 渲染器，`RUN_CODE_FLAVORS` 选择 `run_code` 的 schema 文本，两者的 Python 分支指向 `py-types.ts`（`jsonSchemaToPy`、`renderToolsSdkPy`）。唯一报告 `language: 'python'` 的提供方是 `@deepseek-ai/dsh-ptc-runtime-python`——一个带自有 fd-3 协议与 bootstrap 的 CPython 子进程提供方。没有任何已交付的组合选择它：bundle 补丁与 `code` 预设挂载的都是 [`dsh-ptc-runtime-node`](../../../../packages/ptc-runtime/ptc-runtime-node/README.md)。因此第二种语言付出的是一个渲染器、一个提供方、两张分发表、跨语言的绑定命名限制和一个部署闭包条目，却没有消费方，也没有免密钥场景回放它。Node 提供方的 README 还把 `run_code` 描述为公开逐次超时与沙箱选择，而该工具从未携带这些参数。

## 决策

PTC 仅支持 Node.js 上的 TypeScript。[`dsh-tools`](../../../../packages/core/tools/README.md) 只渲染一种呈现：`renderToolsSdk` 生成 `tools:sdk` 段；`run_code` 的两条面向模型的文本只随所加载运行时的 `programFormat` 变化（function-body，或 script/REPL）。`requirePtcRuntime` 与 `run_code` 执行都会调用 `assertTypescriptRuntime`，因此所挂载运行时的 `language` 不是 `'typescript'` 时，提示词组装与执行都会失败，错误信息写明所报告的语言与 Node 提供方。

移除：`packages/ptc-runtime/ptc-runtime-python` 包；`packages/core/tools/src/py-types.ts` 及其 `jsonSchemaToPy`、`renderToolsSdkPy` 导出；Python 的 `run_code` 提示词文本、`CodeSdkLanguage` 与两张分发表；该包在 `tsconfig.host.json`、`vitest.config.ts`、`knip.json`、`pnpm-lock.yaml` 以及 workspace 约束、插件入口导出、文档图脚本中的引用。

保持不变：`PtcRuntime.language` 描述符（信息性，供消费方读取）；可移植标识符排除集 `PORTABLE_RESERVED_WORDS`、`RESERVED_BINDING_GLOBALS`、`RESERVED_ERROR_MEMBERS`、`DUNDER_MEMBER` 及 Node 提供方对它们的执行，由[可移植标识符 seam](../architecture/2026-07-31-code-runtime-portable-identifier-seam.md) 拥有；Node 提供方及其配置；Harniverse 的 Python SDK 与 `python/sdk-runtime`（其部署清单从不依赖被移除的包）；经 Shell 工具运行普通 Python 脚本。`run_code` 恰好保留 `code` 与 `description`；Node 提供方的 README 写明这一契约。

选择过 Python 提供方的自定义组合须把该行换成 `@deepseek-ai/dsh-ptc-runtime-node`（它需要 `fs`、`subprocess`、`sandbox` 与 `sandboxPolicy`），并把程序改写为 TypeScript。不提供兼容垫片。

## 备选方案

**为外部提供方保留 Python 渲染器。** 否决：它为仓库既不交付也不回放的提供方保留第二种语言的呈现、测试与绑定命名限制，并且让 Node README 中错误的参数描述继续存在。

**去掉运行时语言检查而不明确失败。** 否决：没有检查，非 TypeScript 运行时会收到 TypeScript 的 SDK 与 schema，并在程序内部以解析错误失败；在组装与执行时失败才符合仓库对误配置的立场，并能指出修复路径。

**把可移植排除集收窄到 ECMAScript 并移除 `DUNDER_MEMBER`。** 不属于本决定：这些集合是[可移植标识符 seam](../architecture/2026-07-31-code-runtime-portable-identifier-seam.md) 的契约，改动它们推翻的是那篇注记而非本篇。

**连同 Python SDK 与运行时打包一并移除。** 否决：它们启动 harness 并消费其公共协议，并不执行 Python PTC 程序。

**把 Python 提供方注记合并进本篇。** 未合并：该注记所促成的排除集仍在交付，因此这是部分取代，两篇注记保持交叉链接。

## 后果

面向模型的 TypeScript 文本逐字节不变——`run_code` 的 schema 文本、`tools:sdk` 段与 SDK 说明——既有 TypeScript 免密钥快照无需重新录制即可回放。挂载非 TypeScript 运行时的组合会在提示词组装与 `run_code` 执行时失败，而不再呈现 Python。Python 提供方的进程、协议、沙箱与构建入口测试随包一并删除。被拒绝的路径由 `dsh-tools` 单元测试固定：`code` 与 `both` 下的组装拒绝 `language: 'python'` 与未知语言，`run_code` 执行拒绝 Python 运行时，TypeScript schema 恰好携带 `code` 与 `description`，script 与 REPL 运行时携带程序形态的 schema。

## 验证

- `pnpm exec vitest run packages/core/tools/tests packages/ptc-runtime --maxWorkers=1` 在移除 Python 测试后通过；针对 `packages/core/tools/src`、`packages/ptc-runtime/ptc-runtime/src` 与 `packages/ptc-runtime/ptc-runtime-node/src` 的定向覆盖保持逐文件阈值。
- `gen-config-catalog`、`gen-doc-graphs`、`gen-module-graph` 与 `gen-cordis-catalog` 从 `docs/config-catalog`、`docs/module-graph`、`docs/capability-seams` 与 `ptc-runtime` 子系统页面中去掉被移除的包与 Python 措辞；其中文对照同步更新。
- `scripts/smoke-python-runtime.py` 仍适用于 Python SDK 运行时：它经 Node 提供方驱动 `run_code`，从不选择 Python 提供方。
