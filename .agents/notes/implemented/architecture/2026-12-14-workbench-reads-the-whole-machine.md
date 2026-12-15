# Agent Note: The workbench reads any path the Host account can read

Status: implemented

English | [中文](2026-12-14-workbench-reads-the-whole-machine.zh.md)

## Problem

The workbench's reads were confined to the Workspace. `workspace.files.*` resolved every path under the registered root, refused absolute paths and parent climbs, and rejected any path that crossed a symbolic link. A file the conversation named outside the Workspace — a log under the Host account's home, a configuration file in another project — could not be shown: the document opener of the [workspace workbench](../feature/2026-08-28-workspace-workbench.md) declined it and the chat fell back to the requester's opener, and a symlink inside the Workspace could not be followed to its target. The same Host account could read each of those files, and a user could already read any directory by registering it as a Workspace; the restriction added friction without guarding anything the model side relies on.

## Decision

- **A request path addresses a location on the Host.** In `list`, `read`, `stat`, `readBytes`, and `readBinary`, an absolute path is taken as written and anything else is relative to the Workspace root. Only a NUL byte is refused. The Workspace id still keys the request — it selects the stall breaker's account and stands for the `harniverse.observe` admission — and a relative path still means a file of that Workspace.
- **Symbolic links resolve the way the operating system resolves them.** The inspector resolves the target through `realpath` and opens the canonical path with the existing no-follow descriptors; the open-descriptor identity check stays, so a path that changes while it is being opened still refuses. A link loop refuses with `workspace-path-invalid`.
- **The recursive search, the Git reads, and the watch stream stay inside the Workspace root.** They keep `relativePath`, which refuses absolute paths and parent climbs: the search is a ripgrep run rooted at the Workspace, a Git diff addresses the repository's own files, and the watch anchors on the Workspace tree.
- **The tree is unchanged; a file outside the Workspace arrives through the document opener.** `documentPath` returns a Workspace-relative path for a file inside the Workspace and the absolute path for one anywhere else, so an inline-code mention or a produced-file chip naming an outside file opens in the document view instead of falling back to the requester's opener. The file tree stays rooted at the Workspace, and the preview header shows the absolute path.
- **A document outside the Workspace is read-only.** The editor saves through `workspaceFileWrite`, which keeps its own Workspace containment, so the preview offers no Preview / Edit toggle for an absolute path; creation keeps targeting the last tree row's Workspace directory; and the entry menu offers an outside file only its path — no rename, no relative spelling.
- **The stall breaker keeps counting per Workspace root.** A stalled location reached through an absolute path records its strikes against the Workspace that keyed the request.

## Alternatives considered

- **Keep the Workspace fence and add a separate "read anywhere" method** — rejected: two readers sharing one contract's error codes, and every consumer would have to choose between them. One resolver with two spellings is the smaller surface.
- **A higher capability for absolute paths** — rejected for this change: capability is declared per route in `rpc-map`, not per payload, and splitting the routes would double the wire surface over one field's meaning. The exposure is recorded under Consequences instead.
- **Tree navigation above the Workspace (breadcrumbs, an "up" row, a path box)** — deferred: it is a new affordance, and the specification asked that what the user sees and does on the page stay unchanged. The reads support it, so the tree can gain it later without a Host change.
- **Refuse symlinks for relative paths and follow them only for absolute ones** — rejected: the same file would be readable by one spelling and not the other, and a Workspace symlink to a sibling project is the common case the change exists for.

## Consequences

- **`harniverse.observe` now reads any file the Host account can read.** Before this change an observe-only Grant read files under registered Workspaces, while browsing the machine's directories (`host.listDirectory`) required `harniverse.administer`. A deployment that issues observe Grants should read that capability as "can read the Host account's files"; secrets under the Host account's home are reachable through the workbench.
- The model side is unchanged: the filesystem skills resolve paths under the Session cwd with their own permission checks, and none of them reads through the inspector.
- A Workspace whose registered root is a symlink now reads and searches through it; only a Git read still refuses such a root, comparing the registered path with the repository's canonical work tree.
- No canonical root resolution precedes a read or a search any more: one `realpath` per operation fewer than the [stall watchdog](2026-10-27-workspace-fs-stall-watchdog.md) left, and a read keyed by a Workspace whose root has disappeared still answers for an absolute path.
- Listing an absolute directory reports its children under that absolute spelling. Symlink entries are still listed as `symlink`, and the tree shows them as inert rows.

## Testing

- `packages/host/apiproxy/tests/workspace-inspector.spec.ts` pins the resolution: an absolute text read, stat, and byte window outside the Workspace; an absolute directory listing with absolute child paths; a relative path that climbs out of the Workspace; reads and listings through directory and file symlinks, a binary preview included; a registered root that is itself a symlink; a NUL byte refused in either spelling; a missing absolute path; and a symbolic-link loop.
- `packages/host/apiproxy/tests/api-proxy-workspace.spec.ts` drives the same through the RPC surface: a symlink escape and an absolute path both read, and a NUL byte answers `workspace-path-invalid`.
- `packages/client/ui-workspace/tests/document-request.client.spec.ts` pins the two spellings of `documentPath` on POSIX, drive, and UNC roots; `apply.client.spec.ts` pins the opener accepting outside files and declining the Workspace root, and the entry menu offering an outside file only its path.
- `workspace-workbench.client.spec.tsx` and `workbench-preview.client.spec.tsx` open an outside document: the tab, the read by absolute path, no Edit toggle with an editor composed, and creation still targeting the Workspace root.
- `apps/web/tests/produced-file-mentions.e2e.ts` clicks a mention of a file written outside the Workspace in the real browser and reads it back through the real Host, read-only, beside an inside document that offers the editor.
