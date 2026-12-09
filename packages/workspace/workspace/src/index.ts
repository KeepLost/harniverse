/**
 * Workspace entity registry (`ctx.workspaceRegistry`): durable workspace records,
 * stable registry order, and header-validated session membership over the
 * domain data form.
 * @module @deepseek-ai/dsh-workspace
 */

import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import pLimit, { type LimitFunction } from 'p-limit'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { DomainGlobal, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { WorkspaceEntity } from './entity.ts'
import type { WorkspaceEntityHost } from './entity.ts'

export { WorkspaceMoveInvalidError } from './entity.ts'
import { defaultWorkspaceTitle, realpathNormalize } from './paths.ts'
import { workspaceDeletionDomainSpec, workspaceDomainSpec } from './spec.ts'
import type { WorkspaceDeletionDomainState, WorkspaceDomainState, WorkspaceRecord } from './spec.ts'
import type { Workspace, WorkspaceId as WorkspaceIdBrand, SessionActivity, SessionActivityRequest } from './types.ts'

export type { Workspace, SessionActivity, SessionActivityItem, SessionActivityKind, SessionActivityKindMap, SessionActivityRequest } from './types.ts'
export {
  workspaceDeletionDomainSpec,
  workspaceDeletionDomainState,
  workspaceDomainState,
  workspaceRecord,
  workspaceDomainSpec,
} from './spec.ts'
export type { WorkspaceDeletionDomainState, WorkspaceDomainState, WorkspaceRecord } from './spec.ts'
export { realpathNormalize } from './paths.ts'

/** Identifies one workspace record (see `src/types.ts` for the brand rationale). */
export type WorkspaceId = WorkspaceIdBrand

/**
 * Brand a string as a {@link WorkspaceId}.
 * @param id - Raw workspace id string.
 * @returns the same string, branded at compile time.
 */
export function WorkspaceId(id: string): WorkspaceId {
  return id as WorkspaceId
}

/**
 * An archiveSession request named a session neither live nor in session
 * persistence — a definite miss only; storage faults propagate as themselves.
 */
export class WorkspaceUnknownSessionError extends Error {
  /**
   * @param sessionId - The unknown session id.
   */
  constructor(readonly sessionId: SessionId) {
    super(`cannot archive session '${sessionId}': live sessions and session persistence hold no such session`)
    this.name = 'WorkspaceUnknownSessionError'
  }
}

/** A workspace reorder named a source or anchor absent from the durable registry order. */
export class WorkspaceOrderInvalidError extends Error {
  /**
   * @param workspaceId - Missing source or anchor id.
   */
  constructor(readonly workspaceId: WorkspaceId) {
    super(`cannot reorder unknown workspace '${workspaceId}'`)
    this.name = 'WorkspaceOrderInvalidError'
  }
}

/**
 * An archiveSession request without `stopActivity` named a session that at
 * least one `workspace/session-activity` listener reported active. Nothing
 * was written; the carried activities are what the caller may stop to
 * proceed.
 */
export class WorkspaceActiveSessionError extends Error {
  /**
   * @param sessionId - The refused session.
   * @param activities - What the composed providers reported as running.
   */
  constructor(
    readonly sessionId: SessionId,
    readonly activities: readonly SessionActivity[],
  ) {
    super(`session '${sessionId}' is active and cannot be archived without stopping its work`)
    this.name = 'WorkspaceActiveSessionError'
  }
}

/** One active member that refused {@link WorkspaceRegistry.archiveAllSessions}. */
export interface ActiveWorkspaceSession {
  readonly sessionId: SessionId
  /** Activity the `workspace/session-activity` providers reported, in listener order. */
  readonly activity: readonly SessionActivity[]
}

/**
 * An archiveAllSessions request found at least one member that a
 * `workspace/session-activity` listener reported active. Nothing was
 * written; `sessions` lists every active member with what must stop first.
 */
export class WorkspaceActiveSessionsError extends Error {
  /**
   * @param workspaceId - The Workspace whose Sessions were requested.
   * @param sessions - Every active member, in Workspace order.
   */
  constructor(
    readonly workspaceId: WorkspaceId,
    readonly sessions: readonly ActiveWorkspaceSession[],
  ) {
    super(`cannot archive the sessions of workspace '${workspaceId}': `
      + `${String(sessions.length)} session(s) are active (${sessions.map(entry => entry.sessionId).join(', ')})`)
    this.name = 'WorkspaceActiveSessionsError'
  }
}

/** A pinSession request named a session the registry already archived. */
export class WorkspaceArchivedSessionPinError extends Error {
  /**
   * @param sessionId - The archived session a pin named.
   */
  constructor(readonly sessionId: SessionId) {
    super(`cannot pin session '${sessionId}': it is archived`)
    this.name = 'WorkspaceArchivedSessionPinError'
  }
}

/** Caller choices for {@link WorkspaceRegistry.archiveSession}. */
export interface ArchiveSessionOptions {
  /** Stop the session's reported running work instead of refusing the archive. */
  stopActivity?: boolean
}


declare module '@deepseek-ai/cordis' {
  interface Context {
    workspaceRegistry: WorkspaceRegistry
  }

  interface Events {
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
    'workspace/session-activity'(
      request: SessionActivityRequest,
      next: () => Promise<readonly SessionActivity[]>,
    ): Promise<readonly SessionActivity[]>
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
  }
}

interface BootstrapGroup {
  readonly path: string
  readonly headers: SessionHeader[]
  readonly newestAt: number
}

/** Default maximum Session cwd resolutions in flight while indexing headers. */
const DEFAULT_INDEX_CONCURRENCY = 4

/** Workspace registry deployment policy. */
export interface Config {
  /**
   * Maximum Session cwd resolutions (`realpath` and `stat`) in flight while the
   * registry indexes Session headers. Defaults to 4.
   */
  readonly indexConcurrency?: number
}

/** How one Session cwd resolved for the header index. */
type SessionCwd =
  | { readonly status: 'directory'; readonly path: string }
  | { readonly status: 'invalid'; readonly reason: string }

/**
 * Canonicalize one Session cwd. Resolution never rejects: a cwd that fails
 * `realpath` or `stat`, or names something other than a directory, is invalid.
 */
async function resolveSessionCwd(cwd: string): Promise<SessionCwd> {
  try {
    const path = await realpathNormalize(cwd)
    if (!(await stat(path)).isDirectory()) {
      return { status: 'invalid', reason: `cwd '${cwd}' is not a directory` }
    }
    return { status: 'directory', path }
  } catch {
    return { status: 'invalid', reason: `cwd '${cwd}' does not resolve` }
  }
}

const sameIds = (left: readonly WorkspaceId[], right: readonly WorkspaceId[]): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index])

