# 应用快捷键

[English](shortcuts.md) | 中文

Web 客户端窗口内的应用快捷键注册表：[`dsh-client-shortcuts`](../../packages/client/shortcuts/README.md) 提供 `ctx.shortcuts`（`Shortcuts`），功能插件注册它们拥有的命令，[`dsh-client-ui-shortcuts`](../../packages/client/ui-shortcuts/README.md) 在只读速查表中列出实际生效的目录。本页面是词表与分发规则的参考；[应用快捷键 Agent Note](../../.agents/notes/implemented/feature/2026-12-29-application-shortcuts.md)保存键位表及其背后的冲突决策，每个所属包的 README 指明它注册的命令。

Source: [`packages/client/shortcuts/src/client/contract.ts`](../../packages/client/shortcuts/src/client/contract.ts), [`binding.ts`](../../packages/client/shortcuts/src/client/binding.ts)

## 键位绑定

默认键位为一个物理键（`KeyboardEvent.code`）加一个精确的修饰键集合；没有双键组合，也没有逻辑修饰键展开，因此默认键位在每个平台上直接陈述它所指的修饰键。注册时在每个平台上规范化每个默认键位——去重、排序修饰键并拒绝未知键码——规范化后的形式就是目录发布的、也是分发器匹配的形式。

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

## 命令

命令是一个功能所属的操作：所属插件为其命名，声明其各平台默认键位与服务的聚焦区域，并把按键同步解析为一个已捕获的目标。固定命令是对某个局部控件已经拥有的按键的只读列出；它不预留绑定。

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

## 分发

注册表在 window 冒泡阶段安装一个 `keydown` 监听器，因此每个聚焦控件自己的处理器先运行。只有当事件未被 `defaultPrevented`、不是重复按键、不是输入法组合（`isComposing` 或旧式 keyCode 229）、不是 AltGraph 输入；当聚焦区域（`.xterm` 内为 `terminal`，文本控件或 contenteditable 内为 `editable`，否则为 `page`）属于命令声明的区域；并且没有模态对话框或菜单占据前台，除非命令设置了 `inDialog`，按键才会到达命令。以键码加修饰键精确匹配选出命令；`handled` 的解析在动作运行前消费按键，`pass` 的解析不动按键。

## 目录

`catalog` 与 `fixedCatalog` 是可观察的行——id、分组、顺序、当前语言的标签加两种语言的名称、当前平台的键帽以及规范化后的绑定——按分组、声明顺序、注册顺序排序，并在每次语言版本变化时重新标注。注册是 Cordis effect：`register` 与 `registerFixed` 返回撤回该行的 dispose（资源释放）函数，而 id 重复、任何平台上的默认键位重叠，或默认键位缺少 Shift 以外的修饰键，都会在注册时抛出。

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

## 命令清单

下面的每个命令都由拥有其操作的包经可选的 `shortcuts` 边注册。键位是注册表声明的默认值；速查表显示的是它们实际生效的样子。

| 分组 | 命令 id | 所属包 |
|---|---|---|
| session | `session.new`、`session.search`、`session.rename`、`session.fork`、`session.archive`、`session.previous`、`session.next`、`workspace.files`、`workspace.add` | [ui-workspace](../../packages/client/ui-workspace/README.md) |
| session | `sidebar.left.toggle`、`workbench.toggle` | [ui-layout](../../packages/client/ui-layout/README.md) |
| terminal | `terminal.toggle`、`terminal.new` | [ui-terminal](../../packages/client/ui-terminal/README.md) |
| help | `settings.open` | [ui-settings-general](../../packages/client/ui-settings-general/README.md) |
| help | `shortcuts.open` | [ui-shortcuts](../../packages/client/ui-shortcuts/README.md) |
| conversation | `conversation.focusInput`、`conversation.pendingToggle`、`conversation.copyReply` | [ui-conversation](../../packages/client/ui-conversation/README.md) |
| conversation | `jobs.toggle` | [ui-jobs](../../packages/client/ui-jobs/README.md) |
| conversation | `dashboard.open` | [ui-dashboard](../../packages/client/ui-dashboard/README.md) |
| navigation | `conversation.view.chat`、`conversation.view.trajectory`、`conversation.view.stats`、`conversation.scrollToLatest` | [ui-conversation](../../packages/client/ui-conversation/README.md) |
| management | `session.toggleRead` | [session-reading](../../packages/client/session-reading/README.md) |
| workspace | `browser.newTab` | [ui-browser](../../packages/client/ui-browser/README.md) |
| select | `model.open` | [ui-model-selection](../../packages/client/ui-model-selection/README.md) |
| select | `agentPreset.open` | [ui-agent-preset](../../packages/client/ui-agent-preset/README.md) |
| select | `schedule.open` | [ui-scheduler](../../packages/client/ui-scheduler/README.md) |
| existing | `input.send`、`input.newline`、`input.steer`、`input.stop`、`input.slash`、`input.mention`（固定） | [ui-conversation](../../packages/client/ui-conversation/README.md) |
| existing | `editor.save`（固定） | [ui-workspace-editor](../../packages/client/ui-workspace-editor/README.md) |
