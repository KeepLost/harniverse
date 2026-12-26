/**
 * Event-sourced session service: append-only session log, in-memory store, and
 * the derived LLM message history. Persistence is a plugin concern (subscribe
 * to `session/event`, drain on `session/flush`).
 *
 * @module @deepseek-ai/dsh-session
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { isAbsolute } from 'node:path'
import { deepFreeze } from '@deepseek-ai/dsh-llm'
import { scopeOf, scopeTarget } from '@deepseek-ai/dsh-scope'
import type { Scoped } from '@deepseek-ai/dsh-scope'
import type { Message } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, SessionId } from './types.ts'
import type { TypertLookup } from '@deepseek-ai/dsh-typert-protocol'
import type { CreateSessionOptions, EpochHeader, PrepareSessionOptions, RequestContext, SessionBoundaryState, SessionEvent, SessionEventInput, SessionEventMap, SessionEventSurfaceOptions, SessionEventType, SessionHeader, SessionHistorySource, SessionHistorySummary, SessionTurnBoundary, SurfaceIntent, SurfaceEventType } from './types.ts'
import { snapshotJsonValue } from './json.ts'
import { deriveEventMessage, foldSurface, SurfaceManager } from './surface.ts'
import type { SessionMessageProjection, SessionSurface } from './surface.ts'
import { foldRequestHeader } from './request-header.ts'

export * from './types.ts'
export { SessionPreparation } from './preparation.ts'
export type { SessionPreparationOptions } from './preparation.ts'
export type { AssistantMessage, ToolResultMessage, UserMessage } from '@deepseek-ai/dsh-llm'
export { isJsonValue, snapshotJsonValue } from './json.ts'
export type { JsonValue } from './json.ts'
export { interruptedTurnClosers, ToolCallRecovery, TOOL_NOT_STARTED, TOOL_OUTCOME_UNKNOWN } from './repair.ts'
export { decodeStorageRecord, packChunkRuns } from './chunk-rows.ts'
export type { ChunkRow, StorageRecord } from './chunk-rows.ts'
export type { SessionMessageProjection, SessionMessageProjectionContext, SessionSurface, SurfaceFoldReplacement, SurfaceFoldResult } from './surface.ts'
export { deriveEventMessage, foldSurface, isAppendSurfaceEvent, isReplacementSurfaceEvent, isSurfaceEvent, isSurfaceEligibleType } from './surface.ts'
export { canonicalHeader, foldRequestHeader, headerEquals } from './request-header.ts'
export { KNOWN_SESSION_EVENT_TYPES } from './known-event-types.ts'

/** Identity retained by the owner of one successfully completed explicit close. */
export interface SessionClosedEvent {
  readonly sessionId: SessionId
  readonly parentSessionId?: SessionId
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessions: SessionStore
  }

  interface Events {
    /**
     * Creation announcement during session publication. A synchronous throw vetoes and rolls
     * back with a paired disposal; detach requested during dispatch is deferred.
     * A returned-promise rejection is logged but cannot retroactively veto this
     * synchronous boundary.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners
     * receive only sessions entered through that agent's context.
     * @param session - the session just entered and announced.
     * @dshScopeScan unsupported
     * @mode emit
     */
    'session/created'(this: Scoped<Session>, session: Session): void
    /**
     * Emitted once when an announced session leaves the store, including
     * publication rollback, but never for an entry whose creation announcement
     * did not begin. Listener failures are logged and contained.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`) reuses the owner scope.
     * @param session - the session that is no longer live in the store.
     * @dshScopeScan unsupported
     * @mode emit
     */
    'session/disposed'(this: Scoped<Session>, session: Session): void
    /**
     * Emitted after an explicit session-close owner successfully drains, flushes,
     * and detaches the agent and session. This is distinct from generic disposal.
     * Listener failures are logged and contained after the close commit point.
     * @param event - retained session identity from immediately before detach.
     * @mode emit
     */
    'session/closed'(event: SessionClosedEvent): void
    /**
     * Post-commit, fire-and-forget append feed. The listener snapshot resolves
     * before the log push, but callbacks run after it; observer failures are
     * logged and contained without making the committed append fail.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners
     * receive only events from sessions entered through that agent's context.
     * @param session - the session whose log grew.
     * @param event - the appended event, exactly as recorded.
     * @dshScopeScan unsupported
     * @mode emit
     */
    'session/event'(this: Scoped<Session>, session: Session, event: SessionEvent): void
    /**
     * Awaited parallel durability checkpoint: every listener runs and the
     * caller awaits all of them, with no waterfall veto. Scope-filtered dispatch
     * (`@deepseek-ai/dsh-scope`) reuses the session's owner scope.
     * @param session - the session whose buffered events must reach durable storage.
     * @dshScopeScan unsupported
     * @mode parallel
     */
    'session/flush'(this: Scoped<Session>, session: Session): Promise<void> | void
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertLookupMap {
    session: TypertLookup<Session, SessionId>
  }
}

/** Validate and freeze one detached creation header in place. */
function validateSessionHeader(id: SessionId, input: unknown): SessionHeader {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('session header is not a plain JSON record')
  }
  const record = input as Record<string, unknown>
  if (record.version !== SESSION_FORMAT_VERSION) {
    throw new Error(`session header version must be ${SESSION_FORMAT_VERSION}, got ${String(record.version)}`)
  }
  if (record.id !== id) {
    throw new Error(`session header id "${String(record.id)}" does not match session id "${id}"`)
  }
  if (typeof record.createdAt !== 'number'
    || !Number.isSafeInteger(record.createdAt)
    || record.createdAt < 0) {
    throw new Error('session header createdAt must be a non-negative safe integer')
  }
  if (record.cwd !== undefined) {
    if (typeof record.cwd !== 'string') throw new Error('session header cwd must be a string')
    if (!isAbsolute(record.cwd)) {
      throw new Error(`session header cwd must be an absolute path, got "${record.cwd}"`)
    }
  }
  if (record.parentSession !== undefined && typeof record.parentSession !== 'string') {
    throw new Error('session header parentSession must be a string')
  }
  if (record.seedLength !== undefined
    && (typeof record.seedLength !== 'number' || !Number.isSafeInteger(record.seedLength) || record.seedLength < 0)) {
    throw new Error('session header seedLength must be a non-negative safe integer')
  }
  if (record.origin !== undefined && record.origin !== 'subagent' && record.origin !== 'peer') {
    throw new Error('session header origin must be "subagent" or "peer"')
  }
  if (record.delegationDepth !== undefined
    && (typeof record.delegationDepth !== 'number' || !Number.isSafeInteger(record.delegationDepth) || record.delegationDepth < 0)) {
    throw new Error('session header delegationDepth must be a non-negative safe integer')
  }
  if (record.agentProfile !== undefined && typeof record.agentProfile !== 'string') {
    throw new Error('session header agentProfile must be a string')
  }
  return deepFreeze(record as unknown as SessionHeader)
}

/** Validate and freeze one exclusively owned persistence header in place. */
function validateRestoredSessionHeader(id: SessionId, input: unknown): SessionHeader {
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    const prototype = Reflect.getPrototypeOf(input)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error('session header is not a plain JSON record')
    }
  }
  return validateSessionHeader(id, input)
}

/** Detach, validate, and freeze the creation metadata published by a session. */
function snapshotSessionHeader(id: SessionId, source?: SessionHeader): SessionHeader {
  const input: unknown = source === undefined
    ? { version: SESSION_FORMAT_VERSION, id, createdAt: Date.now() }
    : source
  const snapshot = snapshotJsonValue(input)
  if (snapshot === undefined) throw new Error('session header is not losslessly JSON-serializable')
  return validateSessionHeader(id, snapshot)
}

/**
 * Validate an exclusively owned event and deeply freeze its identified message
 * without copying the event. The caller transfers an object graph that no
 * producer retains and that shares no mutable children with another event.
 * Use {@link snapshotSessionEvent} when exclusive ownership is not guaranteed.
 * @param event - exclusively owned event imported across a trusted boundary.
 * @returns the same event object with a validated, deeply frozen message.
 */
export function adoptSessionEvent<T extends SessionEvent>(event: T): T {
  assertMessageEventShape(
    event,
    `session event at seq ${event.seq}`,
  )
  switch (event.type) {
    case 'user/message':
      deepFreeze(event.data)
      break
    case 'assistant/message':
    case 'tool/result':
      deepFreeze(event.data.message)
      break
    default:
      // SessionEventMap is merge-extensible; plugin-owned events carry no core message.
      break
  }
  return event
}

/**
 * Detach one event while preserving deep immutability for its identified message.
 * @param event - event imported across a query or persistence boundary.
 * @returns a detached event snapshot with a validated, deeply frozen message.
 */
export function snapshotSessionEvent<T extends SessionEvent>(event: T): T {
  return adoptSessionEvent(structuredClone(event))
}

/** Deep-freeze one acyclic JSON tree without consuming the JavaScript call stack. */
function freezeRestoredObject<T extends object>(value: T): T {
  const pending: object[] = [value]
  while (pending.length > 0) {
    // The non-empty check proves an object remains to visit.
    // oxlint-disable-next-line typescript/no-non-null-assertion
    const current = pending.pop()!
    Object.freeze(current)
    for (const key in current) {
      const child = (current as Record<string, unknown>)[key]
      if (child !== null && typeof child === 'object') pending.push(child)
    }
  }
  return value
}

