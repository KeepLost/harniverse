# @deepseek-ai/dsh-client-ui-shortcuts

English | [中文](README.zh.md)

Read-only shortcut cheat sheet of the web client: one modal over the shell overlay listing every application command the [`shortcuts`](../shortcuts/README.md) registry holds plus the existing local keys its owners list, with the keycaps in effect on the current platform and client. It opens with its own command (`shortcuts.open`: Ctrl+/ on Windows and Linux, Cmd+/ on macOS) and with nothing else — no menu entry links to it — and the same key closes it while it shows.

## Search

The search field filters the rows as the operator types. A query splits into whitespace-separated, case-insensitive terms, and a row stays while every term is a substring of its Chinese name, its English name, or its keycaps — the keycaps match both with and without their plus signs, so `ctrl+shift+k`, `ctrlshiftk`, and `shift` all find the same row. Names match in both locales regardless of the active one. An empty query lists everything; a query nothing matches shows 没有匹配的操作.

## Listing

Rows keep the registry's order — group, declared order, registration — under one heading per group, so the sheet reads in product order: session and workspace, terminal, settings and help, session actions, navigation, session management, workspace and browser, selectors, then the existing keys (send, newline, steer, stop, slash, mention, editor save). Each row shows its name in the active locale and its keycaps; a command with no default on this platform reads 未绑定. The title line names the platform and the client (for example `Windows · 网页端`). The modal is a standard `Modal` (`aria-modal`, Escape and mask click close it, initial focus lands in the search field), and its open and query state live in a plugin-level store the open command writes and the overlay reads.

## Model Experience

None, as this package lists browser keyboard bindings for humans and touches no prompt, schema, stream, or tool result.

#### KV Cache effect

Independent; the sheet produces no request content, so it never changes a reusable prefix.

## Known Limitations and Deferred Work

- **Read-only listing only** — the sheet shows the keys in effect and offers no rebinding, recording, removal, or reset; a key changes only in the owning package's declared default.
- **No conflict state** — overlapping defaults are rejected when the second command registers, so the sheet never shows a disabled or conflicting row; the second plugin's load fails instead.
