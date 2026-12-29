/**
 * The outward sessions-service face — what `ctx.sessions` exposes to feature
 * packages and the renderer host, and therefore exactly what the test
 * runtime's sessions double must implement. Wire-pump entry points
 * (handleMuxEnvelope/handleConnected/refresh) and runtime internals stay on
 * the concrete class; cross-domain consumers keep the narrower
 * [SessionsPort](./sessions-port.ts). Widening this interface is the
 * explicit act of widening what features may do to the sessions domain.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {
  RpcResult, SessionId, SubagentAddress,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { HostObservable, StandardSourceBinding } from '@deepseek-ai/dsh-client-ui-slots'
import type { AgentContext } from '../agent-scope.ts'
import type {
  SessionBinding, SessionListState, SessionProvideDescriptor, SessionSearchResultItem, SessionSearchScope,
} from './session-state.ts'
import type { SessionFace } from './session.ts'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

export type { AgentContext } from '../agent-scope.ts'

/** The sessions-service face injected as `ctx.sessions`. */
export interface ISessions {
  /** The useSessions standard feed (list rows + current selection; read face — writes stay inside the domain). */
  readonly list: ObservableSnapshot<SessionListState>
  /** Atomic current-session provide projection (the renderer host's `sessions.provideInfo` feed). */
  readonly currentScopeBinding: HostObservable<StandardSourceBinding>
  /**
   * The `session.search` result bound the wire schema fixes, exposed to
   * presentation as injected data. Not per-connection state: every transport
   * (fixture included) reports the same number.
   */
  readonly searchResultLimit: number
  /**
   * Select a session as current.
   * @param id - session id (must exist in the list; unknown ids fail loud).
   */
  open(id: SessionId): void
  /**
   * Open a healthy catalog child through its exact direct-parent address.
   * @param address - catalog-derived parent and child ids.
   */
  openSubagent(address: SubagentAddress): void
  /**
   * Resolve an already discovered direct-parent address without opening it.
   * @param id - possible addressed child id.
   * @returns the retained address, when present.
   */
  subagentAddress(id: SessionId): SubagentAddress | undefined
  /**
   * Mark whether a catalog menu is consuming live membership updates.
   * @param parentSessionId - catalog owner.
   * @param open - current menu state.
   */
  setSubagentCatalogOpen(parentSessionId: SessionId, open: boolean): void
  /**
   * Refresh one direct-child catalog.
   * @param parentSessionId - catalog owner.
   * @returns completion of the current or newly started refresh.
   */
  refreshSubagents(parentSessionId: SessionId): Promise<void>

  /** Clear the current selection into the no-session view state. */
  clear(): void
  /**
   * Read one archived Session without changing current navigation or resuming an Agent.
   * @param sessionId - the archived Session to read.
   * @returns the read result: its snapshot, or the typed failure.
   */
  openArchive(sessionId: SessionId): Promise<RpcResult<{ snapshot: import('./conversation-snapshot.ts').ConversationSnapshot }>>
  /**
   * Load one older page for an archived Session preview.
   * @param sessionId - the archived Session being previewed.
   * @returns the page result: the extended snapshot, or the typed failure.
   */
  loadArchiveOlder(sessionId: SessionId): Promise<RpcResult<{ snapshot: import('./conversation-snapshot.ts').ConversationSnapshot }>>
  /**
   * Permanently delete one Session through the Host deletion transaction.
   * @param sessionId - the Session to delete.
   * @returns the deletion result, or the typed failure.
   */
  deleteSession(sessionId: SessionId): Promise<RpcResult<{ deleted: true; attachmentsRetained: true }>>
  /**
   * Search active sessions visible to this client. Results stay
   * request-local; the list snapshot remains the metadata authority.
   * @param query - non-blank search text.
   * @param signal - cancellation for a superseded search.
   * @param scope - event selection; defaults to current messages.
   * @param cursor - continuation returned as `nextCursor` by the previous page.
   * @returns bounded results plus the next-page cursor when more remain, or a
   *   business/transport error.
   */
  search(
    query: string,
    signal: AbortSignal,
    scope?: SessionSearchScope,
    cursor?: string,
  ): Promise<RpcResult<{ items: SessionSearchResultItem[]; hasMore: boolean; nextCursor?: string }>>
  /**
   * Fork a session from a completed-turn prefix of the source; on resolution
   * the child is in the list store and `open()` can target it.
   * @param opts - source session id, the optional event seq anchoring the
   *   cut (the boundary is the first turn/end at or after it; an in-log
   *   anchor in an open turn is unavailable rather than clipped backward),
   *   and whether to increment an inherited durable title before resolving.
   * @returns the child session id.
   * @throws when the fork fails, or when a requested child-title rename fails after creation.
   */
  fork(opts: { sessionId: SessionId; atSeq?: number; increaseTitle?: boolean }): Promise<SessionId>
  /**
   * Continue an imported archive in a new live session seeded with its
   * mapped history; on resolution the continuation is in the list store and
   * `open()` can target it.
   * @param opts - the archive id and the agent profile the continuation runs
   *   (omitted: the effective default).
   * @returns the continuation's session id.
   * @throws when the Host refuses or the transport fails.
   */
  continueArchive(opts: { sessionId: SessionId; agentProfile?: string }): Promise<SessionId>
  /**
   * Register a per-session standard-props provider (hooks become `use<Name>`
   * selector hooks on the render side; props spread verbatim).
   * @param descriptor - static member roster plus per-session resolver.
   * @returns disposer removing the provider.
   */
  provide(descriptor: SessionProvideDescriptor): () => void
  /**
   * Resolve an Agent-scoped context view (use-and-discard).
   * @param id - session id.
   * @returns scoped ctx, or undefined for a session neither listed nor already scoped.
   */
  scope(id: SessionId): AgentContext | undefined
  /**
   * Read the Agent scope tag off a context (service-method boundary: fetch
   * bundles must reach scope resolution through ctx.sessions).
   * @param ctx - any client context.
   * @returns the session id, or undefined on root contexts.
   */
  scopeOf(ctx: Context): SessionId | undefined
  /**
   * Resolve the session face behind an Agent-scoped context.
   * @param ctx - an Agent-scoped context.
   * @returns the session face, or undefined when the ctx is untagged or its scope was pruned.
   */
  sessionOf(ctx: Context): SessionFace | undefined
  /**
   * Resolve the stable session binding (scope-addressed assembly feed).
   * @param id - session id.
   * @returns binding, or undefined for a session neither listed nor already scoped.
   */
  binding(id: SessionId): SessionBinding | undefined
}
