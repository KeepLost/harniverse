/** WorkspaceRuntime projects the Workspace object manager for UI consumers. */
import type { Context } from '@deepseek-ai/cordis'
import type {
  DirectoryListing, IApiClient, RpcError, WorkspaceFileEntry, WorkspaceGitCommit,
  WorkspaceGitCommitFile, WorkspaceGitStatusEntry,
  SessionId, WorkspaceId, WorkspaceView,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionsPort, SessionsPortList } from '../contract/sessions-port.ts'
import type { IWorkspaces, StartSessionOutcome, WorkspaceListState, WorkspaceSearchFilters } from '../contract/workspaces.ts'
import { WorkspaceFileWatchError, type WorkspaceFileWatchFrame } from './change-feed.ts'
import { WorkspaceManager } from './manager.ts'

/**
 * A plain archive refused because the Host reported running work: the
 * carried activities are the host's answer (family keys plus per-item
 * identity), and the caller may stop them by retrying with
 * `stopActivity`.
 */
export class SessionArchiveActiveError extends Error {
  /**
   * @param sessionId - the refused session.
   * @param activities - what the host reported as running.
   */
  constructor(
    readonly sessionId: SessionId,
    readonly activities: readonly { kind: string; items?: { id: string; label?: string }[] }[],
  ) {
    super(`session "${sessionId}" is active and cannot be archived`)
    this.name = 'SessionArchiveActiveError'
  }
}

/**
 * A Workspace-wide archive refused because the Host reported running work in
 * at least one of its sessions: nothing was archived, and `sessions` names
 * every active member with the host-reported activities.
 */
export class WorkspaceSessionsActiveError extends Error {
  /**
   * @param sessions - the active members and what the host reported as running.
   */
  constructor(
    readonly sessions: readonly {
      sessionId: SessionId
      activity: readonly { kind: string; items?: { id: string; label?: string }[] }[]
    }[],
  ) {
    super(`${String(sessions.length)} of the Workspace's sessions are active and cannot be archived`)
    this.name = 'WorkspaceSessionsActiveError'
  }
}

/** Structured create failure for UI flows that distinguish Host business errors. */
export class WorkspaceCreateError extends Error {
  constructor(readonly rpcError: RpcError) {
    super(`workspace create failed: ${rpcError.code}: ${rpcError.message}`)
    this.name = 'WorkspaceCreateError'
  }
}

/** Structured browse failure so the directory browser can branch on Host business codes. */
export class DirectoryBrowseError extends Error {
  constructor(readonly rpcError: RpcError) {
    super(`directory browse failed: ${rpcError.code}: ${rpcError.message}`)
    this.name = 'DirectoryBrowseError'
  }
}

/** Browser-native timeout DOMException name for the bounded unary call window. */
const CARRIER_TIMEOUT = 'TimeoutError'

/**
 * Run one workspace filesystem call, translating the carrier's raw timeout
 * exception into an actionable message. The browser aborts a unary call whose
 * host never answered at its fixed bound; surfacing the DOMException verbatim
 * ("signal timed out") hides both the cause and the recovery path.
 */
async function fsCall<T>(label: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error: unknown) {
    if (error instanceof Error && error.name === CARRIER_TIMEOUT) {
      throw new Error(`${label} timed out: the host filesystem did not answer within the request window`)
    }
    throw error
  }
}

/** Real Workspace object layer and Host actions. */
export class WorkspaceRuntime implements IWorkspaces {
  /** UI-facing immutable projection; the manager remains wire truth. */
  readonly list: SnapshotStore<WorkspaceListState>
  /** Workspace baseline and frame owner. */
  private manager: WorkspaceManager
  private unsubscribeManager: () => void
  private stopInitialSelection: (() => void) | undefined
  /** In-flight blank-session creates keyed by workspace and requested profile. */
  private readonly connecting = new Map<string, Promise<SessionId>>()
  /** Guards the runtime-owned one-shot initial-selection subscription. */
  private initialSelectionStarted = false
  private startupHistorySettled = false
  private startupCoreReported = false