const compareHeaders = (left: SessionHeader, right: SessionHeader): number =>
  right.createdAt - left.createdAt || String(left.id).localeCompare(String(right.id))

/**
 * Durable workspace registry. Startup waits for `sessionPersistence`, builds
 * one canonical-cwd header index, and completes the one-time history
 * bootstrap before the service becomes active. The persistence dependency is
 * mandatory so an unavailable peer can never be mistaken for an empty
 * history and commit the initialized marker.
 */
export class WorkspaceRegistry extends Service {
  static inject = ['storageDomain', 'sessionPersistence']

  static Config: z<Config, Required<Config>> = z.object({
    indexConcurrency: z.natural().min(1).default(DEFAULT_INDEX_CONCURRENCY),
  })

  private table?: KvTable<WorkspaceId, WorkspaceRecord>
  private global?: DomainGlobal<WorkspaceDomainState>
  private deletionGlobal?: DomainGlobal<WorkspaceDeletionDomainState>
  private state?: WorkspaceDomainState
  /** Bounds Session cwd resolutions across concurrent header indexing. */
  private readonly indexLimit: LimitFunction
  private readonly entities = new Map<WorkspaceId, WorkspaceEntity>()
  private readonly headers = new Map<SessionId, SessionHeader>()
  private readonly sessionPaths = new Map<SessionId, string>()
  private readonly invalidSessionPaths = new Map<SessionId, string>()
  private operationTail: Promise<void> = Promise.resolve()

  private readonly host: WorkspaceEntityHost = {
    table: () => this.requireTable(),
    sessionPath: id => this.sessionPaths.get(id),
    readSessionHeader: id => this.readSessionHeader(id),
    rememberSessionPath: (id, path) => {
      this.sessionPaths.set(id, path)
      this.invalidSessionPaths.delete(id)
    },
  }

