/** Durable and wire types of plugin references. */
import type {} from '@deepseek-ai/dsh-llm'

/** One plugin a message cites. */
export interface PluginReferenceInput {
  readonly packageName: string
  readonly label: string
}

/** Lifecycle phase of one Loader entry, as the plugin inventory reports it; `null` once disposed. */
export type PluginFiberPhase = 'pending' | 'loading' | 'active' | 'failed' | 'unloading' | null

/** One row a cited package mounts in this composition, as the Loader sees it. */
export interface PluginReferenceRow {
  readonly entryId: string
  readonly enabled: boolean
  readonly fiberPhase: PluginFiberPhase
}

/** Model-visible description of one cited package. */
export interface ReferencedPlugin {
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

/** Durable source record of the context message a plugin citation produces. */
export interface PluginReferenceSource {
  readonly kind: 'plugin-reference'
  readonly form: 'recall'
  readonly version: 1
  readonly packages: readonly PluginReferenceInput[]
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'plugin-reference': PluginReferenceSource
  }
}

/** One plugin the `@` menu offers. */
export interface PluginMentionCandidate {
  readonly packageName: string
  readonly label: string
  /** The entry ids the package mounts here, for the menu's second line. */
  readonly description: string
  /** Canonical mention text the composer inserts. */
  readonly mention: string
}
