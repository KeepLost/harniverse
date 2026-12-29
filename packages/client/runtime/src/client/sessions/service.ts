/**
 * SessionRuntime: root sessions service — list snapshot store (manager
 * projection; carries `current`, the persisted selection every
 * session-scoped surface keys off), Agent scope tree (mintScope pattern: no-op plugin
 * Fiber + ctx.extend scope tag; one scope per session, agent id === session
 * id), stable SessionBinding cache, breadcrumb-route projection.
 *
 * Scope lifecycle is stage-driven: a scope is minted lazily on first
 * resolution (pure — resolution has no side effects and is render-safe);
 * the event window and deferred teardown key off the STAGED session, which
 * follows `list.current` exactly. Staging is the open signal: the window
 * opens ⟺ the session is on stage (today the stage is `current`; the staged
 * state can widen to a multi-pane list later). A session leaving the list
 * tears its scope down immediately unless it is the staged one, whose scope
 * survives frozen (read-only view) until the stage moves on.
 */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type {
  IApiClient, RpcError, RpcResult, SessionId, SubagentAddress, WorkspaceId,
} from '@deepseek-ai/dsh-api-remotes/client'
// Value import from the inline-safe wire layer (not the connection plugin):
// plugin-to-plugin value imports are a bundle purity error.
import { SESSION_SEARCH_RESULT_LIMIT } from '@deepseek-ai/dsh-host-apiproxy/api'
import type {
  HostObservable, ScopedStandardSourceBinding, SlotScopeAdapter, StandardSourceBinding,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionFace } from '../contract/session.ts'
import type { AgentContext, ISessions } from '../contract/sessions.ts'
import type {
  SessionBinding, SessionListState, SessionProvideDescriptor, SessionSearchResultItem, SessionSearchScope, SessionSummary,
} from '../contract/session-state.ts'
import { createScope, sameScope, scopeOf as scopeTagOf } from '../agent-scope.ts'
import type { ConversationRuntime } from './conversation-assembler.ts'
import type { ConversationSnapshot } from '../contract/conversation-snapshot.ts'
import { SessionManager } from './manager.ts'
import type { SessionRemotes } from './remotes.ts'
import { SessionProvideChannel } from './provide.ts'
import type { Session } from './session.ts'



/** Persisted navigation cell: address survives refresh for correct history routing. */
interface SessionSelection {
  sessionId?: SessionId
  subagentAddress?: SubagentAddress
}

/** Structured session-create failure. */
export class SessionCreateError extends Error {
  override readonly name = 'SessionCreateError'

  /**
   * @param rpcError - Host business or folded transport error.
   * @param requestedSessionId - caller-preallocated id used for later stream/list reconciliation.
   */
  constructor(
    readonly rpcError: RpcError,
    readonly requestedSessionId: SessionId | undefined,
  ) {
    super(`session create failed: ${rpcError.code}: ${rpcError.message}`)
  }
}

/** Structured archive-continuation failure. */
export class ArchiveContinuationError extends Error {
  override readonly name = 'ArchiveContinuationError'

  /**
   * @param rpcError - Host business or folded transport error.
   * @param archiveSessionId - the imported archive being continued.
   */
  constructor(
    readonly rpcError: RpcError,
    readonly archiveSessionId: SessionId,
  ) {
    super(`archive continuation failed: ${rpcError.code}: ${rpcError.message}`)
  }
}

/** Structured session-fork failure. */
export class SessionForkError extends Error {
  override readonly name = 'SessionForkError'

  /**
   * @param rpcError - Host business or folded transport error.
   * @param sourceSessionId - the session the fork was cut from.
   */
  constructor(
    readonly rpcError: RpcError,
    readonly sourceSessionId: SessionId,
  ) {
    super(`session fork failed: ${rpcError.code}: ${rpcError.message}`)
  }
}


/**
 * Workspace display title of a session cwd: the path's last non-empty
 * segment (both separators accepted; trailing separators ignored), or ''
 * for separator-only paths — callers own their fallback (session id, raw
 * cwd, default-directory copy). The repo-wide single basename derivation —
 * every surface naming a workspace (picker rows, toggle labels, list titles)
 * calls this instead of re-splitting paths.
 * @param cwd - workspace directory path.
 * @returns basename title, or '' when no non-empty segment exists.
 */
export function workspaceTitleOf(cwd: string): string {
  return cwd.replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? ''
}

/**
 * Display title projection: durable title, project directory basename, then
 * the raw id.
 */