  /**
   * @param ctx - client root context.
   * @param api - shared wire client.
   * @param sessions - cross-domain sessions face used for recency and blank-session reuse.
   */
  constructor(private readonly ctx: Context, private api: IApiClient, private readonly sessions: SessionsPort) {
    this.manager = new WorkspaceManager(api)
    this.list = createSnapshotStore<WorkspaceListState>({
      items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'pending', error: null,
      baselinesReady: false, recentWorkspaceId: undefined,
    })
    this.unsubscribeManager = this.manager.subscribe(() => { this.project() })
    const unsubscribeSessions = this.sessions.list.subscribe(() => { this.project() })
    ctx.effect(() => () => {
      unsubscribeSessions()
      this.unsubscribeManager()
      this.manager.dispose()
      this.stopInitialSelection?.()
    }, 'workspaces: machine lifetime')
    ctx.effect(
      () => ctx.root.on('runtime/session-history-settled', () => {
        this.startupHistorySettled = true
        this.reportStartupCoreIfSettled()
      }),
      'workspaces: startup history settlement',
    )
    ctx.reflect.provide('workspaces', this, undefined)
  }

  /** Install a fresh machine baseline without replacing the observable service.
   * @param api - authority captured for the new machine generation.
   */
  resetTarget(api: IApiClient): void {
    this.stopInitialSelection?.()
    this.unsubscribeManager()
    this.manager.dispose()
    this.api = api
    this.manager = new WorkspaceManager(api)
    this.connecting.clear()
    this.initialSelectionStarted = false
    this.startupHistorySettled = false
    this.startupCoreReported = false
    this.unsubscribeManager = this.manager.subscribe(() => { this.project() })
    this.project()
    this.startInitialSelection()
  }

  /**
   * Resolve the session a New Session flow lands in once this Workspace is
   * chosen: reuse the workspace's existing blank session when one is in the
   * list mirror, else create a fresh one on the host (`session.create` births
   * the full Session+Agent — the client holds no intermediate state). The
   * caller owns navigation: take the returned id to `sessions.open`.
   * Resolution guarantee (both arms): the returned id is already in the list
   * store and `sessions.binding(id)` resolves synchronously — draft hand-off
   * may write the new scope's machine before opening.
   * @param workspaceId - chosen Workspace (must be in the workspace list).
   * @param agentProfile - explicit immutable Agent Profile for a new Session.
   * @param modelProfile - Model Profile for a newly created Session. Reuse
   * ignores it: a reusable blank Session keeps its own Profile and the caller
   * that cares switches it live, because a Model Profile is mutable per
   * Session while an Agent Profile is not.
   * @param choices - the person's picks for the choices the Profile's rows ask
   *   before a session starts. A request carrying any never reuses: a blank
   *   Session may stand on picks this request does not name, and the records
   *   that say which are the declaring rows' own.
   * @returns the reused or newly created session id.
   */
  async connectWorkspace(
    workspaceId: WorkspaceId, agentProfile?: string, modelProfile?: string, shell?: string, choices?: Readonly<Record<string, string>>,
  ): Promise<SessionId> {
    const manager = this.manager
    const workspace = this.list.getSnapshot().items.find(item => item.workspaceId === workspaceId)
    if (workspace === undefined) throw new Error(`workspaces.connectWorkspace: unknown workspace ${workspaceId}`)
    // Coalesce concurrent connects: a create's summary lands without cwd
    // until the host frame arrives, so a second call inside that window
    // would miss the reuse scan and mint another hidden blank session.
    const named = Object.entries(choices ?? {}).sort(([a], [b]) => a.localeCompare(b))
    const picks = named.length === 0 ? '' : JSON.stringify(named)
    const connectKey = `${workspaceId}\0${agentProfile ?? ''}\0${modelProfile ?? ''}\0${shell ?? ''}\0${picks}`
    const inflight = this.connecting.get(connectKey)
    if (inflight !== undefined) return inflight
    // Reuse requires workspace membership (id in sessionIds AND same
    // canonical cwd — the host's own membership rule), never cwd alone:
    // a cwd match can belong to no account (sessions the CLI/TUI birthed at
    // the host cwd, or a deleted/recreated registration) and reusing it
    // would open a session no grouping surface shows under this workspace.
    // An archived blank is never reused either: reuse would open a session
    // no grouping surface can show, so New Session mints a fresh one instead.
    const archived = this.list.getSnapshot().archivedSessionIds
    const sessions = this.sessions.list.getSnapshot()
    const reusable = picks === '' ? sessions.ids : []
    for (const id of reusable) {
      const summary = sessions.byId[id]
      if (summary !== undefined && summary.blank && summary.cwd === workspace.path
        && workspace.sessionIds.includes(summary.id)
        && (agentProfile === undefined || summary.agentProfile === agentProfile)
        && !archived.includes(summary.id)) return summary.id
    }
    const attempt = this.sessions.create({
      workspaceId,
      ...agentProfile === undefined ? {} : { agentProfile },
      ...modelProfile === undefined ? {} : { modelProfile },
      ...shell === undefined ? {} : { shell },
      ...choices === undefined ? {} : { choices },
    }).then((id) => {
      if (manager !== this.manager) throw new Error('runtime: machine target changed')
      return id
    }).finally(() => { if (manager === this.manager) this.connecting.delete(connectKey) })
    this.connecting.set(connectKey, attempt)
    return attempt
  }

