/**
 * The outward workspaces-service face — what `ctx.workspaces` exposes to
 * feature packages and the renderer host, and therefore exactly what the
 * test runtime's workspaces double must implement. Wire-pump entry points
 * (handleHostEnvelope/handleConnected/refresh/startInitialSelection) stay on
 * the concrete class. Widening this interface is the explicit act of
 * widening what features may do to the workspaces domain.
 */
import type {
  DirectoryListing, RpcError, SessionId, WorkspaceFileEntry, WorkspaceGitCommit,
  WorkspaceGitCommitFile, WorkspaceGitStatusEntry, WorkspaceId, WorkspaceView,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

/**
 * Optional glob scoping for one Workspace file search.
 *
 * Both lists are bounded by the Host wire schema; an omitted list means no
 * caller-supplied filter for that direction.
 */
export interface WorkspaceSearchFilters {
  /** Only files matching one of these patterns are returned. */
  include?: string[]
  /** Files and directory subtrees matching one of these patterns are skipped. */
  exclude?: string[]
}

/** How one New Session attempt settled. */
export type StartSessionOutcome =
  | { readonly opened: SessionId }
  /** The Host refused the create; the value is what the runtime rejected with. */
  | { readonly refused: unknown }

/** The workspaces-service face injected as `ctx.workspaces`. */
export interface IWorkspaces {
  /** The useWorkspaces standard feed (read face — writes stay inside the domain). */
  readonly list: ObservableSnapshot<WorkspaceListState>
  /**
   * Connect a Workspace to its reusable or freshly created blank session.
   * @param workspaceId - target workspace.
   * @param agentProfile - the immutable Agent Profile a new Session is composed from.
   * @param modelProfile - the Model Profile a new Session starts on.
   * @param shell - the shell registry entry a new Session runs from birth.
   * @param choices - the person's picks for the choices the Profile's rows ask
   *   before a session starts, by choice id. A request carrying any always
   *   creates a distinct Session: a blank one may stand on other picks.
   * @returns the connected session id.
   */
  connectWorkspace(
    workspaceId: WorkspaceId, agentProfile?: string, modelProfile?: string, shell?: string, choices?: Readonly<Record<string, string>>,
  ): Promise<SessionId>
  /**
   * The New Session flow: connect the explicit, current-Session, or recent
   * Workspace and open the resulting session.
   * @param workspaceId - explicit target; omitted inherits the current
   * Session's Workspace before falling back to the recency projection.
   * @param choices - the person's picks for the choices the Profile's rows ask
   *   before a session starts, by choice id.
   * @param agentProfile - the Agent Profile the new session runs on; absent uses the deployment default.
   * @param modelProfile - the model selection the new session starts with.
   * @param shell - the shell backend the new session uses; absent uses the platform default.
   * @returns how the attempt settled, or `undefined` at once when no Workspace
   *   is a target and the view cleared into its session-less state.
   */
  startSession(
    workspaceId?: WorkspaceId, agentProfile?: string, modelProfile?: string, shell?: string, choices?: Readonly<Record<string, string>>,
  ): Promise<StartSessionOutcome | undefined>
  /**
   * Register an existing path as a Workspace.
   * @param input - the Host create payload.
   * @returns the created or idempotently resolved Workspace.
   */
  create(input: { path: string }): Promise<WorkspaceView>
  /**
   * Open the Host's native directory picker.
   * @returns the selected path, or null when the user cancelled.
   */
  pickDirectory(): Promise<string | null>
  /**
   * List one directory level through the Host's `browse` capability.
   * @param path - absolute directory to list; absent lists the Host home directory.
   * @param signal - aborts the wire request (and the Host's scan) when the caller supersedes it.
   * @returns the level's listing with breadcrumb ancestry.
   */
  listDirectory(path?: string, signal?: AbortSignal): Promise<DirectoryListing>
  /**
   * Create one child directory through the Host's `browse` capability.
   * @param path - absolute existing parent directory.
   * @param name - single non-blank path segment.
   * @returns the created directory's absolute path.
   */
  createDirectory(path: string, name: string): Promise<string>
  /**
   * Open a filesystem path with the Host operating system's default application.
   * @param path - absolute or host-resolvable path.
   */
  openPath(path: string): Promise<void>
  /**
   * List one lazy-loaded directory level: an absolute path is taken as
   * written, anything else is relative to the Workspace root.
   * @param workspaceId - the Workspace whose id keys the request.
   * @param path - directory to list; absent lists the Workspace root.
   * @param signal - aborts the wire request when the caller supersedes it.
   * @returns the listed path, its entries, and whether the listing was truncated.
   */
  listFiles(workspaceId: WorkspaceId, path?: string, signal?: AbortSignal): Promise<{
    path: string
    entries: WorkspaceFileEntry[]
    truncated: boolean
  }>
  /**
   * Search regular-file names recursively inside a registered Workspace.
   *
   * `filters.include` and `filters.exclude` are glob lists whose scope follows
   * each pattern's shape: no `/` filters basenames at any depth (`*.py`), a `/`
   * filters the whole relative path, and a trailing `/` covers a directory
   * subtree (`dist/`). An absent or empty exclude list applies the Host's
   * default dependency and build-output skips.
   * @param workspaceId - the Workspace searched.
   * @param query - literal file-name terms.
   * @param filters - optional include and exclude glob lists.
   * @param signal - aborts the wire request when the caller supersedes it.
   * @returns the matching entries and whether the result was truncated.
   */
  searchFiles(workspaceId: WorkspaceId, query: string, filters?: WorkspaceSearchFilters, signal?: AbortSignal): Promise<{
    entries: WorkspaceFileEntry[]
    truncated: boolean
  }>
  /**
   * Read one text file, decoded as UTF-8 or the host-locale legacy prior;
   * `encoding` re-opens it with an explicit iconv-lite encoding name (the
   * "reopen with encoding" action).
   * @param workspaceId - the Workspace whose id keys the request.
   * @param path - absolute file path, or one relative to the Workspace root.
   * @param opts - `encoding` re-opens the file with that explicit encoding.
   * @param signal - aborts the wire request when the caller supersedes it.
   * @returns the decoded content with the encoding facts used to read it.
   */
  readFile(workspaceId: WorkspaceId, path: string, opts?: { encoding?: string }, signal?: AbortSignal): Promise<{
    path: string
    content: string
    bytes: number
    truncated: boolean
    encoding: string
    encodingSource: 'explicit' | 'sticky' | 'bom' | 'utf8' | 'host' | 'locale' | 'fallback'
    bom: boolean
    eol: 'LF' | 'CRLF'
  }>
  /**
   * Follow filesystem changes under one Workspace directory (the Host watch
   * contract): one subscription per watched directory whose first frame is
   * `ready` and whose later `change` frames name changed absolute paths;
   * aborting `signal` tears the subscription down. Typed failures throw with
   * code `watch-unsupported`, `not-found`, or `outside-workspace`.
   *
   * Absent while the Host watch transport has not shipped: consumers treat
   * the gap as `watch-unsupported` and fall back to manual refresh.
   */
  watchFiles?: WorkspaceFileWatch
  /**
   * Read one complete, bounded image or PDF.
   * @param workspaceId - the Workspace whose id keys the request.
   * @param path - absolute file path, or one relative to the Workspace root.
   * @param signal - aborts the wire request when the caller supersedes it.
   * @returns the file's path, base64 bytes, media type, and size.
   */
  readBinaryFile(workspaceId: WorkspaceId, path: string, signal?: AbortSignal): Promise<{
    path: string
    dataBase64: string
    mediaType: string
    bytes: number
  }>
  /**
   * Stat one regular file: canonical absolute path (symlinks resolved),
   * opaque freshness token, and size. The original-file menu surface decides
   * availability without reading content.
   * @param workspaceId - the Workspace whose id keys the request.
   * @param path - absolute file path, or one relative to the Workspace root.
   * @param signal - propagates caller cancellation.
   * @returns identity, freshness token, and size; throws typed failures.
   */
  statFile(workspaceId: WorkspaceId, path: string, signal?: AbortSignal): Promise<{
    absolutePath: string
    version: string
    bytes: number
  }>
  /**
   * Read one raw byte window of any regular file as base64 (no media-type
   * verdict); an omitted window reads the complete file under the shared
   * binary cap. The original-file menu surface streams originals through this.
   * @param workspaceId - the Workspace whose id keys the request.
   * @param path - absolute file path, or one relative to the Workspace root.
   * @param opts - byte window; omit for the complete file under the cap.
   * @param signal - propagates caller cancellation.
   * @returns the window's path, offset, base64 data, size, and eof marker.
   */
  readFileBytes(workspaceId: WorkspaceId, path: string, opts?: { offset?: number; length?: number }, signal?: AbortSignal): Promise<{
    path: string
    offset: number
    dataBase64: string
    bytes: number
    eof: boolean
  }>
  /**
   * Read the current read-only Git status for a Workspace.
   * @param workspaceId - the Workspace inspected.
   * @param signal - aborts the wire request when the caller supersedes it.
   * @returns the branch with its upstream divergence and the changed entries.
   */
  gitStatus(workspaceId: WorkspaceId, signal?: AbortSignal): Promise<{
    branch: string | null
    upstream: string | null
    ahead: number | null
    behind: number | null
    entries: WorkspaceGitStatusEntry[]
    truncated: boolean
  }>
  /**
   * Read a bounded read-only Git history for a Workspace.
   * @param workspaceId - the Workspace inspected.
   * @param limit - maximum commits to return.
   * @param signal - aborts the wire request when the caller supersedes it.
   * @returns the newest commits and whether the history was truncated.
   */
  gitCommits(workspaceId: WorkspaceId, limit?: number, signal?: AbortSignal): Promise<{
    commits: WorkspaceGitCommit[]
    truncated: boolean
  }>
  /**
   * Read the current working-tree or staged diff for a Workspace path.
   * @param workspaceId - the Workspace inspected.
   * @param path - restricts the diff to one Workspace-relative path.
   * @param staged - reads the staged diff instead of the working-tree diff.
   * @param signal - aborts the wire request when the caller supersedes it.
   * @returns the unified diff and whether it was truncated.
   */
  gitDiff(workspaceId: WorkspaceId, path?: string, staged?: boolean, signal?: AbortSignal): Promise<{
    diff: string
    truncated: boolean
  }>
  /**
   * Read one commit's changed paths against its first parent.
   * @param workspaceId - the Workspace inspected.
   * @param hash - the commit to read.
   * @param signal - aborts the wire request when the caller supersedes it.
   * @returns the changed paths and whether the list was truncated.
   */
  gitCommitFiles(workspaceId: WorkspaceId, hash: string, signal?: AbortSignal): Promise<{
    files: WorkspaceGitCommitFile[]
    truncated: boolean
  }>
  /**
   * Read one commit's unified patch for a single Workspace-relative path.
   * @param workspaceId - the Workspace inspected.
   * @param hash - the commit to read.
   * @param path - the one Workspace-relative path whose patch is read.
   * @param signal - aborts the wire request when the caller supersedes it.
   * @returns the path's unified patch and whether it was truncated.
   */
  gitCommitDiff(workspaceId: WorkspaceId, hash: string, path: string, signal?: AbortSignal): Promise<{
    diff: string
    truncated: boolean
  }>
  /**
   * Rename a Workspace.
   * @param workspaceId - target workspace.
   * @param title - the new display title.
   * @returns the updated Workspace view.
   */
  rename(workspaceId: WorkspaceId, title: string): Promise<WorkspaceView>
  /**
   * Delete a Workspace (its sessions fall back to the unaccounted group).
   * @param workspaceId - target workspace.
   */
  delete(workspaceId: WorkspaceId): Promise<void>
  /**
   * Move a Workspace within the registry display order.
   * @param workspaceId - Workspace to move.
   * @param beforeWorkspaceId - Anchor workspace; omitted appends.
   */
  insertBefore(workspaceId: WorkspaceId, beforeWorkspaceId?: WorkspaceId): Promise<void>
  /**
   * Move an accounted session within/into a Workspace's ordered list.
   * @param workspaceId - target workspace.
   * @param sessionId - accounted session to move.
   * @param beforeSessionId - accounted anchor to insert before; omitted appends.
   * @returns the updated Workspace view.
   */
  insertSessionBefore(workspaceId: WorkspaceId, sessionId: SessionId, beforeSessionId?: SessionId): Promise<WorkspaceView>
  /**
   * Archive a session into the registry-global set (hidden from grouping
   * surfaces; session log and accounting slot remain). Archiving the current
   * session clears the selection into the New Session view state. Without
   * options a session with running work rejects with the workspace
   * service's `SessionArchiveActiveError` carrying the host-reported activities;
   * `stopActivity` archives first and stops the reported work afterwards.
   * Archiving drops the session's pin.
   * @param sessionId - session to archive.
   * @param options - whether running work is stopped instead of refusing.
   */
  archiveSession(sessionId: SessionId, options?: { stopActivity?: boolean }): Promise<void>
  /**
   * Archive every unarchived session of one Workspace into the set and drop
   * their pins; the Workspace and the accounting slots remain. Archiving the
   * current session clears the selection. While any member has running work
   * nothing is archived and the call rejects with the workspace service's
   * `WorkspaceSessionsActiveError` naming every active member.
   * @param workspaceId - Workspace whose sessions are archived.
   * @returns the sessions this call archived, in Workspace order.
   */
  archiveAllSessions(workspaceId: WorkspaceId): Promise<readonly SessionId[]>
  /**
   * Remove one Session from the archive set without resuming it.
   * @param sessionId - the Session removed from the archive set.
   */
  unarchiveSession(sessionId: SessionId): Promise<void>
  /**
   * Prepend one session to the registry-global pin set (most recently pinned first).
   * @param sessionId - the Session pinned.
   */
  pinSession(sessionId: SessionId): Promise<void>
  /**
   * Remove one session from the registry-global pin set.
   * @param sessionId - the Session unpinned.
   */
  unpinSession(sessionId: SessionId): Promise<void>
}

/** Monotone workspace-list arrival lifecycle. */
export type WorkspaceListPhase = 'pending' | 'ready'

/** Workspace list plus the two-baseline readiness and default-target projection. */
export interface WorkspaceListState {
  items: readonly WorkspaceView[]
  /**
   * Registry-global archive set in Host order: grouping surfaces hide these
   * sessions everywhere (workspace groups and the ungrouped bucket) while
   * their session logs and workspace accounting slots remain. A plain array
   * (store-engine vocabulary; immer drafts reject Sets) — membership lookups
   * build their own transient Set.
   */
  archivedSessionIds: readonly SessionId[]
  /**
   * Registry-global pin set in Host order (most recently pinned first):
   * grouping surfaces surface these sessions ahead of unpinned ones.
   */
  pinnedSessionIds: readonly SessionId[]
  state: 'idle' | 'loading' | 'error'
  phase: WorkspaceListPhase
  error: RpcError | null
  /** True only after both workspace.list and session.list have succeeded. */
  baselinesReady: boolean
  /** Most recently active Workspace, derived without changing `items` order. */
  recentWorkspaceId: WorkspaceId | undefined
}

/** One filesystem change under a watched directory, as the Host watch reports it. */
export type WorkspaceFileWatchChange =
  | { readonly absolutePath: string; readonly version: string }
  | { readonly absolutePath: string; readonly absent: true }

/** One frame of a `watchFiles` subscription: `ready` first, then `change` frames. */
export type WorkspaceFileWatchFrame =
  | { readonly kind: 'ready' }
  | { readonly kind: 'change'; readonly change: WorkspaceFileWatchChange }

/** Typed reasons a watch subscription can refuse or fail, distinct from transport loss. */
export type WorkspaceFileWatchFailureCode = 'watch-unsupported' | 'not-found' | 'outside-workspace'

/**
 * The `watchFiles` subscription factory the runtime workspaces service
 * exposes: one subscription per watched directory, aborted by `signal`.
 * @param workspaceId - Workspace whose files the subscription observes.
 * @param path - workspace-relative directory path; undefined watches the root.
 * @param signal - aborts the subscription and tears it down on the Host.
 * @returns the frame stream, `ready` first.
 */
export type WorkspaceFileWatch = (
  workspaceId: WorkspaceId,
  path: string | undefined,
  signal: AbortSignal,
) => AsyncIterable<WorkspaceFileWatchFrame>
