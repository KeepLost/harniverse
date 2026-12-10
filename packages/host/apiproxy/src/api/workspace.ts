/**
 * workspace domain contract. Wire projection of the host-side workspace
 * entity (@deepseek-ai/dsh-workspace): a stable id over a directory path,
 * a display title, and the ordered session account. Method signatures are the
 * source of truth, same as the sessions domain.
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { RpcRequest, RpcResponse } from './rpc.ts'

/**
 * Wire-side workspace id brand. Deliberately re-declared here rather than
 * imported from dsh-workspace: api/ must stay browser-importable with zero
 * host-package dependencies, and the brand string matches, so both sides
 * agree structurally.
 */
export type WorkspaceId = Branded<'WorkspaceId'>

/** One workspace row: the record projection every workspace.* value carries. */
export interface WorkspaceView {
  workspaceId: WorkspaceId
  /** Canonical directory path (host-side realpath canon). */
  path: string
  /** Display title (defaults to the path basename at create). */
  title: string
  /**
   * Sessions accounted under this workspace, in manually owned order
   * (attach prepends, insertSessionBefore reorders; activity never does).
   */
  sessionIds: SessionId[]
  /** ISO-8601 creation instant. */
  createdAt: string
  /** ISO-8601 last-mutation instant. */
  updatedAt: string
}

/**
 * One host-reported reason a session counts as active for archive admission:
 * a family key (`turn`, `job`, `subagent`, `schedule`, or any merged family)
 * plus the family's active items when it has per-item identity. The wire
 * keeps the kind opaque so merged families surface without a contract
 * change; consumers fall through to a generic line for unknown keys.
 */
export interface SessionActivityView {
  kind: string
  items?: { id: string; label?: string }[]
}

/** Workspace-domain unary methods (the map keys workspace.* of RpcMethodMap). */
export interface WorkspaceApi {
  /**
   * Lists all workspaces in the registry's durable display order, plus the
   * registry-global archive and pin sets (the reconnect baselines of
   * `host/archived-sessions-changed` and `host/pinned-sessions-changed`).
   * Archived sessions stay in their workspace's `sessionIds` account;
   * grouping surfaces hide them.
   */
  list(request: RpcRequest<{}>): Promise<RpcResponse<{
    items: WorkspaceView[]
    archivedSessionIds: SessionId[]
    pinnedSessionIds: SessionId[]
  }>>

  /**
   * Creates (or idempotently resolves) a workspace over an EXISTING directory
   * (no mkdir — a missing or non-directory path fails with
   * `workspace-invalid-path`). A path resolving to a directory already owned
   * by a workspace returns that workspace (`created: false`). Adoption allows
   * distinct canonical paths whose basenames produce the same display title;
   * the registry's basename title default names the new workspace.
   */
  create(request: RpcRequest<{ path: string }>):
  Promise<RpcResponse<{ workspace: WorkspaceView; created: boolean }>>

  /**
   * Renames a workspace. `title` is trimmed and must be non-empty
   * (schema-enforced). An unknown id fails with `workspace-not-found`; a
   * title equal to another workspace's fails with `workspace-name-conflict`.
   * Renaming to the current title is a no-op success (no durable write).
   */
  rename(request: RpcRequest<{ workspaceId: WorkspaceId; title: string }>):
  Promise<RpcResponse<{ workspace: WorkspaceView }>>

  /**
   * Removes one Workspace registration. The directory, every user file, and
   * every session log remain untouched; those Sessions consequently become
   * ungrouped. An unknown id fails with `workspace-not-found`.
   */
  delete(request: RpcRequest<{ workspaceId: WorkspaceId }>):
  Promise<RpcResponse<{ deleted: true }>>

  /**
   * Moves one Workspace within the registry display order,
   * DOM-insertBefore-like. An omitted anchor appends to the end.
   */
  insertBefore(request: RpcRequest<{
    workspaceId: WorkspaceId
    beforeWorkspaceId?: WorkspaceId
  }>): Promise<RpcResponse<{ workspaceIds: WorkspaceId[] }>>

  /**
   * Moves an accounted session within its workspace's manual order,
   * DOM-insertBefore-like: with `beforeSessionId` the session is inserted
   * before that anchor; omitted appends to the end. An unknown workspace
   * fails with `workspace-not-found`; a session or anchor not accounted by
   * the workspace fails with `workspace-move-invalid`. A move to the current
   * position is a no-op success.
   */
  insertSessionBefore(request: RpcRequest<{
    workspaceId: WorkspaceId
    sessionId: SessionId
    beforeSessionId?: SessionId
  }>): Promise<RpcResponse<{ workspace: WorkspaceView }>>

  /**
   * Adds one session to the registry-global archive set: the session
   * disappears from every grouping surface but keeps its session log and its
   * workspace accounting slot (a future unarchive restores its position).
   * Idempotent for an already archived id. A session neither live nor in
   * session persistence fails with `session-not-found`. Without
   * `stopActivity` a session with running work (a turn, queued prompts,
   * pending approvals, subagent descendants, owned jobs, or schedules
   * delivering into it) fails with `agent-busy` reason `SESSION_ACTIVE`,
   * carrying the host-reported `activities` list; with `stopActivity` the
   * archive is written first and the reported work is then stopped through
   * the same paths the user's own stop actions use (schedules are kept and
   * skip delivery instead). Archiving drops the session's pin. Returns the
   * full updated set (same snapshot the changed frame carries).
   */
  archiveSession(request: RpcRequest<{ sessionId: SessionId; stopActivity?: boolean }>):
  Promise<RpcResponse<{ archivedSessionIds: SessionId[] }>>

  /** Removes one session from the archive set without resuming it. */
  unarchiveSession(request: RpcRequest<{ sessionId: SessionId }>):
  Promise<RpcResponse<{ archivedSessionIds: SessionId[] }>>

  /**
   * Archives every unarchived session of one Workspace in one durable write
   * and drops their pins; the Workspace, its accounting, and already archived
   * members stay as they are. An unknown Workspace fails with
   * `workspace-not-found`. While any member has running work nothing is
   * written and the call fails with `workspace/sessions-active`, carrying
   * every active member with its host-reported activities. Returns the full
   * updated set and the sessions this call archived, in Workspace order.
   */
  archiveAllSessions(request: RpcRequest<{ workspaceId: WorkspaceId }>):
  Promise<RpcResponse<{ archivedSessionIds: SessionId[]; newlyArchivedSessionIds: SessionId[] }>>

  /**
   * Prepends one session to the registry-global pin set (most recently pinned
   * first); grouping surfaces surface pinned sessions ahead of unpinned ones.
   * An archived session fails with `agent-busy` reason `SESSION_ARCHIVED`; an
   * unknown one fails with `session-not-found`. Idempotent for an already
   * pinned id. Returns the full updated set (same snapshot the changed frame
   * carries).
   */
  pinSession(request: RpcRequest<{ sessionId: SessionId }>):
  Promise<RpcResponse<{ pinnedSessionIds: SessionId[] }>>

  /** Removes one session from the pin set. Idempotent; returns the full updated set. */
  unpinSession(request: RpcRequest<{ sessionId: SessionId }>):
  Promise<RpcResponse<{ pinnedSessionIds: SessionId[] }>>
}