/** Validate the fixed event envelope after one-pass JSON materialization. */
function assertSessionEventEnvelope(value: Record<string, unknown>, index: number): asserts value is SessionEvent {
  const event = value
  if (event['type'] === 'request/header-delta') {
    throw new Error(`seed event at index ${index} uses unsupported legacy request/header-delta format`)
  }
  for (const key in event) {
    switch (key) {
      case 'type':
      case 'seq':
      case 'time':
      case 'data':
      case 'surfaceOp':
      case 'sourceEventSeqs':
      case 'ignorable':
        break
      default:
        throw new Error(`seed event at index ${index} has an invalid event envelope`)
    }
  }
  const type = event['type']
  const seq = event['seq']
  const time = event['time']
  if (typeof type !== 'string'
    || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0
    || typeof time !== 'number' || !Number.isSafeInteger(time)
    || event['data'] === undefined
    || (event['ignorable'] !== undefined && event['ignorable'] !== true)) {
    throw new Error(`seed event at index ${index} has an invalid event envelope`)
  }
  switch (type) {
    case 'request/header':
    case 'user/message':
    case 'assistant/message':
    case 'tool/result':
      assertCurrentLlmShape(event, index)
      break
  }
}

/** Reject obsolete request headers and malformed messages at the seed/load boundary. */
function assertCurrentLlmShape(event: Record<string, unknown>, index: number): void {
  const data = event['data']
  const record = typeof data === 'object' && data !== null
    ? data as Record<string, unknown>
    : undefined
  if (event['type'] === 'request/header') {
    const header = record?.['header']
    const headerRecord = typeof header === 'object' && header !== null && !Array.isArray(header)
      ? header as Record<string, unknown>
      : undefined
    const config = headerRecord?.['config']
    if (!hasProviderModel(config)) throw new Error(`seed request/header at index ${index} lacks provider/model`)
    const configRecord = config as Record<string, unknown>
    const reasoningEffort = configRecord['reasoningEffort']
    if (reasoningEffort !== undefined
      && (typeof reasoningEffort !== 'string' || reasoningEffort.length === 0)) {
      throw new Error(`seed request/header at index ${index} has an invalid reasoningEffort`)
    }
    assertAdapterDefaults(headerRecord?.['adapterDefaults'], configRecord, index)
  }
  const type = event['type']
  if (type !== 'user/message' && type !== 'assistant/message'
    && type !== 'tool/result') return
  assertMessageEventShape(event, `seed ${type} at index ${index}`)
}

const allowedAdapterKeys = new Set(['reasoningEffort', 'maxTokens'])

/** Validate adapter-default markers imported from a durable request header. */
function assertAdapterDefaults(
  value: unknown,
  config: Record<string, unknown>,
  index: number,
): void {
  if (value === undefined) return
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`seed request/header at index ${index} has invalid adapterDefaults`)
  }
  const defaults = value as Record<string, unknown>
  if (Object.keys(defaults).some(key => !allowedAdapterKeys.has(key))
    || Object.values(defaults).some(marker => marker !== true)
    || defaults['reasoningEffort'] === true && config['reasoningEffort'] === undefined
    || defaults['maxTokens'] === true && config['maxTokens'] === undefined) {
    throw new Error(`seed request/header at index ${index} has invalid adapterDefaults`)
  }
}

/** Validate only the event-specific invariants needed to safely replay a message. */
function assertMessageEventShape(event: Record<string, unknown>, subject: string): void {
  const type = event['type']
  if (type !== 'user/message' && type !== 'assistant/message'
    && type !== 'tool/result') return
  const data = event['data']
  const record = typeof data === 'object' && data !== null
    ? data as Record<string, unknown>
    : undefined
  const message = type === 'user/message' ? record : record?.['message']
  if (typeof message !== 'object' || message === null
    || typeof (message as Record<string, unknown>)['id'] !== 'string'
    || (message as Record<string, unknown>)['id'] === '') {
    throw new Error(`${subject} lacks an identified message`)
  }
  const messageRecord = message as Record<string, unknown>
  const expectedRole = type === 'assistant/message' ? 'assistant' : 'user'
  if (messageRecord['role'] !== expectedRole) {
    throw new Error(`${subject} message must have role "${expectedRole}"`)
  }
  const source = messageRecord['source']
  if (typeof source !== 'object' || source === null
    || typeof (source as Record<string, unknown>)['kind'] !== 'string'
    || (source as Record<string, unknown>)['kind'] === '') {
    throw new Error(`${subject} message has invalid source`)
  }
  if (!Array.isArray(messageRecord['content'])) {
    throw new Error(`${subject} message has invalid content`)
  }
  const sourceRecord = source as Record<string, unknown>
  if (type === 'assistant/message') {
    if (sourceRecord['kind'] !== 'model' || !hasProviderModel(sourceRecord)) {
      throw new Error(`${subject} message must have model source`)
    }
    return
  }
  if (type !== 'tool/result') return
  if (sourceRecord['kind'] !== 'tool'
    || typeof sourceRecord['callId'] !== 'string'
    || sourceRecord['callId'] === '') {
    throw new Error(`${subject} message must have tool source`)
  }
  const content = messageRecord['content'] as unknown[]
  const block = content[0]
  if (content.length !== 1 || typeof block !== 'object' || block === null
    || (block as Record<string, unknown>)['type'] !== 'tool-result'
    || !Array.isArray((block as Record<string, unknown>)['content'])) {
    throw new Error(`${subject} message must contain one tool-result block`)
  }
  if ((block as Record<string, unknown>)['toolCallId'] !== sourceRecord['callId']) {
    throw new Error(`${subject} message has mismatched tool call ids`)
  }
}

/** Whether an unknown value carries the current provider/model pair. */
function hasProviderModel(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const pair = value as Record<string, unknown>
  return typeof pair['provider'] === 'string' && pair['provider'].length > 0
    && typeof pair['model'] === 'string' && pair['model'].length > 0
}

/** Reject request-header vocabulary removed with the legacy delta codec. */
function assertSupportedRequestHeader(type: string, data: unknown, location: string): void {
  if (type === 'request/header-delta') {
    throw new Error(`${location} uses unsupported legacy request/header-delta format`)
  }
  if (type === 'request/header'
    && data !== null && typeof data === 'object' && !Array.isArray(data)
    && (data as Record<string, unknown>)['reason'] === 'fallback') {
    throw new Error(`${location} uses unsupported legacy request/header reason "fallback"`)
  }
}

type SessionCallback = (...args: unknown[]) => unknown

/** Resolve one listener snapshot, including Cordis's internal dispatch checks. */
function collectSessionCallbacks(ctx: Context, args: unknown[]): SessionCallback[] {
  return [...ctx.events.dispatch('emit', args)] as SessionCallback[]
}

/** Invoke one resolved observe-only listener snapshot with per-listener containment. */
function invokeContainedSessionObservers(
  ctx: Context,
  name: 'session/event' | 'session/disposed' | 'session/closed',
  id: SessionId,
  args: unknown[],
  callbacks: SessionCallback[],
): void {
  for (const callback of callbacks) {
    try {
      const returned: unknown = callback(...args)
      void Promise.resolve(returned).catch((error: unknown) => {
        ctx.logger.warn(`session "${id}": ${name} listener rejected: ${String(error)}`)
      })
    } catch (error: unknown) {
      ctx.logger.warn(`session "${id}": ${name} listener threw: ${String(error)}`)
    }
  }
}

/** All mutable lifecycle state for one exact store entry. */
interface SessionEntry {
  readonly id: SessionId
  readonly session: Session
  readonly carrier: Scoped<Session>
  readonly emitCtx: Context
  announced: boolean
  announcing: boolean
  appending: boolean
  detachRequested: boolean
  detach(): void
}

/** Store attachment for the append path; module-private to keep Session store-agnostic publicly. */
const attachments = new WeakMap<Session, SessionEntry | null>()

/**
 * An event-sourced session: an append-only log of {@link SessionEvent}s.
 *
 * Plain class (not a Service) — create live instances via
 * `ctx.sessions.create()` and detached instances via {@link create}.
 * Seeding with an existing event log replays/forks a session.
 * @typert object
 */
export class Session {
  private log: SessionEvent[] = []
  /** Single incremental owner of surface acceptance and projection state. */
  /** Incremental fold over the (possibly windowed) log; rebuilt once when the seed opens a window. */
  private surfaceManager: SurfaceManager
  /** Absolute seq of the window's first event; 0 for a full log. */
  private baseSeq = 0
  /** History before a windowed restore, resolved only when a consumer requests it. */
  private readonly history: SessionHistorySource | undefined
  /** Keep historical payloads collectible after complete-history consumers release their snapshots. */
  private readonly historical = new Map<number, WeakRef<SessionEvent>>()
  /** Resident event sequences grouped by type, ascending. */
  private readonly residentByType = new Map<string, number[]>()
  /** Per-type facts about every event before a windowed restore. */
  private readonly inherited: SessionHistorySummary | undefined
  /** The boundary state a windowed restore started from. */
  private readonly restoredBoundary: SessionBoundaryState | undefined
  /** States services stored while a boundary is published, with the sequence each covers. */
  private readonly boundaryContributions = new Map<string, { readonly value: unknown; readonly throughSeq: number }>()
  /** The latest completed-turn boundary this instance published through. */
  private turnBoundary: SessionTurnBoundary | undefined
  /** Projection rewrites a windowed restore brought back for nodes before the window. */
  private readonly restoredOverrides: Map<number, Message>
  /** Projection rewrites in force, keyed by surface node with the event that produced each. */
  private readonly projectionOverrides = new Map<number, { readonly message: Message; readonly eventSeq: number }>()
  /** How many events before the window this instance has read from storage. */
  private historicalReads = 0

