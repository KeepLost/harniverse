/**
 * Concrete session-query service with SQLite FTS5 over the live-preferred corpus.
 *
 * @module @deepseek-ai/dsh-session-query-sqlite
 */

import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isAbsolute } from 'node:path'
import { Context, Service, type Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { isSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { foldSessionTitle } from '@deepseek-ai/dsh-session-title'
import type { SessionTitleSnapshot } from '@deepseek-ai/dsh-session-title'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionPersistenceRevision,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import SessionQueryEngine, {
  SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY,
  SESSION_QUERY_READ_WINDOW_MAX,
  SessionQueryError,
  SessionSearchCursor,
  EMPTY_USAGE_FOLD_STATE,
  assertSessionHeadersCompatible,
  buildSessionEventSearchDocumentsFrom,
  classifySessionEventSurface,
  createUsageFold,
  encodeUsageCursor,
  normalizeUsageReadRequest,
  normalizeUsageSummaryRequest,
} from '@deepseek-ai/dsh-session-query'
import type {
  Config as SessionQueryConfig,
  SessionEventSearchHit,
  SessionEventSearchPage,
  SessionEventSearchRequest,
  SessionEventSurface,
  SessionEventSurfaceClassifier,
  SessionFindHit,
  SessionFindRequest,
  SessionMatchMode,
  SessionSearchExecContext,
  SessionSearchHit,
  SessionSearchCursor as SessionSearchCursorValue,
  SessionSearchPage,
  SessionSearchRequest,
  SessionTitleObservationResult,
  SessionUsageReadPage,
  SessionUsageReadRequest,
  SessionUsageSummaryPage,
  SessionUsageSummaryRequest,
} from '@deepseek-ai/dsh-session-query'
import {
  INDEX_SLICE_EVENTS,
  boundaryOf,
  deleteSessionIndex,
  discardStagedRows,
  finalizeSession,
  inTransaction,
  listSessionIndexRows,
  parseUsageState,
  readIndexedTitles,
  readSessionIndexRow,
  relabelSessionRows,
  replaceSessionFlags,
  stageSlice,
  type SessionFlag,
  type SessionIndexRow,
} from './indexing.ts'
import { countPendingUsageSessions, cumulativeUsage, readUsageSlice, summarizeUsage } from './usage-query.ts'
import {
  SessionQueryIndexLockedError,
  openSearchDatabase,
  type JournalMode,
} from './schema.ts'
import {
  type NormalizedEventRequest,
  type NormalizedFindRequest,
  type NormalizedSessionRequest,
  type SqlWhere,
  FTS_HIGHLIGHT_END,
  FTS_HIGHLIGHT_START,
  assertFts5OuterPredicateCount,
  assertPortableBindingCount,
  buildActivityWhere,
  buildEventWhere,
  buildSessionWhere,
  ftsTermList,
  makeSnippet,
  normalizeEventRequest,
  normalizeFindRequest,
  normalizeSessionRequest,
  quoteFtsData,
  relevanceExpression,
  requestFingerprint,
  ngramFtsText,
  SQLITE_MAX_PAGE_LIMIT,
} from './query.ts'

export {
  SESSION_QUERY_SQLITE_APPLICATION_ID,
  SESSION_QUERY_SQLITE_SCHEMA_VERSION,
  type JournalMode,
} from './schema.ts'

/** Boot-context slot for a launcher-owned absolute path to this process's derived query index. */
export const SESSION_QUERY_SQLITE_PATH_KEY = 'launcherSessionQueryPath'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Launcher-owned absolute path to this process's disposable derived query index. */
    launcherSessionQueryPath?: string
  }
}

/** Default result page size. */
export const SESSION_QUERY_SQLITE_DEFAULT_LIMIT = 20
/** Maximum accepted result page size. */
export const SESSION_QUERY_SQLITE_MAX_LIMIT = 100
/** Default maximum snippet length in Unicode code points. */
export const SESSION_QUERY_SQLITE_SNIPPET_CHARS = 240

// One transient source change gets a retry; repeated churn fails rather than monopolizing the queue.
const STABLE_OBSERVATION_ATTEMPTS = 2

/** SQLite module/handle opening phase; `never` disables indexed discovery/search. */
export type OpenAt = 'startup' | 'first-search' | 'never'

/** Combined session-query configuration backed by SQLite discovery and full-text search. */
export interface Config extends SessionQueryConfig {
  /**
   * Derived-index location. `:memory:` keeps an ephemeral index, an absolute
   * path is opened as given, and any other value names a file under
   * `session-query/` in the harness home. A file-backed index is owned by one
   * connection at a time: a service that finds the file owned elsewhere uses
   * an in-memory index instead. Missing directories and database files are
   * created owner-only on POSIX filesystems; existing modes are preserved.
   */
  path: string
  /**
   * Open the SQLite module and handle at service activation or the first
   * indexed discovery, search, or usage read, or `never` to disable them:
   * inherited exact reads, filters, and traces stay available, while
   * `findSessions`, `searchSessions`, and `searchEvents` fail with
   * `SESSION_QUERY_SEARCH_DISABLED`, the usage reads fail with
   * `SESSION_QUERY_USAGE_UNAVAILABLE`, and SQLite is never imported or opened.
   * Defaults to `startup`.
   */
  openAt?: OpenAt
  /** SQLite journal mode. Defaults to `wal`. */
  journalMode?: JournalMode
  /** Page size when a request omits `limit`. At most `Number.MAX_SAFE_INTEGER - 1`; defaults to 20. */
  defaultLimit?: number
  /** Largest accepted page size. At most `Number.MAX_SAFE_INTEGER - 1`; defaults to 100. */
  maxLimit?: number
  /** Maximum snippet length in Unicode code points. Defaults to 240. */
  snippetChars?: number
  /** Maximum concurrent persisted-log inspections in one inherited batch read. Defaults to 4. */
  persistedInspectConcurrency?: number
}

interface ResolvedConfig {
  path: string
  openAt: OpenAt
  journalMode: JournalMode
  defaultLimit: number
  maxLimit: number
  snippetChars: number
  readWindowMax: number
  persistedInspectConcurrency: number
}

/** Where the handle actually lives: the configured path, or memory when that path was owned elsewhere. */
interface OpenedIndex {
  db: DatabaseSync
  lockedPath: string | undefined
}

interface LiveObservation {
  fingerprint: string
  persisted: boolean
}

interface ObservedPersistedSession {
  header: SessionHeader
  revision: SessionPersistenceRevision
}

interface PersistenceBinding {
  readonly identity: symbol
  readonly service?: SessionPersistence
}

interface SessionHeaderRow {
  session_id: string
  version: number
  created_at: number
  cwd: string | null
  parent_session: string | null
  seed_length: number | null
  delegation_depth: number | null
  agent_preset: string | null
}

interface ScoredRow extends SessionHeaderRow {
  rid: number
  live: number
  persisted: number
  seq: number
  type: string
  time: number
  surface: string
  /** Distinct indexed query terms this event holds. */
  term_count: number
  /** Distinct indexed query terms the scoped events of this session hold. */
  term_coverage: number
  /** FTS5 bm25 of this event for the query; a lower rank is a stronger match. */
  rank: number
}

interface SearchRow extends ScoredRow {
  body: string
}

interface FindRow extends SessionHeaderRow {
  live: number
  persisted: number
  title: string | null
  latest_activity_at: number | null
  matched_activity_at: number | null
}

interface CursorPayload {
  version: 1
  instance: string
  scope: 'find' | 'sessions' | 'events'
  fingerprint: string
  generation: string
  offset: number
}

