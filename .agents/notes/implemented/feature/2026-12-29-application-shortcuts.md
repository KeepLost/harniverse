# Agent Note: Application shortcuts and the read-only shortcut cheat sheet

Status: implemented

English | [中文](2026-12-29-application-shortcuts.zh.md)]

## Problem

The Web client offers twenty-nine frequent actions — a new Session, the sidebar search, the workbench, the terminal, Settings, the dashboard, the view tabs, renaming, forking, archiving a Session — only through pointer controls, and a person who learns one key has nowhere to look the others up. The existing keyboard behaviour is local and undocumented: Enter sends, Shift+Enter breaks the line, Ctrl/Cmd+Enter steers or queues, two Escape presses stop, `/` and `@` open the composer menus, Mod-s saves in the editor, and each of those lives in its owning component with no shared listing. Upstream solved this with a configurable shortcut service (per-profile defaults, persisted overrides, recording, conflict UI, native Desktop interception, menu glyphs); the Harniverse decision fixes a smaller scope: the twenty-nine actions bound to defaults, a read-only cheat sheet, and no rebinding.

## Decision

[`dsh-client-shortcuts`](../../../../packages/client/shortcuts/README.md) provides `ctx.shortcuts`: a window-local registry where each owning plugin registers the commands it owns with per-platform defaults, and one window `keydown` dispatcher. [`dsh-client-ui-shortcuts`](../../../../packages/client/ui-shortcuts/README.md) lists the effective catalog in a searchable read-only modal opened by its own command. The [shortcuts subsystem page](../../../../docs/subsystems/shortcuts.md) carries the type contracts, the dispatch rules, and the command roster; this note records the key table and why each key is what it is.

### The application chord is Alt+Shift, not Ctrl+Alt

The product table suggested Ctrl+Alt+letter for Windows Web. Chromium on Windows reports the AltGraph modifier whenever Ctrl and Alt are held together, and on the many layouts with an AltGr key that combination produces a character (`@`, `€`, `²`). Upstream's adapter treats AltGraph input as input-method input and passes it through, so a Ctrl+Alt binding either never fires or competes with character entry. Harniverse therefore binds the letter actions to **Alt+Shift on Windows and Linux and Cmd+Option on macOS**, and its dispatcher passes AltGraph and composing input to the layout. Web and Desktop share every default: Desktop renders through the same Chromium DOM path and nothing is intercepted natively.

### Final key table

Keys are physical (`KeyboardEvent.code`) with an exact modifier set. Windows and Linux columns coincide for every row.

| Action | Command id | Windows / Linux | macOS |
|---|---|---|---|
| New session | `session.new` | Alt+Shift+N | ⌘⌥N |
| Search sessions | `session.search` | Alt+Shift+K | ⌘⌥K |
| Toggle session sidebar | `sidebar.left.toggle` | Alt+Shift+B | ⌘⌥B |
| Toggle workbench | `workbench.toggle` | Alt+Shift+W | ⌘⌥W |
| Workspace file browser | `workspace.files` | Alt+Shift+P | ⌘⌥P |
| Toggle terminal (reuse, create only when none) | `terminal.toggle` | Ctrl+` | Ctrl+` |
| New terminal tab (always new) | `terminal.new` | Ctrl+Shift+` | Ctrl+Shift+` |
| Open settings | `settings.open` | Alt+Shift+, | ⌘⌥, |
| Open shortcut cheat sheet | `shortcuts.open` | Ctrl+/ | ⌘/ |
| Focus message input | `conversation.focusInput` | Alt+Shift+I | ⌘⌥I |
| Toggle background tasks panel | `jobs.toggle` | Alt+Shift+J | ⌘⌥J |
| Open dashboard | `dashboard.open` | Alt+Shift+D | ⌘⌥⇧D |
| Collapse or expand the pending interaction | `conversation.pendingToggle` | Alt+Shift+E | ⌘⌥E |
| Chat / trajectory / stats view | `conversation.view.chat` / `.trajectory` / `.stats` | Alt+Shift+1 / 2 / 3 | ⌘⌥1 / 2 / 3 |
| Scroll to the latest message | `conversation.scrollToLatest` | Ctrl+End | ⌘↓ |
| Previous / next session | `session.previous` / `session.next` | Alt+↑ / Alt+↓ | ⌥↑ / ⌥↓ |
| Rename current session | `session.rename` | Alt+Shift+R | ⌘⌥R |
| Fork current session | `session.fork` | Alt+Shift+F | ⌘⌥F |
| Archive current session | `session.archive` | Alt+Shift+A | ⌘⌥A |
| Toggle read or unread | `session.toggleRead` | Alt+Shift+U | ⌘⌥U |
| Add workspace | `workspace.add` | Alt+Shift+O | ⌘⌥O |
| New browser tab | `browser.newTab` | Alt+Shift+T | ⌘⌥T |
| Open model selector | `model.open` | Alt+Shift+M | ⌘⌥⇧M |
| Open Agent preset selector | `agentPreset.open` | Alt+Shift+G | ⌘⌥G |
| Open scheduled tasks page | `schedule.open` | Alt+Shift+S | ⌘⌥S |
| Copy last assistant reply | `conversation.copyReply` | Alt+Shift+C | ⌘⌥C |