  /** The ordered surface over this session's event log. */
  get surface(): SessionSurface {
    return this.surfaceManager
  }

  /**
   * Detached, deep-frozen creation metadata (format version, cwd, lineage,
   * seed boundary). Supplied by the store via `ctx.sessions.create()`. When a
   * `Session` is created without a store-owned header, a minimal header is
   * synthesized (stamped with the current {@link SESSION_FORMAT_VERSION}) so
   * `session.header` is always present. Kept out of the event log — it is a
   * storage concern, not replayable conversation state.
   */
  readonly header: SessionHeader

  /** The session identity, derived from its durable header's single copy. */
  get id(): SessionId {
    return this.header.id
  }

  /**
   * The first seq appended IN THIS PROCESS: the length of the constructor
   * seed (0 without one). Events with smaller seq values entered through
   * construction — replay, fork, or resume — and were never published on the
   * `session/event` firehose (constructor seeds do not emit), so consumers
   * that replay the log as a publication substitute (telemetry adoption)
   * start here. Distinct from `header.seedLength`, the DURABLE fork-lineage
   * boundary: a resumed session's constructor seed is its full stored log,
   * while its header keeps the original fork value — this field is the
   * in-process construction fact.
   *
   * Not persisted itself: a seeded session projects it into the log as the
   * `session/end-seed` event, which is what a consumer reading STORED history
   * reads. Locate the LAST such event, not necessarily one at this seq — a
   * seed already ending in one is not re-marked, so reopening an untouched
   * session leaves that event at a smaller seq than `firstLiveSeq`. Prefer
   * this field in-process: it is exact before the marker reaches storage.
   *
   * When this lifecycle appends the marker, it occupies this seq before the
   * store attaches and therefore does not publish either. Otherwise this seq
   * holds an ordinary published write.
   */
  readonly firstLiveSeq: number

  /** Absolute sequence of the first resident event in this instance. */
  get firstResidentSeq(): number {
    return this.baseSeq
  }

  /**
   * Create a detached session by validating and snapshotting borrowed seed
   * events and storage metadata.
   * @param id - session identity.
   * @param seed - optional borrowed replay or fork events.
   * @param header - optional borrowed storage metadata.
   * @param projections - pure interpreters for plugin-owned message changes.
   * @returns a detached session.
   */
  static create(
    id: SessionId,
    seed?: readonly SessionEvent[],
    header?: SessionHeader,
    projections?: readonly SessionMessageProjection[],
  ): Session {
    return new Session(id, seed, header, 'snapshot', undefined, undefined, projections)
  }

  /**
   * Restore a detached session by taking ownership of fresh persistence values.
   * The storage format, event envelopes, sequence continuity, surface transitions,
   * and header fields are validated before the restored objects are frozen.
   * @param id - restored session identity.
   * @param seed - fresh detached events whose ownership is transferred.
   * @param header - fresh detached metadata whose ownership is transferred.
   * @param history - optional absolute-sequence resolver for a windowed seed.
   * @param surface - optional surface state already folded at the window boundary.
   * @param projections - pure interpreters for plugin-owned message changes.
   * @param boundary - optional state the live session captured at the window boundary.
   * @returns a restored detached session.
   */
  static fromRestore(
    id: SessionId,
    seed: readonly SessionEvent[],
    header: SessionHeader,
    history?: SessionHistorySource,
    surface?: { readonly nodes: readonly number[]; readonly replaceGeneration: number },
    projections?: readonly SessionMessageProjection[],
    boundary?: SessionBoundaryState,
  ): Session {
    return new Session(id, seed, header, 'restore', history, surface, projections, boundary)
  }

  private constructor(
    id: SessionId,
    seed?: readonly SessionEvent[],
    header?: SessionHeader,
    mode: 'snapshot' | 'restore' = 'snapshot',
    history?: SessionHistorySource,
    initialSurface?: { readonly nodes: readonly number[]; readonly replaceGeneration: number },
    projections: readonly SessionMessageProjection[] = [],
    boundary?: SessionBoundaryState,
  ) {
    this.history = history
    this.replayStoredProjections = history !== undefined && boundary === undefined
    this.inherited = boundary?.summary
    this.restoredBoundary = boundary
    this.restoredOverrides = new Map((boundary?.projectionOverrides ?? []).map(override => [override.seq, override.message]))
    this.projectionByType = new Map(projections.map(projection => [projection.type as string, projection]))
    const restoredHeader = mode === 'restore'
      ? validateRestoredSessionHeader(id, header)
      : undefined
    this.surfaceManager = new SurfaceManager(this.log)
    if (seed !== undefined && seed.length === 0 && history !== undefined && initialSurface !== undefined) {
      // Only a restore hands a window in: it may open exactly at its boundary, before anything follows it.
      this.baseSeq = history.firstSeq
      if (boundary !== undefined && boundary.baseSeq !== history.firstSeq) {
        throw new Error(`session "${id}" restores a window at seq ${String(history.firstSeq)}, but its boundary state describes seq ${String(boundary.baseSeq)}`)
      }
      this.surfaceManager = new SurfaceManager(this.log, history.firstSeq, {
        nodes: initialSurface.nodes,
        replaceGeneration: initialSurface.replaceGeneration,
        eventAt: seq => this.eventAt(seq),
      })
    }
    if (seed !== undefined) {
      // Validate the seed to the SAME invariants `append` enforces, so a
      // replay/fork (`ctx.sessions.create(id, { seed })`) cannot construct a
      // live log that no persistence backend could store: each event's `data`
      // must be JSON-serializable, and `seq` must be contiguous from 0 (the
      // `seq = log.length` contract the whole system relies on). Without this,
      // a bad seed would surface only later as a backend rejection or a silent
      // divergence between the live log and disk.
      for (const [index, source] of seed.entries()) {
        // The seed is a persistence/replay boundary: validate and detach the
        // complete event in one lossless-JSON pass.
        const snapshot = mode === 'restore' ? source : snapshotJsonValue(source)
        if (snapshot === undefined) {
          throw new Error(`seed event at index ${index} is not losslessly JSON-serializable`)
        }
        assertSessionEventEnvelope(snapshot, index)
        assertSupportedRequestHeader(snapshot.type, snapshot.data, `seed event at index ${index}`)
        if (index === 0 && history !== undefined && history.firstSeq !== snapshot.seq) {
          throw new Error(`session "${id}" history starts at seq ${history.firstSeq}, but its seed starts at seq ${snapshot.seq}`)
        }
        if (index === 0 && snapshot.seq > 0) {
          // The first seed event names the window base; only a restore may
          // adopt one, and the fold restarts from the still-empty manager.
          if (mode !== 'restore') {
            throw new Error(`seed starts at seq ${String(snapshot.seq)}; only a restore may adopt a window (seeds must be contiguous from 0)`)
          }
          this.baseSeq = snapshot.seq
          if (boundary !== undefined && boundary.baseSeq !== snapshot.seq) {
            throw new Error(`session "${id}" restores a window at seq ${String(snapshot.seq)}, but its boundary state describes seq ${String(boundary.baseSeq)}`)
          }
          this.surfaceManager = new SurfaceManager(this.log, snapshot.seq, {
            nodes: initialSurface?.nodes ?? [],
            replaceGeneration: initialSurface?.replaceGeneration ?? 0,
            eventAt: seq => this.eventAt(seq),
          })
        }
        if (snapshot.seq !== this.baseSeq + index) {
          throw new Error(`seed event at index ${index} has seq ${snapshot.seq} (expected ${String(this.baseSeq + index)}); seed must be contiguous from ${String(this.baseSeq)}`)
        }
        // A seed is accepted incrementally through the same transition as a
        // live append and a full-log fold. The candidate is planned before it
        // enters `log`, so a failure cannot partially mutate the surface.
        try {
          this.surfaceManager.validateNext(snapshot)
        } catch (error: unknown) {
          throw new Error(`invalid seed event at index ${index}: ${error instanceof Error ? error.message : 'invalid surface metadata'}`)
        }
        const accepted = mode === 'restore' ? freezeRestoredObject(snapshot) : deepFreeze(snapshot)
        this.log.push(accepted)
        this.#track(accepted)
      }
    }
    this.firstLiveSeq = this.baseSeq + this.log.length
    // Projection events before a window are represented by the rewrites restored
    // with it; without boundary state the replay walks them through history.
    this.projectionCursor = this.replayStoredProjections ? 0 : this.baseSeq
    this.header = restoredHeader ?? snapshotSessionHeader(id, header)
    // Appended here so the marker is already in `events` when a backend
    // captures the creation seed: no load-time write. Re-marking is skipped
    // because a cold session is resumed on first touch, so repeatedly opening
    // one must not grow its log per open.
    if (seed !== undefined && this.log.at(-1)?.type !== 'session/end-seed') {
      this.append('session/end-seed', {})
    }
  }

  /** Cached immutable public snapshot of the private append-only log. */
  private eventsSnapshot: readonly SessionEvent[] | WeakRef<readonly SessionEvent[]> | undefined

  /**
   * An immutable snapshot of the append-only event log. The snapshot is reused
   * until the next append; a previously returned array does not grow later.
   * Events and their nested data are deep-frozen at acceptance, so neither a
   * cast nor ordinary JavaScript can rewrite durable history.
   */
  get events(): readonly SessionEvent[] {
    const cached = this.eventsSnapshot instanceof WeakRef ? this.eventsSnapshot.deref() : this.eventsSnapshot
    if (cached !== undefined) return cached
    const snapshot = Object.freeze(this.completeEvents())
    this.eventsSnapshot = this.history === undefined ? snapshot : new WeakRef(snapshot)
    return snapshot
  }