/** One source an indexing pass reads from: a live session, or a detached persisted log. */
type IndexedSource =
  | {
    kind: 'live'
    header: SessionHeader
    session: Session
    revision?: SessionPersistenceRevision
  }
  | {
    kind: 'persisted'
    header: SessionHeader
    events: readonly SessionEvent[]
    revision: SessionPersistenceRevision
  }

/** Concrete SQLite owner of the combined `ctx.sessionQuery` service. */
export class SqliteSessionQueryEngine extends SessionQueryEngine {
  static override inject = ['sessions']

  static Config: z<Config> = z.object({
    path: z.string().required(),
    openAt: z.union(['startup', 'first-search', 'never'] as const).default('startup'),
    journalMode: z.union(['wal', 'delete', 'truncate', 'persist'] as const).default('wal'),
    defaultLimit: z.number().step(1).min(1).max(SQLITE_MAX_PAGE_LIMIT).default(SESSION_QUERY_SQLITE_DEFAULT_LIMIT),
    maxLimit: z.number().step(1).min(1).max(SQLITE_MAX_PAGE_LIMIT).default(SESSION_QUERY_SQLITE_MAX_LIMIT),
    snippetChars: z.number().step(1).min(1).default(SESSION_QUERY_SQLITE_SNIPPET_CHARS),
    readWindowMax: z.number().step(1).min(0).default(SESSION_QUERY_READ_WINDOW_MAX),
    persistedInspectConcurrency: z.number()
      .step(1)
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY),
  })

  /** Validated and defaulted backend configuration. */
  readonly config: ResolvedConfig

  private readonly _instance = randomUUID()
  private _ready: Promise<void> | undefined
  private _db: DatabaseSync | undefined
  private _persistenceBinding: PersistenceBinding = { identity: Symbol() }
  private _lastPersistenceIdentity: symbol | undefined
  /** Binding that validated each persisted row in this process; rows this process never validated are trusted by revision. */
  private readonly _validatedBindings = new Map<SessionId, symbol>()
  private _persistenceEpoch = 0
  private _globalGeneration = 0
  private _usageEpoch = ''
  /** When this engine instance started serving: the zero a cumulative usage snapshot counts from. */
  private readonly _startedAt = Date.now()
  private _tail: Promise<void> = Promise.resolve()
  private _closed = false
  private _closePromise: Promise<void> | undefined
  private readonly _optionalPersistenceFiber: Fiber

  constructor(ctx: Context, config: Config) {
    // The assignment expression resolves before the base constructor can
    // register `ctx.sessionQuery`; keep that same validated value afterward.
    super(ctx, config = resolveConfig(config))
    this.config = config as ResolvedConfig
    this._optionalPersistenceFiber = ctx.inject(['sessionPersistence'], (childCtx: Context) => {
      const service = childCtx.sessionPersistence
      const binding = { identity: Symbol(), service }
      this._persistenceBinding = binding
      childCtx.effect(() => () => {
        /* v8 ignore next -- a stale optional-service disposer cannot clear a replacement */
        if (this._persistenceBinding !== binding) return
        this._persistenceBinding = { identity: Symbol() }
      }, 'sessionQuerySqlite.persistenceBinding')
    })
    ctx.effect(() => {
      return () => this._optionalPersistenceFiber.dispose()
    }, 'sessionQuerySqlite.optionalPersistence')
    ctx.effect(() => async () => this.close(), 'sessionQuerySqlite.close')
  }

  /** Open eagerly only when activation owns the configured readiness boundary. */
  protected async [Service.init](): Promise<void> {
    if (this.config.openAt === 'startup') await this._ensureReady(undefined)
  }

  override async searchSessions(
    request: SessionSearchRequest,
    exec?: SessionSearchExecContext,
  ): Promise<SessionSearchPage<SessionSearchHit>> {
    this._assertSearchEnabled()
    const normalized = normalizeSessionRequest(request, this.config)
    const signal = exec?.signal
    return this._serialized(signal, async () => {
      await this._ensureReady(signal)
      await this._reconcile(signal)
      assertNotAborted(signal)
      const generation = String(this._globalGeneration)
      const fingerprint = requestFingerprint(normalized)
      const offset = normalized.cursor === undefined
        ? 0
        : decodeCursor(normalized.cursor, this._instance, 'sessions', fingerprint, generation)
      const rows = this._querySessions(normalized, offset)
      const anchors = ftsTermList(ngramFtsText(normalized.query))
      return page(rows, normalized.limit, row => this._sessionHit(row, anchors), cursorOffset => encodeCursor({
        version: 1,
        instance: this._instance,
        scope: 'sessions',
        fingerprint,
        generation,
        offset: cursorOffset,
      }), offset)
    })
  }

  override async findSessions(
    request: SessionFindRequest,
    exec?: SessionSearchExecContext,
  ): Promise<SessionSearchPage<SessionFindHit>> {
    this._assertSearchEnabled()
    const normalized = normalizeFindRequest(request, this.config)
    const signal = exec?.signal
    return this._serialized(signal, async () => {
      await this._ensureReady(signal)
      await this._reconcile(signal)
      assertNotAborted(signal)
      const generation = String(this._globalGeneration)
      const fingerprint = requestFingerprint(normalized)
      const offset = normalized.cursor === undefined
        ? 0
        : decodeCursor(normalized.cursor, this._instance, 'find', fingerprint, generation)
      const rows = this._queryFind(normalized, offset)
      return page(rows, normalized.limit, row => this._findHit(row), cursorOffset => encodeCursor({
        version: 1,
        instance: this._instance,
        scope: 'find',
        fingerprint,
        generation,
        offset: cursorOffset,
      }), offset)
    })
  }

  override async searchEvents(
    request: SessionEventSearchRequest,
    exec?: SessionSearchExecContext,
  ): Promise<SessionEventSearchPage> {
    this._assertSearchEnabled()
    const normalized = normalizeEventRequest(request, this.config)
    const signal = exec?.signal
    return this._serialized(signal, async () => {
      await this._ensureReady(signal)
      await this._reconcile(signal)
      assertNotAborted(signal)
      const target = this._targetObservation(normalized.sessionId)
      const fingerprint = requestFingerprint(normalized)
      const offset = normalized.cursor === undefined
        ? 0
        : decodeCursor(normalized.cursor, this._instance, 'events', fingerprint, target.generation)
      const rows = this._queryEvents(normalized, offset)
      const anchors = ftsTermList(ngramFtsText(normalized.query))
      return {
        session: target.header,
        ...page(rows, normalized.limit, row => this._eventHit(row, anchors), cursorOffset => encodeCursor({
          version: 1,
          instance: this._instance,
          scope: 'events',
          fingerprint,
          generation: target.generation,
          offset: cursorOffset,
        }), offset),
      }
    })
  }

  /**
   * Read the usage ledger after a cursor, after bringing it up to the corpus.
   *
   * Rows are immutable and keyed by `(sessionId, seq)`. A cursor of a ledger
   * that was rebuilt restarts at the first row, so a reader that keys its
   * records re-reads idempotently; sessions removed since the cursor are
   * reported as deletions.
   */
  override async readUsage(
    request: SessionUsageReadRequest,
    exec?: SessionSearchExecContext,
  ): Promise<SessionUsageReadPage> {
    this._assertUsageEnabled()
    const normalized = normalizeUsageReadRequest(request)
    const signal = exec?.signal
    return this._serialized(signal, async () => {
      await this._ensureReady(signal)
      await this._reconcile(signal)
      assertNotAborted(signal)
      const db = this._requireDb()
      const slice = readUsageSlice(db, normalized, this._usageEpoch)
      return {
        rows: slice.rows,
        deletions: slice.deletions,
        pendingSessions: countPendingUsageSessions(db),
        ...slice.next === undefined ? {} : { nextCursor: encodeUsageCursor(slice.next) },
        ...slice.restarted ? { restarted: true as const } : {},
      }
    })
  }

  /** Summarize the usage ledger — one family's windowed groups, or the cumulative snapshot — after bringing it up to the corpus. */
  override async summarizeUsage(
    request: SessionUsageSummaryRequest,
    exec?: SessionSearchExecContext,
  ): Promise<SessionUsageSummaryPage> {
    this._assertUsageEnabled()
    const normalized = normalizeUsageSummaryRequest(request)
    const signal = exec?.signal
    return this._serialized(signal, async () => {
      await this._ensureReady(signal)
      await this._reconcile(signal)
      assertNotAborted(signal)
      const db = this._requireDb()
      const pendingSessions = countPendingUsageSessions(db)
      return 'cumulative' in normalized
        ? cumulativeUsage(db, this._startedAt, pendingSessions)
        : summarizeUsage(db, normalized, pendingSessions)
    })
  }

  /**
   * Refuse the usage reads under `openAt: 'never'` before any request
   * normalization or SQLite work, on the same terms as indexed search.
   */
  private _assertUsageEnabled(): void {
    if (this.config.openAt !== 'never') return
    throw new SessionQueryError(
      'the usage ledger is unavailable: this deployment configures the session-query index with openAt "never"',
      'SESSION_QUERY_USAGE_UNAVAILABLE',
    )
  }

  /**
   * Fold titles from the index for the sessions it can vouch for, and from the
   * corpus for everything else.
   *
   * An indexed title is current while a live session still matches its indexed
   * fingerprint, or while a cold session's stored revision still matches its
   * indexed one. Without an open index nothing is read from it, so `openAt`
   * keeps deferring SQLite to the first indexed search.
   */
  override async readTitleSnapshots(
    sessionIds: readonly SessionId[],
    signal?: AbortSignal,
  ): Promise<SessionTitleObservationResult[]> {
    const db = this._closed ? undefined : this._db
    if (db === undefined) return super.readTitleSnapshots(sessionIds, signal)
    const unique = [...new Set(sessionIds)]
    const titles = readIndexedTitles(db)
    const persistence = this._persistenceBinding.service
    const results = new Map<SessionId, SessionTitleObservationResult>()
    const pending: SessionId[] = []
    const stored: Array<{
      row: SessionIndexRow
      revisions: Promise<ReadonlyMap<SessionId, SessionPersistenceRevision>>
    }> = []
    let revisions: Promise<ReadonlyMap<SessionId, SessionPersistenceRevision>> | undefined
    for (const sessionId of unique) {
      const row = readSessionIndexRow(db, sessionId)
      const live = this.ctx.sessions.get(sessionId)
      if (row?.complete !== 1) {
        pending.push(sessionId)
      } else if (live !== undefined) {
        if (row.fingerprint === liveFingerprint(live)) results.set(sessionId, indexedTitle(sessionId, row, titles.get(sessionId)))
        else pending.push(sessionId)
      } else if (persistence !== undefined && row.origin === 'persisted') {
        // A listing the store refuses leaves these titles to the corpus
        // projection, which reports the failure per session.
        revisions ??= persistence.listSnapshots(signal).then(listCurrentRevisions, (_error: unknown) => {
          signal?.throwIfAborted()
          return new Map<SessionId, SessionPersistenceRevision>()
        })
        stored.push({ row, revisions })
      } else {
        pending.push(sessionId)
      }
    }
    for (const { row, revisions: listed } of stored) {
      if (row.revision === (await listed).get(row.id)) results.set(row.id, indexedTitle(row.id, row, titles.get(row.id)))
      else pending.push(row.id)
    }
    const observed = pending.length === 0 ? [] : await super.readTitleSnapshots(pending, signal)
    for (const result of observed) results.set(result.sessionId, result)
    return unique.map(sessionId => results.get(sessionId) as SessionTitleObservationResult)
  }

  /** Close the database after every accepted operation reaches quiescence. */
  close(): Promise<void> {
    this._closePromise ??= this._close()
    return this._closePromise
  }

  /**
   * Refuse indexed discovery/search under `openAt: 'never'` before any request
   * normalization or SQLite work, so a disabled deployment never imports
   * node:sqlite, opens the index, or observes sources.
   */
  private _assertSearchEnabled(): void {
    if (this.config.openAt !== 'never') return
    throw new SessionQueryError(
      'session search is disabled: this deployment configures the session-query index with openAt "never"',
      'SESSION_QUERY_SEARCH_DISABLED',
    )
  }

  private async _close(): Promise<void> {
    this._closed = true
    await this._tail
    if (this._ready !== undefined) {
      try {
        await this._ready
      } catch {
        // Opening already closed a partially-created handle; disposal only waits.
      }
    }
    this._db?.close()
    this._db = undefined
  }

  private async _open(): Promise<void> {
    const opened = await this._openIndex()
    const db = opened.db
    this._db = db
    if (opened.lockedPath !== undefined) {
      this.ctx.logger.warn(
        `session-search index "${opened.lockedPath}" is owned by another connection; this process uses an in-memory index`,
      )
    }
    const state = db.prepare(
      'SELECT global_generation, usage_epoch FROM search_state WHERE singleton = 1',
    ).get() as { global_generation: number; usage_epoch: string }
    this._globalGeneration = state.global_generation
    this._usageEpoch = state.usage_epoch
  }

  /**
   * Open the configured index, or an in-memory one when another connection
   * owns the file for as long as this service lives.
   */
  private async _openIndex(): Promise<OpenedIndex> {
    const path = this.config.path
    try {
      return { db: await openSearchDatabase(path, this.config.journalMode), lockedPath: undefined }
    } catch (error: unknown) {
      if (!(error instanceof SessionQueryIndexLockedError)) throw error
      return { db: await openSearchDatabase(':memory:', this.config.journalMode), lockedPath: error.path }
    }
  }

  private async _ensureReady(signal: AbortSignal | undefined): Promise<void> {
    this._ready ??= this._open()
    try {
      await waitWithAbort(this._ready, signal)
    } catch (error: unknown) {
      if (isAbort(error)) throw error
      throw new SessionQueryError(
        `session-search SQLite index failed to open: ${errorMessage(error)}`,
        'SESSION_QUERY_INDEX_FAILED',
        { cause: error },
      )
    }
  }

  private async _serialized<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    if (this._isClosed()) throw indexClosed()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const prior = this._tail
    this._tail = prior.then(() => gate)
    try {
      await waitWithAbort(prior, signal)
    } catch (error: unknown) {
      release()
      throw error
    }
    if (this._isClosed()) {
      release()
      throw indexClosed()
    }
    try {
      assertNotAborted(signal)
      return await operation()
    } finally {
      release()
    }
  }

  /**
   * Bring the index up to the live-preferred corpus and return the binding it
   * was observed under.
   *
   * Each changed session is indexed as soon as it is observed: the pass
   * extends the session's rows with the events appended since they were
   * written, rebuilds them when the log is not that extension, commits every
   * staged slice, and publishes a session only once its rows are whole, so an
   * aborted or failed pass keeps its progress for the next search.
   */
  private async _reconcile(signal: AbortSignal | undefined): Promise<PersistenceBinding> {
    assertNotAborted(signal)
    for (let attempt = 0; attempt < STABLE_OBSERVATION_ATTEMPTS; attempt += 1) {
      assertNotAborted(signal)
      const binding = this._persistenceBinding
      const persistence = binding.service
      const initiallyLive = new Set(this.ctx.sessions.list().map(session => session.id))
      let persisted = new Map<SessionId, ObservedPersistedSession>()
      if (persistence !== undefined) {
        try {
          const before = await persistence.listSnapshots(signal)
          assertNotAborted(signal)
          persisted = materializePersistenceSnapshots(before)
          const rows = this._sessionRows()
          for (const entry of persisted.values()) {
            // Skip work already shadowed by a live owner. `inspect()` is
            // non-mutating, so an owner attaching after this check cannot cause
            // crash-repair side effects; the live-membership retry below makes
            // the returned observation live-preferred.
            if (this.ctx.sessions.get(entry.header.id) !== undefined) continue
            if (this._isCurrentPersisted(rows.get(entry.header.id), entry.revision, binding.identity)) continue
            assertNotAborted(signal)
            const loaded = await persistence.inspect(entry.header.id, signal)
            assertNotAborted(signal)
            assertSessionHeadersCompatible(entry.header, loaded.meta)
            await this._ensureIndexed({ kind: 'persisted', header: loaded.meta, events: loaded.events, revision: entry.revision }, signal)
            this._validatedBindings.set(entry.header.id, binding.identity)
          }
          assertNotAborted(signal)
          const afterSnapshots = await persistence.listSnapshots(signal)
          assertNotAborted(signal)
          const after = materializePersistenceSnapshots(afterSnapshots)
          if (!samePersistenceSnapshots(persisted, after)) continue
          if (this._persistenceBinding !== binding) continue
        } catch (error: unknown) {
          if (isAbort(error) || signal?.aborted) {
            throw new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED', {
              cause: error,
            })
          }
          if (this._persistenceBinding !== binding) continue
          if (error instanceof SessionQueryError) throw error
          throw new SessionQueryError(
            `session-search persistence observation failed: ${errorMessage(error)}`,
            'SESSION_QUERY_PERSISTENCE_FAILED',
            { cause: error },
          )
        }
      }
      const live = new Map<SessionId, LiveObservation>()
      const rows = this._sessionRows()
      for (const session of this.ctx.sessions.list()) {
        const fingerprint = liveFingerprint(session)
        const row = rows.get(session.id)
        // An unchanged fingerprint means the indexed rows are current: skip
        // the whole indexing pass.
        if (row?.complete === 1 && row.fingerprint === fingerprint) {
          live.set(session.id, { fingerprint, persisted: persisted.has(session.id) })
          continue
        }
        const durable = persisted.get(session.id)
        if (durable !== undefined) assertSessionHeadersCompatible(session.header, durable.header)
        assertNotAborted(signal)
        await this._ensureIndexed({
          kind: 'live',
          header: session.header,
          session,
          ...durable === undefined ? {} : { revision: durable.revision },
        }, signal)
        live.set(session.id, { fingerprint, persisted: persisted.has(session.id) })
      }
      if (!sameSessionIds(initiallyLive, live)) continue
      this._settle(persistence !== undefined, live, persisted, signal)
      return binding
    }
    throw new SessionQueryError(
      'session-search persistence observation did not stabilize after one retry',
      'SESSION_QUERY_PERSISTENCE_FAILED',
    )
  }

  private _sessionRows(): Map<SessionId, SessionIndexRow> {
    return new Map(listSessionIndexRows(this._requireDb()).map(row => [row.id, row]))
  }

  /**
   * Whether a cold persisted session's rows already reflect `revision`.
   *
   * Rows this process validated under a different persistence binding are
   * re-read once, because a replacement store may report the same opaque
   * revision for different content. Rows a previous process wrote are trusted
   * by revision.
   */
  private _isCurrentPersisted(row: SessionIndexRow | undefined, revision: SessionPersistenceRevision, identity: symbol): boolean {
    if (row === undefined || row.complete !== 1 || row.origin !== 'persisted' || row.revision !== revision) return false
    const validatedBy = this._validatedBindings.get(row.id)
    return validatedBy === undefined || validatedBy === identity
  }

  /**
   * Forget the sessions no source owns any more, record which complete
   * sessions this connection can see, and retire cursors across a store switch.
   *
   * A persisted session keeps its rows while persistence is unmounted; they
   * stay hidden until a store lists the session again.
   */
  private _settle(
    persistenceVisible: boolean,
    live: ReadonlyMap<SessionId, LiveObservation>,
    persisted: ReadonlyMap<SessionId, ObservedPersistedSession>,
    signal: AbortSignal | undefined,
  ): void {
    assertNotAborted(signal)
    const db = this._requireDb()
    const visible = (row: SessionIndexRow): boolean => live.has(row.id)
      || (persistenceVisible && persisted.has(row.id))
    const retained = (row: SessionIndexRow): boolean => visible(row)
      || (!persistenceVisible && row.origin === 'persisted')
    const rows = listSessionIndexRows(db)
    const obsolete = rows.filter(row => !retained(row))
    if (obsolete.length > 0) {
      const deletedAt = Date.now()
      inTransaction(db, () => {
        for (const row of obsolete) deleteSessionIndex(db, row.id, deletedAt)
        if (obsolete.some(row => row.complete === 1)) this._bumpGeneration(db)
      })
      for (const row of obsolete) this._validatedBindings.delete(row.id)
    }
    const flags: SessionFlag[] = []
    for (const row of rows) {
      if (row.complete !== 1 || !visible(row)) continue
      flags.push({
        id: row.id,
        live: live.has(row.id) ? 1 : 0,
        persisted: persisted.has(row.id) ? 1 : 0,
        lastSeq: row.last_seq,
      })
    }
    inTransaction(db, () => {
      replaceSessionFlags(db, flags)
    })
    const pointerChanged = this._lastPersistenceIdentity !== undefined
      && this._lastPersistenceIdentity !== this._persistenceBinding.identity
    if (pointerChanged) {
      this._globalGeneration += 1
      this._persistenceEpoch += 1
    }
    this._lastPersistenceIdentity = this._persistenceBinding.identity
  }

  /** Advance the durable generation counter; callers owe the write a transaction. */
  private _bumpGeneration(db: DatabaseSync): number {
    this._globalGeneration += 1
    db.prepare('UPDATE search_state SET global_generation = ? WHERE singleton = 1').run(this._globalGeneration)
    return this._globalGeneration
  }

  /**
   * Index one session from its current source.
   *
   * The session's log is append-only, so when the last staged event still
   * matches the source the pass indexes only the events after it; otherwise it
   * discards the staged suffix, or the whole session when even the visible
   * state is no longer a prefix, and starts over. Events are staged in slices
   * read from the source as the pass reaches them and committed one slice at a
   * time, and the session becomes visible with the last: the stored prefix of
   * a resumed session streams once and is never held beside the rows it
   * produces.
   */
  private async _ensureIndexed(source: IndexedSource, signal: AbortSignal | undefined): Promise<void> {
    const db = this._requireDb()
    try {
      await this._indexSource(db, source, signal)
    } catch (error: unknown) {
      if (error instanceof SessionQueryError) throw error
      throw new SessionQueryError(
        `session-search reconciliation failed: ${errorMessage(error)}`,
        'SESSION_QUERY_INDEX_FAILED',
        { cause: error },
      )
    }
  }

  private async _indexSource(db: DatabaseSync, source: IndexedSource, signal: AbortSignal | undefined): Promise<void> {
    const session = source.kind === 'live' ? source.session : undefined
    const fingerprint = session === undefined ? null : liveFingerprint(session)
    const revision = source.revision ?? null
    const existing = readSessionIndexRow(db, source.header.id)
    let rebuild = false
    let discardFrom: SessionIndexRow | undefined
    let startSeq = 0
    if (existing !== undefined && existing.staged_last_seq >= 0) {
      if (this._extends(source, existing.staged_last_seq, existing.staged_boundary)) {
        startSeq = existing.staged_last_seq + 1
      } else if (existing.complete === 1 && this._extends(source, existing.last_seq, existing.boundary)) {
        discardFrom = existing
        startSeq = existing.last_seq + 1
      } else {
        rebuild = true
      }
    }
    const row = rebuild ? undefined : existing
    const endSeq = source.kind === 'live' ? source.session.seq : source.events.length

    // Without a replacement since the rows were labeled, an appended event is
    // current while it stays on the surface and log-only otherwise, so a live
    // session's own surface labels the events. Otherwise every label derives
    // again: a live session classifies each event as its log streams, and a
    // persisted log folds once.
    const nodes = session !== undefined && row !== undefined && row.replacements === session.surface.replaceGeneration
      ? new Set(session.surface.nodes)
      : undefined
    let surfaceOf: (event: SessionEvent) => SessionEventSurface | undefined
    // Labels for the rows this pass leaves in place, which an earlier pass may have labeled differently.
    let classifyAll: SessionEventSurfaceClassifier | undefined
    let replacements: number
    // A fresh or rebuilt session takes the title of its whole log; an extended
    // one keeps its title unless the indexed events carry a newer title event.
    let title: SessionTitleSnapshot | undefined
    let retainTitle: boolean
    if (nodes !== undefined && session !== undefined) {
      replacements = session.surface.replaceGeneration
      surfaceOf = event => (nodes.has(event.seq) ? 'current' : undefined)
      title = liveTitle(session, startSeq)
      retainTitle = title === undefined
    } else if (source.kind === 'persisted') {
      const fold = classifySessionEventSurface(source.events)
      replacements = fold.replacements
      surfaceOf = event => fold.surfaceBySeq.get(event.seq)
      classifyAll = seq => fold.surfaceBySeq.get(seq)
      title = foldSessionTitle(row === undefined ? source.events : source.events.slice(startSeq))
      retainTitle = row !== undefined && title === undefined
    } else {
      const current = new Set(source.session.surface.nodes)
      replacements = source.session.surface.replaceGeneration
      surfaceOf = event => (current.has(event.seq) ? 'current' : isSurfaceEvent(event) ? 'shadowed' : undefined)
      // Only rows below the indexed range stay in place, so only they need their labels again.
      if (row !== undefined) {
        const labeled = new Map<number, SessionEventSurface>()
        source.session.readEvents(0, startSeq, (event) => {
          const surface = surfaceOf(event)
          if (surface !== undefined) labeled.set(event.seq, surface)
        })
        classifyAll = seq => labeled.get(seq)
      }
      title = liveTitle(source.session, row === undefined ? 0 : startSeq)
      retainTitle = row !== undefined && title === undefined
    }

    // The usage fold resumes from the state the rows this pass extends ended
    // with: the staged state of an extension, the visible state of a pass that
    // discards a stale suffix, and nothing for a pass over the whole log.
    const usage = createUsageFold(source.header, startSeq === 0 || row === undefined
      ? EMPTY_USAGE_FOLD_STATE
      : parseUsageState(discardFrom === undefined ? row.usage_open_staged : row.usage_open_visible))
    let applied = false
    let relabeled = 0
    const prepare = (): void => {
      if (applied) return
      applied = true
      if (rebuild) deleteSessionIndex(db, source.header.id)
      else if (discardFrom !== undefined) discardStagedRows(db, source.header.id, discardFrom)
      if (classifyAll !== undefined && row !== undefined && row.replacements !== replacements) {
        relabeled = relabelSessionRows(db, source.header.id, classifyAll, replacements)
        if (row.complete === 1 && relabeled > 0) this._bumpGeneration(db)
      }
    }
    let staged: readonly SessionEvent[] = []
    for (let sliceFrom = startSeq; sliceFrom < endSeq; sliceFrom += INDEX_SLICE_EVENTS) {
      if (sliceFrom > startSeq) {
        await yieldThread()
        assertNotAborted(signal)
      }
      const events = indexedSlice(source, sliceFrom, Math.min(sliceFrom + INDEX_SLICE_EVENTS, endSeq))
      // The loop bound proves the slice holds at least one event.
      // oxlint-disable-next-line typescript/no-non-null-assertion
      const last = events.at(-1)!
      const labels = new Map(events.map(event => [event.seq, surfaceOf(event)]))
      inTransaction(db, () => {
        prepare()
        stageSlice(db, {
          header: source.header,
          origin: source.kind,
          revision,
          fingerprint,
          replacements,
          events,
          documents: buildSessionEventSearchDocumentsFrom(source.header.id, events, 0, seq => labels.get(seq)),
          stagedLastSeq: last.seq,
          stagedBoundary: boundaryOf(last),
          usage: { rows: events.flatMap(event => usage.push(event)), state: usage.state() },
        })
      })
      staged = events
    }
    const finalEvent = staged.length > 0 ? staged.at(-1) : eventAt(source, endSeq - 1)
    const finalBoundary = finalEvent === undefined ? '' : boundaryOf(finalEvent)
    const visibleBefore = row?.complete === 1 ? row : undefined
    const visibleChanged = visibleBefore === undefined
      || relabeled > 0
      || visibleBefore.last_seq !== endSeq - 1
      || visibleBefore.boundary !== finalBoundary
    inTransaction(db, () => {
      prepare()
      const generation = visibleBefore !== undefined && !visibleChanged
        ? visibleBefore.generation
        : this._bumpGeneration(db)
      finalizeSession(db, {
        header: source.header,
        origin: source.kind,
        revision,
        fingerprint,
        lastSeq: endSeq - 1,
        boundary: finalBoundary,
        replacements,
        generation,
        retainTitle,
        title,
        // An open step of a cold or idle session never continues, so the log
        // end settles it; a running session settles it with its next events.
        usage: {
          rows: usage.finish(source.kind === 'persisted' || !this._isRunning(source.header.id)),
          state: usage.state(),
        },
      })
    })
  }

  /** Whether a live session's agent is mid-turn. */
  private _isRunning(sessionId: SessionId): boolean {
    const agents = this.ctx.get('agents') as { get(id: SessionId): { status: string } | undefined } | undefined
    return agents?.get(sessionId)?.status === 'running'
  }

  /** Whether the source still starts with the event a previous pass last indexed. */
  private _extends(source: IndexedSource, lastSeq: number, boundary: string): boolean {
    const event = eventAt(source, lastSeq)
    return event !== undefined && event.seq === lastSeq && boundaryOf(event) === boundary
  }

  private _querySessions(request: NormalizedSessionRequest, offset: number): SearchRow[] {
    const terms = this._indexedQueryTerms(request.query)
    const sessionWhere = buildSessionWhere(request.sessionFilters)
    const eventWhere = buildEventWhere(request.eventFilters)
    assertFts5OuterPredicateCount(sessionWhere.predicateCount + eventWhere.predicateCount)
    const scored = scoredDocumentsSql(
      matchExpression(request.query, request.match), terms, sessionWhere, eventWhere, undefined,
    )
    const bindings = [...scored.params, request.limit + 1, offset]
    assertPortableBindingCount(bindings.length)
    // The browser fixture mirrors these rank keys in
    // `packages/client/connection/src/client/fixture.ts`; update both together.
    return this._requireDb().prepare(`
      ${scored.sql}, page AS (
        SELECT * FROM (
          SELECT *, ROW_NUMBER() OVER (
            PARTITION BY session_id
            ORDER BY term_count DESC, rank ASC, time DESC, seq DESC
          ) AS event_rank
          FROM scored
        )
        WHERE event_rank = 1
        ORDER BY term_coverage DESC, rank ASC, time DESC, session_id ASC, seq DESC
        LIMIT ? OFFSET ?
      )
      SELECT page.*, COALESCE(r.raw_text, d.text) AS body
      FROM page
      JOIN doc_rows AS r ON r.rid = page.rid
      JOIN docs AS d ON d.rowid = page.rid
      ORDER BY page.term_coverage DESC, page.rank ASC, page.time DESC, page.session_id ASC, page.seq DESC
    `).all(...bindings) as unknown as SearchRow[]
  }

  private _queryFind(request: NormalizedFindRequest, offset: number): FindRow[] {
    const sessionWhere = buildSessionWhere(request.sessionFilters)
    const activityWhere = buildActivityWhere(request.activity)
    const selected = selectedFindSql(request.title, sessionWhere, activityWhere)
    const bindings = [...selected.params, request.limit + 1, offset]
    assertPortableBindingCount(bindings.length)
    return this._requireDb().prepare(`
      ${selected.sql}
      SELECT
        selected_sessions.*,
        selected_titles.title AS title,
        latest_activity.latest_activity_at AS latest_activity_at,
        matched_activity.matched_activity_at AS matched_activity_at
      FROM selected_sessions
      ${request.title === undefined ? 'LEFT JOIN' : 'JOIN'} selected_titles
        ON selected_titles.session_id = selected_sessions.session_id
      LEFT JOIN latest_activity
        ON latest_activity.session_id = selected_sessions.session_id
      LEFT JOIN matched_activity
        ON matched_activity.session_id = selected_sessions.session_id
      ${request.activity === undefined ? '' : 'WHERE matched_activity.matched_activity_at IS NOT NULL'}
      ORDER BY
        ${request.title === undefined ? '' : 'selected_titles.match_count DESC, selected_titles.document_length ASC,'}
        COALESCE(matched_activity.matched_activity_at, latest_activity.latest_activity_at, selected_sessions.created_at) DESC,
        selected_sessions.created_at DESC,
        selected_sessions.session_id ASC
      LIMIT ? OFFSET ?
    `).all(...bindings) as unknown as FindRow[]
  }

  private _queryEvents(request: NormalizedEventRequest, offset: number): SearchRow[] {
    const terms = this._indexedQueryTerms(request.query)
    const eventWhere = buildEventWhere(request.filters)
    assertFts5OuterPredicateCount(1 + eventWhere.predicateCount)
    const scored = scoredDocumentsSql(
      matchExpression(request.query, request.match), terms, NO_WHERE, eventWhere, request.sessionId,
    )
    const bindings = [...scored.params, request.limit + 1, offset]
    assertPortableBindingCount(bindings.length)
    return this._requireDb().prepare(`
      ${scored.sql}, page AS (
        SELECT * FROM scored
        ORDER BY term_count DESC, rank ASC, time DESC, seq DESC
        LIMIT ? OFFSET ?
      )
      SELECT page.*, COALESCE(r.raw_text, d.text) AS body
      FROM page
      JOIN doc_rows AS r ON r.rid = page.rid
      JOIN docs AS d ON d.rowid = page.rid
      ORDER BY page.term_count DESC, page.rank ASC, page.time DESC, page.seq DESC
    `).all(...bindings) as unknown as SearchRow[]
  }

  private _targetObservation(sessionId: SessionId): { header: SessionHeader; generation: string } {
    const row = this._requireDb().prepare(`
      SELECT s.id, s.version, s.created_at, s.cwd, s.parent_session, s.seed_length, s.delegation_depth, s.agent_preset,
        s.generation, f.live
      FROM sessions AS s
      JOIN session_flags AS f ON f.id = s.id
      WHERE s.id = ?
    `).get(sessionId) as (SessionIndexRow & { live: number }) | undefined
    if (row === undefined) {
      throw new SessionQueryError(
        `session "${sessionId}" not found`,
        'SESSION_QUERY_SESSION_NOT_FOUND',
      )
    }
    return {
      header: headerOf(row.id, row),
      generation: row.live === 1 ? String(row.generation) : `${this._persistenceEpoch}:${row.generation}`,
    }
  }

  /**
   * Fold the caller query the way the document indexes are folded, then let
   * SQLite tokenize it with the tokenizer those indexes use. The resulting
   * terms address the index exactly, including its case folding, diacritic
   * removal, and stemming, without reimplementing any of them in JavaScript.
   */
  private _indexedQueryTerms(query: string): string[] {
    const db = this._requireDb()
    db.prepare('DELETE FROM temp.query_tokens').run()
    db.prepare('INSERT INTO temp.query_tokens (text) VALUES (?)').run(ngramFtsText(query))
    const rows = db.prepare('SELECT term FROM temp.query_tokens_vocab').all() as unknown as Array<{
      term: string
    }>
    return rows.map(row => row.term)
  }

  private _sessionHit(row: SearchRow, terms: readonly string[]): SessionSearchHit {
    return {
      header: headerOf(row.session_id as SessionId, row),
      live: row.live === 1,
      persisted: row.persisted === 1,
      bestMatch: this._eventHit(row, terms),
    }
  }

  private _findHit(row: FindRow): SessionFindHit {
    return {
      header: headerOf(row.session_id as SessionId, row),
      live: row.live === 1,
      persisted: row.persisted === 1,
      ...row.title === null ? {} : { title: row.title },
      latestActivityAt: row.latest_activity_at,
      ...row.matched_activity_at === null ? {} : { matchedActivityAt: row.matched_activity_at },
    }
  }

  private _eventHit(row: SearchRow, terms: readonly string[]): SessionEventSearchHit {
    return {
      sessionId: row.session_id as SessionId,
      seq: row.seq,
      type: row.type as SessionEventSearchHit['type'],
      time: row.time,
      surface: row.surface as SessionEventSearchHit['surface'],
      snippet: makeSnippet(row.body, terms, this.config.snippetChars),
    }
  }

  private _requireDb(): DatabaseSync {
    /* v8 ignore next -- callers await `_ready`; this guards lifecycle misuse */
    if (this._db === undefined) throw indexClosed()
    return this._db
  }

  private _isClosed(): boolean {
    return this._closed
  }
}


