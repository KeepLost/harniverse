# Agent Note: File context menu with rename and path copy in the workbench tree

Status: implemented

English | [中文](2026-12-02-workbench-file-menu-rename.zh.md)

## Problem

The workbench tree could open, create, and reveal files but could not rename one or hand its path to another tool; renaming meant leaving for a terminal. The context-menu plugin already shipped the `file` target family and the file-action plugin's contributions, but no surface emitted a `file` target, so the menu never opened.

## Decision

Every file row in the tree is a `file` target: `ui-workspace` binds the context-menu plugin's root seat (`useContextMenu().getTriggerProps`) to the row, so a right-click, the menu key, or Shift+F10 opens the shared menu, and renders the shared `contextMenu.button` factory as a hover-revealed action beside the open-external one (touch and keyboard entry points). The plugin's own contribution (`workspace.file`, order 100) carries **Rename**, **Copy relative path**, and **Copy path**: the relative path is the tree path, the absolute one resolves through the Workspace that accounts for the Session, both write through `ui-primitives`' `writeClipboard` (execCommand fallback) and confirm through the menu's success notice; a refused write surfaces as the action's failure label. The menu capability is an optional edge (`ctx.inject(['contextMenus'], …)`), so a composition without the plugin keeps the tree minus the menu. Rename is handed to the tree through a registrant-private source in the inject `hooks` compartment (`renameRequest`): the menu action names the path, the tree takes the request (`clearRenameRequest`) and shows an inline input on that row with the name selected up to its extension; Enter or a changed blur commits, Escape or an unchanged blur cancels, a Host refusal shows under the input, and a document with unsaved edits keeps its path (the editor addresses its draft by it). The Host verb is `workspaceFileWrite.rename(workspaceId, path, newPath)` under `harniverse.operate`: the source resolves through the editing Remote's canonical rules, the destination through the exclusive-create rules (intermediate directories created, any occupant refusing with `exists`, the source's own path with `path-invalid`), and the move rides `ctx.fs.moveFile` under `createIfAbsent`, so both paths stay locked in canonical order and the source is removed only after the destination published. A landed rename re-keys the open tab with its mode and dirty fact (`renameFileTab`), expands and relists the destination chain, relists the source directory and the Git view, and moves focus to the renamed row; a reply that lands after the operator moved on still lands on disk and is followed, but never clobbers the newer draft.

## Alternatives considered

- **A row menu built from the `Menu` primitive, as the sidebar's session rows do.** Works without the context-menu plugin, but re-creates gesture handling, keyboard entry, and popup placement, and forgoes the file-action plugin's download and save entries on the same target.
- **A rename dialog.** One more modal layer for a one-field edit; the explorer convention (inline, name selected) is faster and keeps the row in view.
- **A raw `fs.rename` in the Host plugin.** Byte-preserving for binary files, but bypasses the `ctx.fs` seam the package is built on (locks, staging, sandbox policy, `processPath`); recorded as the upgrade path instead.

## Consequences

Bought: rename and both path copies from the tree at every viewport, extensible by any `file` contribution; the tree keeps working without the menu plugin. Cost: the rename is a text move, so a binary file refuses with `not-text`; directories have no rename (no `directory` contribution exists); a case-only rename on a case-insensitive filesystem meets its own source and refuses with `exists`; a rename injects no Agent notice, so an Agent writing the old path later recreates the file; the dirty-document guard refuses rather than carrying the draft to the new path.

## Testing

`packages/host/workspace-file-write/tests/rename.spec.ts` covers rename, move under created intermediates, byte reproduction with a byte order mark, mode preservation, the `exists` / same-entry / containment / symlink refusals, the undecodable source, the abort, the no-event post-condition, and the scripted refusal mapping (every `FsError` code, a non-Error rejection, a destination published with its source retained). `packages/client/ui-workspace` specs cover the row binding (right-click and the menu key on file rows only), the shared button with its target and label, the absence of both without the plugin, the inline rename (selection, commit, re-key, relists, focus), the relative-path move with chain expansion, the exists and other refusals, the dirty refusal, cancel paths, the busy guard, the Git relist, and the late-reply fence; the apply spec pins the contribution's actions, the rename request channel, the clipboard writes, and the optional edge. The Grant-authenticated browser E2E copies both paths through the real clipboard and renames a file through the real Host (the file moves on disk, the tree and the open document follow, focus lands on the renamed row).