function displayTitleOf(title: string | undefined, cwd: string | undefined, id: SessionId): string {
  if (title !== undefined) return title
  if (cwd !== undefined && cwd !== '') {
    const base = workspaceTitleOf(cwd)
    if (base !== '') return base
  }
  return id
}

/**
 * Increment a trailing fork number while preserving its half-width or
 * full-width parentheses; an unnumbered title starts with ` (1)`.
 * @param title - source session's durable title.
 * @returns the title assigned to the fork child.
 */
/** Bounded wait for a trailing 'title' projection before the fork title policy reads it. */
const FORK_TITLE_SETTLE_WAIT_MS = 5_000

/** Poll cadence for that wait. */
const FORK_TITLE_SETTLE_POLL_MS = 50

function increasedForkTitle(title: string): string {  const ascii = /^(.*?)\((\d+)\)$/u.exec(title)
  if (ascii?.[1] !== undefined && ascii[2] !== undefined) {
    return `${ascii[1]}(${BigInt(ascii[2]) + 1n})`
  }
  const fullWidth = /^(.*?)（(\d+)）$/u.exec(title)
  if (fullWidth?.[1] !== undefined && fullWidth[2] !== undefined) {
    return `${fullWidth[1]}（${BigInt(fullWidth[2]) + 1n}）`
  }
  return `${title} (1)`
}

interface ScopeRecord {
  fiber: Fiber
  ctx: AgentContext
  binding: SessionBinding
  /** The concrete Session for runtime-internal entry points (staging open()); the binding carries only the outward face. */
  session: Session
  /** Render-layer standard-source binding (identity-stable per scope; the renderer's per-binding caches key off it). */
  provideBinding: ScopedStandardSourceBinding
}

/** One plugin's per-session standard-props contribution (see {@link SessionRuntime.provide}). */


/** Root sessions service: list store, current selection, object-layer manager, scope tree, bindings, and breadcrumb routes. */
export class SessionRuntime implements ISessions {
  /**
   * The wire schema's own result bound, re-exposed for presentation plugins as
   * injected data. Not per-connection state: the `session.search` response
   * schema caps `items` at this constant, so every transport (fixture included)
   * reports the same number.
   */
  readonly searchResultLimit = SESSION_SEARCH_RESULT_LIMIT
  /** List snapshot store (list RPC + host stream increments; re-pulled on reconnect) — the useSessions standard feed, current included. */
  readonly list: SnapshotStore<SessionListState>
  /** The object-layer instance cluster and frame dispatch entry. */
  private manager: SessionManager
  private unsubscribeManager: () => void
  private readonly makeManager: (api: IApiClient, restored: SessionSelection) => SessionManager
  private selectionOffset = 0
  private targetGeneration = 0
  private scopeDisposal = Promise.resolve()
  /**
   * Atomic current-session scope-binding projection: selection changes and
   * provider-roster changes publish through this one source (the renderer's
   * scope adapter feed), so a roster change under a stable current id
   * republishes the binding instead of stranding mounted entries.
   */
  readonly currentScopeBinding: HostObservable<StandardSourceBinding>
  /** Renderer-facing adapter for the `session` and `session-maybe` slot scopes. */
  readonly scopeAdapter: SlotScopeAdapter

  /**
   * Persisted selection cell (the durable half of `list.current`). Private on
   * purpose: reads go through the list snapshot; writes through {@link
   * SessionRuntime.open} / {@link SessionRuntime.clear}. Projection
   * validates it against the live list instead of destructively pruning, so a
   * selection survives transient list states (reconnect re-pull) and
   * resurfaces when its session returns.
   */
  private selection: SnapshotStore<SessionSelection>

  private readonly scopes = new Map<SessionId, ScopeRecord>()
  /** The provide channel (roster, materialization rules, current projection) — shared with the test runtime's double. */
  private readonly provideChannel: SessionProvideChannel
  /**
   * The staged session id — follows `list.current` exactly, holding its last
   * defined value across masked gaps (a transiently absent selection blanks
   * `current` without moving the stage, so reconnect re-pulls and removals
   * keep the staged scope's frozen view alive until the stage moves on).
   */
  private watched: SessionId | undefined
  /** Removed-while-staged sessions whose teardown waits for the stage to move away. */
  private readonly deferredRemovals = new Set<SessionId>()
  /** Wire client shared with the manager; also drives page-presence adoption. */
  private readonly api: IApiClient
  /** Per-page presence token; undefined outside a browser connection. */
  private readonly pageToken: string | undefined
  /** Last session id this page adopted (whole-set dedupe across list writes). */
  private adopted: SessionId | undefined