/** A predicate fragment that filters nothing. */
const NO_WHERE: SqlWhere = { sql: '', params: [], predicateCount: 0 }

/**
 * FTS5 expression of one search: the strict conjunction of every term, or the
 * relevance recall that also weighs each whole query word as a phrase.
 * @param query - normalized caller query.
 * @param match - `all` for the strict conjunction, absent for relevance.
 * @returns FTS5 expression of escaped literal phrases.
 */
function matchExpression(query: string, match: SessionMatchMode | undefined): string {
  return match === 'all' ? quoteFtsData(ngramFtsText(query)) : relevanceExpression(query)
}

/**
 * Compile the selection both document scopes rank over.
 *
 * The MATCH runs alone over the inverted index and scores every hit with
 * bm25, each hit is then scoped by its session row and the caller's filters,
 * and only those hits are counted through the `fts5vocab` companion: an event
 * by the distinct query terms it holds, a session by the distinct terms its
 * scoped events hold. Ranking never reads a document it does not return and
 * never joins an unindexed intermediate.
 * @param expression - FTS5 phrase expression of the folded query.
 * @param terms - indexed query terms bound to the instance counters.
 * @param sessionWhere - compiled logical-session predicates.
 * @param eventWhere - compiled event metadata predicates.
 * @param sessionId - one target session, absent for a cross-session search.
 * @returns SQL prelude ending in the `scored` selection and its bindings.
 */
