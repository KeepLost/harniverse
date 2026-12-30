# Application shortcuts

English | [中文](shortcuts.zh.md)

The web client's window-local application shortcut registry: [`dsh-client-shortcuts`](../../packages/client/shortcuts/README.md) provides `ctx.shortcuts` (`Shortcuts`), feature plugins register the commands they own, and [`dsh-client-ui-shortcuts`](../../packages/client/ui-shortcuts/README.md) lists the effective catalog in a read-only cheat sheet. This page is the reference for the vocabulary and the dispatch rules; the [application shortcuts Agent Note](../../.agents/notes/implemented/feature/2026-12-29-application-shortcuts.md) holds the key table and the collision decisions behind it, and each owning package's README names the command it registers.

Source: [`packages/client/shortcuts/src/client/contract.ts`](../../packages/client/shortcuts/src/client/contract.ts), [`binding.ts`](../../packages/client/shortcuts/src/client/binding.ts)

## Bindings

A default names one physical key (`KeyboardEvent.code`) with an exact modifier set; there are no two-key chords and no logical modifier expansion, so a default states the modifier it means on each platform. Registration normalizes every default on every platform — deduplicating and ordering the modifiers and rejecting unknown codes — and the normalized form is what the catalog publishes and the dispatcher matches.

```ts type-equiv
/** One physical key held with an exact set of modifiers. */
interface ShortcutBinding {
  readonly code: string
  readonly modifiers: readonly ShortcutModifier[]
}
```

```ts type-equiv
/** Expanded modifier set in keycap order. */
type ShortcutKeyModifier = 'control' | 'alt' | 'shift' | 'meta'
```

```ts type-equiv
/** Canonical binding: validated physical code plus deduplicated, ordered modifiers. */
interface NormalizedBinding {
  readonly code: string
  readonly modifiers: readonly ShortcutKeyModifier[]
}
```

## Commands

A command is a feature-owned action: the owning plugin names it, declares its per-platform defaults and the focused regions it serves, and resolves the key synchronously into a captured target. A fixed command is a read-only listing of a key a local control already owns; it reserves no binding.

```ts type-equiv
/** One command's names, defaults, input ownership, and target resolver. */
interface ShortcutCommand {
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
```

```ts type-equiv
/** A read-only local action listed in the cheat sheet; it owns no application binding. */
interface ShortcutFixedCommand {
  readonly id: ShortcutCommandId
  readonly group: ShortcutGroup
  readonly order?: number
  readonly label: ShortcutLabels
  /** Keycaps as the owning plugin shows them. */
  readonly keys: readonly string[]
}
```

## Dispatch

The registry installs one `keydown` listener on the window's bubble phase, so every focused control's own handler runs first. A key reaches a command only when the event is not `defaultPrevented`, not a repeat, not input-method composition (`isComposing` or the legacy keyCode 229), and not AltGraph input; when the focused region (`terminal` inside `.xterm`, `editable` inside a text control or contenteditable, otherwise `page`) is one the command declares; and when no modal dialog or menu owns the foreground unless the command sets `inDialog`. An exact match on code plus modifiers selects the command; a `handled` resolution consumes the key before the action runs, a `pass` resolution leaves the key alone.

## Catalog

`catalog` and `fixedCatalog` are observable rows — id, group, order, the active-locale label plus both locale names, the platform keycaps, and the normalized binding — sorted by group, declared order, then registration order, and re-labeled on every locale revision. Registrations are Cordis effects: `register` and `registerFixed` return the disposer that retracts the row, and a duplicate id, an overlapping default on any platform, or a default without a modifier other than Shift throws at registration.

```ts type-equiv
/** Effective application command row derived from the accepted registrations. */
interface ShortcutCatalogEntry {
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
```

```ts type-equiv
/** Feature-facing shortcut registry. */
interface Shortcuts {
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
```

## Command roster

Every command below is registered by the package that owns its action, over the optional `shortcuts` edge. The keys are the registry's declared defaults; the cheat sheet shows them as they are in effect.

| Group | Command id | Owner |
|---|---|---|
| session | `session.new`, `session.search`, `session.rename`, `session.fork`, `session.archive`, `session.previous`, `session.next`, `workspace.files`, `workspace.add` | [ui-workspace](../../packages/client/ui-workspace/README.md) |
| session | `sidebar.left.toggle`, `workbench.toggle` | [ui-layout](../../packages/client/ui-layout/README.md) |
| terminal | `terminal.toggle`, `terminal.new` | [ui-terminal](../../packages/client/ui-terminal/README.md) |
| help | `settings.open` | [ui-settings-general](../../packages/client/ui-settings-general/README.md) |
| help | `shortcuts.open` | [ui-shortcuts](../../packages/client/ui-shortcuts/README.md) |
| conversation | `conversation.focusInput`, `conversation.pendingToggle`, `conversation.copyReply` | [ui-conversation](../../packages/client/ui-conversation/README.md) |
| conversation | `jobs.toggle` | [ui-jobs](../../packages/client/ui-jobs/README.md) |
| conversation | `dashboard.open` | [ui-dashboard](../../packages/client/ui-dashboard/README.md) |
| navigation | `conversation.view.chat`, `conversation.view.trajectory`, `conversation.view.stats`, `conversation.scrollToLatest` | [ui-conversation](../../packages/client/ui-conversation/README.md) |
| management | `session.toggleRead` | [session-reading](../../packages/client/session-reading/README.md) |
| workspace | `browser.newTab` | [ui-browser](../../packages/client/ui-browser/README.md) |
| select | `model.open` | [ui-model-selection](../../packages/client/ui-model-selection/README.md) |
| select | `agentPreset.open` | [ui-agent-preset](../../packages/client/ui-agent-preset/README.md) |
| select | `schedule.open` | [ui-scheduler](../../packages/client/ui-scheduler/README.md) |
| existing | `input.send`, `input.newline`, `input.steer`, `input.stop`, `input.slash`, `input.mention` (fixed) | [ui-conversation](../../packages/client/ui-conversation/README.md) |
| existing | `editor.save` (fixed) | [ui-workspace-editor](../../packages/client/ui-workspace-editor/README.md) |