  /**
   * @param ctx - client root context (scope fibers mount under it).
   * @param api - wire client shared with every Session.
   * @param remote - generated Remote namespaces shared with every Session.
   * @param conversationRuntime - same-pass registry instances, when runtime apply owns them.
   * @param machineKey - persistence namespace of the selected machine.
   */
  constructor(
    private readonly rootCtx: Context,
    api: IApiClient,
    remote: SessionRemotes,
    conversationRuntime?: ConversationRuntime,
    machineKey = 'host',
    pageToken?: string,
  ) {
    this.api = api
    this.pageToken = pageToken
    this.selection = createSnapshotStore<SessionSelection>(
      {},
      { persist: { name: machineKey === 'host' ? 'dsh.sessions.current' : `dsh.sessions.current:${machineKey}` } })
    const restored = this.selection.getSnapshot()
    const conversationEvents = rootCtx.get('conversationEvents')
    const conversationViews = rootCtx.get('conversationViews')
    const conversation = conversationRuntime ?? (
      conversationEvents === undefined || conversationViews === undefined
        ? undefined
        : { events: conversationEvents, views: conversationViews }
    )
    this.makeManager = (client, selection) => new SessionManager(
      client,
      remote,
      selection.sessionId,
      selection.subagentAddress,
      conversation,
      () => { rootCtx.root.emit('runtime/session-history-settled') },
    )
    this.manager = this.makeManager(api, restored)
    this.list = createSnapshotStore<SessionListState>({
      ids: [], byId: {}, current: undefined, phase: 'pending',
      subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined, selectionSeq: 0,
    })
    // The manager owns wire truth; the store is its projection. Manager
    // notifications are already microtask-batched.
    this.unsubscribeManager = this.manager.subscribe(() => { this.projectList() })
    // Stage follower: every current write (open() and projection alike)
    // re-evaluates staging, so startup restore (persisted selection validated
    // by the projection) and reconnect resurfacing open their window with no
    // dedicated code path. Safe to run synchronously inside the store notify:
    // the follower writes no list state — session.open()'s synchronous prefix
    // touches only session-side state and its own microtask-batched notifier.
    // The current-provide projection follows the same current writes.
    this.list.subscribe(() => {
      this.followCurrent()
      this.provideChannel.publishCurrent()
      this.adoptCurrent()
    })
    this.provideChannel = new SessionProvideChannel({
      rebuildBundles: () => {
        for (const record of this.scopes.values()) {
          record.provideBinding = this.provideChannel.materializeBinding(record.binding)
        }
      },
      resolveCurrent: () => this.maybeBinding(this.list.getSnapshot().current),
    })
    this.currentScopeBinding = this.provideChannel.currentScopeBinding
    this.scopeAdapter = {
      current: this.currentScopeBinding,
      // Explicit session targets are not declared in Harniverse yet
      // (SlotScopeTargetMap stays empty): every explicit request resolves the
      // absent projection until a target type lands.
      bindingSource: () => this.provideChannel.absentSource,
    }
    let registryRebuildQueued = false
    const scheduleRegistryRebuild = (): void => {
      if (registryRebuildQueued) return
      registryRebuildQueued = true
      queueMicrotask(() => {
        registryRebuildQueued = false
        this.manager.rebuildConversationRegistry()
      })
    }
    if (conversation !== undefined) {
      rootCtx.effect(() => {
        const disposeEvents = conversation.events.subscribe(scheduleRegistryRebuild)
        const disposeViews = conversation.views.subscribe(scheduleRegistryRebuild)
        return () => {
          disposeEvents()
          disposeViews()
        }
      }, 'sessions: conversation registry rebuild')
    }
    rootCtx.reflect.provide('sessions', this, undefined)
    rootCtx.effect(() => () => {
      this.unsubscribeManager()
      this.manager.dispose()
      return this.scopeDisposal
    }, 'sessions: manager lifetime')
  }

  /**
   * Declare the page's open session to the host (presence routing for
   * `session/notify` frames): a whole-set replacement fired on every current
   * change, best-effort by design — a lost declaration only means this page
   * stays silent, and the server re-binds the token on each mux reopen.
   */
  private adoptCurrent(): void {
    if (this.pageToken === undefined) return
    const sessionId = this.list.getSnapshot().current
    if (sessionId === this.adopted) return
    this.adopted = sessionId
    void this.api.events.adopt({
      page: this.pageToken,
      sessionIds: sessionId === undefined ? [] : [sessionId],
    }).catch(() => {
      /* presence is best-effort: the next current change re-declares */
    })
  }