function scoredDocumentsSql(
  expression: string,
  terms: readonly string[],
  sessionWhere: SqlWhere,
  eventWhere: SqlWhere,
  sessionId: string | undefined,
): { sql: string; params: Array<string | number> } {
  const marks = terms.map(() => '?').join(', ')
  const counters = terms.length === 0
    ? 'SELECT NULL AS rid, 0 AS term_count FROM docs_vocab WHERE 0'
    : `SELECT doc AS rid, COUNT(DISTINCT term) AS term_count FROM docs_vocab
       WHERE term IN (${marks}) AND doc IN (SELECT rid FROM scoped)
       GROUP BY doc`
  const coverage = terms.length === 0
    ? 'SELECT NULL AS session_id, 0 AS term_coverage FROM docs_vocab WHERE 0'
    : `SELECT r.session_id AS session_id, COUNT(DISTINCT v.term) AS term_coverage
       FROM docs_vocab AS v JOIN doc_rows AS r ON r.rid = v.doc
       WHERE v.term IN (${marks}) AND v.doc IN (SELECT rid FROM scoped)
       GROUP BY r.session_id`
  const where = [sessionId === undefined ? '' : 'r.session_id = ?', sessionWhere.sql, eventWhere.sql]
    .filter(Boolean)
    .join(' AND ')
  return {
    sql: `WITH hits AS MATERIALIZED (
      SELECT rowid AS rid, bm25(docs) AS rank FROM docs WHERE docs MATCH ?
    ), scoped AS MATERIALIZED (
      SELECT
        hits.rid AS rid,
        r.session_id AS session_id,
        r.seq AS seq,
        r.type AS type,
        r.time AS time,
        r.surface AS surface,
        hits.rank AS rank,
        s.version AS version,
        s.created_at AS created_at,
        s.cwd AS cwd,
        s.parent_session AS parent_session,
        s.seed_length AS seed_length,
        s.delegation_depth AS delegation_depth,
        s.agent_preset AS agent_preset,
        f.live AS live,
        f.persisted AS persisted
      FROM hits
      JOIN doc_rows AS r ON r.rid = hits.rid
      JOIN sessions AS s ON s.id = r.session_id
      JOIN session_flags AS f ON f.id = r.session_id AND r.seq <= f.last_seq
      ${where.length === 0 ? '' : `WHERE ${where}`}
    ), counts AS MATERIALIZED (
      ${counters}
    ), coverage AS MATERIALIZED (
      ${coverage}
    ), scored AS MATERIALIZED (
      SELECT scoped.*, counts.term_count AS term_count, COALESCE(coverage.term_coverage, 0) AS term_coverage
      FROM scoped
      JOIN counts ON counts.rid = scoped.rid
      LEFT JOIN coverage ON coverage.session_id = scoped.session_id
      UNION ALL
      SELECT scoped.*, 0, 0 FROM scoped WHERE scoped.rid NOT IN (SELECT rid FROM counts)
    )`,
    params: [
      expression,
      ...sessionId === undefined ? [] : [sessionId],
      ...sessionWhere.params,
      ...eventWhere.params,
      ...terms,
      ...terms,
    ],
  }
}