  /**
   * Follow the first complete Workspace/Session baseline and select a default
   * session exactly once. A restored current session wins; otherwise the most
   * recent Workspace is connected (reusing or creating its blank session).
   * Later explicit clears stay cleared instead of retriggering this startup
   * policy. A failed connect may retry on the next baseline projection.
   * @returns disposer for the baseline subscription; late work cannot navigate after disposal.
   */
  startInitialSelection(): () => void {
    if (this.initialSelectionStarted) {
      throw new Error('workspaces.startInitialSelection: already started')
    }
    this.initialSelectionStarted = true
    let state: 'waiting' | 'connecting' | 'done' = 'waiting'
    let disposed = false
    const reconcile = (): void => {
      if (disposed || state !== 'waiting') return
      const workspace = this.list.getSnapshot()
      if (!workspace.baselinesReady) return
      const current = this.sessions.list.getSnapshot().current
      const target = workspace.recentWorkspaceId
      if (current !== undefined || target === undefined) {
        state = 'done'
        return
      }
      state = 'connecting'
      void this.connectWorkspace(target).then(
        (sessionId) => {
          if (disposed) return
          if (this.sessions.list.getSnapshot().current === undefined) {
            this.sessions.open(sessionId)
          }
          state = 'done'
        },
        (reason: unknown) => {
          if (disposed) return
          state = 'waiting'
          this.reportStartupCore()
          console.warn('initial workspace selection failed:', reason)
        },
      )
    }
    const unsubscribe = this.list.subscribe(reconcile)
    reconcile()
    this.stopInitialSelection = () => {
      disposed = true
      unsubscribe()
    }
    return this.stopInitialSelection
  }