  /**
   * Replace machine-owned state while retaining the list and provide sources.
   * @param api - authority captured for the new machine generation.
   * @param key - machine persistence namespace.
   * @returns completion of all retired Session scope effects.
   */
  resetTarget(api: IApiClient, key: string): Promise<void> {
    this.targetGeneration++
    this.unsubscribeManager()
    this.manager.dispose()
    this.watched = undefined
    this.deferredRemovals.clear()
    const disposals = [this.scopeDisposal]
    const retiredScopes = [...this.scopes.values()]
    this.scopes.clear()
    for (const record of retiredScopes) {
      record.session.unbindScope()
      disposals.push(record.fiber.dispose())
    }
    this.selection = createSnapshotStore<SessionSelection>({}, {
      persist: { name: key === 'host' ? 'dsh.sessions.current' : `dsh.sessions.current:${key}` },
    })
    this.selectionOffset = this.list.getSnapshot().selectionSeq + 1
    this.manager = this.makeManager(api, this.selection.getSnapshot())
    this.unsubscribeManager = this.manager.subscribe(() => { this.projectList() })
    this.list.set({ targetGeneration: this.targetGeneration, ids: [], byId: {}, current: undefined, phase: 'pending',
      subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined, selectionSeq: this.selectionOffset })
    this.provideChannel.resetTarget()
    this.scopeDisposal = Promise.all(disposals).then(() => {})
    return this.scopeDisposal
  }

  /**
   * Register a per-session standard-props provider: every session-scope slot
   * component receives the contributed members as standard props (`hooks`
   * sources become `use<Name>` selector hooks on the render side; `props`
   * spread verbatim). Contributions materialize lazily with the session's
   * scope record and die with it. Registration order is resolution order;
   * duplicate member names fail loud at materialization.
   * @param descriptor - static member roster plus per-session resolver.
   * @returns disposer removing the provider (already-materialized bundles keep their members until their scope drops).
   */
  provide(descriptor: SessionProvideDescriptor): () => void {
    // Scopes may already exist (boot order: the list lands and resolves
    // scopes before later plugins register) — the channel rebuilds their
    // bundles through the host hooks so every provider lands by first render.
    return this.provideChannel.provide(descriptor)
  }

  /**
   * Select a listed or retained catalog-addressed session as current.
   * @param id - listed or addressed session id.
   */
  open(id: SessionId): void {
    this.manager.select(id)
  }

  /**
   * Open a healthy catalog child through its direct-parent address.
   * @param address - catalog-derived parent and child ids.
   */
  openSubagent(address: SubagentAddress): void {
    this.manager.selectSubagent(address)
  }

  /**
   * Resolve an already discovered direct-parent address without opening it.
   * Feature plugins use this to avoid Agent-bound RPCs in persisted child views.
   * @param id - possible addressed child id.
   * @returns The retained address, when present.
   */
  subagentAddress(id: SessionId): SubagentAddress | undefined {
    return this.manager.subagentAddress(id)
  }

  /**
   * Inform the runtime whether a catalog menu is consuming membership updates.
   * @param parentSessionId - selected parent.
   * @param open - menu state.
   */
  setSubagentCatalogOpen(parentSessionId: SessionId, open: boolean): void {
    this.manager.setSubagentCatalogOpen(parentSessionId, open)
  }

  /**
   * Refresh one direct-child catalog.
   * @param parentSessionId - catalog owner.
   */
  refreshSubagents(parentSessionId: SessionId): Promise<void> {
    return this.manager.refreshSubagents(parentSessionId)
  }

  /**
   * Clear the current selection so the layout shows the no-session empty
   * state (new-session affordance and the workspace preselection flow).
   * Wipes the persisted selection too — a reload stays on empty until the
   * user opens or starts a session. The staged scope keeps its frozen view
   * per the masked-gap contract until the next open() moves the stage.
   */
  clear(): void {
    this.manager.clearSelection()
  }