/**
 * Compile the visible sessions, their raw-event activity, and the optional
 * current-title selection that discovery reads.
 * @param title - folded title query, absent for metadata-only discovery.
 * @param sessionWhere - compiled logical-session predicates.
 * @param activityWhere - compiled raw-event activity interval.
 * @returns SQL prelude ending in the last selection CTE and its bindings.
 */
function selectedFindSql(
  title: string | undefined,
  sessionWhere: SqlWhere,
  activityWhere: SqlWhere,
): { sql: string; params: Array<string | number> } {
  const titleParams: Array<string | number> = []
  let titleSql: string
  if (title === undefined) {
    titleSql = `selected_titles AS (
      SELECT session_id, raw_title AS title, 0 AS match_count, codepoint_length AS document_length
      FROM titles
    )`
  } else {
    const expression = quoteFtsData(ngramFtsText(title))
    titleSql = `title_candidates AS (
      SELECT
        session_id,
        raw_title AS title,
        highlight(titles, 0, ?, ?) AS marked_title,
        codepoint_length AS document_length
      FROM titles
      WHERE titles MATCH ?
    ), selected_titles AS (
      SELECT *,
        (
          length(CAST(marked_title AS BLOB))
          - length(CAST(replace(marked_title, ?, '') AS BLOB))
        ) / ? AS match_count
      FROM title_candidates
    )`
    titleParams.push(
      FTS_HIGHLIGHT_START,
      FTS_HIGHLIGHT_END,
      expression,
      FTS_HIGHLIGHT_START,
      Buffer.byteLength(FTS_HIGHLIGHT_START, 'utf8'),
    )
  }
  return {
    sql: `WITH selected_sessions AS MATERIALIZED (
      SELECT * FROM (
        SELECT
          s.id AS session_id,
          s.version AS version,
          s.created_at AS created_at,
          s.cwd AS cwd,
          s.parent_session AS parent_session,
          s.seed_length AS seed_length,
          s.delegation_depth AS delegation_depth,
          s.agent_preset AS agent_preset,
          f.live AS live,
          f.persisted AS persisted
        FROM sessions AS s
        JOIN session_flags AS f ON f.id = s.id
      )
      ${sessionWhere.sql.length === 0 ? '' : `WHERE ${sessionWhere.sql}`}
    ), selected_activity AS MATERIALIZED (
      SELECT a.session_id, a.seq, a.time
      FROM activity AS a
      JOIN selected_sessions AS ss ON ss.session_id = a.session_id
    ), latest_activity AS (
      SELECT session_id, MAX(time) AS latest_activity_at
      FROM selected_activity
      GROUP BY session_id
    ), matched_activity AS (
      SELECT session_id, MAX(time) AS matched_activity_at
      FROM selected_activity
      WHERE ${activityWhere.sql.length === 0 ? '0' : activityWhere.sql}
      GROUP BY session_id
    ), ${titleSql}`,
    params: [...sessionWhere.params, ...activityWhere.params, ...titleParams],
  }
}