  /**
   * @param ctx - the owning plugin context.
   * @param config - header indexing deployment policy.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'workspaceRegistry')
    this.indexLimit = pLimit(WorkspaceRegistry.Config(config).indexConcurrency)
  }

  /** Open the domain, finish bootstrap when required, and rebuild the ordered cache. */
  protected async [Service.init](): Promise<void> {
    const domain = await this.ctx.storageDomain.open(workspaceDomainSpec)
    let deletionDomain
    try {
      deletionDomain = await this.ctx.storageDomain.open(workspaceDeletionDomainSpec)
    } catch (error) {
      await domain.close()
      throw error
    }
    this.ctx.effect(() => async () => {
      await deletionDomain.close()
      await domain.close()
    }, 'workspace.domainClose')
    this.table = domain.table('workspaces')
    this.global = domain.global
    this.deletionGlobal = deletionDomain.global
    this.state = domain.global.get()
    await this.migrateLegacyDeletionState()

    await this.recoverPendingMutation()
    this.validateStoredState(this.state)
    if (!this.state.initialized) {
      const headers = await this.ctx.sessionPersistence.list()
      await this.replaceHeaderIndex(headers)
      await this.bootstrap(headers)
    } else if (this.table.size > 0) {
      await this.replaceHeaderIndex(await this.ctx.sessionPersistence.list())
    }

    await this.indexLiveSessions()
    this.validateStoredState(this.requireState())
    this.rebuildEntities()
    this.reportFilteredCandidates()
  }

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
  // TODO: `title` lost its last production caller when the gateway's
  // create-by-name branch was deleted
  // (.agents/notes/implemented/simplification/2026-07-31-one-route-to-add-a-workspace.md);
  // drop the parameter with its @param clause and the `create(path, title?)`
  // lines in this package's README pair.
  async create(path: string, title?: string): Promise<Workspace> {
    const canonical = await realpathNormalize(path)
    if (!(await stat(canonical)).isDirectory()) {
      throw new Error(`cannot create a workspace at '${canonical}': path is not a directory`)
    }
    return await this.enqueueOperation(() => this.createCanonical(canonical, title))
  }

  /**
   * Look up a workspace by id.
   * @param id - Workspace id.
   * @returns the workspace, or `undefined` when unknown.
   */
  get(id: WorkspaceId): Workspace | undefined {
    return this.entities.get(id)
  }

  /**
   * Synchronous workspace projection in durable registry order. Every
   * entity's `sessionIds` getter is already filtered by the startup/live
   * canonical-cwd header index; this method performs no persistence reads.
   * @returns a fresh ordered array of workspace entities.
   */
  list(): Workspace[] {
    return this.requireState().workspaceIds.map((id) => {
      const entity = this.entities.get(id)
      if (entity === undefined) {
        throw new Error(`workspace registry order references missing workspace '${id}'`)
      }
      return entity
    })
  }

  /**
   * Delete one workspace registration while retaining its directory and every
   * session log. The durable order is updated before the table deletion; a
   * failed table write restores the prior order and keeps the entity
   * published. Unknown ids are an idempotent no-op for domain callers.
   * @param id - Workspace registration to remove.
   * @returns `true` when a record was deleted, `false` when it was unknown.
   */
  delete(id: WorkspaceId): Promise<boolean> {
    return this.enqueueOperation(() => this.deleteKnown(id))
  }

  /**
   * Move one workspace within the durable display order, DOM-insertBefore-like.
   * With an anchor it lands before that workspace; without one it appends.
   * @param id - Workspace to move.
   * @param beforeId - Workspace anchor; omitted appends.
   * @returns the complete committed workspace order.
   */
  insertBefore(id: WorkspaceId, beforeId?: WorkspaceId): Promise<readonly WorkspaceId[]> {
    return this.enqueueOperation(async () => {
      const state = this.requireState()
      if (!state.workspaceIds.includes(id)) throw new WorkspaceOrderInvalidError(id)
      if (beforeId !== undefined && !state.workspaceIds.includes(beforeId)) {
        throw new WorkspaceOrderInvalidError(beforeId)
      }
      if (beforeId === id) return state.workspaceIds
      const without = state.workspaceIds.filter(workspaceId => workspaceId !== id)
      const at = beforeId === undefined ? without.length : without.indexOf(beforeId)
      const workspaceIds = [...without.slice(0, at), id, ...without.slice(at)]
      if (sameIds(workspaceIds, state.workspaceIds)) return state.workspaceIds
      await this.setState({ ...state, workspaceIds })
      return workspaceIds
    })
  }

  /**
   * The registry-global archive set: sessions hidden from every grouping
   * surface. Archiving never touches workspace accounting — an archived
   * session keeps its `sessionIds` slot so unarchiving restores its position.
   * @returns the archived session ids in archive order.
   */
  get archivedSessionIds(): readonly SessionId[] {
    return this.requireState().archivedSessionIds
  }

  /** Session ids whose authoritative deletion has begun but whose derived cleanup may need retry. */
  get pendingSessionDeletionIds(): readonly SessionId[] {
    return this.requireDeletionState().pendingSessionDeletionIds
  }