  /**
   * The complete log in absolute order. Events before a window are read from
   * storage once, in sequence, when the source can stream them.
   */
  private completeEvents(): SessionEvent[] {
    if (this.history === undefined) return [...this.log]
    const prefix: SessionEvent[] = []
    this.readEvents(0, this.baseSeq, (event) => { prefix.push(event) })
    return [...prefix, ...this.log]
  }

  /**
   * Resolve one event by its absolute sequence without requiring a full snapshot.
   * @param seq - absolute event sequence to resolve.
   * @returns the event at `seq`, or `undefined` when it is outside the log.
   */
  eventAt(seq: number): SessionEvent | undefined {
    if (!Number.isSafeInteger(seq) || seq < 0 || seq >= this.seq) return undefined
    return this.eventAtInternal(seq)
  }

  /**
   * Return the resident suffix at an absolute sequence without expanding a historical prefix.
   * @param fromSeq - absolute sequence at which the resident suffix starts.
   * @returns immutable resident events from `fromSeq` through the current end.
   */
  eventsFrom(fromSeq: number): readonly SessionEvent[] {
    if (!Number.isSafeInteger(fromSeq) || fromSeq < this.baseSeq || fromSeq > this.seq) {
      throw new RangeError(`session "${this.id}" suffix starts outside [${this.baseSeq}, ${this.seq}]`)
    }
    return Object.freeze([...this.log.slice(fromSeq - this.baseSeq)])
  }

  /**
   * Per-type facts about every event of this session so far, stored or resident.
   * @returns counts and last positions by event type.
   */
  get historySummary(): SessionHistorySummary {
    return this.#summaryThrough(this.seq)
  }

  /**
   * How many events of one type the session holds.
   * @param type - event type to count.
   * @returns the number of such events, stored or resident.
   */
  countOfEvent(type: string): number {
    const resident = this.residentByType.get(type)?.length ?? 0
    // Without a boundary summary the stored side is unknown and must be counted.
    return this.inherited === undefined ? resident + this.#countStored(type) : resident + (this.inherited.countByType[type] ?? 0)
  }

