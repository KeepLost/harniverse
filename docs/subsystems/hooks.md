# Hooks

English | [中文](hooks.zh.md)

The hooks subsystem runs user-chosen shell commands at the harness interception points and lets the model manage them. [`@deepseek-ai/dsh-hooks-claude-code`](../../packages/hooks/hooks-claude-code/README.md) is the executor: it maps Claude-Code-dialect hooks onto the typed decisions, publishes `ctx.hookExecutor`, and seeds each subagent with its parent's session hooks. [`@deepseek-ai/dsh-tool-hooks`](../../packages/hooks/tool-hooks/README.md) registers `hook_add`, `hook_remove`, and `hook_list` and waits for that executor, so hook tools never appear without a runner. [`@deepseek-ai/dsh-hook-protocol`](../../packages/hooks/hook-protocol/README.md) owns the shared primitives: matching, the stdin and exit-code codec, the most-restrictive merge, the `hook/*` records, the repository chain, and the approval record.

Two rules bind the two supervision modes. Hooks change only in a supervised session; the tools refuse every scope otherwise and name the system rule. In an unsupervised session the executor blocks each tool call, prompt, and tool result while a workspace hook file is unapproved, no longer matches the user's approval, or was approved and has disappeared, and whenever a hook cannot finish; the reason is system-voiced and names `/hooks approve`. A workspace hook file runs only while its bytes match the approval record under `$DSH_HOME/hooks`, because such a file can arrive with a cloned checkout.

The package READMEs own composition, limits, and model-experience detail. The [tool catalog](../tool-catalog.md#deepseek-aidsh-tool-hooks) owns the generated hook tool schemas.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxhookexecutor--hookexecutor"></a>

### `ctx.hookExecutor` — `HookExecutor`

Presence and dialect of the hook executor serving the hook tools.

Source: [`packages/hooks/hook-protocol/src/executor.ts:18`](../../packages/hooks/hook-protocol/src/executor.ts)
<!-- END GENERATED cordis-surface -->