  /**
   * The shared New Session action behind the shell entry points (sidebar
   * button, workspace browser): resolve the target Workspace — explicit wins,
   * then the current Session's Workspace, then the recent-Workspace
   * projection — connect its blank session and navigate there; with no
   * Workspace at all, clear the selection into the New Session view state.
   * Connect failures are non-fatal (console diagnostics; the current view
   * stays usable).
   * @param workspaceId - explicit target Workspace for scoped actions.
   * @param agentProfile - explicit immutable Agent Profile for the new Session.
   * @param choices - the person's picks for the choices the Profile's rows ask before a session starts.
   * @returns how the attempt settled, or `undefined` at once when no Workspace
   *   is a target and the view cleared into its session-less state.
   */
  startSession(
    workspaceId?: WorkspaceId, agentProfile?: string, modelProfile?: string, shell?: string, choices?: Readonly<Record<string, string>>,
  ): Promise<StartSessionOutcome | undefined> {
    const manager = this.manager
    const workspace = this.list.getSnapshot()
    const current = this.sessions.list.getSnapshot().current
    const currentWorkspaceId = current === undefined
      ? undefined
      : workspace.items.find(item => item.sessionIds.includes(current))?.workspaceId
    const target = workspaceId ?? currentWorkspaceId ?? workspace.recentWorkspaceId
    if (target === undefined) {
      this.sessions.clear()
      return Promise.resolve(undefined)
    }
    const connected = choices === undefined
      ? (agentProfile === undefined && modelProfile === undefined && shell === undefined
        ? this.connectWorkspace(target)
        : this.connectWorkspace(target, agentProfile, modelProfile, shell))
      : this.connectWorkspace(target, agentProfile, modelProfile, shell, choices)
    return connected.then(
      (sessionId) => {
        if (manager === this.manager) this.sessions.open(sessionId)
        return { opened: sessionId }
      },
      (reason: unknown) => {
        console.warn('new session failed:', reason)
        return { refused: reason }
      },
    )
  }

  /**
   * Register an existing path as a Workspace.
   * @param input - the Host create payload.
   * @returns the created or idempotently resolved Workspace.
   */
  async create(input: { path: string }): Promise<WorkspaceView> {
    const result = await this.manager.create(input)
    if (!result.ok) throw new WorkspaceCreateError(result.error)
    return result.value.workspace
  }

  /**
   * Open the Host's native directory picker (the `native` capability).
   * @returns the selected path, or null when the user cancelled.
   */
  async pickDirectory(): Promise<string | null> {
    const response = await this.api.host.pickDirectory({})
    if (!response.result.ok) {
      throw new Error(`directory picker failed: ${response.result.error.message}`)
    }
    return response.result.value.path
  }

  /**
   * List one directory level through the Host's `browse` capability.
   * @param path - absolute directory to list; absent lists the Host home directory.
   * @param signal - aborts the wire request (and the Host's scan) when the caller supersedes it.
   * @returns the level's listing with breadcrumb ancestry.
   */
  async listDirectory(path?: string, signal?: AbortSignal): Promise<DirectoryListing> {
    const response = await this.api.host.listDirectory(path === undefined ? {} : { path }, signal)
    if (!response.result.ok) throw new DirectoryBrowseError(response.result.error)
    return response.result.value
  }

  /**
   * Create one child directory through the Host's `browse` capability.
   * @param path - absolute existing parent directory.
   * @param name - single non-blank path segment.
   * @returns the created directory's absolute path.
   */
  async createDirectory(path: string, name: string): Promise<string> {
    const response = await this.api.host.createDirectory({ path, name })
    if (!response.result.ok) throw new DirectoryBrowseError(response.result.error)
    return response.result.value.path
  }

  /**
   * Open a filesystem path with the Host operating system's default application.
   * @param path - absolute or host-resolvable path.
   */
  async openPath(path: string): Promise<void> {
    const response = await this.api.host.openPath({ path })
    if (!response.result.ok) {
      throw new Error(`path open failed: ${response.result.error.message}`)
    }
  }


  async listFiles(workspaceId: WorkspaceId, path?: string, signal?: AbortSignal): Promise<{
    path: string
    entries: WorkspaceFileEntry[]
    truncated: boolean
  }> {
    const response = await fsCall('workspace file listing', () => this.api.workspaceFiles.list({ workspaceId, ...(path === undefined ? {} : { path }) }, signal))
    if (!response.result.ok) throw new Error(`workspace file listing failed: ${response.result.error.message}`)
    return response.result.value
  }