  /** Count the stored events of one type when no boundary summary describes them. */
  #countStored(type: string): number {
    if (this.history === undefined) return 0
    let count = 0
    this.readEvents(0, this.baseSeq, (event) => {
      if (event.type === type) count += 1
    })
    return count
  }

  /**
   * Whether the session holds at least one event of one type.
   * @param type - event type to look for.
   * @returns whether such an event exists, stored or resident.
   */
  hasEvent(type: string): boolean {
    return this.countOfEvent(type) > 0
  }

  /**
   * The latest event of any of the given types. Only the returned event is
   * read from storage; nothing else before the window is touched.
   * @param types - event types to accept.
   * @param beforeSeq - optional exclusive upper bound; defaults to the log end.
   * @returns the latest matching event, or undefined when none exists.
   */
  latestEvent(types: readonly string[], beforeSeq?: number): SessionEvent | undefined {
    const end = beforeSeq === undefined ? this.seq : Math.min(beforeSeq, this.seq)
    let bestSeq = -1
    for (const type of types) {
      for (const seq of [this.#latestResident(type, end), this.inherited?.lastSeqByType[type]]) {
        if (seq !== undefined && seq < end && seq > bestSeq) bestSeq = seq
      }
    }
    // A resident match is later than every stored event, so it ends the search.
    if (bestSeq >= this.baseSeq) return this.eventAtInternal(bestSeq)
    // Without a boundary summary the stored side is unknown: walk back only as
    // far as the match instead of reading the whole prefix.
    if (this.inherited === undefined && this.history !== undefined) {
      const accepted = new Set(types)
      for (let seq = Math.min(end, this.baseSeq) - 1; seq >= 0; seq -= 1) {
        const event = this.eventAtInternal(seq)
        if (event === undefined) throw new Error(`session "${this.id}" has no event at seq ${seq}`)
        if (accepted.has(event.type)) return event
      }
    }
    if (bestSeq < 0) return undefined
    return this.eventAtInternal(bestSeq)
  }

  /** The last resident sequence of one type below an exclusive bound. */
  #latestResident(type: string, end: number): number | undefined {
    const seqs = this.residentByType.get(type)
    if (seqs === undefined || seqs.length === 0) return undefined
    const index = this.#firstAtOrAfter(seqs, end)
    return index === 0 ? undefined : seqs[index - 1]
  }

  /** Binary search: the first index whose sequence is at or above a bound. */
  #firstAtOrAfter(seqs: readonly number[], bound: number): number {
    let low = 0
    let high = seqs.length
    while (low < high) {
      const middle = (low + high) >>> 1
      // oxlint-disable-next-line typescript/no-non-null-assertion -- `middle` is below `high`, which is at most the length.
      if (seqs[middle]! < bound) low = middle + 1
      else high = middle
    }
    return low
  }

  /**
   * Visit the events of `[fromSeq, toSeq)` in sequence order. Resident events
   * come from memory; events before the window come from storage, streamed
   * when the source can seek and resolved one by one otherwise.
   * @param fromSeq - first absolute sequence to visit.
   * @param toSeq - exclusive end of the range.
   * @param visit - receives each validated, immutable event.
   */
  readEvents(fromSeq: number, toSeq: number, visit: (event: SessionEvent) => void): void {
    const start = Math.max(fromSeq, 0)
    const end = Math.min(toSeq, this.seq)
    if (start >= end) return
    const storedEnd = Math.min(end, this.baseSeq)
    const history = this.history
    if (start < storedEnd && history?.readRange !== undefined) {
      let expected = start
      history.readRange(start, storedEnd, (source) => {
        visit(this.#adoptHistorical(source, expected))
        expected += 1
      })
    } else {
      for (let seq = start; seq < storedEnd; seq += 1) {
        const event = this.eventAtInternal(seq)
        if (event === undefined) throw new Error(`session "${this.id}" has no event at seq ${seq}`)
        visit(event)
      }
    }
    const from = Math.max(start, this.baseSeq) - this.baseSeq
    const to = end - this.baseSeq
    if (from < to) for (const event of this.log.slice(from, to)) visit(event)
  }

  /** How many events before the window this instance has read from storage. */
  get historicalReadCount(): number {
    return this.historicalReads
  }

  /**
   * Store a service-owned state for the turn boundary being published. Services
   * call it from a `session/event` listener while that boundary's `turn/end` is
   * published; a state stored at any other moment never reaches a boundary.
   * @param key - the contributing service's name.
   * @param value - the state; it must be losslessly JSON-serializable.
   */
  setCheckpointState(key: string, value: unknown): void {
    const snapshot = snapshotJsonValue(value)
    if (snapshot === undefined) throw new Error(`session "${this.id}" checkpoint state "${key}" is not losslessly JSON-serializable`)
    this.boundaryContributions.set(key, { value: snapshot, throughSeq: this.seq })
  }

  /**
   * The state a contributing service stored for the boundary this window
   * starts at.
   * @param key - the contributing service's name.
   * @returns the stored state, or undefined outside a window or when none was stored.
   */
  checkpointState(key: string): unknown {
    return this.restoredBoundary?.contributors?.[key]
  }

  /**
   * The latest completed-turn boundary this instance published through, with
   * the surface and service states in force there.
   * @returns the boundary, or undefined before this instance completes a turn.
   */
  turnBoundaryState(): SessionTurnBoundary | undefined {
    return this.turnBoundary
  }

  /**
   * Capture the state at a completed turn once its `turn/end` has been
   * published: the surface and per-type facts through the boundary, the
   * projection rewrites in force, and every service state stored while the
   * boundary was published.
   * @param baseSeq - the first sequence after the completed turn.
   */
  private captureTurnBoundary(baseSeq: number): void {
    // The rewrites in force are current only once every surface node is derived.
    this.refreshDerivedMessages()
    const contributors: Record<string, unknown> = {}
    for (const [key, stored] of this.boundaryContributions) {
      if (stored.throughSeq === baseSeq) contributors[key] = stored.value
    }
    this.turnBoundary = deepFreeze({
      baseSeq,
      summary: this.#summaryThrough(baseSeq),
      surface: { nodes: [...this.surfaceManager.nodes], replaceGeneration: this.surfaceManager.replaceGeneration },
      projectionOverrides: [...this.projectionOverrides].map(([seq, override]) => ({ seq, message: override.message })),
      ...Object.keys(contributors).length === 0 ? {} : { contributors },
    })
  }

  /**
   * The boundary state a completed turn would have captured at `baseSeq`,
   * computed from a fully resident log. No service contributes to it.
   * @param baseSeq - the first sequence after a completed turn.
   * @returns the boundary state, or undefined when it cannot be derived exactly.
   */
  boundaryStateAt(baseSeq: number): SessionTurnBoundary | undefined {
    if (this.baseSeq !== 0 || !Number.isSafeInteger(baseSeq) || baseSeq < 0 || baseSeq > this.seq) return undefined
    if (baseSeq > 0 && this.log[baseSeq - 1]?.type !== 'turn/end') return undefined
    this.refreshDerivedMessages()
    // A rewrite produced after the boundary would have replaced the one in force there.
    for (const override of this.projectionOverrides.values()) {
      if (override.eventSeq >= baseSeq) return undefined
    }
    const fold = foldSurface(this.log.slice(0, baseSeq))
    return deepFreeze({
      baseSeq,
      summary: this.#summaryThrough(baseSeq),
      surface: { nodes: fold.nodes, replaceGeneration: fold.replacements.length },
      projectionOverrides: [...this.projectionOverrides].map(([seq, override]) => ({ seq, message: override.message })),
    })
  }

  /** Count and position every event of the log below a bound, by type. */
  #summaryThrough(throughSeq: number): SessionHistorySummary {
    const countByType: Record<string, number> = { ...this.inherited?.countByType }
    const lastSeqByType: Record<string, number> = { ...this.inherited?.lastSeqByType }
    for (const [type, seqs] of this.residentByType) {
      const below = this.#firstAtOrAfter(seqs, throughSeq)
      const last = below === 0 ? undefined : seqs[below - 1]
      if (last === undefined) continue
      countByType[type] = (countByType[type] ?? 0) + below
      // Resident events follow every stored one, so this is the latest of the type.
      lastSeqByType[type] = last
    }
    return { countByType, lastSeqByType }
  }

  /** Record one accepted event's type and position. */
  #track(event: SessionEvent): void {
    const seqs = this.residentByType.get(event.type)
    if (seqs === undefined) this.residentByType.set(event.type, [event.seq])
    else seqs.push(event.seq)
  }

  /** Validate, freeze, and count one event read from storage at an expected sequence. */
  #adoptHistorical(source: SessionEvent, seq: number): SessionEvent {
    this.historicalReads += 1
    const snapshot = snapshotJsonValue(source)
    if (snapshot === undefined) throw new Error(`session "${this.id}" history event at seq ${seq} is not losslessly JSON-serializable`)
    if (snapshot.seq !== seq) throw new Error(`session "${this.id}" history event has seq ${String(snapshot.seq)}, expected ${seq}`)
    assertSessionEventEnvelope(snapshot, seq)
    assertSupportedRequestHeader(snapshot.type, snapshot.data, `history event at seq ${seq}`)
    return deepFreeze(snapshot)
  }

  private eventAtInternal(seq: number): SessionEvent | undefined {
    if (seq >= this.baseSeq) return this.log[seq - this.baseSeq]
    const cached = this.historical.get(seq)?.deref()
    if (cached !== undefined) return cached
    const source = this.history?.eventAt(seq)
    if (source === undefined) return undefined
    const frozen = this.#adoptHistorical(source, seq)
    this.historical.set(seq, new WeakRef(frozen))
    return frozen
  }

  /** The next event's sequence number — the window base plus the log length (the contiguity contract). */
  get seq(): number {
    return this.baseSeq + this.log.length
  }

  /**
   * During a tuple-array append's publication, the member being delivered to
   * `session/event` observers right now; undefined at every other time.
   * Observers use it to tell which batch member they are seeing, since each
   * is delivered only after the complete batch has entered the log.
   */
  get currentBatchPublication(): SessionEvent | undefined {
    return this.batchPublication
  }

  /** The member currently delivered to batch observers; set only inside {@link #appendEvents}. */
  private batchPublication: SessionEvent | undefined

  /**
   * Append one typed event to the log and synchronously notify observers via
   * the store-owned, module-private publication hooks. The hot path never blocks
   * on I/O — persistence plugins buffer asynchronously. Once the event enters
   * the log, the append is committed: observer failures are logged and
   * contained per listener, so they do not change the return value or prevent
   * later listeners from observing the same accepted event.
   *
   * @param type - The event type (key of {@link SessionEventMap}).
   * @param data - The event payload; must be JSON-serializable.
   * @param opts - Surface metadata: `surfaceOp` controls how the event enters
   *   the ordered surface; `sourceEventSeqs` lists the seq numbers of earlier
   *   events this one derives from. REQUIRED for
   *   {@link SurfaceEventType} events (every message-producing event must
   *   declare how it joins the surface, the sole source of derived model
   *   history) and
   *   rejected by the compiler for non-surface types like `turn/start` or
   *   `assistant/chunk`.
   * @returns the logged event — its assigned `seq`/`time` plus the SNAPSHOT of
   *   `data` that entered the log, so reading `event.data` back sees the logged
   *   value, never the caller's still-mutable input.
   * @throws if `data` or surface metadata is not losslessly JSON-serializable
   *   (BigInt, function, symbol, undefined, negative zero, non-finite number,
   *   circular reference, sparse array, or an exotic object such as
   *   Map/Set/Date/class instance), or when the candidate violates the
   *   canonical surface contract (marker shape and eligibility, unique
   *   earlier source-event references, positional replacement validity, and complete
   *   shadowed-node coverage). One recursive pass reads, validates, and
   *   copies each nested value once, so a stateful getter cannot supply one value
   *   to validation and another to storage. The event log is the durable source
   *   of truth, so a bad event fails at the append site rather than later during
   *   a backend flush. A synchronous internal dispatch validation failure or an
   *   append reentered while this acceptance/publication boundary is open also
   *   rejects before the log changes.
   */
  append<T extends SessionEventType>(
    type: T,
    data: SessionEventMap[T],
    ...opts: T extends SurfaceEventType ? [opts: SurfaceIntent] : []
  ): SessionEvent<T>
  /**
   * Append a whole batch of typed events as one publication: every member is
   * validated and snapshotted first, then the complete batch enters the log
   * and its members are delivered to `session/event` observers in order, under
   * a single publication envelope ({@link currentBatchPublication} names the
   * member in flight). A rejected member rejects the whole batch before the
   * log changes.
   * @param inputs - the batch, in log order.
   * @returns the logged events, in input order.
   */
  append(inputs: readonly SessionEventInput[]): readonly SessionEvent[]
  /** Implementation signature of the two `append` overloads above. */
  append(
    type: SessionEventType | readonly SessionEventInput[],
    data?: SessionEventMap[SessionEventType],
    ...opts: [opts?: SurfaceIntent]
  ): SessionEvent | readonly SessionEvent[] {
    if (typeof type !== 'string') return this.#appendEvents(type)
    const snapshot = this.#snapshotAppend(type, data, opts[0], `session event "${type}"`)
    // Payload getters can detach the Session while the snapshots are read.
    const entry = this.appendEntry()
    const event = this.#createAppendEvent(snapshot, this.baseSeq + this.log.length)
    this.surfaceManager.validateNext(event)
    if (entry !== undefined) entry.appending = true
    try {
      let callbacks: SessionCallback[] | undefined
      const callbackArgs: unknown[] = [this, event]
      if (entry !== undefined) {
        callbacks = collectSessionCallbacks(entry.emitCtx, [entry.carrier, 'session/event', ...callbackArgs])
      }
      this.log.push(event)
      this.#track(event)
      this.eventsSnapshot = undefined
      if (callbacks !== undefined && entry !== undefined) {
        invokeContainedSessionObservers(entry.emitCtx, 'session/event', entry.id, callbackArgs, callbacks)
      }
      if (event.type === 'turn/end') this.captureTurnBoundary(event.seq + 1)
    } finally {
      if (entry !== undefined) {
        entry.appending = false
        if (entry.detachRequested && !entry.announcing) entry.detach()
      }
    }
    return event
  }

  /**
   * Validate and append consecutive events together: every member is validated
   * before any enters the log, sequences are assigned after all payload
   * snapshots are read, and observers see each member only after the complete
   * batch — log and surface — is committed.
   * @param inputs - event payloads and surface intents in commit order.
   * @returns immutable committed events in the same order.
   * @throws before changing the log if any member is empty (a sparse array
   * names the index), not losslessly JSON-serializable, or fails surface or
   * header validation.
   */
  #appendEvents(inputs: readonly SessionEventInput[]): readonly SessionEvent[] {
    this.appendEntry()
    if (inputs.length === 0) return []
    const snapshots = Array.from({ length: inputs.length }, (_, index) => {
      const input = inputs.at(index)
      if (input === undefined) throw new Error(`session batch has an empty member at index ${index}`)
      const [type, data, surfaceOpts] = input
      return this.#snapshotAppend(type, data, surfaceOpts, `session batch member ${index} ("${type}")`)
    })
    // A payload getter may append to or detach the Session while the snapshots are read.
    const entry = this.appendEntry()
    const startSeq = this.baseSeq + this.log.length
    const events = snapshots.map((snapshot, index) => this.#createAppendEvent(snapshot, startSeq + index))
    const acceptSurface = this.surfaceManager.prepareBatch(events)
    if (entry !== undefined) entry.appending = true
    try {
      const publications = entry === undefined ? [] : events.map((event) => {
        const args: unknown[] = [this, event]
        const callbacks = collectSessionCallbacks(entry.emitCtx, [entry.carrier, 'session/event', ...args])
        return { args, callbacks }
      })
      for (const event of events) {
        this.log.push(event)
        this.#track(event)
      }
      this.eventsSnapshot = undefined
      acceptSurface()
      if (entry !== undefined) {
        for (const [index, { args, callbacks }] of publications.entries()) {
          this.batchPublication = events[index]
          invokeContainedSessionObservers(entry.emitCtx, 'session/event', entry.id, args, callbacks)
        }
      }
      const turnEnd = events.findLast(event => event.type === 'turn/end')
      if (turnEnd !== undefined) this.captureTurnBoundary(turnEnd.seq + 1)
    } finally {
      this.batchPublication = undefined
      if (entry !== undefined) {
        entry.appending = false
        if (entry.detachRequested && !entry.announcing) entry.detach()
      }
    }
    return events
  }

  /**
   * Snapshot one append candidate's payload and surface metadata. Surface
   * metadata is read as the two documented fields only, so an already-logged
   * event may serve as the options object unchanged.
   * @param label - error-message prefix naming the call site.
   */
  #snapshotAppend(
    type: SessionEventType,
    data: unknown,
    surfaceOpts: SessionEventSurfaceOptions | undefined,
    label: string,
  ) {
    const surfaceMetadata = {
      ...surfaceOpts?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: surfaceOpts.sourceEventSeqs },
      ...surfaceOpts?.surfaceOp === undefined ? {} : { surfaceOp: surfaceOpts.surfaceOp },
    }
    const dataSnapshot = snapshotJsonValue(data)
    if (dataSnapshot === undefined) {
      throw new Error(`${label} carries non-JSON-serializable data`)
    }
    assertSupportedRequestHeader(type, dataSnapshot, label)
    const surfaceMetadataSnapshot = snapshotJsonValue(surfaceMetadata)
    if (surfaceMetadataSnapshot === undefined) {
      throw new Error(`${label} carries non-JSON-serializable surface metadata`)
    }
    return { type, data: dataSnapshot, surfaceMetadata: surfaceMetadataSnapshot as { surfaceOp?: unknown; sourceEventSeqs?: unknown } }
  }

  /** Freeze one snapshotted candidate as a log event at the given sequence. */
  #createAppendEvent(
    snapshot: { type: SessionEventType; data: unknown; surfaceMetadata: { surfaceOp?: unknown; sourceEventSeqs?: unknown } },
    seq: number,
  ): SessionEvent {
    return deepFreeze({
      type: snapshot.type,
      seq,
      time: Date.now(),
      data: snapshot.data,
      ...snapshot.surfaceMetadata,
    } as unknown as SessionEvent)
  }

  /**
   * Admission for append paths: store-owned Sessions refuse appends outside
   * their SessionStore, and no append may reenter an open publication.
   * @returns the current store attachment, or undefined for an independent Session.
   */
  private appendEntry(): SessionEntry | undefined {
    const entry = attachments.get(this)
    if (entry === null) {
      throw new Error(`session "${this.id}" cannot append outside a SessionStore`)
    }
    if (entry?.appending) {
      throw new Error('session append cannot reenter while another append is being published')
    }
    return entry
  }

  /** Cached fold of the request-header events — see {@link requestHeader}. */
  private headerFold: EpochHeader | undefined
  /** Log position (events consumed) the header fold has reached. */
  private headerFoldSeq = 0
  /** Whether the lazy historical prefix has supplied request projection state. */
  private historicalRequestStateLoaded = false

  /**
   * The {@link EpochHeader} in force after the log's last header event — the
   * header the NEXT request will be compared against — or undefined before
   * the first `request/header` snapshot. The live, incrementally-maintained
   * form of `foldRequestHeader(session.events)`: each header event is folded
   * once, when first seen, so a per-step read costs O(new events).
   * @returns the folded header, or undefined when no header event exists yet.
   */
  requestHeader(): EpochHeader | undefined {
    this.loadHistoricalRequestState()
    if (this.headerFoldSeq < this.log.length) {
      // Frozen on update: the fold is session state exposed by reference — a
      // consumer mutating it in place (instead of building a replacement)
      // would desync every later comparison against the log, so mutation
      // throws instead.
      this.headerFold = deepFreeze(foldRequestHeader(this.log.slice(this.headerFoldSeq), this.headerFold))
      this.headerFoldSeq = this.log.length
    }
    return this.headerFold
  }

  /** Cached fold of `request/context` events. */
  private contextFold: RequestContext | undefined
  private contextFoldSeq = 0

  /**
   * Return the latest resolved route metadata, or `undefined` before the first
   * `request/context` event. Each event is folded once.
   * @returns the latest immutable route metadata.
   */
  requestContext(): RequestContext | undefined {
    this.loadHistoricalRequestState()
    if (this.contextFoldSeq < this.log.length) {
      for (const event of this.log.slice(this.contextFoldSeq)) {
        if (event.type === 'request/context') this.contextFold = deepFreeze({ ...event.data })
      }
      this.contextFoldSeq = this.log.length
    }
    return this.contextFold
  }

  /**
   * Seed incremental request projections from the stored prefix only when a
   * windowed session first needs them: one read per event type.
   */
  private loadHistoricalRequestState(): void {
    if (this.historicalRequestStateLoaded || this.history === undefined) return
    const headerEvent = this.latestEvent(['request/header'])
    const contextEvent = this.latestEvent(['request/context'])
    this.headerFold = headerEvent?.type === 'request/header' ? deepFreeze(foldRequestHeader([headerEvent])) : undefined
    this.contextFold = contextEvent?.type === 'request/context' ? deepFreeze({ ...contextEvent.data }) : undefined
    this.headerFoldSeq = this.log.length
    this.contextFoldSeq = this.log.length
    this.historicalRequestStateLoaded = true
  }

  /** The derived-message cache: frozen projections, extended per unseen node. */
  private derived: Message[] = []
  /** Surface position (nodes projected) the cache has reached. */
  private derivedNodes = 0
  /** {@link SurfaceManager.replaceGeneration} the cache was built under. */
  private derivedGeneration = 0
  /** Registered message-projection interpreters keyed by their event type. */
  private readonly projectionByType: Map<string, SessionMessageProjection>
  /** Log position (exclusive) through which projection events were interpreted. */
  private projectionCursor = 0
  /**
   * Whether projection events before the window replay through history. A
   * window that brought no boundary state has no other record of them.
   */
  private readonly replayStoredProjections: boolean
  /**
   * Base derivation plus projection overrides, keyed by original event seq.
   * Doubles as the composing history handed to each projection's `project`.
   */
  private readonly messagesBySeq = new Map<number, Message>()

  /**
   * Derive the LLM message history by walking the ordered sequences of
   * message-producing events maintained by `surfaceOp` markers. The
   * surface is the single source of derived history: every message-producing
   * append records its `surfaceOp`, so a raw event with no marker (a chunk, a
   * turn boundary) is correctly absent, and a compaction `replace` deletes the
   * shadowed nodes from the derivation. The projection rules are
   * {@link deriveEventMessage}, folded per node, then the registered
   * {@link SessionMessageProjection} interpreters rewrite messages named by
   * plugin-owned decision events (model-visible projections such as
   * `image/offload`); projections supplied at construction stay fixed for the
   * session's life.
   *
   * CACHED: each surface node is projected exactly once, when first seen — a
   * call costs O(new nodes), and a surface rewrite (a `replace`;
   * {@link SessionSurface.replaceGeneration}) rebuilds. The returned array is
   * a fresh snapshot per call (later appends never grow an array a caller
   * already holds); the `Message` objects in it are SHARED and **deep-frozen**.
   * Their content reuses the already frozen durable event data, so the cache
   * needs no second deep clone and consumers still cannot mutate the log.
   * @returns a fresh array of the shared, frozen derived history.
   */
  deriveMessages(): Message[] {
    this.refreshDerivedMessages()
    return [...this.derived]
  }

  private refreshDerivedMessages(): void {
    const surface = this.surface
    const nodes = surface.nodes
    const generation = surface.replaceGeneration
    if (generation !== this.derivedGeneration) {
      this.derived = []
      this.derivedNodes = 0
      this.derivedGeneration = generation
      this.messagesBySeq.clear()
      // The base fold restarts, so the projection history replays over it from
      // the window — otherwise stubs applied to nodes that survive the
      // replacement would be silently dropped. Rewrites restored from before
      // the window re-enter with their nodes below.
      this.projectionCursor = this.replayStoredProjections ? 0 : this.baseSeq
    }
    for (const seq of nodes.slice(this.derivedNodes)) {
      const event = this.eventAt(seq)
      if (event === undefined) throw new Error(`session "${this.id}" has no surface event at seq ${seq}`)
      const msg = this.deriveEventMessage(event)
      // A surface node is one of the five message-producing types, but an
      // empty-content assistant/message (a max-tokens step that hosts only
      // usage) derives to null and must not enter the transcript.
      if (msg) {
        const override = this.restoredOverrides.get(seq)
        const message = override ?? msg
        this.derived.push(message)
        this.messagesBySeq.set(seq, message)
        if (override !== undefined) this.projectionOverrides.set(seq, { message: override, eventSeq: -1 })
      }
    }
    this.derivedNodes = nodes.length
    this.applyMessageProjections(nodes)
  }

  /**
   * Interpret projection-bearing events committed since the last derivation.
   * Each interpreter receives the composing history — the base derivation
   * plus overrides from earlier projections — so consecutive decisions
   * compose. A nonempty update rebuilds the flat cache; overrides for seqs no
   * longer on the surface (shadowed by a replacement) are retained but never
   * surface again.
   * @param nodes - the current surface sequences in model-visible order.
   */
  private applyMessageProjections(nodes: readonly number[]): void {
    if (this.projectionByType.size === 0) return
    let changed = false
    while (this.projectionCursor < this.seq) {
      const event = this.eventAt(this.projectionCursor)
      if (event === undefined) throw new Error(`session "${this.id}" has no projection event at seq ${String(this.projectionCursor)}`)
      const projection = this.projectionByType.get(event.type)
      if (projection === undefined) {
        this.projectionCursor += 1
        continue
      }
      const updates = projection.project(event, {
        nodes,
        eventAt: seq => this.eventAt(seq),
        messages: this.messagesBySeq,
      })
      for (const [seq, message] of updates) {
        this.messagesBySeq.set(seq, message)
        this.projectionOverrides.set(seq, { message, eventSeq: event.seq })
        changed = true
      }
      this.projectionCursor += 1
    }
    if (!changed) return
    const composed = this.messagesBySeq
    this.derived = nodes.flatMap((seq) => {
      const message = composed.get(seq)
      return message === undefined ? [] : [message]
    })
  }

  /**
   * Read a current surface message with all durable projections applied.
   * @param seq - absolute sequence of the surface event.
   * @returns the projected message, or undefined for a shadowed or empty node.
   */
  projectedMessageAt(seq: number): Message | undefined {
    this.refreshDerivedMessages()
    return this.messagesBySeq.get(seq)
  }

  /**
   * Instance face of the pure per-node `deriveEventMessage` export from
   * `surface.ts`.
   * @param event - the event to project.
   * @returns the derived message, or null when the event produces none.
   */
  deriveEventMessage(event: SessionEvent): Message | null {
    return deriveEventMessage(event)
  }
}

