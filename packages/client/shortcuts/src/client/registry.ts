/** Command registration, normalized default bindings, and synchronous dispatch. */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { ObservableSnapshot, SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { SHORTCUT_GROUPS } from './contract.ts'
import { SHORTCUT_PLATFORMS, bindingKey, normalizeBinding, presentBinding } from './binding.ts'
import type { ShortcutKeyModifier, ShortcutPlatform } from './binding.ts'
import type { ShortcutCatalogEntry, ShortcutCommand, ShortcutContext, ShortcutFixedCommand, ShortcutFixedEntry, ShortcutGroup } from './contract.ts'

/** A dispatched command consumed its key; an unbound, unowned, or unavailable key passes through. */
export type ShortcutDispatch = { status: 'handled'; commandId: ShortcutCommand['id'] } | { status: 'pass' }

interface RegistryState {
  readonly catalog: readonly ShortcutCatalogEntry[]
  readonly fixedCatalog: readonly ShortcutFixedEntry[]
}

/** Sort key of a row: group order, declared order, then registration order (Map iteration). */
function compareGroups(left: { group: ShortcutGroup; order: number }, right: { group: ShortcutGroup; order: number }): number {
  return SHORTCUT_GROUPS.indexOf(left.group) - SHORTCUT_GROUPS.indexOf(right.group) || left.order - right.order
}

/**
 * Application command registry for one window; the keyboard adapter owns event listeners, feature plugins own actions.
 * React-free: the catalogs are bare observable sources.
 */
export class ShortcutRegistry {
  private readonly commands = new Map<ShortcutCommand['id'], ShortcutCommand>()
  private readonly fixed = new Map<ShortcutCommand['id'], ShortcutFixedCommand>()
  private readonly bindings = new Map<string, ShortcutCommand>()
  private readonly state: SnapshotStore<RegistryState>
  /** Effective rows of the registered commands on this platform. */
  readonly catalog: ObservableSnapshot<readonly ShortcutCatalogEntry[]>
  /** Read-only local actions whose owning plugins are mounted. */
  readonly fixedCatalog: ObservableSnapshot<readonly ShortcutFixedEntry[]>

  constructor(readonly platform: ShortcutPlatform, private activeLocale: () => 'zh' | 'en') {
    this.state = createSnapshotStore<RegistryState>({ catalog: [], fixedCatalog: [] })
    this.catalog = { getSnapshot: () => this.state.getSnapshot().catalog, subscribe: listener => this.state.subscribe(listener) }
    this.fixedCatalog = { getSnapshot: () => this.state.getSnapshot().fixedCatalog, subscribe: listener => this.state.subscribe(listener) }
  }

  /**
   * Register a command after checking its defaults against every registered command on every platform.
   * @param command - feature-owned command definition.
   * @returns idempotent disposer removing both the binding and the catalog entry.
   */
  register(command: ShortcutCommand): () => void {
    this.reserveId(command.id)
    for (const platform of SHORTCUT_PLATFORMS) {
      const candidate = command.defaults[platform]
      if (candidate === undefined) continue
      const binding = normalizeBinding(candidate)
      if (!binding.modifiers.some(value => value !== 'shift')) throw new Error(`Shortcut default requires a command modifier: ${command.id}`)
      const key = bindingKey(binding)
      for (const existing of this.commands.values()) {
        const other = existing.defaults[platform]
        if (other !== undefined && bindingKey(normalizeBinding(other)) === key) {
          throw new Error(`Conflicting shortcut defaults: ${command.id} and ${existing.id} (${platform})`)
        }
      }
    }
    this.commands.set(command.id, command)
    this.refresh()
    return () => {
      if (this.commands.get(command.id) !== command) return
      this.commands.delete(command.id)
      this.refresh()
    }
  }

  /**
   * List a read-only local action; it reserves no binding.
   * @param command - feature-owned names and keycaps.
   * @returns idempotent disposer removing the row.
   */
  registerFixed(command: ShortcutFixedCommand): () => void {
    this.reserveId(command.id)
    this.fixed.set(command.id, command)
    this.refresh()
    return () => {
      if (this.fixed.get(command.id) !== command) return
      this.fixed.delete(command.id)
      this.refresh()
    }
  }

  /** Recompute names after the active locale changed. */
  setLocale(): void {
    this.refresh()
  }

  /**
   * Resolve one keydown against the bindings index.
   * @param event - the keydown after local owners had their turn.
   * @param context - focused region, target, and foreground ownership.
   * @param consume - the adapter's preventDefault, called before the action runs.
   * @returns handled with the command id, or pass.
   */
  dispatch(event: Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>, context: ShortcutContext, consume: () => void): ShortcutDispatch {
    const modifiers: ShortcutKeyModifier[] = []
    if (event.ctrlKey) modifiers.push('control')
    if (event.altKey) modifiers.push('alt')
    if (event.shiftKey) modifiers.push('shift')
    if (event.metaKey) modifiers.push('meta')
    const command = this.bindings.get(bindingKey({ code: event.code, modifiers }))
    if (command === undefined || !command.regions.includes(context.region) || (context.modal && command.inDialog !== true)) return { status: 'pass' }
    const resolution = command.resolve(context)
    if (resolution.status === 'pass') return resolution
    consume()
    resolution.run()
    return { status: 'handled', commandId: command.id }
  }

  private reserveId(id: ShortcutCommand['id']): void {
    if (this.commands.has(id) || this.fixed.has(id)) throw new Error(`Duplicate shortcut command: ${id}`)
  }

  private refresh(): void {
    this.bindings.clear()
    const locale = this.activeLocale()
    const catalog = [...this.commands.values()]
      .map((command, index) => {
        const candidate = command.defaults[this.platform]
        const binding = candidate === undefined ? null : normalizeBinding(candidate)
        if (binding !== null) this.bindings.set(bindingKey(binding), command)
        const names = { zh: command.label.zh(), en: command.label.en() }
        return { id: command.id, group: command.group, order: command.order ?? 0, label: names[locale], names,
          keys: presentBinding(binding, this.platform), binding, index }
      })
      .sort((left, right) => compareGroups(left, right) || left.index - right.index)
      .map(({ index: _index, ...row }) => row)
    const fixedCatalog = [...this.fixed.values()]
      .map((command, index) => {
        const names = { zh: command.label.zh(), en: command.label.en() }
        return { id: command.id, group: command.group, order: command.order ?? 0, label: names[locale], names, keys: command.keys, index }
      })
      .sort((left, right) => compareGroups(left, right) || left.index - right.index)
      .map(({ index: _index, ...row }) => row)
    this.state.set({ catalog, fixedCatalog })
  }
}