  /**
   * Watch one workspace directory and stream its invalidations (`ready`
   * first, then coalesced `change` frames), aborting the Host watcher with
   * `signal`. A typed refusal ends the stream as `WorkspaceFileWatchError`;
   * any other failure rethrows the transport error so the feed's reconnect
   * path owns it.
   * @param workspaceId - Workspace whose directory is watched.
   * @param path - workspace-relative directory; `undefined` watches the root.
   * @param signal - aborts the subscription and its Host watcher.
   */
  async *watchFiles(workspaceId: WorkspaceId, path: string | undefined, signal: AbortSignal): AsyncIterable<WorkspaceFileWatchFrame> {
    const stream = this.api.workspaceFiles.watchFiles(
      { workspaceId, ...(path === undefined || path === '' ? {} : { path }) }, signal,
    )
    for await (const frame of stream) {
      const payload = frame.payload
      if ('type' in payload) throw watchRefusalOf(payload.error)
      yield payload
    }
  }

  async searchFiles(workspaceId: WorkspaceId, query: string, filters?: WorkspaceSearchFilters, signal?: AbortSignal): Promise<{
    entries: WorkspaceFileEntry[]
    truncated: boolean
  }> {
    // Empty lists are omitted rather than sent: the Host reads an absent
    // exclude list as "apply the defaults", which an empty array also means,
    // and an empty include list must not look like a deliberate filter.
    const include = filters?.include?.filter(pattern => pattern.trim() !== '') ?? []
    const exclude = filters?.exclude?.filter(pattern => pattern.trim() !== '') ?? []
    const response = await fsCall('workspace file search', () => this.api.workspaceFiles.search({
      workspaceId,
      query,
      ...(include.length === 0 ? {} : { include }),
      ...(exclude.length === 0 ? {} : { exclude }),
    }, signal))
    if (!response.result.ok) throw new Error(`workspace file search failed: ${response.result.error.message}`)
    return response.result.value
  }

  async readFile(workspaceId: WorkspaceId, path: string, opts?: { encoding?: string }, signal?: AbortSignal): Promise<{
    path: string
    content: string
    bytes: number
    truncated: boolean
    encoding: string
    encodingSource: 'explicit' | 'sticky' | 'bom' | 'utf8' | 'host' | 'locale' | 'fallback'
    bom: boolean
    eol: 'LF' | 'CRLF'
  }> {
    const response = await fsCall('workspace file read', () => this.api.workspaceFiles.read({
      workspaceId,
      path,
      ...opts?.encoding === undefined ? {} : { encoding: opts.encoding },
    }, signal))
    if (!response.result.ok) throw new Error(`workspace file read failed: ${response.result.error.message}`)
    return response.result.value
  }

  /**
   * Stat one workspace file through the inspection API: canonical absolute
   * path, freshness token, size.
   * @param workspaceId - registered Workspace whose root contains the file.
   * @param path - workspace-relative file path.
   * @param signal - propagates caller cancellation.
   * @returns the file's canonical absolute path, freshness token, and size.
   */
  async statFile(workspaceId: WorkspaceId, path: string, signal?: AbortSignal): Promise<{
    absolutePath: string
    version: string
    bytes: number
  }> {
    const response = await fsCall('workspace file stat', () => this.api.workspaceFiles.stat({ workspaceId, path }, signal))
    if (!response.result.ok) throw new Error(`workspace file stat failed: ${response.result.error.message}`)
    return response.result.value
  }

