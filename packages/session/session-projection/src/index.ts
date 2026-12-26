/**
 * Service Definition and drive registry for the session-projection capability seam: the merge-extensible `SessionProjectionMap` type
 * table, the `ProjectionDefinition` state-driven computation unit contract,
 * and the `ctx.sessionProjections` registry that DRIVES every registered unit
 * forward eagerly over committed session events. Domain host plugins
 * contribute pure mathematics (init/apply/view); the framework owns the
 * subscription, the per-session watermark cache, and change notification;
 * carriers consume the snapshot read face and the change feed. Neither side
 * knows the other
 * (capability-seam three-way split). Design authority: the session-projection
 * RFC (.agents/notes/proposed/architecture/2026-07-27-session-projection-and-command-log.md).
 *
 * Whole-value event rule (load-bearing): a state-carrying log event MUST
 * carry the complete post-change state, never a bare delta — it keeps every
 * unit's transition trivially cheap and every served value self-describing.
 *
 * @module @deepseek-ai/dsh-session-projection
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { ZodType } from 'zod'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionProjections: SessionProjectionRegistry
  }
}

import type { SessionProjectionMap } from './types.ts'

export type { SessionProjectionMap } from './types.ts'

/**
 * One domain's state-driven computation unit: three pure synchronous
 * functions plus declarations — never an opaque getter. The framework drives
 * `apply` on every committed session event; the domain holds no
 * subscriptions and owns only the mathematics. All three functions MUST be
 * synchronous (an async unit would tear the carriers' consistency cut) and
 * `state` MUST be plain JSON (the persisted-cache precondition).
 */
export interface ProjectionDefinition<K extends keyof SessionProjectionMap, S> {
  /** The projection key this unit owns (its `SessionProjectionMap` entry). */
  key: K
  /** Validates the wire payload (`view` output) before it leaves the host. */
  schema: ZodType<SessionProjectionMap[K]>
  /**
   * State for the empty log.
   * @returns the initial state.
   */
  init(): S
  /**
   * Pure transition: previous state + one committed event → next state. A
   * unit uninterested in an event MUST return the same state reference — an
   * unchanged reference (`Object.is`) produces zero downstream work.
   * @param state - the state covering all prior events.
   * @param event - the next committed session event.
   * @returns the next state (same reference when the event is not the unit's).
   */
  apply(state: S, event: SessionEvent): S
  /**
   * State → wire payload (the read-side projection). The live drive keeps
   * the two latest raw results and compares them with `Object.is`; an
   * object-valued view must reuse its reference to suppress publication
   * across internal-only state changes.
   * @param state - the current state.
   * @returns the whole current value for this unit's key.
   */
  view(state: S): SessionProjectionMap[K]
  /**
   * Persisted-cache invalidation version: bump whenever the serialized state fields or the
   * fold semantics change, so persisted `(sessionId, key, ver, seq, val)`
   * rows from an older unit are discarded instead of being forward-applied
   * into garbage. Non-negative integer.
   */
  stateVersion: number
  /**
   * Whether this key belongs in summary rows (`session.list`, `subagent.history`
   * pages). `false` opts the key out — heavy list-shaped values stay off the
   * listing wire while every open face (history tail baseline, `session/projection`
   * push frames, explicit key reads) keeps serving them. Default `true`.
   */
  summary?: boolean
}

/**
 * One host-only unit: the same eager drive, lazy fold and checkpoint rows as
 * any unit, for state only host plugins read. Nothing of it reaches a
 * snapshot, a summary row or the change feed.
 */
export interface HostProjectionDefinition<S> {
  /** Names the unit's checkpoint rows and its host reads; no client sees it. */
  key: string
  /**
   * State for the empty log.
   * @returns the initial state.
   */
  init(): S
  /**
   * Pure transition: previous state + one committed event → next state. A
   * unit uninterested in an event MUST return the same state reference.
   * @param state - the state covering all prior events.
   * @param event - the next committed session event.
   * @returns the next state (same reference when the event is not the unit's).
   */
  apply(state: S, event: SessionEvent): S
  /** Persisted-cache invalidation version; see {@link ProjectionDefinition.stateVersion}. */
  stateVersion: number
}

/** Read face of one registered host-only unit. */
export interface HostProjection<S> {
  /**
   * The unit's state covering every event the session has committed so far,
   * folded from `init` over the session's log on first read. The value is
   * live: treat it as immutable.
   * @param session - the session whose state is read.
   * @returns the state at the session's current cursor.
   * @throws when the unit is no longer registered.
   */
  stateOf(session: Session): S
  /** Unregister this registration; the read stops working once the last registrant leaves. */
  dispose(): void
}

