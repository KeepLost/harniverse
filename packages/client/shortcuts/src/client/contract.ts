/** Command contributions and immutable catalog values. */
import type { LocaleId } from '@deepseek-ai/dsh-client-locale/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-runtime/client'
import type { NormalizedBinding, ShortcutBinding, ShortcutCommandId, ShortcutPlatform, ShortcutRuntime } from './binding.ts'

/** Focused input owner resolved before an application command; an editor or terminal inside keeps the keys it consumes. */
export type ShortcutRegion = 'page' | 'editable' | 'terminal'
/** Cheat-sheet section; `existing` lists local keys that are not application commands. */
export type ShortcutGroup = 'session' | 'terminal' | 'help' | 'conversation' | 'navigation' | 'management' | 'workspace' | 'select' | 'existing'
/** Every section in display order. */
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = ['session', 'terminal', 'help', 'conversation', 'navigation', 'management', 'workspace', 'select', 'existing']
/** Both shipped locales' names: the catalog labels follow the active locale and search covers both. */
export type ShortcutLabels = Readonly<Record<LocaleId, () => string>>

/** Synchronous input facts; owners capture their business target in `resolve`. */
export interface ShortcutContext {
  readonly region: ShortcutRegion
  /** Original input element, or null when no element holds focus. */
  readonly target: Element | null
  /** Whether a modal dialog or menu owns the foreground. */
  readonly modal: boolean
}
/** A resolved action consumes its key before running; an unavailable action leaves the key to the focused control. */
export type ShortcutResolution = { status: 'handled'; run(): void } | { status: 'pass' }
/** One command's names, defaults, input ownership, and target resolver. */
export interface ShortcutCommand {
  readonly id: ShortcutCommandId
  readonly group: ShortcutGroup
  /** Position inside its group; ties keep registration order. */
  readonly order?: number
  readonly label: ShortcutLabels
  /** Per-platform default; a platform without an entry leaves the command unbound there. */
  readonly defaults: Readonly<Partial<Record<ShortcutPlatform, ShortcutBinding>>>
  /** Focused regions the command serves. */
  readonly regions: readonly ShortcutRegion[]
  /** Runs while a dialog or menu owns the foreground; default false. */
  readonly inDialog?: boolean
  resolve(context: ShortcutContext): ShortcutResolution
}
/** A read-only local action listed in the cheat sheet; it owns no application binding. */
export interface ShortcutFixedCommand {
  readonly id: ShortcutCommandId
  readonly group: ShortcutGroup
  readonly order?: number
  readonly label: ShortcutLabels
  /** Keycaps as the owning plugin shows them. */
  readonly keys: readonly string[]
}
/** Both locale names of one catalog row. */
export interface ShortcutNames {
  readonly zh: string
  readonly en: string
}
/** Effective application command row derived from the accepted registrations. */
export interface ShortcutCatalogEntry {
  readonly id: ShortcutCommandId
  readonly group: ShortcutGroup
  readonly order: number
  /** Name in the active locale. */
  readonly label: string
  readonly names: ShortcutNames
  /** Keycaps in effect on this platform; empty when unbound here. */
  readonly keys: readonly string[]
  readonly binding: NormalizedBinding | null
}
/** Read-only local action row. */
export interface ShortcutFixedEntry {
  readonly id: ShortcutCommandId
  readonly group: ShortcutGroup
  readonly order: number
  readonly label: string
  readonly names: ShortcutNames
  readonly keys: readonly string[]
}
/** Feature-facing shortcut registry. */
export interface Shortcuts {
  readonly runtime: ShortcutRuntime
  readonly platform: ShortcutPlatform
  /** Registered commands on this platform; `register` publishes, its disposer retracts. */
  readonly catalog: ObservableSnapshot<readonly ShortcutCatalogEntry[]>
  /** Registered read-only local actions. */
  readonly fixedCatalog: ObservableSnapshot<readonly ShortcutFixedEntry[]>
  /**
   * Register a command; a duplicate id, an overlapping default on any platform, or a default without a command modifier throws.
   * @param command - feature-owned names, defaults, and target resolver.
   * @returns idempotent disposer removing the binding and catalog entry.
   */
  register(command: ShortcutCommand): () => void
  /**
   * List a read-only local action in the cheat sheet; a duplicate id throws.
   * @param command - feature-owned names and keycaps.
   * @returns idempotent disposer removing the row.
   */
  registerFixed(command: ShortcutFixedCommand): () => void
}