function headerOf(
  id: SessionId,
  row: Omit<SessionHeaderRow, 'session_id'>,
): SessionHeader {
  return {
    version: row.version,
    id,
    createdAt: row.created_at,
    ...row.cwd === null ? {} : { cwd: row.cwd },
    ...row.parent_session === null ? {} : { parentSession: row.parent_session as SessionId },
    ...row.seed_length === null ? {} : { seedLength: row.seed_length },
    ...row.delegation_depth === null ? {} : { delegationDepth: row.delegation_depth },
    ...row.agent_preset === null ? {} : { agentProfile: row.agent_preset },
  }
}

function indexedTitle(
  sessionId: SessionId,
  row: SessionIndexRow,
  title: SessionTitleSnapshot | undefined,
): SessionTitleObservationResult {
  return {
    sessionId,
    status: 'fulfilled',
    value: {
      session: headerOf(sessionId, {
        version: row.version,
        created_at: row.created_at,
        cwd: row.cwd,
        parent_session: row.parent_session,
        seed_length: row.seed_length,
        delegation_depth: row.delegation_depth,
        agent_preset: row.agent_preset,
      }),
      ...title === undefined ? {} : { title },
    },
  }
}

function listCurrentRevisions(
  snapshots: readonly SessionPersistenceSnapshot[],
): ReadonlyMap<SessionId, SessionPersistenceRevision> {
  return new Map(snapshots.map(snapshot => [snapshot.header.id, snapshot.revision]))
}

