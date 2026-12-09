# @deepseek-ai/dsh-workspace

English | [中文](README.zh.md)

Workspace entity registry (`ctx.workspaceRegistry`) for the DeepSeek Harness: durable workspace records, stable workspace order, and a newest-first candidate session index stored through the domain data form. Consumers see the `Workspace` interface; the entity implementation stays package-private.

The entity/storage rationale lives in the [domain Agent Note](../../../.agents/notes/proposed/architecture/2026-07-24-domain-kv-storage-and-workspace.md); header-only bootstrap and GUI ordering live in the [Workspace UI product-flow Agent Note](../../../.agents/notes/implemented/feature/2026-07-25-workspace-ui-product-flow.md).

## Shape

- `ctx.workspaceRegistry.create(path, title?)` — canonicalizes a fully qualified `path` via `fs.realpath` (a relative path rejects before the Host cwd or current Windows drive can adopt it), rejects a nonexistent or non-directory path, creates at most one record per canonical path, derives the default title from the final path segment (or the complete root spelling for a drive/UNC root), and prepends a new record to durable workspace order. Repeated calls for that path return the existing workspace without changing its title; different paths may share a display title.
- `ctx.workspaceRegistry.get(id)` / `list()` / `resolveByPath(path)` — cache-served lookups. `list()` is synchronous and follows durable registry order; `resolveByPath` is async because it applies the same `realpath` canon and rejects a missing path rather than creating it.
- `ctx.workspaceRegistry.insertBefore(id, before?)` — moves a registered Workspace within durable registry order, DOM-insertBefore-like: before the anchor, or appended when the anchor is omitted. A source or anchor absent from the registry rejects without writing; a self-anchor or move to the current position resolves without writing. The returned id list is the complete committed order.
- `ctx.workspaceRegistry.delete(id)` — removes only the Workspace registration, its durable order entry, and its session account. Unknown ids return `false`; a removed record returns `true`. The directory, user files, live Sessions, and persisted session logs are never touched, so those Sessions become Ungrouped. A table-write failure restores the prior order and published entity.
- `Workspace.attachSession(id)` — validates a live or persisted session header cwd against the workspace path and prepends a new id. Unknown sessions, absent/unresolvable/non-directory cwd values, and mismatches reject without writing. `detachSession` removes only the candidate index entry.
- `Workspace.insertSessionBefore(id, before?)` — moves an accounted session within the manual order, DOM-insertBefore-like: before the anchor, or appended when the anchor is omitted. A session or anchor absent from the account rejects without writing; a move to the current position resolves without writing. Registry Workspace order never changes.
- `ctx.workspaceRegistry.archiveSession(id, { stopActivity? })` / `archivedSessionIds` — the registry-global archive set, layered over workspace accounting: an archived session disappears from grouping surfaces but keeps its session log and its `sessionIds` slot, so a future unarchive restores its position. Archiving accepts any live or persisted session (accounted or Ungrouped), resolves without writing for an already archived id, and rejects an unknown id. Without `stopActivity`, the `workspace/session-activity` waterfall is asked first and any reported activity rejects with `WorkspaceActiveSessionError` (carrying the activities) before anything is written; with `stopActivity`, the archive is written unconditionally and `workspace/session-stop` then dispatches with the set already durable — a provider rejection is logged, never an undo. Archiving drops the session's pin in the same write. State written before the archive or pin field existed parses with an empty set. `archiveAllSessions(workspaceId)` archives every unarchived session one Workspace accounts in one durable write that also drops their pins; the waterfall is asked once per member, and any active member rejects the whole call with `WorkspaceActiveSessionsError` (naming every active member) before anything is written. It answers the newly archived ids in Workspace order (empty when every member was already archived) or `undefined` for an unknown Workspace.
- `ctx.workspaceRegistry.pinSession(id)` / `unpinSession(id)` / `pinnedSessionIds` — the registry-global pin set in pin order (most recently pinned first). Pinning accepts any live or persisted session that is not archived (an archived id rejects with `WorkspaceArchivedSessionPinError`), resolves without writing or reordering for an already pinned id, and never touches workspace accounting; unpinning is idempotent, so a stale client can repair its pin projection.
- `ctx.workspaceRegistry.beginSessionDeletion(id)` / `pendingSessionDeletionIds` / `completeSessionDeletion(id)` — a durable recovery marker in the Harniverse-only `workspace_deletion` domain distinguishes an interrupted authoritative Session deletion from a never-existing id. `removeSessionReferences(id)` then idempotently removes the committed deletion from every Workspace account, the global archive set, and the in-memory header/path indexes before the caller clears the marker; none of these methods deletes the Session log itself.
- `Workspace.sessionIds` — synchronous id-plus-canonical-cwd membership projection in durable candidate order. Missing headers, invalid cwd values, and mismatches are filtered; the next workspace mutation prunes them. A medium indexing one session under two workspaces, claiming one path from two records, or diverging from durable workspace order rejects at startup.
- `Workspace.status()` — uncached directory check, `'ok' | 'missing-dir'`; a missing directory never mutates the record.

