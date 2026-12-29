# @deepseek-ai/dsh-client-shortcuts

English | [中文](README.zh.md)

Window-local application shortcut registry of the web client. Feature plugins register commands with per-platform default bindings through `ctx.shortcuts` (`Shortcuts`); the registry rejects duplicate ids and overlapping defaults at registration, publishes the effective keycap catalog as two observable sources, and owns the one window `keydown` listener that dispatches a bound key to its command. The [subsystem page](../../../docs/subsystems/shortcuts.md) carries the type contracts and dispatch semantics; the [application shortcuts Agent Note](../../../.agents/notes/implemented/feature/2026-12-29-application-shortcuts.md) records the key table and the collision decisions behind it.

## Commands

A `ShortcutCommand` names one action: its `id`, cheat-sheet `group`, both locales' `label`, a `defaults` map from platform to one physical key plus an exact modifier set, the focused `regions` it serves, and a synchronous `resolve(context)` that captures its business target. A `defaults` entry for a platform the registry is not running on still participates in conflict detection, so two commands cannot claim the same combination on any platform. Every default names at least one modifier other than Shift: a bare or Shift-only key would steal typing. `register` throws on a duplicate id, an overlapping default, or such a modifier-less default, and returns the registration's disposer; the shortcuts edge is optional in every consumer, which reaches it through `ctx.inject(['shortcuts'], …)` so a composition without this plugin keeps its affordances.

`registerFixed` lists a read-only local action — a key the composer, the editor, or a menu already owns — with owner-supplied keycaps. Fixed rows reserve no binding: their keys stay with the control that consumes them, and the cheat sheet only lists them.

## Dispatch

One `keydown` listener on the window's bubble phase runs after every focused control's own handler. A key reaches a command only when all of these hold: the event is not `defaultPrevented` (the focused editor, terminal, or menu consumed it), it is not a key repeat, not input-method composition (`isComposing` or the legacy keyCode 229), and not AltGraph input; the focused region — `terminal` inside `.xterm`, `editable` inside an input, textarea, or contenteditable, otherwise `page` — is one the command declares; and no modal dialog or menu owns the foreground unless the command sets `inDialog`. The match is exact on `KeyboardEvent.code` plus the modifier set, so Ctrl+K and Ctrl+Shift+K are different keys and no logical-modifier expansion applies: a default names the physical modifier it means on each platform. A `handled` resolution consumes the key (`preventDefault`) before running; a `pass` resolution leaves it to the focused control.

## Catalog

`catalog` and `fixedCatalog` are `ObservableSnapshot` sources of JSON-compatible rows: id, group, order, the active-locale `label` plus both locale `names`, the platform keycaps (`keys`, empty where the command has no default here), and the normalized `binding`. Rows sort by group, declared order, then registration order. The service re-labels the catalog whenever the locale revision changes, so a locale switch re-renders the cheat sheet without re-registration. `runtime` reports `desktop` when the Desktop shell's preload bridges are present and `web` otherwise; no default differs between the two, since Desktop renders the same Chromium DOM path without native key interception.

## Model Experience

None, as this package only routes keyboard input inside the browser window and touches no prompt, schema, stream, or tool result.

#### KV Cache effect

Independent; the registry produces no request content, so it never changes a reusable prefix.

## Known Limitations and Deferred Work

- **No rebinding, recording, or conflict UI** — defaults are declared in code, the catalog is read-only, and a conflict between two commands is a registration-time error rather than a user-facing state.
- **No menu linkage** — a `MenuAction`'s `commandId` and a command's id are not connected, so menus show no key glyphs and a menu selection never dispatches a command.
- **No Desktop native interception** — Desktop relies on the same DOM listener as Web, so a key the browser or operating system reserves before the page sees it (such as a window-management chord) cannot be an application shortcut.