/**
 * O(1) live-session version. The log is append-only and surface replacements
 * only increment the generation, so (next seq, replace generation) identifies
 * content as strongly as a hash while costing two reads instead of
 * serializing the entire log.
 * @param session - live session whose version to state.
 * @returns deterministic version identity for index skip decisions.
 */
function liveFingerprint(session: Session): string {
  return `${session.seq}:${session.surface.replaceGeneration}`
}

/** The event at an absolute sequence of one indexing source. */
function eventAt(source: IndexedSource, seq: number): SessionEvent | undefined {
  if (seq < 0) return undefined
  return source.kind === 'live' ? source.session.eventAt(seq) : source.events[seq]
}

/** The events of `[fromSeq, toSeq)` of one indexing source. */
function indexedSlice(source: IndexedSource, fromSeq: number, toSeq: number): readonly SessionEvent[] {
  if (source.kind === 'persisted') return source.events.slice(fromSeq, toSeq)
  const events: SessionEvent[] = []
  source.session.readEvents(fromSeq, toSeq, (event) => {
    events.push(event)
  })
  return events
}

/** The latest logged title of a live session at or after `fromSeq`, when one sits there. */
function liveTitle(session: Session, fromSeq: number): SessionTitleSnapshot | undefined {
  const latest = session.latestEvent(['session/title'])
  return latest !== undefined && latest.seq >= fromSeq ? foldSessionTitle([latest]) : undefined
}