`storageDomain` and `sessionPersistence` are required startup dependencies. The shared `workspace` domain stays at format version 2, matching official DSH; the Harniverse-only deletion journal is stored in `workspace_deletion` version 1. The registry accepts workspace version 3 as an explicit migration source, rewrites it to version 2, and moves its deletion marker to the separate journal. An unavailable peer leaves the plugin pending and cannot commit an empty initialized marker. On the first successful start, the registry calls `SessionPersistence.list()` and uses only header `id`, `cwd`, and `createdAt` to group valid historical directories and persist initial order; it never reads event bodies. The initialized marker is written last, so partial bootstrap writes are reused safely after restart. Later cwd-only sessions remain Ungrouped.

Create and delete persist an explicit pending-mutation marker before their record and order can diverge. Startup completes only the marked mutation, then clears the marker; an unmarked order/table mismatch remains unexplained corruption and fails loud. Deleting and re-registering the same path creates a fresh Workspace id and does not automatically re-adopt the retained Sessions.

`indexConcurrency` (default `4`) caps the directory lookups (`realpath` and `stat`) in flight while the registry indexes stored Session headers; each indexing pass resolves every distinct Session directory once.

## Archive admission and session activity

The registry owns archive admission and knows no activity family: each provider merges its own key into the open `SessionActivityKindMap` (declaration merging) and reports through one of two Cordis events the registry dispatches. The shipped families are `turn` (the API proxy), `job` (the local job registry), `subagent` (the Subagent runtime), and `schedule` (the scheduler); each provider's README owns what its family counts and how its stop behaves. A consumer rendering activities sees exactly the keys its program compiled and falls through to a generic description for any other.

`workspace/session-activity` (waterfall) is asked once before a plain archive; a listener prepends its `SessionActivity` entries to `next()`'s result, and any non-empty merged result refuses the write. `workspace/session-stop` (parallel) dispatches only after the durable archive write of a `stopActivity` archive: each provider stops its own families through the same cancel paths the user's own stop actions use, issuing its stop requests without waiting for running work to settle. The scheduler reports `schedule` but registers no stop listener — its plans are kept, not stopped.

## Model Experience

### Workspace records and session accounts

#### What the model sees

Nothing. `ctx.workspaceRegistry` serves workspace records to host-side consumers only: the package registers no tools, injects no prompts, and writes no session events, so no request field ever carries this package's data.

#### Token effect

Zero direct tokens on every request.

#### KV Cache effect

Independent of live requests: the package never touches a request prefix, so it cannot invalidate provider cache reuse.

## Known Limitations and Deferred Work

- Session deletion and destructive folder removal are separate capabilities; Workspace registration deletion never substitutes for either ([decision](../../../.agents/notes/implemented/feature/2026-07-27-workspace-registration-deletion.md)).
- The header index refreshes at startup and when attach must resolve an uncached persisted id; deletion or cwd damage performed by another process is observed after the next refresh or restart.