The existing local keys stay exactly as they were and the cheat sheet lists them read-only: Enter sends, Shift+Enter inserts a newline, Ctrl/Cmd+Enter steers or queues, Esc Esc stops, `/` opens the command menu, `@` opens references, Ctrl/Cmd+S saves in the editor.

### Collision decisions

- **Ctrl+Shift** (the editor-style alternative to Ctrl+Alt) loses: Chrome reserves N, T, W, and Q, Firefox reserves P as well, and bookmarks (B, O, D), devtools (I, J, C, K), hard reload (R), find again (G), paste-plain (V), and redo (Z) leave too few letters for twenty-six letter actions.
- **Ctrl+Shift+B** (bookmarks bar) and **Ctrl+Alt+T** (the Linux system terminal) are avoided by the chord choice; **Ctrl+Alt+1/2/3** (workspace switching on GNOME and KDE) becomes Alt+Shift+1/2/3.
- **Windows Alt+Shift** as an input-language hotkey switches only when both keys are released without another key, so chords with a letter leave the layout alone.
- **macOS Apple-menu accelerators** are kept: ⌘⌥D toggles Dock hiding and ⌘⌥M minimizes every window, so the dashboard and the model selector add Shift; the pending toggle uses E so that ⌘⌥H (Hide Others) is never bound.
- **Overridable browser accelerators** lose to the application while its window is focused: Alt+Shift+I (Chrome's feedback form) keeps the input mnemonic, and ⌘⌥I, ⌘⌥J, and ⌘⌥C (Chrome and Safari devtools) keep theirs. Users who need the devtools toggles reach them through the browser menu.
- **Ctrl+End** stays the editor's go-to-end and the terminal's own key: scroll-to-latest declares the page region only, and a focused CodeMirror consumes it before the dispatcher. macOS uses ⌘↓ because Apple keyboards have no End key.
- **Alt+↑/↓** stays CodeMirror's move-line: previous/next session declare the page region only, and the editor consumes the key first.
- **Ctrl+/** is not an address-bar key in any browser (Ctrl+L and Ctrl+K are); CodeMirror's toggle-comment consumes it inside the editor, so the sheet opens from the page, the composer, or the terminal.
- **Ctrl+` and Ctrl+Shift+`** produce no key in xterm.js (`evaluateKeyboardEvent` returns nothing for Backquote with Ctrl or Ctrl+Shift), so both terminal commands work while the terminal is focused.

### Dispatch precedence

The registry installs one `keydown` listener on the window's bubble phase. A focused editor, terminal, or menu consumes its keys first; the dispatcher returns on `defaultPrevented`, on a key repeat, on input-method composition (`isComposing` or keyCode 229), and on AltGraph. The focused region (`terminal`, `editable`, `page`) must be one the command declares, and a modal dialog or menu blocks every command except the cheat sheet's own toggle. A `handled` resolution runs `preventDefault` before the action; a `pass` resolution leaves the key to the control. The double-Escape stop shortcut keeps its capture-phase listener and its own modal guard unchanged.

### Owners register; the registry knows no action

Every consumer reaches `shortcuts` through `ctx.inject(['shortcuts'], …)`, so a composition without the registry keeps its affordances. Each registration is a Cordis effect with an HMR-safety test. Where the action already exists as a service verb the command calls it (`ctx.workspaces.startSession`, `ctx.layout.openWorkbenchSection`, `ctx.sessions.fork`); where the action is component-local the command presses the control the surface already renders, so the component keeps its dialogs and focus returns: the settings trigger, the model and Agent-preset chips, the conversation view tabs, the pending card's collapse or expand button (`data-pending-toggle`), the last reply's copy button, and the composer textarea carry `data-*` markers the command queries inside the current Session's `[data-conversation-session]`. The sidebar is the one request channel: its dialogs need the rendered rows, so [`ui-workspace`](../../../../packages/client/ui-workspace/README.md) consumes a `browserRequest` source for focus-search, add-workspace, rename, archive, and adjacent-session. Three small verbs were added where none existed: `ctx.layout.toggleWorkbench()`, the terminal controller's `reveal(forceNew)` (bind the current Session, wait for the list, reuse the active terminal or create the first one), and the dashboard honoring its center-view request by selecting the named tab and releasing the request on a manual tab click.

### Deferred

Rebinding, recording, removal, and reset; persistence of overrides (browser or device); a conflict UI (an overlap is a registration-time error); menu linkage (`MenuAction.commandId` and menu glyphs — [the context-menu absorption](../architecture/2026-11-10-wave6-ui-context-menu-absorption.md) keeps that line open); Desktop native key interception; and a Settings page for shortcuts.

## Alternatives considered

**Port upstream's configurable service whole** (preference documents, storage adapters, `describeBinding`, `edit`, recording). Rejected: persistence, recording, and the conflict UI are deferred by the product decision, and shipping them unused would carry two storage adapters, a validation module, and an edit protocol for no consumer.

**Keep Ctrl+Alt and rely on the AltGraph guard.** Rejected: on Windows Chromium the guard passes every Ctrl+Alt chord to the layout, so the bindings would be dead exactly where the table targeted them.

**Ctrl+Shift as the application chord.** Rejected for the browser reservations listed above; it would also collide with xterm's Ctrl+Shift+C/V inside the terminal.

**A logical `primary` modifier expanded per platform, as upstream does.** Rejected: the Harniverse chord differs by platform in kind (Alt+Shift against Cmd+Option), not in one modifier, so defaults name their physical modifiers and the registry stays free of an expansion rule no default uses.

**One keydown listener per owning package, as the stop shortcut does.** Rejected: precedence between listeners would depend on registration order, conflicts would be invisible, and the cheat sheet would have no catalog to list.

**A context-owned registry of pending-card togglers** (each card registering its toggle through an effect). Rejected: registration from a component needs an effect per card and a cross-package face from two packages into `ui-conversation`; pressing the card's own button through a `data-pending-toggle` marker keeps the toggle in the one component that owns it.

**A hard `shortcuts` dependency in every consumer.** Rejected: `ui-layout`, `ui-terminal`, and the feature plugins would fail to activate in compositions that omit the registry; the optional edge keeps the registry additive.

## Consequences

Twenty-nine actions are reachable from the keyboard with one consistent chord, and the cheat sheet is the single place a user looks keys up; the cost is a chord that is less familiar than Ctrl+letter and a short list of overridable browser accelerators the application takes over while focused. Every new action that deserves a key registers one command and one locale label in its owning package; the registry's registration-time conflict check keeps two packages from claiming the same combination. The DOM-activation commands couple to `data-*` markers the rendered components own; renaming a marker breaks its shortcut, which the browser e2e scenario catches. Desktop users get the same keys without native interception, so a chord the OS reserves before the page sees it stays unusable until native interception lands.

## Verification

Unit tests cover binding normalization and presentation per platform, registry registration (duplicate ids, overlapping defaults on any platform, modifier-less defaults), catalog publication and locale re-labeling, dispatch (exact match, regions, the dialog gate, handled against pass), and disposal; the plugin spec drives real `KeyboardEvent`s through the window listener for a local handler that consumes first, composition, keyCode 229, AltGraph, repeats, a focused terminal, and an open dialog. Each owning package has a registration spec asserting its command's keys, label, the verb it runs, and retraction with the fiber. The cheat sheet's search is unit-tested over names in both locales and keycaps with and without separators, and its component spec covers grouping, filtering, the device line, and close behaviour. The browser e2e scenario `apps/web/tests/shortcuts.e2e.ts` opens the sheet, searches by name and by key, and exercises new session, the sidebar toggle, search focus, the terminal toggle, and the pending-card toggle through a replayed composition with a golden under `apps/web/tests/snapshots/shortcuts/`.