  /**
   * Durably mark one Session deletion before its authoritative log commit.
   * @param sessionId - Session whose cross-store deletion is starting.
   * @returns resolution after the recovery marker is durable.
   */
  beginSessionDeletion(sessionId: SessionId): Promise<void> {
    return this.enqueueOperation(async () => {
      const state = this.requireDeletionState()
      if (state.pendingSessionDeletionIds.includes(sessionId)) return
      await this.setDeletionState({
        pendingSessionDeletionIds: [...state.pendingSessionDeletionIds, sessionId],
      })
    })
  }

  /**
   * Clear one Session deletion marker after every workspace/archive reference is gone.
   * @param sessionId - Session whose derived cleanup committed.
   * @returns resolution after the marker is durably cleared.
   */
  completeSessionDeletion(sessionId: SessionId): Promise<void> {
    return this.enqueueOperation(async () => {
      const state = this.requireDeletionState()
      if (!state.pendingSessionDeletionIds.includes(sessionId)) return
      await this.setDeletionState({
        pendingSessionDeletionIds: state.pendingSessionDeletionIds.filter(id => id !== sessionId),
      })
    })
  }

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
  archiveSession(sessionId: SessionId, options: ArchiveSessionOptions = {}): Promise<void> {
    return this.enqueueOperation(async () => {
      // The chain slot serializes against every other registry write, so this
      // check-then-write pair cannot interleave with another archive.
      if (this.requireState().archivedSessionIds.includes(sessionId)) return
      if (!(await this.sessionKnown(sessionId))) {
        throw new WorkspaceUnknownSessionError(sessionId)
      }
      if (options.stopActivity !== true) {
        const activity = await this.ctx.waterfall(
          'workspace/session-activity', { sessionId }, () => Promise.resolve<SessionActivity[]>([]),
        )
        if (activity.length > 0) throw new WorkspaceActiveSessionError(sessionId, activity)
      }
      const state = this.requireState()
      await this.setState({
        ...state,
        archivedSessionIds: [...state.archivedSessionIds, sessionId],
        pinnedSessionIds: state.pinnedSessionIds.filter(id => id !== sessionId),
      })
      if (options.stopActivity === true) await this.stopSessionActivity(sessionId)
    })
  }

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
  archiveAllSessions(workspaceId: WorkspaceId): Promise<readonly SessionId[] | undefined> {
    return this.enqueueOperation(async () => {
      const entity = this.entities.get(workspaceId)
      if (entity === undefined) return undefined
      const archived = new Set(this.requireState().archivedSessionIds)
      const candidates = entity.sessionIds.filter(id => !archived.has(id))
      if (candidates.length === 0) return []
      const active: ActiveWorkspaceSession[] = []
      for (const sessionId of candidates) {
        const activity = await this.ctx.waterfall(
          'workspace/session-activity', { sessionId }, () => Promise.resolve<SessionActivity[]>([]),
        )
        if (activity.length > 0) active.push({ sessionId, activity })
      }
      if (active.length > 0) throw new WorkspaceActiveSessionsError(workspaceId, active)
      const state = this.requireState()
      const added = new Set(candidates)
      await this.setState({
        ...state,
        archivedSessionIds: [...state.archivedSessionIds, ...candidates],
        pinnedSessionIds: state.pinnedSessionIds.filter(id => !added.has(id)),
      })
      return candidates
    })
  }

  /**
   * Remove one Session from the registry-global archive set. The operation is
   * idempotent so a stale browser can safely repair its archive projection.
   * @param sessionId - The Session to make visible again.
   * @returns resolution after durability.
   */
  unarchiveSession(sessionId: SessionId): Promise<void> {
    return this.enqueueOperation(async () => {
      const state = this.requireState()
      if (!state.archivedSessionIds.includes(sessionId)) return
      await this.setState({
        ...state,
        archivedSessionIds: state.archivedSessionIds.filter(id => id !== sessionId),
      })
    })
  }

  /**
   * The registry-global pin set: sessions surfaced ahead of every unpinned
   * session on grouping surfaces. Pinning never touches workspace accounting.
   * @returns Session ids in pin order (most recently pinned first).
   */
  get pinnedSessionIds(): readonly SessionId[] {
    return this.requireState().pinnedSessionIds
  }