/**
 * Change-feed listener: one unit's raw `view` result changed by `Object.is`
 * for one session. `value` is the schema-validated output; `seq` is the
 * unit's watermark at emission (the seq of the event that caused the
 * change).
 */
export type ProjectionChangeListener = (
  session: Session,
  key: Extract<keyof SessionProjectionMap, string>,
  value: unknown,
  seq: number,
) => void

/**
 * One consistent read cut over every registered client unit for one session.
 * `asOfSeq` is the shared watermark — the seq of the last event every value
 * reflects (`-1` for an empty log, mirroring `session/subscribed.lastSeq`).
 */
export interface ProjectionSnapshot {
  /** Seq of the last event the values reflect; -1 for an empty log. */
  asOfSeq: number
  /** Whole current value per registered key. */
  values: Partial<SessionProjectionMap>
}

/**
 * One unit's checkpoint: its internal state (plain JSON by the unit
 * contract), the seq of the last event folded into it, and the unit
 * `stateVersion` that produced it — the persisted projection-cache row
 * `(sessionId, key, ver, seq, val)` minus the two outer keys. A row is
 * never authoritative, only a fold shortcut: `restore` discards it on a
 * version mismatch or when it claims events past the stored log end.
 */
export interface ProjectionCheckpointRow {
  /** The registering unit's `stateVersion` at fold time. */
  ver: number
  /** Seq of the last event folded into `val`; -1 for the empty log. */
  seq: number
  /** The unit's internal state — plain JSON per the unit contract. */
  val: unknown
}

/** Checkpoint rows keyed by projection key (one session's persisted cache value). */
export type ProjectionCheckpoint = Record<string, ProjectionCheckpointRow>

/** Type-erased client view: what the drive validates, publishes and feeds (the registration contract already proved the typed form). */
interface ErasedWire {
  schema: { parse(value: unknown): unknown }
  view(state: unknown): unknown
  summary: boolean
}

/** Type-erased unit the drive machinery works with. */
interface ErasedDefinition {
  key: string
  /** `undefined` for a host-only unit: driven and checkpointed, never published. */
  wire: ErasedWire | undefined
  init(): unknown
  apply(state: unknown, event: SessionEvent): unknown
  stateVersion: number
}

/** Per-session per-unit watermark and fixed live-drive view buffer. */
interface UnitCell {
  state: unknown
  /** Seq of the last event passed through `apply` (regardless of change). */
  observedSeq: number
  /** `[previousView, currentView]`; undefined slots mean no cached comparison. */
  readonly views: [unknown, unknown]
}

/** One unit's cell paired with the registration that owns it. */
interface OwnedCell {
  readonly registration: Registration
  readonly cell: UnitCell
}

/** A cell of one unit at its initial state, watermarked at the event before `toSeq`. */
function freshCell(def: ErasedDefinition, toSeq: number): UnitCell {
  return { state: def.init(), observedSeq: toSeq - 1, views: [undefined, undefined] }
}

/**
 * One live registration: the unit plus its per-session cells (dropped whole
 * once the last registrant releases it).
 *
 * `refs` exists because one unit definition already serves every session — the
 * cells are keyed by `Session` — while the registrants are now per-session:
 * an agent preset mounts the same tool package once per agent, so N sessions
 * on one preset register the same key N times. Without a count the first
 * registrant would own the disposer, and its session ending would strip the
 * projection from every other live session.
 */
interface Registration {
  readonly def: ErasedDefinition
  readonly cells: WeakMap<Session, UnitCell>
  /** Live registrants sharing this unit; the last one out removes the key. */
  refs: number
}

/**
 * `ctx.sessionProjections`: the projection unit table and its drive. The
 * service subscribes to `session/event` once; every committed event passes
 * every registered unit's `apply` (eager drive). A changed state reference
 * computes the next client view; the change feed is notified only when its
 * raw result changes by `Object.is`.
 * Cells build lazily — a unit registered after events flowed, or a session
 * older than the registry, folds `init` over the session's log on first
 * touch (event or read). A lazy fold streams the part of a resumed session
 * that stays in storage instead of materialising it — once for every cell a
 * read or an event builds — and a cell the drive or a hydration already
 * installed reads nothing before the window.
 * Registration is an effect (disposer rides the
 * calling fiber): an unloaded domain plugin's key disappears from snapshots
 * and clients read it as capability absence. Domain
 * plugins register under `ctx.inject(['sessionProjections'], …)` so headless
 * assemblies without the registry stay unaffected. Registrants sharing a key
 * share one unit and are counted: the same tool package mounted in N agent
 * presets registers N times, and the key survives until the last one
 * unloads.
 */
