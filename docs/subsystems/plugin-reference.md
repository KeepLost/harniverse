# Plugin References

English | [中文](plugin-reference.zh.md)

Plugin citations from the composer `@` menu. The [package contract](../../packages/context/plugin-reference) owns the mention grammar, the roster of loaded packages, and the pre-step expansion; the Web `@` source in [`client/ui-reference`](../../packages/client/ui-reference) owns the menu. Nothing of the official plugin-manager is ported: the roster is a read-only projection of the Loader, the same one the plugin inventory shows.

Source: [`packages/context/plugin-reference/src/types.ts`](../../packages/context/plugin-reference/src/types.ts)

## Citation

`PluginReferenceInput` is the host-independent selection: a bare npm package name and the label the user saw.

```ts type-equiv
/** One plugin a message cites. */
interface PluginReferenceInput {
  readonly packageName: string
  readonly label: string
}
```

`PluginMentionCandidate` is what the menu receives: the package, its label, the entry ids it mounts, and the canonical mention text the composer inserts.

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

Each cited package is described through the Loader inventory; a package nothing loads is named rather than dropped.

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

The expansion runs first in the `agent/pre-step` waterfall after the downstream decision: a downstream rejection passes through untouched, and a citing user message gains one context message ahead of it while its text keeps readable `@label` spans.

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