  /**
   * Read one byte window of a workspace file as base64; the original-file
   * menu surface streams through this.
   * @param workspaceId - registered Workspace whose root contains the file.
   * @param path - workspace-relative file path.
   * @param opts - byte window; omit for the complete file under the size cap.
   * @param signal - propagates caller cancellation.
   * @returns the window's path, offset, base64 data, size, and eof marker.
   */
  async readFileBytes(workspaceId: WorkspaceId, path: string, opts?: { offset?: number; length?: number }, signal?: AbortSignal): Promise<{
    path: string
    offset: number
    dataBase64: string
    bytes: number
    eof: boolean
  }> {
    const response = await fsCall('workspace file byte read', () => this.api.workspaceFiles.readBytes({
      workspaceId,
      path,
      ...opts?.offset === undefined ? {} : { offset: opts.offset },
      ...opts?.length === undefined ? {} : { length: opts.length },
    }, signal))
    if (!response.result.ok) throw new Error(`workspace file byte read failed: ${response.result.error.message}`)
    return response.result.value
  }

  async readBinaryFile(workspaceId: WorkspaceId, path: string, signal?: AbortSignal): Promise<{
    path: string
    dataBase64: string
    mediaType: string
    bytes: number
  }> {
    const response = await fsCall('workspace binary file read', () => this.api.workspaceFiles.readBinary({ workspaceId, path }, signal))
    if (!response.result.ok) throw new Error(`workspace binary file read failed: ${response.result.error.message}`)
    return response.result.value
  }

  async gitStatus(workspaceId: WorkspaceId, signal?: AbortSignal): Promise<{
    branch: string | null
    upstream: string | null
    ahead: number | null
    behind: number | null
    entries: WorkspaceGitStatusEntry[]
    truncated: boolean
  }> {
    const response = await this.api.workspaceGit.status({ workspaceId }, signal)
    if (!response.result.ok) throw new Error(`workspace Git status failed: ${response.result.error.message}`)
    return response.result.value
  }

  async gitCommits(workspaceId: WorkspaceId, limit?: number, signal?: AbortSignal): Promise<{
    commits: WorkspaceGitCommit[]
    truncated: boolean
  }> {
    const response = await this.api.workspaceGit.commits({ workspaceId, ...(limit === undefined ? {} : { limit }) }, signal)
    if (!response.result.ok) throw new Error(`workspace Git history failed: ${response.result.error.message}`)
    return response.result.value
  }

  async gitDiff(workspaceId: WorkspaceId, path?: string, staged = false, signal?: AbortSignal): Promise<{
    diff: string
    truncated: boolean
  }> {
    const response = await this.api.workspaceGit.diff({ workspaceId, staged, ...(path === undefined ? {} : { path }) }, signal)
    if (!response.result.ok) throw new Error(`workspace Git diff failed: ${response.result.error.message}`)
    return response.result.value
  }

  async gitCommitFiles(workspaceId: WorkspaceId, hash: string, signal?: AbortSignal): Promise<{
    files: WorkspaceGitCommitFile[]
    truncated: boolean
  }> {
    const response = await this.api.workspaceGit.commitFiles({ workspaceId, hash }, signal)
    if (!response.result.ok) throw new Error(`workspace Git commit file listing failed: ${response.result.error.message}`)
    return response.result.value
  }

  async gitCommitDiff(workspaceId: WorkspaceId, hash: string, path: string, signal?: AbortSignal): Promise<{
    diff: string
    truncated: boolean
  }> {
    const response = await this.api.workspaceGit.commitDiff({ workspaceId, hash, path }, signal)
    if (!response.result.ok) throw new Error(`workspace Git commit diff failed: ${response.result.error.message}`)
    return response.result.value
  }

  /**
   * Rename a Workspace.
   * @param workspaceId - target workspace.
   * @param title - new display title (trimmed non-empty by the Host).
   * @returns the renamed Workspace view.
   */
  async rename(workspaceId: WorkspaceId, title: string): Promise<WorkspaceView> {
    const result = await this.manager.rename(workspaceId, title)
    if (!result.ok) throw new Error(`workspace rename failed: ${result.error.code}: ${result.error.message}`)
    return result.value.workspace
  }