export class SessionProjectionRegistry extends Service {
  private readonly registrations = new Map<string, Registration>()
  private readonly listeners = new Set<ProjectionChangeListener>()

  /**
   * Create and install the registry as `ctx.sessionProjections`.
   * @param ctx - Cordis context that owns the service.
   */
  constructor(ctx: Context) {
    super(ctx, 'sessionProjections')
    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      this.drive(session, event)
    })
  }

  /**
   * Register one domain's unit. The registration is an effect on the calling
   * context's fiber: disposing the fiber (or calling the returned disposer)
   * removes the key — and the unit's cached cells — from subsequent drives
   * and snapshots.
   * @param definition - key, state schema, pure unit functions, and stateVersion.
   * @returns the exact disposer that unregisters this unit.
   */
  register<K extends keyof SessionProjectionMap, S>(definition: ProjectionDefinition<K, S>): () => void {
    return this.install({
      key: definition.key,
      wire: {
        schema: definition.schema,
        view: (state): unknown => definition.view(state as S),
        summary: definition.summary !== false,
      },
      init: (): S => definition.init(),
      apply: (state, event): S => definition.apply(state as S, event),
      stateVersion: definition.stateVersion,
    })
  }

  /**
   * Register one host-only unit. It is driven, folded and checkpointed like
   * any unit, its state is read through the returned face, and no snapshot,
   * summary row or change feed carries it. The registration is an effect on
   * the calling context's fiber, shared and counted like any unit's.
   * @param definition - key, pure unit functions, and stateVersion.
   * @returns the read face of the unit.
   */
  registerHost<S>(definition: HostProjectionDefinition<S>): HostProjection<S> {
    const dispose = this.install({
      key: definition.key,
      wire: undefined,
      init: (): S => definition.init(),
      apply: (state, event): S => definition.apply(state as S, event),
      stateVersion: definition.stateVersion,
    })
    return {
      stateOf: session => this.stateOf(definition.key, session) as S,
      dispose: () => {
        dispose()
      },
    }
  }

  /** Share or add one unit's registration; the disposer rides the calling fiber. */
  private install(definition: ErasedDefinition): () => void {
    if (!Number.isSafeInteger(definition.stateVersion) || definition.stateVersion < 0) {
      throw new Error(`session projection ${JSON.stringify(definition.key)} stateVersion must be a non-negative integer, got ${String(definition.stateVersion)}`)
    }
    const dispose = this.ctx.effect(function* (this: SessionProjectionRegistry) {
      const key = definition.key
      const existing = this.registrations.get(key)
      if (existing === undefined) {
        this.registrations.set(key, { def: definition, cells: new WeakMap(), refs: 1 })
      } else {
        // A differing `stateVersion` is the one incompatibility this can name:
        // the versioned contract says the cached state shape differs, so the
        // two registrants cannot share cells. Anything else about a definition
        // is functions, which no runtime comparison can tell apart.
        if (existing.def.stateVersion !== definition.stateVersion) {
          throw new Error(`session projection key ${JSON.stringify(key)} is already registered at stateVersion ${String(existing.def.stateVersion)}; refusing to share it with stateVersion ${String(definition.stateVersion)}`)
        }
        if ((existing.def.wire === undefined) !== (definition.wire === undefined)) {
          throw new Error(`session projection key ${JSON.stringify(key)} is already registered as a ${existing.def.wire === undefined ? 'host-only' : 'client'} unit; refusing to share it with a ${definition.wire === undefined ? 'host-only' : 'client'} unit`)
        }
        existing.refs += 1
      }
      yield () => {
        const live = this.registrations.get(key)
        /* v8 ignore next -- the disposer runs once per successful registration, so the entry it counted is still here */
        if (live === undefined) return
        live.refs -= 1
        if (live.refs === 0) this.registrations.delete(key)
      }
    }.bind(this), 'sessionProjections.register()')
    return () => void dispose()
  }

  /**
   * The live state of one registered unit at a session's current cursor; a
   * released key has nothing to read. Events the eager drive never delivered —
   * a Session appended outside a SessionStore — are folded before the read.
   */
  private stateOf(key: string, session: Session): unknown {
    const registration = this.registrations.get(key)
    if (registration === undefined) {
      throw new Error(`session projection ${JSON.stringify(key)} is no longer registered`)
    }
    const cell = this.cellOf(registration, session, session.seq)
    if (session.seq - 1 > cell.observedSeq) {
      session.readEvents(cell.observedSeq + 1, session.seq, (event) => {
        cell.state = registration.def.apply(cell.state, event)
      })
      cell.observedSeq = session.seq - 1
    }
    return cell.state
  }

  /**
   * Keys a summary row may carry: every registered key whose definition does
   * not opt out with `summary: false` (the heavy list-shaped values stay off
   * the `session.list` / `subagent.history` wire; every open face keeps
   * serving them). Rebuilt per call — equivalent to being stable between
   * registration changes.
   * @returns the summary key set for the currently registered units.
   */
  summaryKeys(): ReadonlySet<string> {
    const keys = new Set<string>()
    for (const registration of this.registrations.values()) {
      if (registration.def.wire?.summary === true) keys.add(registration.def.key)
    }
    return keys
  }

  /**
   * Subscribe to the change feed. The registration is an effect on the
   * calling context's fiber.
   * @param listener - called once per unit whose raw view changed by `Object.is`, per committed event.
   * @returns the exact disposer that unsubscribes.
   */
  onChanged(listener: ProjectionChangeListener): () => void {
    const dispose = this.ctx.effect(() => {
      this.listeners.add(listener)
      return () => {
        this.listeners.delete(listener)
      }
    }, 'sessionProjections.onChanged()')
    return () => void dispose()
  }

  /**
   * One consistent cut over every registered client unit for one session,
   * read from the watermark cache (missing cells fold lazily over the
   * session's log). Fully synchronous — every value and `asOfSeq` reflect the
   * same log position. Each value passes its unit's schema before leaving.
   * A host-only unit contributes no value and is not folded by this read.
   * @param session - the session whose projection values are read.
   * @returns the snapshot; `values` is empty when no client unit is registered.
   */
  snapshot(session: Session): ProjectionSnapshot {
    this.buildCells(this.clientRegistrations(), session, session.seq)
    const values: Record<string, unknown> = {}
    for (const registration of this.registrations.values()) {
      const wire = registration.def.wire
      if (wire === undefined) continue
      const cell = this.cellOf(registration, session, session.seq)
      values[registration.def.key] = wire.schema.parse(wire.view(cell.state))
    }
    return { asOfSeq: session.seq - 1, values: values }
  }

  /** Every registered client unit, in registration order. */
  private clientRegistrations(): Registration[] {
    return [...this.registrations.values()].filter(registration => registration.def.wire !== undefined)
  }

  /**
   * State-level checkpoint of every registered unit for one session, read
   * from the watermark cache (missing cells fold lazily over the session's
   * log). This is the write side of the persisted projection cache: the
   * returned rows are the `(key → {ver, seq, val})` part of the durable
   * `(sessionId, key, ver, seq, val)`
   * rows. Every `val` is a DETACHED structured clone — never the live
   * cell reference: the watermark cache is this registry's authoritative
   * mutable state, and a caller reaching the live reference could corrupt
   * every subsequent snapshot and frame through it (plain JSON by the unit
   * contract, so the clone is total).
   * @param session - the session whose unit states are checkpointed.
   * @returns one row per registered key; empty when no unit is registered.
   */
  checkpoint(session: Session): ProjectionCheckpoint {
    this.buildCells([...this.registrations.values()], session, session.seq)
    const rows: ProjectionCheckpoint = {}
    for (const registration of this.registrations.values()) {
      const cell = this.cellOf(registration, session, session.seq)
      rows[registration.def.key] = {
        ver: registration.def.stateVersion,
        seq: cell.observedSeq,
        val: structuredClone(cell.state),
      }
    }
    return rows
  }

  /**
   * The stored seq a {@link restore} tail read over `checkpoint` must start
   * at: one event BELOW the lowest usable watermark (a row is usable when
   * its `ver` matches the live unit's `stateVersion`; an absent or mismatched row
   * pulls the floor to `0` — that key must refold the full log). The
   * one-below anchor is load-bearing: the tail then proves how far the
   * stored log still extends, so {@link restore} can detect a log that
   * shrank below a row's watermark (crash-repair truncation) instead of
   * serving the stale row as current — an empty tail read from the anchor
   * yields an end below every watermark and the restore rejects for a full
   * re-read.
   * @param checkpoint - persisted rows for one session (possibly stale or empty).
   * @returns the seq to hand the persistence `readFrom`, or `undefined`
   *   when no unit is registered (no read needed — {@link restore} would
   *   serve empty values regardless).
   */
  restoreFloor(checkpoint: ProjectionCheckpoint): number | undefined {
    let floor: number | undefined
    for (const registration of this.registrations.values()) {
      const row = checkpoint[registration.def.key]
      const need = row !== undefined && row.ver === registration.def.stateVersion
        ? Math.max(row.seq + 1, 0)
        : 0
      floor = floor === undefined ? need : Math.min(floor, need)
    }
    return floor === undefined ? undefined : Math.max(floor - 1, 0)
  }

  /**
   * View a checkpoint's rows without any log read: for every registered
   * client unit whose row's `ver` matches, serve the schema-validated
   * `view` of the stored state; a host-only unit, a mismatched row or an
   * absent row leaves its key absent (a cold or listing consumer treats it as not-yet-available and a
   * fuller read path refolds it). The zero-I/O rung of the read ladder —
   * values are as stale as their rows, never wrong.
   * @param checkpoint - persisted rows for one session (possibly stale or empty).
   * @returns whole values per key with a usable row; empty when none.
   */
  viewCheckpoint(checkpoint: ProjectionCheckpoint): Partial<SessionProjectionMap> {
    const values: Record<string, unknown> = {}
    for (const registration of this.registrations.values()) {
      const def = registration.def
      const wire = def.wire
      const row = checkpoint[def.key]
      if (wire === undefined || row === undefined || row.ver !== def.stateVersion) continue
      values[def.key] = wire.schema.parse(wire.view(row.val))
    }
    return values
  }

  /**
   * Cold read: fold every registered unit over a stored log suffix, seeding
   * each from its checkpoint row when usable — the one read recipe (cached
   * state + forward tail replay + `view`) applied without a live `Session`.
   * Call with the events returned by a persistence
   * `readFrom(id, restoreFloor(checkpoint))` and that same floor as
   * `baseSeq`; the floor's one-below anchor makes the supplied end honest,
   * so a shrunk log is detected here. A host-only unit folds and refreshes
   * its row but contributes no value. A row is usable iff its
   * `ver` matches the live unit's `stateVersion`, it does not predate `baseSeq`
   * (`seq >= baseSeq - 1`), and it does not claim events past the
   * supplied end (`seq <= endSeq`); an unusable row is discarded
   * and its key refolds from `init` — which is only sound over the full
   * log, so a discarded row with `baseSeq > 0` throws (the caller re-reads
   * from seq 0, e.g. after a crash-repair truncation shrank the log below
   * a row's watermark).
   * @param checkpoint - persisted rows for one session (possibly stale or empty).
   * @param events - the stored events with `seq >= baseSeq`, in seq order.
   * @param baseSeq - the seq `events` starts at (its first event's seq when non-empty).
   * @returns the snapshot cut at the supplied log end (`asOfSeq` is the last
   *   supplied event's seq, `baseSeq - 1` for an empty tail) plus the
   *   refreshed checkpoint rows at that cut, ready for a durable write-back.
   */
  restore(checkpoint: ProjectionCheckpoint, events: readonly SessionEvent[], baseSeq: number):
  { snapshot: ProjectionSnapshot; checkpoint: ProjectionCheckpoint } {
    const endSeq = events.at(-1)?.seq ?? baseSeq - 1
    const values: Record<string, unknown> = {}
    const refreshed: ProjectionCheckpoint = {}
    for (const registration of this.registrations.values()) {
      const def = registration.def
      const row = checkpoint[def.key]
      const usable = row !== undefined
        && row.ver === def.stateVersion
        && row.seq >= baseSeq - 1
        && row.seq <= endSeq
      if (!usable && baseSeq > 0) {
        throw new Error(
          `session projection ${JSON.stringify(def.key)} cannot restore from seq ${baseSeq}: `
          + 'its checkpoint row is missing, version-mismatched, or beyond the supplied log end; re-read from seq 0',
        )
      }
      let state = usable ? row.val : def.init()
      const from = usable ? row.seq : baseSeq - 1
      for (const event of events) {
        if (event.seq > from) state = def.apply(state, event)
      }
      if (def.wire !== undefined) values[def.key] = def.wire.schema.parse(def.wire.view(state))
      refreshed[def.key] = { ver: def.stateVersion, seq: endSeq, val: state }
    }
    return {
      snapshot: { asOfSeq: endSeq, values: values },
      checkpoint: refreshed,
    }
  }

  /**
   * Seed every registered unit's live cell from a validated checkpoint and
   * forward tail. The cells are installed only after the detached restore
   * succeeds, so a missing or mismatched row at a nonzero `baseSeq` rejects
   * before changing live state. The supplied tail is folded exactly once;
   * later snapshots use the installed cells instead of lazily refolding the
   * session log.
   * @param session - the live session whose cells are seeded.
   * @param checkpoint - persisted rows for one session.
   * @param events - stored events with `seq >= baseSeq`, in seq order.
   * @param baseSeq - the seq the supplied tail starts at.
   * @returns the snapshot at the supplied tail's log end.
   */
  hydrate(
    session: Session,
    checkpoint: ProjectionCheckpoint,
    events: readonly SessionEvent[],
    baseSeq: number,
  ): ProjectionSnapshot {
    if (!Number.isSafeInteger(baseSeq) || baseSeq < 0 || baseSeq > session.seq
      || events.length !== session.seq - baseSeq || events.some((event, index) => event.seq !== baseSeq + index)) {
      throw new Error('projection hydration requires a contiguous tail through the current Session end')
    }
    const restored = this.restore(structuredClone(checkpoint), events, baseSeq)
    for (const registration of this.registrations.values()) {
      const row = restored.checkpoint[registration.def.key] as ProjectionCheckpointRow
      registration.cells.set(session, {
        state: row.val,
        observedSeq: restored.snapshot.asOfSeq,
        views: [undefined, undefined],
      })
    }
    return restored.snapshot
  }

  /** Fold the events before `toSeq` into cells that start from `init`, then install them. */
  private foldCells(session: Session, toSeq: number, cells: readonly OwnedCell[]): void {
    session.readEvents(0, toSeq, (event) => {
      for (const { registration, cell } of cells) cell.state = registration.def.apply(cell.state, event)
    })
    for (const { registration, cell } of cells) registration.cells.set(session, cell)
  }

  /** The cell of one registered unit for `session`, folded from init over the events before `toSeq` when the session has none. */
  private cellOf(registration: Registration, session: Session, toSeq: number): UnitCell {
    const held = registration.cells.get(session)
    if (held !== undefined) return held
    const cell = freshCell(registration.def, toSeq)
    this.foldCells(session, toSeq, [{ registration, cell }])
    return cell
  }

  /**
   * Fold the events before `toSeq` into every cell of `registrations` that
   * `session` lacks. The missing cells share one stream, so a resumed
   * session's stored prefix is read once for all of them.
   */
  private buildCells(registrations: readonly Registration[], session: Session, toSeq: number): void {
    const missing: OwnedCell[] = []
    for (const registration of registrations) {
      if (registration.cells.get(session) === undefined) {
        missing.push({ registration, cell: freshCell(registration.def, toSeq) })
      }
    }
    if (missing.length > 0) this.foldCells(session, toSeq, missing)
  }

  /** Eager drive: pass one committed event through every registered unit; notify on changed raw view references. */
  private drive(session: Session, event: SessionEvent): void {
    // A unit without a cell was registered after this session went live: its
    // history before this event folds here, then the normal gate applies.
    this.buildCells([...this.registrations.values()], session, event.seq)
    for (const registration of this.registrations.values()) {
      const cell = this.cellOf(registration, session, event.seq)
      const previousState = cell.state
      const next = registration.def.apply(previousState, event)
      const changed = !Object.is(next, previousState)
      cell.state = next
      cell.observedSeq = event.seq
      const wire = registration.def.wire
      if (changed && wire !== undefined) {
        const views = cell.views
        views[0] = views[1]
        if (this.listeners.size > 0) {
          views[1] = wire.view(next)
          if (!Object.is(views[0], views[1])) {
            const value = wire.schema.parse(views[1])
            for (const listener of this.listeners) {
              listener(session, registration.def.key as Extract<keyof SessionProjectionMap, string>, value, event.seq)
            }
          }
        } else {
          views[1] = undefined
        }
      }
      // An unchanged state keeps its current view as the valid comparison
      // value for the next state change.
    }
  }
}

export default SessionProjectionRegistry