/** A fork source: either the live session object or its live store id. */
export type SessionForkSource = Session | SessionId

/**
 * Rejection codes for session forking: the fork source id is unknown to the
 * live store (`SESSION_NOT_FOUND`) or names a session object that is not the
 * store's live instance (`SESSION_NOT_LIVE`); the requested child id is
 * already taken (`SESSION_ALREADY_EXISTS`); the boundary is not a contiguous
 * existing seq (`INVALID_BOUNDARY`); or the selected prefix ends inside an
 * open turn (`OPEN_TURN`).
 */
export type SessionForkErrorCode =
  | 'SESSION_NOT_FOUND'
  | 'SESSION_NOT_LIVE'
  | 'SESSION_ALREADY_EXISTS'
  | 'INVALID_BOUNDARY'
  | 'OPEN_TURN'

/** Typed error for session fork rejections. */
export class SessionForkError extends Error {
  constructor(message: string, public readonly code: SessionForkErrorCode) {
    super(message)
    this.name = 'SessionForkError'
  }
}

/**
 * In-memory session store (`ctx.sessions`).
 *
 * Persistence is intentionally not implemented here — persistence plugins
 * subscribe to `session/event` and flush on `session/flush` / dispose.
 */
export class SessionStore extends Service {
  private store = new Map<SessionId, SessionEntry>()
  private counter = 0
  /** Registered message-projection interpreters; contributions live until their registering fibers unload. */
  private readonly projections: SessionMessageProjection[] = []