  /**
   * Delete one Workspace registration. Sessions, session logs, and the
   * directory remain Host-owned outside this operation.
   * @param workspaceId - target workspace.
   */
  async delete(workspaceId: WorkspaceId): Promise<void> {
    const result = await this.manager.delete(workspaceId)
    if (!result.ok) throw new Error(`workspace delete failed: ${result.error.code}: ${result.error.message}`)
  }

  /**
   * Move a Workspace within the durable registry display order.
   * @param workspaceId - Workspace to move.
   * @param beforeWorkspaceId - Anchor workspace; omitted appends.
   */
  async insertBefore(workspaceId: WorkspaceId, beforeWorkspaceId?: WorkspaceId): Promise<void> {
    const result = await this.manager.insertBefore(workspaceId, beforeWorkspaceId)
    if (!result.ok) throw new Error(`workspace reorder failed: ${result.error.code}: ${result.error.message}`)
  }

  /**
   * Archive a session into the registry-global set. Clearing an archived
   * current selection is the projection sweep's job (one rule for the local
   * echo and a remote tab's frame alike).
   * @param sessionId - session to archive.
   */
  async archiveSession(sessionId: SessionId, options: { stopActivity?: boolean } = {}): Promise<void> {
    const result = await this.manager.archiveSession(sessionId, options)
    if (!result.ok) {
      if (result.error.code === 'agent-busy' && result.error.details.reason === 'SESSION_ACTIVE') {
        throw new SessionArchiveActiveError(sessionId, result.error.details.activities ?? [])
      }
      throw new Error(`session archive failed: ${result.error.code}: ${result.error.message}`)
    }
  }

  /**
   * Archive every unarchived session of one Workspace. Clearing an archived
   * current selection is the projection sweep's job, as for one session.
   * @param workspaceId - Workspace whose sessions are archived.
   * @returns the sessions this call archived, in Workspace order.
   */
  async archiveAllSessions(workspaceId: WorkspaceId): Promise<readonly SessionId[]> {
    const result = await this.manager.archiveAllSessions(workspaceId)
    if (!result.ok) {
      if (result.error.code === 'workspace/sessions-active') {
        throw new WorkspaceSessionsActiveError(result.error.details.sessions)
      }
      throw new Error(`workspace sessions archive failed: ${result.error.code}: ${result.error.message}`)
    }
    return result.value.newlyArchivedSessionIds
  }

  /** Remove one Session from the archive set without resuming it. */
  async unarchiveSession(sessionId: SessionId): Promise<void> {
    const result = await this.manager.unarchiveSession(sessionId)
    if (!result.ok) throw new Error(`session unarchive failed: ${result.error.code}: ${result.error.message}`)
  }

  /**
   * Prepend one session to the registry-global pin set.
   * @param sessionId - session to pin.
   */
  async pinSession(sessionId: SessionId): Promise<void> {
    const result = await this.manager.pinSession(sessionId)
    if (!result.ok) throw new Error(`session pin failed: ${result.error.code}: ${result.error.message}`)
  }

  /** Remove one session from the registry-global pin set. */
  async unpinSession(sessionId: SessionId): Promise<void> {
    const result = await this.manager.unpinSession(sessionId)
    if (!result.ok) throw new Error(`session unpin failed: ${result.error.code}: ${result.error.message}`)
  }

  /**
   * Move a session within its Workspace's manual order (DOM-insertBefore-like).
   * @param workspaceId - owning workspace.
   * @param sessionId - accounted session to move.
   * @param beforeSessionId - accounted anchor to insert before; omitted appends.
   * @returns the updated Workspace view.
   */
  async insertSessionBefore(
    workspaceId: WorkspaceId,
    sessionId: SessionId,
    beforeSessionId?: SessionId,
  ): Promise<WorkspaceView> {
    const result = await this.manager.insertSessionBefore(workspaceId, sessionId, beforeSessionId)
    if (!result.ok) throw new Error(`workspace move failed: ${result.error.code}: ${result.error.message}`)
    return result.value.workspace
  }

