# Plugin References

[English](plugin-reference.md) | 中文

输入框 `@` 菜单的插件引用。[包契约](../../packages/context/plugin-reference)拥有提及语法、已加载包的花名册与 pre-step 展开；[`client/ui-reference`](../../packages/client/ui-reference) 中的 Web `@` 来源拥有菜单。官方 plugin-manager 的任何部分都没有移植：花名册是 Loader 的只读投影，与插件清单显示的是同一份。

Source: [`packages/context/plugin-reference/src/types.ts`](../../packages/context/plugin-reference/src/types.ts)

## Citation

`PluginReferenceInput` 是与主机无关的选择：一个裸 npm 包名，以及用户看到的标签。

```ts type-equiv
/** One plugin a message cites. */
interface PluginReferenceInput {
  readonly packageName: string
  readonly label: string
}
```

`PluginMentionCandidate` 是菜单收到的内容：包、其标签、它挂载的条目 id，以及输入框插入的规范提及文本。

```ts type-equiv
/** One plugin the `@` menu offers. */
interface PluginMentionCandidate {
  readonly packageName: string
  readonly label: string
  /** The entry ids the package mounts here, for the menu's second line. */
  readonly description: string
  /** Canonical mention text the composer inserts. */
  readonly mention: string
}
```

## Context

每个被引用的包都通过 Loader 清单描述；没有任何行加载的包会被点名而非丢弃。

```ts type-equiv
/** Model-visible description of one cited package. */
interface ReferencedPlugin {
  readonly packageName: string
  readonly label: string
  readonly rowCount: number
  /** The first rows in Loader order; fewer than `rowCount` when `rowsTruncated`. */
  readonly rows: readonly PluginReferenceRow[]
  /** Set when the package mounts more rows than are listed. */
  readonly rowsTruncated?: boolean
  /** Set when no row of this composition loads the package. */
  readonly error?: 'not loaded in this composition'
}
```

展开在 `agent/pre-step` 瀑布中于下游决定之后最先运行：下游的拒绝原样透传，带引用的用户消息在其前面获得一条上下文消息，而文本保留可读的 `@label` 片段。

```ts type-equiv
/** Durable source record of the context message a plugin citation produces. */
interface PluginReferenceSource {
  readonly kind: 'plugin-reference'
  readonly form: 'recall'
  readonly version: 1
  readonly packages: readonly PluginReferenceInput[]
}
```

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxpluginreferenceresolver--pluginreferenceresolver"></a>

### `ctx.pluginReferenceResolver` — `PluginReferenceResolver`

Expands plugin citations into untrusted context ahead of the user message.

```ts cordis-catalog
/**
 * List the packages this composition loads for the `@` menu.
 * @param query - the text after `@`; empty lists every package.
 * @param signal - caller cancellation.
 * @returns candidates ordered by label, at most `candidateLimit`.
 */
@Remote({ exportName: 'candidates', requiredCapability: 'harniverse.observe' }) candidates(query: string, signal: AbortSignal): Promise<PluginMentionCandidate[]>
```

Source: [`packages/context/plugin-reference/src/index.ts:41`](../../packages/context/plugin-reference/src/index.ts)
<!-- END GENERATED cordis-surface -->
