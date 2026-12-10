# Workspaces

English | [中文](workspace.zh.md)

A workspace is the persistent record of a directory the user works in: a stable id over a canonical path, a display title, and the ordered account of sessions that belong to it. The subsystem is one package ([dsh-workspace](../../packages/workspace/workspace), `ctx.workspaceRegistry`) — an optional host-side capability, not part of the agent-loop spine, and invisible to models (no tools, no prompt text, no session events). It stores its records through the [storage domain form](storage.md) in the official-compatible `workspace` version 2 domain, while Harniverse-only Session deletion recovery uses a separate `workspace_deletion` version 1 domain. It validates session membership against [`SessionHeader.cwd`](persistence.md#sessionheader--metadata-beside-the-log), so `storageDomain` and `sessionPersistence` are mandatory startup dependencies: an unavailable persistence peer leaves the plugin pending rather than being mistaken for an empty history. Design record: [domain KV storage Agent Note](../../.agents/notes/proposed/architecture/2026-07-24-domain-kv-storage-and-workspace.md); bootstrap and GUI ordering: [Workspace UI product-flow Agent Note](../../.agents/notes/implemented/feature/2026-07-25-workspace-ui-product-flow.md).

Source: [`packages/workspace/workspace/src/types.ts`](../../packages/workspace/workspace/src/types.ts)

## Identity

```ts type-equiv
/**
 * Identifies one workspace record. A generated uuid, never the path: path
 * normalization rewrites paths, and a reference anchor must stay stable.
 */
type WorkspaceId = Branded<'WorkspaceId'>
```

`WorkspaceId` is a [branded id](core.md#branded-ids). Path identity is separate: `realpathNormalize` (`fs.realpath`; trailing slashes, `..`, and symlinks resolved) is the one uniqueness canon — workspace paths are stored canonicalized, uniqueness is string equality of canonical paths (a symlink to an owned directory collides), and attach-time session cwd checks go through the same canon.

## The workspace entity

Consumers see only the `Workspace` interface; the implementation stays package-private.

```ts type-equiv
/**
 * One workspace: a stable id over an existing directory, a display title, and
 * an ordered candidate account of sessions. Membership requires both an id in
 * that account and a session header whose canonical cwd equals the workspace
 * path. Consumers only see this interface; the implementation stays private.
 */
interface Workspace {
  /** Stable record id (generated uuid). */
  readonly id: WorkspaceId

  /**
   * Canonical directory path: the `fs.realpath` of the path given at create
   * time (trailing slashes, `..`, and symlinks all resolved). Never rewritten
   * afterwards, even when the directory disappears (see {@link status}).
   */
  readonly path: string

  /** Display title. Defaults to the final path segment, or a filesystem root's own spelling; duplicates are allowed. */
  readonly title: string

  /** ISO-8601 creation instant, stamped at create and never rewritten. */
  readonly createdAt: string

  /** ISO-8601 instant of the last durable mutation (create counts as one). */
  readonly updatedAt: string

  /**
   * Header-validated sessions in manually owned order: a new session is
   * prepended at attach, explicit reordering goes through
   * `insertSessionBefore`, and activity never reorders. The durable candidate
   * account is filtered synchronously: missing headers, invalid cwd values,
   * and canonical cwd mismatches are never returned. A subsequent workspace
   * mutation prunes those filtered candidates durably.
   */
  readonly sessionIds: readonly SessionId[]

  /**
   * Replace the display title durably.
   * @param title - New title; any string, duplicates across workspaces allowed.
   * @returns resolution after durability.
   */
  setTitle(title: string): Promise<void>

  /**
   * Prepend a session to this workspace's candidate account. An already
   * accounted id resolves without writing, aside from the durable
   * filtered-candidate prune every accepted mutation performs. A new id's
   * live or persisted
   * header cwd must resolve to an existing directory equal to {@link path};
   * unknown ids, missing or invalid cwd values, and mismatches reject without
   * writing.
   * @param sessionId - The session to record.
   * @returns resolution after durability.
   */
  attachSession(sessionId: SessionId): Promise<void>

  /**
   * Move an accounted session within the manual order, DOM-insertBefore-like:
   * with an anchor the session lands before it, without one it appends to the
   * end. Only the moved id changes position. A session or anchor absent from
   * the account rejects without writing; a move to the current position
   * resolves without writing, aside from the durable filtered-candidate
   * prune every accepted mutation performs; decided on the domain write
   * chain.
   * @param sessionId - The accounted session to move.
   * @param beforeSessionId - Accounted anchor to insert before; omitted appends.
   * @returns resolution after durability.
   */
  insertSessionBefore(sessionId: SessionId, beforeSessionId?: SessionId): Promise<void>

  /**
   * Remove a session from this workspace's account. Idempotent: an id not on
   * the account resolves without writing, aside from the durable
   * filtered-candidate prune every accepted mutation performs; decided on
   * the domain write chain like attach. Never touches the session's own stored log.
   * @param sessionId - The session to remove.
   * @returns resolution after durability.
   */
  detachSession(sessionId: SessionId): Promise<void>

  /**
   * Live directory check, uncached: whether {@link path} currently exists and
   * is a directory. A missing directory never mutates the record — the
   * directory may only be temporarily moved.
   * @returns `'ok'` when the directory exists, `'missing-dir'` otherwise.
   */
  status(): Promise<'ok' | 'missing-dir'>
}
```

Ownership truth is the record's ordered `sessionIds`, never derived from session cwd — but membership requires both: an id on the account and a header whose canonical cwd equals the workspace path, so one session structurally belongs to at most one workspace. Failed writes reject (`insertSessionBefore` account errors as `WorkspaceMoveInvalidError`, storage failures as plain errors); every accepted mutation stamps `updatedAt` and durably prunes candidates that no longer pass the membership check.

## The registry: `ctx.workspaceRegistry`

`WorkspaceRegistry` ([signatures](#ctxworkspaceregistry--workspaceregistry)) owns registration and resolution. `create(path, title?)` canonicalizes the path, rejects a nonexistent path (the original `ENOENT`) or a non-directory, returns the existing entity unchanged when the canonical path is already owned, and otherwise creates a record titled `title ?? defaultWorkspaceTitle(path)` (the final path segment, or a filesystem root's own spelling) prepended to the durable registry order — a new record cannot duplicate an existing display title (`WorkspaceNameConflictError`). `get(id)` and the ordered `list()` are synchronous cache reads; `resolveByPath(path)` applies the same realpath canon without creating. `delete(id)` removes only the registration, order entry, and session account — the directory, user files, live sessions, and persisted logs are never touched, so those sessions become Ungrouped ([decision](../../.agents/notes/implemented/feature/2026-07-27-workspace-registration-deletion.md)); unknown ids return `false`. Create and delete persist a pending-mutation marker before their two writes (record + order) can diverge; startup resolves exactly the marked mutation — by deleting the marked table row, which completes an interrupted delete and rolls back an interrupted create (the registration is re-creatable, so rollback is the safe direction) — and an unmarked order/table mismatch fails loud as corruption.

Sessions get their cwd at create time from whoever creates them, not from this registry — the API gateway resolves a new session's cwd from the chosen workspace's `path` (falling back to an explicit or default cwd), creates the session so the cwd lands in its immutable [`SessionHeader`](persistence.md#sessionheader--metadata-beside-the-log), then calls `attachSession`, which re-validates that stored header cwd against the workspace path. On the first successful start, the registry bootstraps history from persisted headers alone (`id`, `cwd`, `createdAt` — never event bodies), grouping sessions with a valid canonical cwd into per-directory workspaces, newest first; the initialized marker is written last so an interrupted bootstrap resumes safely. The bootstrap is one-time: cwd-less legacy sessions stay Ungrouped, and sessions created afterwards join a workspace only through `attachSession`.

## Consumers

[dsh-host-apiproxy](../../packages/host/apiproxy) is the product consumer: it serves workspace CRUD to GUI clients over `ctx.workspaceRegistry` and performs the create-session-then-attach flow above. [dsh-agent-instructions](../../packages/context/agent-instructions) is **not** a consumer despite the name: it discovers AGENTS.md-style instruction files under an agent's own cwd and never touches `ctx.workspaceRegistry` — the shared word refers to the user's working directory, not to this registry's entities.

[dsh-workspace-file-write](../../packages/host/workspace-file-write) is a second consumer: its `ctx.workspaceFileWrite` Remote resolves a registered workspace by id for the workbench editor's open, stat, and save, and emits `workspace-file/saved` at each committed save. Its wire types and path rules are owned by its [README](../../packages/host/workspace-file-write/README.md).

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxdirectorypicker--directorypicker-abstract-seam"></a>

### `ctx.directoryPicker` — `DirectoryPicker` (abstract seam)

Abstract directory-picking service. Subclass, implement `capability()`, and load the subclass as a plugin — it registers as `ctx.directoryPicker` (one implementation per context; loading a second throws, cordis' standard duplicate-service behavior). The capability object must be stable for the service lifetime: consumers may capture it across calls.

```ts cordis-catalog
/**
 * The backend's interaction capability.
 * @returns the discriminated capability consumers switch on.
 */
abstract capability(): DirectoryPickerCapability
```

Source: [`packages/host/directory-picker/src/index.ts:146`](../../packages/host/directory-picker/src/index.ts)

<a id="ctxglobalrules--globalrules"></a>

### `ctx.globalRules` — `GlobalRules`

Read/write face over the harness-home `AGENTS.md`.

```ts cordis-catalog
/**
 * Observe the current file state.
 * @returns the file's content, existence, freshness token, and limits.
 * @throws when the filesystem read fails for a reason other than absence.
 */
read(): Promise<GlobalRulesFileView>

/**
 * Persist new content, creating the file (and the harness home) when absent.
 * @param content - full replacement content, UTF-8.
 * @param expectedVersion - token the caller last observed; a mismatch refuses
 * the write so concurrent external edits are not silently clobbered. Omit it
 * to write unconditionally.
 * @returns the write outcome with the new (or conflicting) freshness token.
 * @throws when the filesystem write fails.
 */
write(content: string, expectedVersion?: string): Promise<GlobalRulesWriteResult>
```

Source: [`packages/context/global-rules/src/types.ts:32`](../../packages/context/global-rules/src/types.ts)

<a id="ctxworkspacefilewrite--workspacefilewriteservice"></a>

### `ctx.workspaceFileWrite` — `WorkspaceFileWriteService`

The workspace file-editing Remote. Methods are addressed by Workspace id (never a Session): the workbench is a Workspace-scoped surface shared by every session of that Workspace and usable with none of them running.

```ts cordis-catalog
/**
 * Read one complete editable file (`harniverse.operate`).
 * @param workspaceId - registered Workspace owning the file.
 * @param path - workspace-relative file path.
 * @param signal - request cancellation.
 * @returns LF-normalized content with its version and decode decision.
 */
@Remote({ exportName: 'open', requiredCapability: 'harniverse.operate' }) async open(workspaceId: WorkspaceId, path: string, signal: AbortSignal): Promise<WorkspaceFileOpenResult>

/**
 * Probe one editable path's authoritative version (`harniverse.operate`).
 * The editor calls this after a watch frame; the watch frame's own version
 * string is a different format and must never be compared with this one.
 * @param workspaceId - registered Workspace owning the file.
 * @param path - workspace-relative file path.
 * @param signal - request cancellation.
 * @returns the file's `FsVersion`, or `absent` when the path is gone.
 */
@Remote({ exportName: 'stat', requiredCapability: 'harniverse.operate' }) async stat(workspaceId: WorkspaceId, path: string, signal: AbortSignal): Promise<WorkspaceFileStatResult>

/**
 * Save one edited file under a version CAS on the editor's observed
 * version (`harniverse.operate`). The original encoding, byte order mark,
 * and line-ending style are re-derived from the file on disk inside the
 * CAS window, never trusted from the wire; a file that changed after the
 * editor's open refuses with `stale-version` and the current version.
 * @param workspaceId - registered Workspace owning the file.
 * @param path - workspace-relative file path.
 * @param request - LF content, the base version, and the idempotency id.
 * @param signal - request cancellation; a committed write survives it.
 * @returns the version the write produced.
 */
@Remote({ exportName: 'save', requiredCapability: 'harniverse.operate' }) async save( workspaceId: WorkspaceId, path: string, request: WorkspaceFileSaveRequest, signal: AbortSignal, ): Promise<WorkspaceFileSaveResult>

/**
 * Create one empty text file exclusively (`harniverse.operate`): absent
 * intermediate directories are created one validated segment at a time, and
 * the final entry publishes through `ctx.fs.writeText` under
 * `createIfAbsent`, so the create inherits the local backend's per-target
 * lock, private staging, atomic no-replace publication, and sandbox fence.
 * An existing entry of any kind refuses with `exists`; nothing is truncated
 * or overwritten, and the published file is re-verified through a no-follow
 * descriptor before the ack.
 * @param workspaceId - registered Workspace owning the path.
 * @param path - workspace-relative file path.
 * @param signal - request cancellation.
 * @returns an ack that a new empty regular file exists at the path.
 */
@Remote({ exportName: 'createFile', requiredCapability: 'harniverse.operate' }) async createFile(workspaceId: WorkspaceId, path: string, signal: AbortSignal): Promise<WorkspaceFileCreateResult>

/**
 * Create one directory exclusively (`harniverse.operate`), with absent
 * intermediate directories created one validated segment at a time. The
 * semantics are strict, not mkdir -p idempotent: an existing entry of any
 * kind at the final segment refuses with `exists`, and the created
 * directory is re-verified before the ack.
 * @param workspaceId - registered Workspace owning the path.
 * @param path - workspace-relative directory path.
 * @param signal - request cancellation.
 * @returns an ack that a new directory exists at the path.
 */
@Remote({ exportName: 'createDirectory', requiredCapability: 'harniverse.operate' }) async createDirectory(workspaceId: WorkspaceId, path: string, signal: AbortSignal): Promise<WorkspaceFileCreateResult>

/**
 * Rename or move one regular file or one directory (`harniverse.operate`).
 * The source resolves through the editing Remote's canonical rules; the
 * destination resolves through the exclusive-create rules (absent
 * intermediate directories are created one validated segment at a time,
 * and an existing entry of any kind refuses with `exists`). The move is one
 * byte-level rename, so the entry's bytes, mode, and inode carry over — a
 * binary file moves like a text file — and a directory cannot move into
 * its own subtree. A rename records no Agent observation and injects no
 * notice.
 * @param workspaceId - registered Workspace owning both paths.
 * @param path - workspace-relative source path.
 * @param newPath - workspace-relative destination path.
 * @param signal - request cancellation; checked before the move.
 * @returns an ack that the entry exists at the destination and no longer at the source.
 */
@Remote({ exportName: 'rename', requiredCapability: 'harniverse.operate' }) async rename(workspaceId: WorkspaceId, path: string, newPath: string, signal: AbortSignal): Promise<WorkspaceFileRenameResult>
```

Source: [`packages/host/workspace-file-write/src/index.ts:134`](../../packages/host/workspace-file-write/src/index.ts)

<a id="ctxworkspaceregistry--workspaceregistry"></a>

### `ctx.workspaceRegistry` — `WorkspaceRegistry`

Durable workspace registry. Startup waits for `sessionPersistence`, builds one canonical-cwd header index, and completes the one-time history bootstrap before the service becomes active. The persistence dependency is mandatory so an unavailable peer can never be mistaken for an empty history and commit the initialized marker.

```ts cordis-catalog
/**
 * Create or reuse a workspace for an existing directory. The fully qualified
 * path is canonicalized through `fs.realpath`; a relative, nonexistent, or
 * non-directory path rejects. Repeated calls for the same canonical path
 * return the existing entity without changing its title.
 * A newly created workspace is prepended to the durable registry order.
 * Different canonical paths may share a display title.
 * @param path - Existing directory to own, in a fully qualified path spelling.
 * @param title - Display title used only when a new record is created.
 * @returns the existing or newly durable workspace.
 */
async create(path: string, title?: string): Promise<Workspace>

/**
 * Look up a workspace by id.
 * @param id - Workspace id.
 * @returns the workspace, or `undefined` when unknown.
 */
get(id: WorkspaceId): Workspace | undefined

/**
 * Synchronous workspace projection in durable registry order. Every
 * entity's `sessionIds` getter is already filtered by the startup/live
 * canonical-cwd header index; this method performs no persistence reads.
 * @returns a fresh ordered array of workspace entities.
 */
list(): Workspace[]

/**
 * Delete one workspace registration while retaining its directory and every
 * session log. The durable order is updated before the table deletion; a
 * failed table write restores the prior order and keeps the entity
 * published. Unknown ids are an idempotent no-op for domain callers.
 * @param id - Workspace registration to remove.
 * @returns `true` when a record was deleted, `false` when it was unknown.
 */
delete(id: WorkspaceId): Promise<boolean>

/**
 * Move one workspace within the durable display order, DOM-insertBefore-like.
 * With an anchor it lands before that workspace; without one it appends.
 * @param id - Workspace to move.
 * @param beforeId - Workspace anchor; omitted appends.
 * @returns the complete committed workspace order.
 */
insertBefore(id: WorkspaceId, beforeId?: WorkspaceId): Promise<readonly WorkspaceId[]>

/**
 * Durably mark one Session deletion before its authoritative log commit.
 * @param sessionId - Session whose cross-store deletion is starting.
 * @returns resolution after the recovery marker is durable.
 */
beginSessionDeletion(sessionId: SessionId): Promise<void>

/**
 * Clear one Session deletion marker after every workspace/archive reference is gone.
 * @param sessionId - Session whose derived cleanup committed.
 * @returns resolution after the marker is durably cleared.
 */
completeSessionDeletion(sessionId: SessionId): Promise<void>

/**
 * Archive one session durably. The session must exist (live or in session
 * persistence); its workspace accounting — or lack of one — is irrelevant.
 * Without `stopActivity` the session must also be inactive: the
 * `workspace/session-activity` waterfall is asked once, and any reported
 * activity rejects with {@link WorkspaceActiveSessionError} before anything
 * is written. With `stopActivity` the archive is written without an
 * activity check, and the `workspace/session-stop` providers are then asked
 * to stop the session's work: the durable archive set is what the
 * `agent/pre-step` gate reads, so every wake a stop induces — a cancelled
 * child's settlement, a queued follow-up — is already blocked. Archiving
 * drops the session's pin in the same durable write (pinning and archival
 * are mutually exclusive). An already archived id resolves without writing,
 * asking, or stopping.
 * @param sessionId - The session to archive.
 * @param options - Whether running work is stopped instead of refusing.
 * @returns resolution after durability and, with `stopActivity`, after every stop request was issued.
 */
archiveSession(sessionId: SessionId, options: ArchiveSessionOptions = {}): Promise<void>

/**
 * Archive every unarchived session the Workspace accounts, in one durable
 * write that also drops those sessions' pins. Archived members, the
 * Workspace itself, and every accounting slot stay as they are, so each
 * session can be unarchived individually back to its position. The
 * `workspace/session-activity` waterfall is asked once per candidate; when
 * any candidate is active the call rejects with
 * {@link WorkspaceActiveSessionsError} and writes nothing. A later
 * Workspace deletion leaves the archive set unchanged.
 * @param workspaceId - The Workspace whose sessions are archived.
 * @returns the newly archived session ids in Workspace order (empty when none
 *   remained), or `undefined` when no Workspace has that id.
 */
archiveAllSessions(workspaceId: WorkspaceId): Promise<readonly SessionId[] | undefined>

/**
 * Remove one Session from the registry-global archive set. The operation is
 * idempotent so a stale browser can safely repair its archive projection.
 * @param sessionId - The Session to make visible again.
 * @returns resolution after durability.
 */
unarchiveSession(sessionId: SessionId): Promise<void>

/**
 * Pin one session durably, prepending it to the registry-global pin set.
 * The session must exist (live or in session persistence) and must not be
 * archived. An already pinned id resolves without writing or reordering.
 * @param sessionId - The session to pin.
 * @returns resolution after durability.
 */
pinSession(sessionId: SessionId): Promise<void>

/**
 * Remove one Session from the registry-global pin set. The operation is
 * idempotent so a stale browser can safely repair its pin projection.
 * @param sessionId - The Session to unpin.
 * @returns resolution after durability.
 */
unpinSession(sessionId: SessionId): Promise<void>

/**
 * Remove one deleted session from every workspace account and the archive set.
 * The operation is idempotent; the caller commits authoritative Session
 * deletion first so a failed metadata write can converge on retry.
 * @param sessionId - deleted session identity.
 */
removeSessionReferences(sessionId: SessionId): Promise<void>

/**
 * Resolve by canonical directory path without creating or mutating a
 * workspace. A missing path rejects during `realpath`; an existing unowned
 * directory returns `undefined`.
 * @param path - Existing directory path in a fully qualified spelling.
 * @returns the workspace owning the canonical path, when one exists.
 */
async resolveByPath(path: string): Promise<Workspace | undefined>
```

Types: [SessionId](core.md)

Source: [`packages/workspace/workspace/src/index.ts:229`](../../packages/workspace/workspace/src/index.ts)

<a id="ctxworktrees--worktreeservice"></a>

### `ctx.worktrees` — `WorktreeService`

Creates retained Git worktrees under the mounted filesystem and sandbox providers.

```ts cordis-catalog
/**
 * Create a fresh branch and checkout at a pinned local revision, then enter it.
 * Existing branches or checkout paths fail. Uncommitted files stay in the source checkout.
 * Checkout disables configured clean, smudge, and process filters without changing Git config.
 * Repository-local replacement refs still apply; baseCommit reports the resolved object name.
 * The new checkout becomes current only after Git setup succeeds. Failures may retain newly
 * allocated Git/filesystem artifacts; no branch or checkout is removed automatically.
 * @param agent - caller whose current directory selects the source repository and file policy.
 * @param request - optional new name and local revision; defaults are generated name and HEAD.
 * @param signal - cancellation of lookup, creation, and working-directory publication.
 * @returns canonical checkout path, branch name, pinned commit, and source repository root.
 */
async create(agent: Agent, request: CreateWorktreeRequest = {}, signal?: AbortSignal): Promise<CreatedWorktree>
```

Types: [Agent](core.md)

Source: [`packages/workspace/worktree/src/index.ts:61`](../../packages/workspace/worktree/src/index.ts)

<a id="workspace-events"></a>

### `workspace/*` events

<a id="workspacesession-activity--waterfall"></a>

#### `workspace/session-activity` — waterfall

Ask the composed providers what still runs for a session before it is archived. A listener prepends its own SessionActivity entries to the result of `next()`; the registry's innermost callback returns an empty list, so a composition without providers archives freely. Any non-empty result refuses the archive without a write.

```ts cordis-catalog
/**
 * Ask the composed providers what still runs for a session before it is
 * archived. A listener prepends its own {@link SessionActivity} entries to
 * the result of `next()`; the registry's innermost callback returns an
 * empty list, so a composition without providers archives freely. Any
 * non-empty result refuses the archive without a write.
 * @param request - the session about to be archived.
 * @param next - delegate to the remaining providers.
 * @mode waterfall
 */
'workspace/session-activity'( request: SessionActivityRequest, next: () => Promise<readonly SessionActivity[]>, ): Promise<readonly SessionActivity[]>
```

Source: [`packages/workspace/workspace/src/index.ts:154`](../../packages/workspace/workspace/src/index.ts)

<a id="workspacesession-stop--parallel"></a>

#### `workspace/session-stop` — parallel

Stop a session's running work because the caller archived it with `stopActivity`; the archive set is durable when this dispatches. Each provider stops its own families — cancelling a turn, its subagent descendants, or owned jobs — through the same cancel paths the user's own stop actions use, so the session log ends every open turn regularly and a later unarchive can continue the conversation. Active schedules are kept, not stopped: the scheduler skips delivery to archived sessions and keeps the plan. Listeners issue their stop requests without waiting for running work to settle; a listener may await its own durability barrier. A rejection is logged by the registry and does not undo the archive.

```ts cordis-catalog
/**
 * Stop a session's running work because the caller archived it with
 * `stopActivity`; the archive set is durable when this dispatches. Each
 * provider stops its own families — cancelling a turn, its subagent
 * descendants, or owned jobs — through the same cancel paths the user's
 * own stop actions use, so the session log ends every open turn regularly
 * and a later unarchive can continue the conversation. Active schedules
 * are kept, not stopped: the scheduler skips delivery to archived
 * sessions and keeps the plan. Listeners issue their stop requests
 * without waiting for running work to settle; a listener may await its
 * own durability barrier. A rejection is logged by the registry and does
 * not undo the archive.
 * @param request - the session being archived.
 * @mode parallel
 */
'workspace/session-stop'(request: SessionActivityRequest): Promise<void> | void
```

Source: [`packages/workspace/workspace/src/index.ts:173`](../../packages/workspace/workspace/src/index.ts)

<a id="workspace-file-events"></a>

### `workspace-file/*` events

<a id="workspace-filesaved--emit"></a>

#### `workspace-file/saved` — emit

One user file edit committed through the workbench editor. Emitted at the write's commit point only; listeners are synchronous recorders whose failures the emitter logs rather than propagates.

```ts cordis-catalog
/**
 * One user file edit committed through the workbench editor. Emitted at
 * the write's commit point only; listeners are synchronous recorders
 * whose failures the emitter logs rather than propagates.
 * @param event - the committed write's workspace/path/version facts.
 * @mode emit
 */
'workspace-file/saved'(event: WorkspaceFileSavedEvent): void
```

Source: [`packages/host/workspace-file-write/src/index.ts:101`](../../packages/host/workspace-file-write/src/index.ts)
<!-- END GENERATED cordis-surface -->