  /**
   * Refresh the real Session baseline, reusing an in-flight pull.
   * @returns completion of the current or newly started baseline pull.
   */
  refresh(): Promise<void> {
    return this.manager.refreshList()
  }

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
  ): Promise<RpcResult<{ items: SessionSearchResultItem[]; hasMore: boolean; nextCursor?: string }>> {
    return this.manager.search(query, signal, scope, cursor)
  }

  /**
   * Route a mux stream envelope into the Session object layer.
   * @param envelope - validated mux stream envelope.
   */
  handleMuxEnvelope(envelope: Parameters<SessionManager['handleMuxEnvelope']>[0]): void {
    this.manager.handleMuxEnvelope(envelope)
  }

  /**
   * Route a Host stream envelope into the Session object layer.
   * @param envelope - validated Host stream envelope.
   */
  handleHostEnvelope(envelope: Parameters<SessionManager['handleHostEnvelope']>[0]): void {
    this.manager.handleHostEnvelope(envelope)
  }

  /**
   * Durable resume cursors sampled immediately before each mux generation opens.
   * @returns the current per-Session mux cursors.
   */
  muxSince(): ReturnType<SessionManager['muxSince']> {
    return this.manager.muxSince()
  }

  /** Refresh reconnect baselines while preserving contiguous open windows. */
  handleConnected(): void {
    this.manager.handleConnected()
  }

  /** Drop generation-scoped live interaction state the moment a connection generation dies. */
  handleDisconnected(): void {
    this.manager.handleDisconnected()
  }

  /**
   * Create a session on the host. Resolution guarantee: by the time the
   * promise resolves, the created session is in the list store and
   * {@link SessionRuntime.binding} resolves it — callers (New Session
   * draft hand-off) may address the scope synchronously, without waiting a
   * notifier flush. The synchronous projection below makes this structural
   * rather than an accident of microtask ordering.
   * @param opts - target workspace or directory and an optional preallocated id.
   * @returns the new session id.
   * @throws {SessionCreateError} with the requested id.
   */
  async create(opts: {
    workspaceId?: WorkspaceId
    cwd?: string
    sessionId?: SessionId
    agentProfile?: string
    shell?: string
  } = {}): Promise<SessionId> {
    const manager = this.manager
    const result = await manager.create(opts)
    this.assertCurrent(manager)
    if (!result.ok) throw new SessionCreateError(result.error, opts.sessionId)
    this.projectList()
    return result.value.sessionId
  }

  /**
   * Fork a session from a completed-turn prefix of the source (same
   * synchronous-addressability guarantee as {@link SessionRuntime.create}:
   * on resolution the child is in the list store and open() can target it).
   * @param opts - source session id, the optional event seq anchoring the
   *   cut (the boundary is the first turn/end at or after it; an in-log
   *   anchor in an open turn is unavailable rather than clipped backward),
   *   and whether to increment an inherited durable title before resolving.
   *   A fractional anchor floors to a real event seq: the frozen nodes of an
   *   interrupted turn carry flow-ordering seqs between two events, and the
   *   wire takes integers only.
   * @returns the child session id.
   * @throws {SessionForkError} with the source id.
   * @throws {Error} when a requested child-title rename fails after creation.
   */
  async fork(opts: {
    sessionId: SessionId
    atSeq?: number
    increaseTitle?: boolean
  }): Promise<SessionId> {
    const manager = this.manager
    // The resident projection is the title's authoritative client-side home
    // (the list row reads it too): reading the projected list store instead
    // would race its flush and silently skip the increment when a fork
    // follows a reconnect baseline that has not re-landed the title yet.
    const sourceTitle = opts.increaseTitle
      ? await this.settledSourceTitle(opts.sessionId, manager)
      : undefined
    this.assertCurrent(manager)
    const result = await manager.fork({
      sessionId: opts.sessionId,
      // Flooring lands inside the anchor's own turn (every turn opens with a
      // turn/start), so the host's first-turn/end-at-or-after cut still ends
      // on that turn — never clipped back to the previous one.
      ...(opts.atSeq === undefined ? {} : { atSeq: Math.floor(opts.atSeq) }),
    })
    this.assertCurrent(manager)
    if (!result.ok) throw new SessionForkError(result.error, opts.sessionId)
    this.projectList()
    const childId = result.value.sessionId
    if (sourceTitle !== undefined) {
      const child = this.binding(childId)?.session
      if (child === undefined) throw new Error(`fork child "${childId}" is not locally addressable`)
      const renamed = await child.rename(increasedForkTitle(sourceTitle))
      this.assertCurrent(manager)
      if (!renamed.ok) throw new Error(`fork child rename failed: ${renamed.error.code}: ${renamed.error.message}`)
    }
    return childId
  }

  /**
   * Continue an imported archive in a new live session; on resolution the
   * continuation is in the list store and open() can target it.
   * @param opts - the archive and the agent profile the continuation runs (omitted: the effective default).
   * @returns the continuation's session id.
   * @throws {ArchiveContinuationError} with the archive id.
   */
  async continueArchive(opts: { sessionId: SessionId; agentProfile?: string }): Promise<SessionId> {
    const manager = this.manager
    const result = await manager.continueArchive(opts)
    this.assertCurrent(manager)
    if (!result.ok) throw new ArchiveContinuationError(result.error, opts.sessionId)
    this.projectList()
    return result.value.sessionId
  }

  /**
   * The fork title policy's source title, tolerating a briefly trailing
   * 'title' projection frame: under load the frame can land after the branch
   * gesture started, and reading once would silently drop the increment.
   * Bounded polling waits for the authoritative value; past the bound the
   * design's no-title-no-rename rule keeps holding (blank sessions branch
   * without a suffix by design).
   * @param sessionId - the fork's source session.
   * @returns the durable source title, or undefined when none lands in time.
   */
  private async settledSourceTitle(sessionId: SessionId, manager: SessionManager): Promise<string | undefined> {
    const direct = manager.titleOf(sessionId)
    if (direct !== undefined) return direct
    const deadline = Date.now() + FORK_TITLE_SETTLE_WAIT_MS
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, FORK_TITLE_SETTLE_POLL_MS))
      this.assertCurrent(manager)
      const title = manager.titleOf(sessionId)
      if (title !== undefined || Date.now() >= deadline) return title
    }
  }

  /** Read one archived Session without changing the current selection. */
  async openArchive(sessionId: SessionId): Promise<RpcResult<{ snapshot: ConversationSnapshot }>> {
    return this.manager.openArchive(sessionId)
  }

  /** Load one older page for an archived Session preview. */
  async loadArchiveOlder(sessionId: SessionId): Promise<RpcResult<{ snapshot: ConversationSnapshot }>> {
    return this.manager.loadArchiveOlder(sessionId)
  }

  /** Permanently delete one Session through the Host deletion transaction. */
  async deleteSession(sessionId: SessionId): Promise<RpcResult<{ deleted: true; attachmentsRetained: true }>> {
    return this.manager.deleteSession(sessionId)
  }

  /**
   * Resolve an Agent-scoped context view (use-and-discard).
   * @param id - session id (the agent identity — 1:1 same axis).
   * @returns scoped ctx, or undefined for a session neither listed nor already scoped.
   */
  scope(id: SessionId): AgentContext | undefined {
    return this.resolve(id)?.ctx
  }

  /**
   * Read the Agent scope tag off a context. Service-method boundary: fetch
   * bundles must reach scope resolution through ctx.sessions — a cross-bundle
   * value import of the standalone helper would inline a second module
   * instance whose private tag Symbol never matches.
   * @param ctx - any client context.
   * @returns the session id, or undefined on root contexts.
   */
  scopeOf(ctx: Context): SessionId | undefined {
    const id = scopeTagOf(ctx)
    if (id !== undefined && !sameScope(ctx, this.scopes.get(id)?.ctx)) throw new Error('session scope belongs to a retired machine')
    return id
  }

  /**
   * Resolve the business Session behind an Agent-scoped context — the one
   * hop every scoped consumer (event listeners, per-session controllers)
   * takes from ctx-space into object-space (the client mirror of host
   * `agent.session`). Same service-method boundary as
   * {@link SessionRuntime.scopeOf}.
   * @param ctx - an Agent-scoped context.
   * @returns the session face, or undefined when the ctx is untagged or its scope was pruned.
   */
  sessionOf(ctx: Context): SessionFace | undefined {
    const id = scopeTagOf(ctx)
    if (id === undefined) return undefined
    const record = this.scopes.get(id)
    return sameScope(ctx, record?.ctx) ? record?.binding.session : undefined
  }

  /**
   * Resolve the stable session binding (scope-addressed assembly feed). Pure
   * resolution — no staging, no window side effects.
   * @param id - session id.
   * @returns binding, or undefined for a session neither listed nor already scoped.
   */
  binding(id: SessionId): SessionBinding | undefined {
    return this.resolve(id)?.binding
  }

  /**
   * Resolve one session's render-layer standard-source binding (ctx never
   * enters the render layer; the renderer subscribes to
   * {@link SessionRuntime.currentScopeBinding}). Pure resolution — render-safe:
   * no staging, no window side effects (StrictMode double-invokes and
   * concurrent discarded passes must stay free).
   */
  private bindingOf(id: string): ScopedStandardSourceBinding | undefined {
    return this.resolve(id as SessionId)?.provideBinding
  }

  /**
   * Resolve the current-session-optional scope binding. Unknown or absent ids
   * return the static no-session projection rather than removing hook props.
   */
  private maybeBinding(id: string | undefined): StandardSourceBinding {
    return (id === undefined ? undefined : this.bindingOf(id)) ?? this.provideChannel.absentBinding
  }

  /**
   * Move the stage to the list's current session: sweep teardowns deferred
   * behind the previous occupant and pull the new occupant's history window.
   * Staging IS the open signal — the window opens ⟺ the session is on stage
   * — and open() is idempotent (an in-flight or completed open no-ops; a
   * failed one retries the next time current is touched).
   */
  private followCurrent(): void {
    const snapshot = this.list.getSnapshot()
    const current = snapshot.current
    // A masked gap (current blanked while the selection's session is
    // transiently absent) holds the stage: tearing down on the gap would
    // destroy exactly the frozen scope the mask exists to preserve.
    if (current === undefined || snapshot.byId[current] === undefined || current === this.watched) return
    this.watched = current
    this.sweepDeferred()
    const record = this.resolve(current)
    /* v8 ignore next 3 -- defensive: current is always a listed id (open()
     * validates and the projection masks absent selections), so resolve
     * cannot miss; kept so a future current writer cannot crash the notify. */
    if (record !== undefined) {
      void record.session.open()
      void this.manager.refreshSubagents(current)
    }
  }

  /**
   * Lazily mint the scope + binding for an eligible session. Eligibility and
   * prune share one predicate: listed on the host or selected
   * through a retained subagent address. Breadcrumb-only ancestors remain
   * summary data and do not keep scopes alive.
   */
  private resolve(id: SessionId): ScopeRecord | undefined {
    const existing = this.scopes.get(id)
    if (existing !== undefined) return existing
    if (!this.eligible(id)) return undefined
    const { fiber, ctx } = createScope(this.rootCtx, id)
    const session = this.manager.get(id)
    // The Session owns its scoped dispatch point (host Agent.loopCtx mirror);
    // mint and bind are one step so a live scope record implies a bound actx.
    session.bindScope(ctx)
    const binding: SessionBinding = { sessionId: id, session, ctx }
    const record: ScopeRecord = {
      fiber,
      ctx,
      binding,
      session,
      // Sources are bare observables; React binds selector hooks at its own boundary.
      provideBinding: this.provideChannel.materializeBinding(binding),
    }
    this.scopes.set(id, record)
    return record
  }

  /** The one aliveness predicate shared by scope mint and prune: host-listed or currently addressed. */
  private eligible(id: SessionId): boolean {
    const { ids, current } = this.list.getSnapshot()
    return current === id || ids.includes(id)
  }

  /** Project the manager's list snapshot into the store (title derivation is display-only). */
  private projectList(): void {
    const {
      items, current, phase, subagentsByParent, jobsBySession, currentAddress, selectionSeq,
    } = this.manager.getListSnapshot()
    const ids: SessionId[] = []
    const byId: Record<SessionId, SessionSummary> = {}
    for (const entry of items) {
      ids.push(entry.sessionId)
      byId[entry.sessionId] = {
        id: entry.sessionId,
        displayTitle: displayTitleOf(entry.title, entry.cwd, entry.sessionId),
        running: entry.running,
        blank: entry.blank,
        updatedAt: entry.updatedAt,
        ...(entry.pendingInteraction === undefined
          ? {}
          : { pendingInteraction: entry.pendingInteraction }),
        ...(entry.projectionValues === undefined
          ? {}
          : { projectionValues: entry.projectionValues }),
        ...(entry.title !== undefined ? { title: entry.title } : {}),
        ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
        ...(entry.parentSessionId !== undefined ? { parentId: entry.parentSessionId } : {}),
        ...(entry.origin !== undefined ? { origin: entry.origin } : {}),
        ...(entry.agentProfile !== undefined ? { agentProfile: entry.agentProfile } : {}),
      }
    }
    for (const parentSessionId of Object.keys(subagentsByParent) as SessionId[]) {
      const catalog = subagentsByParent[parentSessionId]
      if (catalog === undefined) continue
      for (const child of catalog.entries) {
        if (child.kind !== 'child') continue
        const displayTitle = child.label ?? child.id
        const summary = byId[child.id]
        byId[child.id] = summary === undefined
          ? {
            id: child.id,
            displayTitle,
            parentId: parentSessionId,
            origin: 'subagent',
            running: child.activity === 'running',
            blank: false,
            updatedAt: 0,
          }
          : {
            ...summary,
            displayTitle,
            parentId: parentSessionId,
            origin: 'subagent',
            running: child.activity === 'running',
          }
      }
    }
    if (current !== undefined && currentAddress !== undefined) {
      const seen = new Set<SessionId>()
      let address: SubagentAddress | undefined = currentAddress
      while (address !== undefined && !seen.has(address.childSessionId)) {
        const childId = address.childSessionId
        seen.add(childId)
        const child = subagentsByParent[address.parentSessionId]?.entries
          .find(entry => entry.kind === 'child' && entry.id === childId)
        if (child?.kind !== 'child') break
        const displayTitle = child.label ?? childId
        const summary = byId[childId]
        if (summary === undefined) {
          byId[childId] = {
            id: childId,
            displayTitle,
            parentId: address.parentSessionId,
            origin: 'subagent',
            running: child.activity === 'running',
            blank: false,
            updatedAt: 0,
          }
        } else if (summary.displayTitle !== displayTitle) {
          byId[childId] = { ...summary, displayTitle }
        }
        const parent = byId[address.parentSessionId]
        if (parent !== undefined && parent.origin !== 'subagent') break
        address = this.manager.navigationAddress(address.parentSessionId)
      }
    }
    const persisted = this.selection.getSnapshot().sessionId
    // No current (cleared, or masked gap) wipes the persisted cell — a reload
    // stays on empty; the in-memory selection still resurfaces a masked id.
    if (current === undefined && phase === 'ready') {
      if (persisted !== undefined) this.selection.set({})
    } else if (current !== undefined && byId[current] !== undefined
      && (persisted !== current
        || this.selection.getSnapshot().subagentAddress?.childSessionId !== currentAddress?.childSessionId
        || this.selection.getSnapshot().subagentAddress?.parentSessionId !== currentAddress?.parentSessionId
        || this.selection.getSnapshot().subagentAddress?.mode !== currentAddress?.mode)) {
      this.selection.set({
        sessionId: current,
        ...(currentAddress === undefined ? {} : { subagentAddress: currentAddress }),
      })
    }
    this.list.set({
      targetGeneration: this.targetGeneration, ids, byId, current, phase, subagentsByParent, jobsBySession, currentAddress,
      selectionSeq: selectionSeq + this.selectionOffset,
    })
    this.pruneScopes()
  }

  private assertCurrent(manager: SessionManager): void {
    if (this.manager !== manager) throw new Error('runtime: machine target changed')
  }

  /** Tear down scope + instance for no-longer-eligible sessions off stage; the staged one defers until the stage moves. */
  private pruneScopes(): void {
    for (const [id, record] of this.scopes) {
      if (this.eligible(id)) continue
      if (id === this.watched) {
        this.deferredRemovals.add(id)
        continue
      }
      this.scopes.delete(id)
      this.deferredRemovals.delete(id)
      this.dropScope(id, record)
    }
  }

  /**
   * One teardown for the whole per-session axis: the scope
   * fiber (cascading every actx-registered effect: input shell, slash
   * controller, popup, plugin stores, listeners), the session-keyed slot
   * stores, and the Session instance itself — the host session log is the
   * durable truth, a reopen lazily rebuilds and backfills via open().
   */
  private dropScope(id: SessionId, record: ScopeRecord): void {
    void record.fiber.dispose()
    // Release the Session's dispatch point with the scope it belongs to (a
    // surviving instance — the live Intent — rebinds when resolve re-mints).
    record.session.unbindScope()
    // Optional lookup: slots and sessions are sibling services with no
    // declared dependency; a slots-less boot (object-layer tests) skips.
    this.rootCtx.get('slots')?.pruneStoreScope(id)
    this.manager.drop(id)
  }

  /** Run deferred teardowns whose session is no longer staged (called when the stage moves). */
  private sweepDeferred(): void {
    for (const id of [...this.deferredRemovals]) {
      /* v8 ignore next -- defensive: only the staged id ever defers, and every
       * stage move sweeps first, so the set cannot contain the id the stage just
       * moved to; kept as a guard against future extra sweep call sites. */
      if (id === this.watched) continue
      // Eligible again? (A re-added id cancels the deferred teardown.)
      if (this.eligible(id)) {
        this.deferredRemovals.delete(id)
        continue
      }
      const record = this.scopes.get(id)
      this.deferredRemovals.delete(id)
      /* v8 ignore next -- defensive: prune deletes a scope and its deferral
       * together, so a deferred id always still owns its record; kept so a
       * future teardown path cannot double-dispose. */
      if (record !== undefined) {
        this.scopes.delete(id)
        this.dropScope(id, record)
      }
    }
  }
}