  /**
   * Pin one session durably, prepending it to the registry-global pin set.
   * The session must exist (live or in session persistence) and must not be
   * archived. An already pinned id resolves without writing or reordering.
   * @param sessionId - The session to pin.
   * @returns resolution after durability.
   */
  pinSession(sessionId: SessionId): Promise<void> {
    return this.enqueueOperation(async () => {
      // The chain slot serializes against every other registry write, so this
      // check-then-write pair cannot interleave with another pin or archive.
      if (this.requireState().pinnedSessionIds.includes(sessionId)) return
      if (this.requireState().archivedSessionIds.includes(sessionId)) {
        throw new WorkspaceArchivedSessionPinError(sessionId)
      }
      if (!(await this.sessionKnown(sessionId))) {
        throw new WorkspaceUnknownSessionError(sessionId)
      }
      const state = this.requireState()
      await this.setState({ ...state, pinnedSessionIds: [sessionId, ...state.pinnedSessionIds] })
    })
  }

  /**
   * Remove one Session from the registry-global pin set. The operation is
   * idempotent so a stale browser can safely repair its pin projection.
   * @param sessionId - The Session to unpin.
   * @returns resolution after durability.
   */
  unpinSession(sessionId: SessionId): Promise<void> {
    return this.enqueueOperation(async () => {
      const state = this.requireState()
      if (!state.pinnedSessionIds.includes(sessionId)) return
      await this.setState({
        ...state,
        pinnedSessionIds: state.pinnedSessionIds.filter(id => id !== sessionId),
      })
    })
  }

  /**
   * Dispatch `workspace/session-stop` for an archived session. A rejection is
   * contained here: the archive is already durable, so a provider that fails
   * to stop its work is a logged warning, not a reason to undo the write.
   * @param sessionId - The session whose work is being stopped.
   * @returns resolution after every provider's stop request was issued.
   */
  private async stopSessionActivity(sessionId: SessionId): Promise<void> {
    try {
      await this.ctx.parallel('workspace/session-stop', { sessionId })
    } catch (error: unknown) {
      // ctx.parallel settles every listener and rejects with one AggregateError.
      /* v8 ignore next -- the plain arm guards a rethrowing dispatcher; the contract rejects with one AggregateError. */
      const failures = error instanceof AggregateError ? error.errors : [error]
      for (const failure of failures) {
        this.ctx.logger.warn(`workspace: stopping session '${sessionId}' for archive failed: ${String(failure)}`)
      }
    }
  }

  /**
   * Remove one deleted session from every workspace account and the archive set.
   * The operation is idempotent; the caller commits authoritative Session
   * deletion first so a failed metadata write can converge on retry.
   * @param sessionId - deleted session identity.
   */
  removeSessionReferences(sessionId: SessionId): Promise<void> {
    return this.enqueueOperation(async () => {
      this.headers.delete(sessionId)
      this.sessionPaths.delete(sessionId)
      this.invalidSessionPaths.delete(sessionId)
      for (const entity of this.entities.values()) await entity.detachSession(sessionId)
      const state = this.requireState()
      if (!state.archivedSessionIds.includes(sessionId) && !state.pinnedSessionIds.includes(sessionId)) return
      await this.setState({
        ...state,
        archivedSessionIds: state.archivedSessionIds.filter(id => id !== sessionId),
        pinnedSessionIds: state.pinnedSessionIds.filter(id => id !== sessionId),
      })
    })
  }

  /**
   * Whether a session is live, header-indexed, or present in a fresh
   * persistence listing. Only a definite miss returns false — a failing
   * `sessionPersistence.list()` propagates so storage faults never
   * masquerade as an unknown session.
   */
  private async sessionKnown(id: SessionId): Promise<boolean> {
    if (this.ctx.get('sessions')?.get(id) !== undefined) return true
    if (this.headers.has(id)) return true
    await this.indexHeaders(await this.ctx.sessionPersistence.list())
    return this.headers.has(id)
  }

  /**
   * Resolve by canonical directory path without creating or mutating a
   * workspace. A missing path rejects during `realpath`; an existing unowned
   * directory returns `undefined`.
   * @param path - Existing directory path in a fully qualified spelling.
   * @returns the workspace owning the canonical path, when one exists.
   */
  async resolveByPath(path: string): Promise<Workspace | undefined> {
    const canonical = await realpathNormalize(path)
    for (const entity of this.entities.values()) {
      if (entity.path === canonical) return entity
    }
    return undefined
  }