  /** The projection interpreters every newly prepared session derives through. */
  get messageProjections(): readonly SessionMessageProjection[] {
    return this.projections
  }

  /**
   * Register one message-projection interpreter for sessions this store
   * prepares afterwards. Already-live sessions keep the interpreters they
   * were constructed with; disposing the contribution removes it from later
   * preparations only.
   * @param projection - pure definition owned by the event's plugin.
   * @returns the fiber-owned disposer.
   * @throws when another definition already interprets this event type.
   */
  registerMessageProjection(projection: SessionMessageProjection): () => void {
    if (this.projections.some(item => item.type === projection.type)) {
      throw new Error(`session message projection "${projection.type}" is already registered`)
    }
    const dispose = this.ctx.effect(() => {
      this.projections.push(projection)
      return () => {
        this.projections.splice(this.projections.indexOf(projection), 1)
      }
    }, 'sessions.registerMessageProjection()')
    return () => void dispose()
  }

  constructor(ctx: Context) {
    super(ctx, 'sessions')
    ctx.inject(['typert'], (typeCtx) => {
      typeCtx.typert.lookups.register('session', {
        parameter: 'session',
        wire: 'sessionId',
        hostTypeSymbol: '@deepseek-ai/dsh-session#Session',
        wireTypeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
        resolve: sessionId => this.get(sessionId),
      })
    })
  }

  /**
   * Create a session owned by the calling fiber: disposing that fiber stops
   * event notification and removes the session from the store. `options.seed`
   * populates the session with a copy of those events (replay/fork);
   * `options.meta` attaches creation metadata (validated absolute `cwd`, seed
   * and parent lineage, and delegation depth) as the immutable
   * {@link SessionHeader} (the store fills `version`/`id`/`createdAt`).
   *
   * For an agent whose session must be torn down IN ORDER with its loop (so the
   * loop's final events are published before the store attachment ends), do NOT use this
   * — fold the session lifecycle into the agent's own effect via
   * {@link prepare} + {@link enter} + {@link announce} (see
   * `dsh-agent-loop`'s creation transaction).
   *
   * @param id - the session id; omitted, the store mints `session-<n>`.
   * @param options - seed events and/or creation metadata for the header.
   * @returns the live session, already entered and announced.
   * @throws if a session with `id` already exists, metadata is not a plain
   *   lossless-JSON record with valid scalar fields, or `meta.cwd` is a
   *   non-absolute path (storage backends key directories off it).
   */
  create(id?: SessionId, options?: CreateSessionOptions): Session {
    const session = this.prepare(id, options)
    // Single effect owned by the calling fiber. Yield the detach BEFORE
    // announcing so a throwing `session/created` listener rolls the attach back
    // (the generator effect disposes already-yielded disposers on a throw)
    // instead of leaking the store entry and its publication hooks.
    this.ctx.effect(function* (this: SessionStore) {
      yield this.enter(session)
      this.announce(session)
    }.bind(this), 'sessions.create()')
    return session
  }