function yieldThread(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

function materializePersistenceSnapshots(
  snapshots: readonly SessionPersistenceSnapshot[],
): Map<SessionId, ObservedPersistedSession> {
  if (!isRuntimeArray(snapshots)) throw new Error('persistence snapshots must be an array')
  const result = new Map<SessionId, ObservedPersistedSession>()
  for (const snapshot of snapshots) {
    if (typeof snapshot.revision !== 'string') {
      throw new Error('persistence snapshot revision must be a string')
    }
    const header = structuredClone(snapshot.header)
    if (result.has(header.id)) {
      throw new Error(`persistence listed duplicate session "${header.id}"`)
    }
    result.set(header.id, { header, revision: snapshot.revision })
  }
  return result
}

function samePersistenceSnapshots(
  before: ReadonlyMap<SessionId, ObservedPersistedSession>,
  after: ReadonlyMap<SessionId, ObservedPersistedSession>,
): boolean {
  if (before.size !== after.size) return false
  for (const [id, first] of before) {
    const second = after.get(id)
    if (
      second === undefined
      || first.revision !== second.revision
      || !sameHeader(first.header, second.header)
    ) return false
  }
  return true
}

function sameSessionIds(
  before: ReadonlySet<SessionId>,
  after: ReadonlyMap<SessionId, LiveObservation>,
): boolean {
  if (before.size !== after.size) return false
  for (const id of before) {
    if (!after.has(id)) return false
  }
  return true
}

function sameHeader(a: SessionHeader, b: SessionHeader): boolean {
  return a.version === b.version
    && a.id === b.id
    && a.createdAt === b.createdAt
    && a.cwd === b.cwd
    && a.parentSession === b.parentSession
    && a.seedLength === b.seedLength
    && (a.delegationDepth ?? 0) === (b.delegationDepth ?? 0)
    && a.agentProfile === b.agentProfile
}

function page<Row, Item>(
  rows: readonly Row[],
  limit: number,
  convert: (row: Row) => Item,
  nextCursor: (offset: number) => SessionSearchCursorValue,
  offset: number,
): SessionSearchPage<Item> {
  const hasMore = rows.length > limit
  return {
    items: rows.slice(0, limit).map(convert),
    ...hasMore ? { nextCursor: nextCursor(offset + limit) } : {},
  }
}

function encodeCursor(payload: CursorPayload): SessionSearchCursorValue {
  return SessionSearchCursor(Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url'))
}

function decodeCursor(
  cursor: SessionSearchCursorValue,
  instance: string,
  scope: CursorPayload['scope'],
  fingerprint: string,
  generation: string,
): number {
  let decoded: Partial<CursorPayload>
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<CursorPayload>
  } catch (error: unknown) {
    throw invalidCursor(error)
  }
  if (
    decoded.version !== 1
    || decoded.instance !== instance
    || decoded.scope !== scope
    || decoded.fingerprint !== fingerprint
    || !Number.isSafeInteger(decoded.offset)
    || decoded.offset === undefined
    || decoded.offset < 0
  ) {
    throw invalidCursor(new Error('cursor does not belong to this normalized request'))
  }
  if (decoded.generation !== generation) {
    throw new SessionQueryError(
      'session-search cursor is stale because its relevant corpus changed',
      'SESSION_QUERY_STALE_CURSOR',
    )
  }
  return decoded.offset
}

function invalidCursor(cause: unknown): SessionQueryError {
  return new SessionQueryError(
    'session-search cursor is invalid',
    'SESSION_QUERY_INVALID_CURSOR',
    { cause },
  )
}

function resolveConfig(config: Config): ResolvedConfig {
  if (typeof config.path !== 'string' || config.path.trim().length === 0) {
    throw invalidConfig('path must not be blank')
  }
  const resolved: ResolvedConfig = {
    path: resolveIndexPath(config.path),
    openAt: config.openAt ?? 'startup',
    journalMode: config.journalMode ?? 'wal',
    defaultLimit: config.defaultLimit ?? SESSION_QUERY_SQLITE_DEFAULT_LIMIT,
    maxLimit: config.maxLimit ?? SESSION_QUERY_SQLITE_MAX_LIMIT,
    snippetChars: config.snippetChars ?? SESSION_QUERY_SQLITE_SNIPPET_CHARS,
    readWindowMax: config.readWindowMax ?? SESSION_QUERY_READ_WINDOW_MAX,
    persistedInspectConcurrency: config.persistedInspectConcurrency
      ?? SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY,
  }
  const openPhases: readonly string[] = ['startup', 'first-search', 'never']
  if (!openPhases.includes(resolved.openAt)) throw invalidConfig('openAt is not supported')
  assertPageLimit('defaultLimit', resolved.defaultLimit)
  assertPageLimit('maxLimit', resolved.maxLimit)
  assertPositiveInteger('snippetChars', resolved.snippetChars)
  if (!Number.isInteger(resolved.readWindowMax) || resolved.readWindowMax < 0) {
    throw invalidConfig('readWindowMax must be a non-negative integer')
  }
  if (
    !Number.isSafeInteger(resolved.persistedInspectConcurrency)
    || resolved.persistedInspectConcurrency < 1
  ) {
    throw invalidConfig('persistedInspectConcurrency must be a positive safe integer')
  }
  if (resolved.defaultLimit > resolved.maxLimit) {
    throw invalidConfig('defaultLimit must be less than or equal to maxLimit')
  }
  const journalModes: readonly string[] = ['wal', 'delete', 'truncate', 'persist']
  if (!journalModes.includes(resolved.journalMode)) throw invalidConfig('journalMode is not supported')
  return resolved
}

/**
 * Locate the derived index: `:memory:` and an absolute path are used as
 * given, and any other value is a file under `session-query/` in the harness
 * home, so a bare name never depends on the working directory.
 * @param path - configured index location; not blank.
 * @returns the path SQLite opens.
 */
function resolveIndexPath(path: string): string {
  if (path === ':memory:' || isAbsolute(path)) return path
  return dshHomePath('session-query', path)
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) throw invalidConfig(`${name} must be a positive integer`)
}

function assertPageLimit(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > SQLITE_MAX_PAGE_LIMIT) {
    throw invalidConfig(`${name} must be an integer between 1 and ${SQLITE_MAX_PAGE_LIMIT}`)
  }
}

function invalidConfig(detail: string): SessionQueryError {
  return new SessionQueryError(
    `session-search SQLite config: ${detail}`,
    'SESSION_QUERY_INVALID_CONFIG',
  )
}

function indexClosed(): SessionQueryError {
  return new SessionQueryError('session-search SQLite index is closed', 'SESSION_QUERY_INDEX_FAILED')
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED')
  }
}

function waitWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new SessionQueryError('session-search aborted', 'SESSION_QUERY_ABORTED'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(asError(error))
      },
    )
  })
}

function isAbort(error: unknown): boolean {
  return error instanceof SessionQueryError && error.code === 'SESSION_QUERY_ABORTED'
}

function asError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error('session-search dependency rejected with a non-Error value', { cause: error })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error'
}

function isRuntimeArray(value: unknown): boolean {
  return Array.isArray(value)
}

export default SqliteSessionQueryEngine
