# Hooks

[English](hooks.md) | 中文

hook 子系统在 harness 的拦截点上运行用户选定的 shell 命令，并让模型管理它们。[`@deepseek-ai/dsh-hooks-claude-code`](../../packages/hooks/hooks-claude-code/README.md) 是执行器：它把 Claude-Code 方言的 hook 映射到类型化的决定上，发布 `ctx.hookExecutor`，并在每个子代理启动时把父级的会话 hook 下种给它。[`@deepseek-ai/dsh-tool-hooks`](../../packages/hooks/tool-hooks/README.md) 注册 `hook_add`、`hook_remove`、`hook_list` 并等待该执行器，因此 hook 工具绝不会在没有运行器的情况下出现。[`@deepseek-ai/dsh-hook-protocol`](../../packages/hooks/hook-protocol/README.md) 拥有共享原语：匹配、stdin 与退出码编解码、最严格合并、`hook/*` 记录、仓库链以及审批记录。

两条规则把两种 supervision 模式绑在一起。hook 只能在 supervised 会话中修改；否则工具拒绝所有作用域并说明这是系统规则。在 unsupervised 会话中，只要工作区 hook 文件未审批、不再与用户的审批一致，或已审批却消失，或者有 hook 无法收尾，执行器就拦截每次工具调用、prompt 和工具结果；原因以系统口吻给出并点名 `/hooks approve`。工作区 hook 文件只在其字节与 `$DSH_HOME/hooks` 下的审批记录一致时才运行，因为这样的文件可能随克隆的检出一起到来。

各包 README 记录组合、限制与模型体验细节。[工具目录](../tool-catalog.md#deepseek-aidsh-tool-hooks) 记录生成的 hook 工具 schema。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxhookexecutor--hookexecutor"></a>

### `ctx.hookExecutor` — `HookExecutor`

Presence and dialect of the hook executor serving the hook tools.

Source: [`packages/hooks/hook-protocol/src/executor.ts:18`](../../packages/hooks/hook-protocol/src/executor.ts)
<!-- END GENERATED cordis-surface -->