  /**
   * Build a session WITHOUT entering it into the store — validate the id/cwd and
   * construct the {@link Session} (with its immutable {@link SessionHeader}).
   * Pairs with {@link enter} + {@link announce}: a caller that owns a composite
   * `ctx.effect` (the agent factory) folds the session lifecycle into that ONE
   * effect so a fiber unload tears the session + agent down as a single ORDERED
   * chain rather than as racing sibling effects — which would remove the publication hooks
   * before the driver's closing events commit, dropping them.
   *
   * @param id - the session id; omitted, the store mints `session-<n>`.
   * @param options - seed events and/or creation metadata for the header. With
   *   `seedSource: 'persistence'`, metadata and events must be fresh detached
   *   graphs whose ownership transfers to this call: they are validated and
   *   frozen in place through {@link Session.fromRestore}, so the caller must
   *   retain no mutable aliases.
   * @returns the constructed session, NOT yet in the store.
   * @throws if a session with `id` already exists, metadata is not a plain
   *   lossless-JSON record with valid scalar fields, or `meta.cwd` is a
   *   non-absolute path.
   */
  prepare(id?: SessionId, options?: PrepareSessionOptions): Session {
    let sessionId: SessionId
    if (id === undefined) {
      do sessionId = SessionId(`session-${++this.counter}`)
      while (this.store.has(sessionId))
    } else {
      sessionId = SessionId(id)
    }
    if (this.store.has(sessionId)) throw new Error(`session "${sessionId}" already exists`)
    if (options?.seedSource === 'persistence') {
      return Session.fromRestore(
        sessionId, options.seed, options.meta, options.history, options.surface, this.messageProjections, options.boundary,
      )
    }
    const seed = options?.seed
    const meta = options?.meta
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: sessionId,
      createdAt: meta?.createdAt ?? Date.now(),
      ...meta?.cwd === undefined ? {} : { cwd: meta.cwd },
      ...meta?.parentSession === undefined ? {} : { parentSession: meta.parentSession },
      ...meta?.seedLength === undefined ? {} : { seedLength: meta.seedLength },
      ...meta?.origin === undefined ? {} : { origin: meta.origin },
      ...meta?.delegationDepth === undefined ? {} : { delegationDepth: meta.delegationDepth },
      ...meta?.agentProfile === undefined ? {} : { agentProfile: meta.agentProfile },
    }
    return Session.create(sessionId, seed, header, this.messageProjections)
  }

  /**
   * Enter a {@link prepare}d session into the store: install the module-private
   * append publication hooks and add it to the store. Returns the DETACH
   * disposer (hooks + store removal). Does NOT emit `session/created` —
   * the caller yields this disposer inside its effect and THEN calls
   * {@link announce}, so a throwing `session/created` listener rolls the attach
   * back instead of leaking it.
   *
   * Re-checks the id for a duplicate: `prepare` and `enter` are public
   * cross-package primitives and a caller may interleave arbitrary work (or
   * another create) between them, so a stale prepared session must NOT overwrite
   * a live store entry of the same id — its detach disposer would later delete
   * the REAL session. The {@link create} convenience and the agent factory call
   * the two back-to-back so they never trip this, but the public API cannot
   * assume that.
   *
   * @param session - a {@link prepare}d session not yet in the store.
   * @returns the detach disposer (publication hooks + store removal). When called from
   *   a synchronous `session/created` listener, removal and disposal wait until
   *   that creation dispatch unwinds.
   * @throws if a session with this id is already in the store.
   */
  enter(session: Session): () => void {
    const id = session.id
    const carrier = scopeTarget(session, scopeOf(this.ctx))
    // This is the authoritative collision boundary after arbitrary unpublished
    // preparation. Only one exact same-id transaction can publish.
    if (this.store.has(id)) throw new Error(`session "${id}" already exists`)
    if (attachments.get(session) != null) throw new Error(`session "${id}" is already attached to a store`)
    const entry: SessionEntry = {
      id,
      session,
      carrier,
      emitCtx: this.ctx,
      announced: false,
      announcing: false,
      appending: false,
      detachRequested: false,
      detach: () => { this.detachEntered(entry) },
    }
    this.store.set(id, entry)
    attachments.set(session, entry)
    let entered = true
    const detach = (): void => {
      if (!entered) return
      entered = false
      // A lifecycle listener may own the advanced detach capability. Keep the
      // entry and its publication hooks live until synchronous creation or append
      // publication unwinds, then publish the paired disposal edge.
      if (entry.announcing || entry.appending) {
        entry.detachRequested = true
        return
      }
      entry.detach()
    }
    return detach
  }

  /** Remove one exact entered session and emit its paired disposal when announced. */
  private detachEntered(entry: SessionEntry): void {
    entry.detachRequested = false
    // A stale capability cannot remove observers or storage belonging to a
    // later same-id lifecycle.
    /* v8 ignore next -- enter() rejects replacement while this single-shot detach capability is live. */
    if (this.store.get(entry.id) !== entry) return
    this.store.delete(entry.id)
    // The null marker refuses later appends: a session whose store lifecycle
    // ended must not silently accept events nothing will persist.
    attachments.set(entry.session, null)
    if (entry.announced) this.emitDisposed(entry)
  }

  /** Emit `session/created` exactly once for an {@link enter}ed session (with
   * the carrier {@link enter} captured). Separate from {@link enter} so the
   * caller can yield the detach disposer first (rollback safety — see
   * {@link enter}).
   * @param session - the entered session to announce to listeners.
   * @throws if the session is not live or its announcement already began,
   *   including a reentrant call from a creation listener. */
  announce(session: Session): void {
    const entry = this.liveEntryFor(session)
    if (entry.announced || entry.announcing) {
      throw new Error(`session "${entry.id}" was already announced`)
    }
    // Mark before emit: Cordis emit may deliver to earlier listeners and then
    // throw. Rollback must still pair that partial creation with disposal, and
    // a listener cannot recursively create a second lifecycle edge.
    entry.announced = true
    const callbackArgs: unknown[] = [session]
    entry.announcing = true
    try {
      const callbacks = collectSessionCallbacks(this.ctx, [entry.carrier, 'session/created', session])
      for (const callback of callbacks) {
        // Synchronous throws intentionally propagate and veto publication; the
        // yielded detach then emits the paired disposal edge. An async function
        // is nevertheless assignable to a void listener, so observe its returned
        // promise: rejection is too late to roll back and must be logged instead
        // of becoming unhandled.
        const returned: unknown = callback(...callbackArgs)
        void Promise.resolve(returned).catch((error: unknown) => {
          this.ctx.logger.warn(`session "${entry.id}": session/created listener rejected: ${String(error)}`)
        })
      }
    } finally {
      entry.announcing = false
      if (entry.detachRequested && !entry.appending) entry.detach()
    }
  }

  /** Emit the paired teardown notification with per-listener containment. */
  private emitDisposed(entry: SessionEntry): void {
    const callbackArgs: unknown[] = [entry.session]
    try {
      const callbacks = collectSessionCallbacks(this.ctx, [entry.carrier, 'session/disposed', entry.session])
      invokeContainedSessionObservers(this.ctx, 'session/disposed', entry.id, callbackArgs, callbacks)
    } catch (error: unknown) {
      // `emit()` aggregates listener failures; name their messages. Any other
      // thrown value keeps its own text so the containment log never throws.
      /* v8 ignore next -- the dispatch contract throws AggregateError */
      const members = error instanceof AggregateError ? ` [${error.errors.map(String).join('; ')}]` : ''
      this.ctx.logger.warn(`session "${entry.id}": session/disposed dispatch threw: ${String(error)}${members}`)
    }
  }

  /**
   * Publish one successfully completed explicit close with per-listener
   * containment. The close owner calls this only after detach succeeds.
   * @param event - session identity retained before detach.
   */
  emitClosed(event: SessionClosedEvent): void {
    const callbackArgs: unknown[] = [event]
    try {
      const callbacks = collectSessionCallbacks(this.ctx, [this.ctx, 'session/closed', event])
      invokeContainedSessionObservers(this.ctx, 'session/closed', event.sessionId, callbackArgs, callbacks)
    } catch (error: unknown) {
      this.ctx.logger.warn(`session "${event.sessionId}": session/closed dispatch threw: ${String(error)}`)
    }
  }

  /**
   * Dispatch the awaited `session/flush` durability checkpoint for `session`,
   * with the carrier captured at {@link enter}. THE flush entry point: the
   * store owns the carrier, so callers (the checkpoint policy's per-request
   * barrier, goal-round-driver's idle checkpoint, teardown drains, and consumers
   * that flush themselves before reading storage) must come through here
   * rather than dispatch a raw `ctx.parallel('session/flush', …)` — one owner,
   * one spelling, and the scoped-dispatch invariant can pin it.
   * @param session - the session whose buffered events must reach durable storage.
   * @returns whether at least one durability listener participated, after every
   *   listener has settled successfully.
   * @throws the first registered listener failure after every listener settles.
   */
  async flush(session: Session): Promise<boolean> {
    const { carrier } = this.liveEntryFor(session)
    const callbackArgs: unknown[] = [session]
    const callbacks = collectSessionCallbacks(this.ctx, [carrier, 'session/flush', session])
    const results = await Promise.allSettled(callbacks.map((callback) => {
      try {
        return callback(...callbackArgs)
      } catch (error: unknown) {
        // Preserve the listener's exact rejection value; flush is a caller-owned
        // failure boundary, and Cordis listeners may throw arbitrary values.
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors
        return Promise.reject(error)
      }
    }))
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failure !== undefined) throw failure.reason
    return callbacks.length > 0
  }

  /** Return the exact live entry; detached/prepared objects reject. */
  private liveEntryFor(session: Session): SessionEntry {
    const entry = attachments.get(session)
    if (entry === null || entry === undefined || this.store.get(entry.id) !== entry) {
      throw new Error(`session "${session.id}" is not live in this store`)
    }
    return entry
  }

  /**
   * Look up a live session.
   * @param id - the session id to look up.
   * @returns the session, or undefined when no live session has that id.
   */
  get(id: SessionId): Session | undefined {
    return this.store.get(id)?.session
  }

  /**
   * All live sessions, in creation order.
   * @returns a fresh array; mutating it does not affect the store.
   */
  list(): Session[] {
    return [...this.store.values()].map(entry => entry.session)
  }

  /**
   * Create a live child session from a stable prefix of a live source.
   * `boundary` is an inclusive source event seq; omitted means the source's
   * current last event. The selected slice may end with a between-turn event
   * but must not end inside an open turn.
   *
   * @param source - Live source session object or id.
   * @param boundary - Inclusive source event seq to fork through; omitted means
   *   the source's current last event, and omitted on an empty source forks an
   *   empty child.
   * @param childSessionId - Optional child session id; omitted delegates to
   *   `SessionStore`'s id policy.
   * @returns The created live child session.
   */
  fork(source: SessionForkSource, boundary?: number, childSessionId?: SessionId): Session {
    if (childSessionId !== undefined && this.get(childSessionId) !== undefined) {
      throw new SessionForkError(`session "${childSessionId}" already exists`, 'SESSION_ALREADY_EXISTS')
    }
    const liveSource = this._resolveForkSource(source)
    const seed = this._forkSeed(liveSource, boundary)
    return this.create(childSessionId, {
      seed,
      meta: {
        ...liveSource.header.cwd !== undefined ? { cwd: liveSource.header.cwd } : {},
        parentSession: liveSource.id,
        seedLength: seed.length,
      },
    })
  }

  private _forkSeed(session: Session, requestedBoundary: number | undefined): SessionEvent[] {
    const events = session.events
    const lastEvent = events.at(-1)
    let boundary: number
    if (requestedBoundary !== undefined) {
      boundary = requestedBoundary
    } else {
      if (lastEvent === undefined) return []
      boundary = lastEvent.seq
    }
    if (!Number.isSafeInteger(boundary) || boundary < 0) {
      throw new SessionForkError(
        `fork boundary for session "${session.id}" must be a non-negative safe integer, got ${String(boundary)}`,
        'INVALID_BOUNDARY',
      )
    }
    if (boundary >= events.length) {
      const lastSeq = events.at(-1)?.seq
      throw new SessionForkError(
        `fork boundary ${boundary} does not exist in session "${session.id}" (last seq: ${lastSeq ?? 'none'})`,
        'INVALID_BOUNDARY',
      )
    }

    const boundaryEvent = events[boundary]
    if (boundaryEvent === undefined || boundaryEvent.seq !== boundary) {
      throw new SessionForkError(
        `fork boundary ${boundary} does not match a contiguous event seq in session "${session.id}"`,
        'INVALID_BOUNDARY',
      )
    }
    const lastTurnBoundary = events.slice(0, boundary + 1)
      .findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
    if (lastTurnBoundary?.type === 'turn/start') {
      throw new SessionForkError(
        `fork boundary ${boundary} in session "${session.id}" ends inside open turn ${lastTurnBoundary.data.turn}`,
        'OPEN_TURN',
      )
    }

    return events.slice(0, boundary + 1)
  }

  private _resolveForkSource(source: SessionForkSource): Session {
    if (typeof source === 'string') {
      const session = this.get(source)
      if (session === undefined) throw new SessionForkError(`session "${source}" not found`, 'SESSION_NOT_FOUND')
      return session
    }

    const live = this.get(source.id)
    if (live === undefined) {
      throw new SessionForkError(`session "${source.id}" not found`, 'SESSION_NOT_FOUND')
    }
    if (live !== source) throw new SessionForkError(`session "${source.id}" is not the live store instance`, 'SESSION_NOT_LIVE')
    return source
  }

}

export default SessionStore