  private async createCanonical(canonical: string, title?: string): Promise<WorkspaceEntity> {
    for (const entity of this.entities.values()) {
      if (entity.path === canonical) return entity
    }

    const workspaceName = title ?? defaultWorkspaceTitle(canonical)
    const table = this.requireTable()
    const state = this.requireState()
    const id = WorkspaceId(randomUUID())
    const now = new Date().toISOString()
    const record: WorkspaceRecord = {
      path: canonical,
      title: workspaceName,
      sessionIds: [],
      createdAt: now,
      updatedAt: now,
    }
    const entity = new WorkspaceEntity(this.host, id, record)
    this.entities.set(id, entity)
    const pendingState: WorkspaceDomainState = {
      ...state,
      pendingMutation: { operation: 'create', workspaceId: id },
    }
    try {
      await this.setState(pendingState)
    } catch (error) {
      this.entities.delete(id)
      throw error
    }
    try {
      await table.put(id, record)
    } catch (error) {
      this.entities.delete(id)
      try {
        await this.setState(state)
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' record write and pending-marker rollback both failed`,
        )
      }
      throw error
    }

    try {
      const { pendingMutation: _pending, ...settledState } = state
      await this.setState({
        ...settledState,
        initialized: true,
        workspaceIds: [id, ...state.workspaceIds],
      })
    } catch (error) {
      this.entities.delete(id)
      try {
        await table.delete(id)
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' order write and record rollback both failed; the pending marker remains recoverable`,
        )
      }
      try {
        await this.setState(state)
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' order write and pending-marker rollback both failed`,
        )
      }
      throw error
    }
    return entity
  }

  private async deleteKnown(id: WorkspaceId): Promise<boolean> {
    const entity = this.entities.get(id)
    if (entity === undefined) return false
    const state = this.requireState()
    const { pendingMutation: _pending, ...settledState } = state
    const nextState = {
      ...settledState,
      initialized: true,
      workspaceIds: state.workspaceIds.filter(workspaceId => workspaceId !== id),
    }
    await this.setState({
      ...nextState,
      pendingMutation: { operation: 'delete', workspaceId: id },
    })
    this.entities.delete(id)
    try {
      await this.requireTable().delete(id)
    } catch (error) {
      this.entities.set(id, entity)
      try {
        await this.setState(state)
      } catch (rollbackError) {
        // The durable marker still says to finish deletion, so the cache must
        // agree with that recoverable direction rather than republish a row
        // absent from the persisted order.
        this.entities.delete(id)
        throw new AggregateError(
          [error, rollbackError],
          `workspace '${id}' record deletion and registry-order rollback both failed`,
        )
      }
      throw error
    }
    try {
      await this.setState(nextState)
    } catch (error) {
      // The deletion committed at the table write and was already published
      // to Host streams. Keep the durable marker for startup recovery rather
      // than reporting failure after the requested state became true.
      this.ctx.logger.warn(
        `workspace '${id}' was deleted but its pending marker could not be cleared: ${String(error)}`,
      )
    }
    return true
  }

  /**
   * Complete the one mutation explicitly named by durable state. Unexplained
   * order/table divergence still reaches {@link validateStoredState} and
   * fails loud; this path never guesses which operation created a row from its shape alone.
   */
  private async recoverPendingMutation(): Promise<void> {
    const state = this.requireState()
    const pending = state.pendingMutation
    if (pending === undefined) return
    if (state.workspaceIds.includes(pending.workspaceId)) {
      throw new Error(
        `workspace domain is inconsistent: pending ${pending.operation} workspace `
        + `'${pending.workspaceId}' is still present in registry order`,
      )
    }
    await this.requireTable().delete(pending.workspaceId)
    const { pendingMutation: _pending, ...settledState } = state
    await this.setState({
      ...settledState,
      initialized: state.initialized,
      workspaceIds: state.workspaceIds,
    })
  }

  private async bootstrap(headers: readonly SessionHeader[]): Promise<void> {
    const table = this.requireTable()
    const state = this.requireState()
    const groupsByPath = new Map<string, SessionHeader[]>()
    for (const header of headers) {
      const path = this.sessionPaths.get(header.id)
      if (path === undefined) continue
      const group = groupsByPath.get(path)
      if (group === undefined) groupsByPath.set(path, [header])
      else group.push(header)
    }
    const groups: BootstrapGroup[] = [...groupsByPath].map(([path, groupHeaders]) => {
      groupHeaders.sort(compareHeaders)
      const newest = groupHeaders[0] as SessionHeader
      return { path, headers: groupHeaders, newestAt: newest.createdAt }
    }).sort((left, right) =>
      right.newestAt - left.newestAt || left.path.localeCompare(right.path))

    const byPath = new Map<string, WorkspaceId>()
    const accounted = new Map<SessionId, WorkspaceId>()
    for (const [id, record] of table.entries()) {
      byPath.set(record.path, id)
      for (const sessionId of record.sessionIds) accounted.set(sessionId, id)
    }

    for (const group of groups) {
      let id = byPath.get(group.path)
      if (id === undefined) {
        const sessionIds = group.headers
          .map(header => header.id)
          .filter(sessionId => !accounted.has(sessionId))
        if (sessionIds.length === 0) continue
        id = WorkspaceId(randomUUID())
        const createdAt = new Date(group.newestAt).toISOString()
        const record: WorkspaceRecord = {
          path: group.path,
          title: defaultWorkspaceTitle(group.path),
          sessionIds,
          createdAt,
          updatedAt: createdAt,
        }
        await table.put(id, record)
        byPath.set(group.path, id)
        for (const sessionId of sessionIds) accounted.set(sessionId, id)
        continue
      }

      const current = table.get(id) as WorkspaceRecord
      const historical = group.headers
        .map(header => header.id)
        .filter(sessionId => accounted.get(sessionId) === undefined || accounted.get(sessionId) === id)
      const historicalSet = new Set(historical)
      const sessionIds = [
        ...historical,
        ...current.sessionIds.filter(sessionId => !historicalSet.has(sessionId)),
      ]
      if (sameSessionIds(current.sessionIds, sessionIds)) continue
      await table.update(id, record => ({
        ...record,
        sessionIds,
        updatedAt: new Date().toISOString(),
      }))
      for (const sessionId of historical) accounted.set(sessionId, id)
    }

    const groupRank = new Map(groups.map(group => [group.path, group.newestAt]))
    const priorRank = new Map(state.workspaceIds.map((id, index) => [id, index]))
    const workspaceIds = [...table.entries()]
      .sort(([leftId, left], [rightId, right]) => {
        const leftTime = groupRank.get(left.path) ?? Date.parse(left.createdAt)
        const rightTime = groupRank.get(right.path) ?? Date.parse(right.createdAt)
        return rightTime - leftTime
          || (priorRank.get(leftId) ?? Number.MAX_SAFE_INTEGER)
            - (priorRank.get(rightId) ?? Number.MAX_SAFE_INTEGER)
          || String(leftId).localeCompare(String(rightId))
      })
      .map(([id]) => id)

    if (!sameIds(state.workspaceIds, workspaceIds)) {
      await this.setState({ ...state, initialized: false, workspaceIds })
    }
    await this.setState({ ...state, initialized: true, workspaceIds })
  }

  private validateStoredState(state: WorkspaceDomainState): void {
    const table = this.requireTable()
    const order = new Set<WorkspaceId>()
    for (const id of state.workspaceIds) {
      if (order.has(id)) {
        throw new Error(`workspace domain is inconsistent: registry order repeats workspace '${id}'`)
      }
      if (table.get(id) === undefined) {
        throw new Error(`workspace domain is inconsistent: registry order references missing workspace '${id}'`)
      }
      order.add(id)
    }
    if (state.initialized && order.size !== table.size) {
      const orphan = [...table.keys()].find(id => !order.has(id))
      throw new Error(
        `workspace domain is inconsistent: workspace '${orphan as WorkspaceId}' is absent from registry order`,
      )
    }

    const paths = new Map<string, WorkspaceId>()
    const accounted = new Map<SessionId, WorkspaceId>()
    for (const [id, record] of table.entries()) {
      const pathHolder = paths.get(record.path)
      if (pathHolder !== undefined) {
        throw new Error(
          `workspace domain is inconsistent: path '${record.path}' is claimed `
          + `by both workspace '${pathHolder}' and workspace '${id}'`,
        )
      }
      paths.set(record.path, id)
      for (const sessionId of record.sessionIds) {
        const holder = accounted.get(sessionId)
        if (holder !== undefined) {
          throw new Error(
            `workspace domain is inconsistent: session '${sessionId}' is accounted `
            + `by both workspace '${holder}' and workspace '${id}'`,
          )
        }
        accounted.set(sessionId, id)
      }
    }
  }

  private rebuildEntities(): void {
    this.entities.clear()
    for (const id of this.requireState().workspaceIds) {
      const record = this.requireTable().get(id) as WorkspaceRecord
      this.entities.set(id, new WorkspaceEntity(this.host, id, record))
    }
  }

  private async replaceHeaderIndex(headers: readonly SessionHeader[]): Promise<void> {
    this.headers.clear()
    this.sessionPaths.clear()
    this.invalidSessionPaths.clear()
    await this.indexHeaders(headers)
  }

  /**
   * Index headers in order. Each distinct cwd resolves once per call, so the
   * index observes one filesystem state per directory; nothing is retained
   * after the call.
   */
  private async indexHeaders(headers: readonly SessionHeader[]): Promise<void> {
    const pending = new Map<string, Promise<SessionCwd>>()
    for (const { cwd } of headers) {
      if (cwd !== undefined && !pending.has(cwd)) pending.set(cwd, this.indexLimit(() => resolveSessionCwd(cwd)))
    }
    const resolved = new Map<string, SessionCwd>()
    for (const [cwd, resolution] of pending) resolved.set(cwd, await resolution)
    for (const header of headers) {
      this.indexHeader(header, header.cwd === undefined ? undefined : resolved.get(header.cwd))
    }
  }

  private indexHeader(header: SessionHeader, cwd: SessionCwd | undefined): void {
    this.headers.set(header.id, header)
    this.sessionPaths.delete(header.id)
    if (cwd === undefined) {
      this.invalidSessionPaths.set(header.id, 'header has no cwd')
      return
    }
    if (cwd.status === 'directory') {
      this.sessionPaths.set(header.id, cwd.path)
      this.invalidSessionPaths.delete(header.id)
      return
    }
    this.invalidSessionPaths.set(header.id, cwd.reason)
  }

  private async indexLiveSessions(): Promise<void> {
    const sessions = this.ctx.get('sessions')
    if (sessions === undefined) return
    await this.indexHeaders(sessions.list().map(session => session.header))
  }

  private reportFilteredCandidates(): void {
    for (const entity of this.entities.values()) {
      const record = this.requireTable().get(entity.id) as WorkspaceRecord
      for (const sessionId of record.sessionIds) {
        const path = this.sessionPaths.get(sessionId)
        if (path === record.path) continue
        const reason = this.invalidSessionPaths.get(sessionId)
          ?? (this.headers.has(sessionId)
            ? `canonical cwd '${path}' differs from workspace path '${record.path}'`
            : 'session header is missing')
        this.ctx.logger.warn(
          `workspace '${entity.id}' filtered session '${sessionId}' from membership: ${reason}`,
        )
      }
    }
  }

  private async readSessionHeader(id: SessionId): Promise<SessionHeader> {
    const live = this.ctx.get('sessions')?.get(id)
    if (live !== undefined) {
      this.headers.set(id, live.header)
      return live.header
    }
    const cached = this.headers.get(id)
    if (cached !== undefined) return cached

    const headers = await this.ctx.sessionPersistence.list()
    await this.indexHeaders(headers)
    const header = this.headers.get(id)
    if (header === undefined) {
      throw new Error(`cannot validate session '${id}': session persistence holds no such session`)
    }
    return header
  }

  private requireTable(): KvTable<WorkspaceId, WorkspaceRecord> {
    if (this.table === undefined) throw new Error('workspace registry is not started yet')
    return this.table
  }

  private requireState(): WorkspaceDomainState {
    if (this.state === undefined) throw new Error('workspace registry is not started yet')
    return this.state
  }

  private requireDeletionState(): WorkspaceDeletionDomainState {
    if (this.deletionGlobal === undefined) throw new Error('workspace registry is not started yet')
    return this.deletionGlobal.get()
  }

  private async setState(state: WorkspaceDomainState): Promise<void> {
    const { pendingSessionDeletionIds: _legacy, ...compatibleState } = state
    await (this.global as DomainGlobal<WorkspaceDomainState>).set(compatibleState)
    this.state = compatibleState
  }

  private async setDeletionState(state: WorkspaceDeletionDomainState): Promise<void> {
    await (this.deletionGlobal as DomainGlobal<WorkspaceDeletionDomainState>).set(state)
  }

  private async migrateLegacyDeletionState(): Promise<void> {
    const state = this.requireState()
    const legacy = state.pendingSessionDeletionIds
    if (legacy === undefined) return
    const deletion = this.requireDeletionState()
    const pendingSessionDeletionIds = [...new Set([
      ...deletion.pendingSessionDeletionIds,
      ...legacy,
    ])]
    await this.setDeletionState({ pendingSessionDeletionIds })
    await this.setState(state)
  }

  private enqueueOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationTail.then(async () => {
      // A committed delete may leave only its marker cleanup pending. Retry
      // recovery before another create/delete can overwrite that pending operation record.
      await this.recoverPendingMutation()
      return await operation()
    })
    this.operationTail = result.then(() => {}, () => {})
    return result
  }
}

const sameSessionIds = (left: readonly SessionId[], right: readonly SessionId[]): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index])

export default WorkspaceRegistry