  /**
   * Refresh the workspace baseline, reusing an in-flight pull.
   * @returns completion of the current or newly started workspace baseline pull.
   */
  refresh(): Promise<void> {
    return this.manager.refresh()
  }

  /**
   * Route a Host stream envelope into the Workspace object layer.
   * @param envelope - validated Host stream envelope.
   */
  handleHostEnvelope(envelope: Parameters<WorkspaceManager['handleHostEnvelope']>[0]): void {
    this.manager.handleHostEnvelope(envelope)
  }

  /** Rebuild the Workspace baseline after connection. */
  handleConnected(): void {
    this.manager.handleConnected()
  }

  private project(): void {
    const workspace = this.manager.getSnapshot()
    const sessions = this.sessions.list.getSnapshot()
    const baselinesReady = workspace.phase === 'ready' && sessions.phase === 'ready'
    // An archived current selection clears into the New Session view state —
    // a hidden row must not stay open behind the list. Sweeping here covers
    // every install path with one rule: the local unary echo, another tab's
    // changed frame, and a reconnect baseline restoring a persisted
    // selection that was archived while this client was away.
    if (sessions.current !== undefined && workspace.archivedSessionIds.includes(sessions.current)) {
      this.sessions.clear()
    }
    const recentWorkspaceId = baselinesReady ? recentWorkspace(workspace.items, sessions.byId) : undefined
    this.list.set({
      items: workspace.items,
      archivedSessionIds: workspace.archivedSessionIds,
      pinnedSessionIds: workspace.pinnedSessionIds,
      state: workspace.state,
      phase: workspace.phase,
      error: workspace.error,
      baselinesReady,
      recentWorkspaceId,
    })
    this.reportStartupCoreIfSettled()
  }

  private reportStartupCoreIfSettled(): void {
    const workspace = this.list.getSnapshot()
    const sessions = this.sessions.list.getSnapshot()
    if (!workspace.baselinesReady) return
    if (sessions.current !== undefined && !this.startupHistorySettled) return
    if (sessions.current === undefined && workspace.recentWorkspaceId !== undefined) return
    this.reportStartupCore()
  }

  private reportStartupCore(): void {
    if (this.startupCoreReported) return
    this.startupCoreReported = true
    this.ctx.root.emit('runtime/startup-core-settled')
  }
}

/** Stable tie-breaking follows Host Workspace order. */
function recentWorkspace(
  workspaces: readonly WorkspaceView[],
  sessions: SessionsPortList['byId'],
): WorkspaceId | undefined {
  let selected: WorkspaceId | undefined
  let selectedTime = Number.NEGATIVE_INFINITY
  for (const workspace of workspaces) {
    let latest = Number.NEGATIVE_INFINITY
    for (const sessionId of workspace.sessionIds) {
      const session = sessions[sessionId]
      if (session !== undefined) latest = Math.max(latest, session.updatedAt)
    }
    if (latest === Number.NEGATIVE_INFINITY) latest = Date.parse(workspace.createdAt)
    if (selected === undefined || latest > selectedTime) {
      selected = workspace.workspaceId
      selectedTime = latest
    }
  }
  return selected
}

/**
 * Map one Host watch-stream refusal to the client's typed failure; a watch
 * cap exhaustion and an unsupported provider both refuse the watch itself,
 * and any other error keeps its transport form for the feed's reconnect path.
 * @param error - the `stream/error` closer's RpcError.
 * @returns the typed watch refusal, or the raw error rethrown.
 */
function watchRefusalOf(error: RpcError): Error {
  if (error.code === 'workspace-watch-unsupported' || error.code === 'workspace-watch-limit-reached') {
    return new WorkspaceFileWatchError('watch-unsupported')
  }
  if (error.code === 'workspace-not-found') return new WorkspaceFileWatchError('not-found')
  if (error.code === 'workspace-path-invalid') return new WorkspaceFileWatchError('outside-workspace')
  return new Error(`workspace file watch failed: ${error.message}`)
}
