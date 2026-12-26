/**
 * SessionProjectionRegistry unit drive: eager apply on committed events with
 * lazy cell build (registration after events, session after registration),
 * the Object.is no-change gates (same state or view reference ⇒ zero
 * change-feed work), snapshot consistency (asOfSeq = last event seq; values
 * from the watermark cache), duplicate-key rejection, stateVersion
 * validation, and effect-tied removal of registrations and change listeners
 * (HMR safety). Host-only units: read through their face, folded and
 * checkpointed like any unit, absent from snapshots, summary rows, the change
 * feed and restored client values. Windowed sessions: a hydrated or driven
 * cell reads nothing before the window, and a lazy fold streams the stored
 * prefix once into the same state a complete log folds.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHistorySource } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { HostProjection, HostProjectionDefinition, ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    'test/marks': { marks: string[] }
    'test/count': number
    'test/stable-view': { marks: string[] }
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'test/mark': { marks: string[] }
  }
}

/** Whole-value unit: latest test/mark event wins; unrelated events return the same reference. */
type MarksState = { marks: string[] } | null
const marksUnit = (): ProjectionDefinition<'test/marks', MarksState> => ({
  key: 'test/marks',
  schema: z.object({ marks: z.array(z.string()) }),
  init: () => null,
  apply: (state, event) => (event.type === 'test/mark' ? (event).data : state),
  view: state => state ?? { marks: [] },
  stateVersion: 1,
})

/** Counting unit over every event — state changes on each apply. */
const countUnit = (): ProjectionDefinition<'test/count', number> => ({
  key: 'test/count',
  schema: z.number().int().nonnegative(),
  init: () => 0,
  apply: state => state + 1,
  view: state => state,
  stateVersion: 1,
})

/** Host-only unit counting the test marks; it has no client view. */
const hostCountUnit = (): HostProjectionDefinition<number> => ({
  key: 'test/host-count',
  init: () => 0,
  apply: (state, event) => (event.type === 'test/mark' ? state + 1 : state),
  stateVersion: 1,
})

/** Revision-buffering unit: revision-only applies keep the served view's reference. */
interface StableViewState {
  revision: number
  value: { marks: string[] }
}
const stableViewUnit = (
  view: (state: StableViewState) => StableViewState['value'],
): ProjectionDefinition<'test/stable-view', StableViewState> => ({
  key: 'test/stable-view',
  schema: z.object({ marks: z.array(z.string()) }),
  init: () => ({ revision: 0, value: { marks: [] } }),
  apply: (state, event) => {
    if (event.type === 'turn/start') return { ...state, revision: state.revision + 1 }
    if (event.type === 'test/mark') return { revision: state.revision + 1, value: event.data }
    return state
  },
  view,
  stateVersion: 1,
})

async function harness(): Promise<{ ctx: Context; session: Session }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  return { ctx, session: ctx.sessions.create() }
}

const mark = (session: Session, marks: string[]): SessionEvent =>
  session.append('test/mark', { marks })

describe('SessionProjectionRegistry drive', () => {
  it('drives a registered unit over committed events and snapshots the current value', async () => {
    const { ctx, session } = await harness()
    ctx.sessionProjections.register(marksUnit())
    mark(session, ['a'])
    mark(session, ['a', 'b'])
    const snapshot = ctx.sessionProjections.snapshot(session)
    expect(snapshot.values['test/marks']).toEqual({ marks: ['a', 'b'] })
    expect(snapshot.asOfSeq).toBe(session.seq - 1)
  })

  it('builds the cell lazily from the full log for a unit registered after events flowed', async () => {
    const { ctx, session } = await harness()
    mark(session, ['pre-registration'])
    ctx.sessionProjections.register(marksUnit())
    expect(ctx.sessionProjections.snapshot(session).values['test/marks']).toEqual({ marks: ['pre-registration'] })
    // The lazily-built cell then continues on the live drive path.
    mark(session, ['after'])
    expect(ctx.sessionProjections.snapshot(session).values['test/marks']).toEqual({ marks: ['after'] })
  })

  it('serves init-derived state and asOfSeq -1 for an empty log', async () => {
    const { ctx, session } = await harness()
    ctx.sessionProjections.register(marksUnit())
    const snapshot = ctx.sessionProjections.snapshot(session)
    expect(snapshot.asOfSeq).toBe(-1)
    expect(snapshot.values['test/marks']).toEqual({ marks: [] })
  })

  it('notifies onChanged with the validated view and the causing seq, and skips same-reference applies', async () => {
    const { ctx, session } = await harness()
    ctx.sessionProjections.register(marksUnit())
    const seen: { key: string; value: unknown; seq: number; sessionId: string }[] = []
    ctx.sessionProjections.onChanged((changedSession, key, value, seq) => {
      seen.push({ key, value, seq, sessionId: String(changedSession.id) })
    })
    const event = mark(session, ['a'])
    // Non-matching event: apply returns the same reference — no notification.
    session.append('turn/start', { turn: 1 })
    expect(seen).toEqual([{ key: 'test/marks', value: { marks: ['a'] }, seq: event.seq, sessionId: String(session.id) }])
  })

  it('does not compute a view while no change listener exists', async () => {
    const { ctx, session } = await harness()
    const view = vi.fn((state: StableViewState) => state.value)
    ctx.sessionProjections.register(stableViewUnit(view))

    session.append('turn/start', { turn: 1 })
    session.append('turn/start', { turn: 2 })

    expect(ctx.sessionProjections.checkpoint(session)['test/stable-view']).toEqual({
      ver: 1,
      seq: 1,
      val: { revision: 2, value: { marks: [] } },
    })
    expect(view).not.toHaveBeenCalled()
  })

  it('publishes the first observed view and suppresses later same-reference views', async () => {
    const { ctx, session } = await harness()
    const view = vi.fn((state: StableViewState) => state.value)
    ctx.sessionProjections.register(stableViewUnit(view))

    const seen: unknown[] = []
    ctx.sessionProjections.onChanged((_session, key, value) => {
      if (key === 'test/stable-view') seen.push(value)
    })

    session.append('turn/start', { turn: 1 })
    session.append('turn/start', { turn: 2 })

    expect(seen).toEqual([{ marks: [] }])
    expect(view).toHaveBeenCalledTimes(2)

    mark(session, ['changed'])
    expect(seen).toEqual([{ marks: [] }, { marks: ['changed'] }])
    expect(view).toHaveBeenCalledTimes(3)
  })

  it('publishes the first view after an unobserved state change', async () => {
    const { ctx, session } = await harness()
    const view = vi.fn((state: StableViewState) => state.value)
    ctx.sessionProjections.register(stableViewUnit(view))
    const first: unknown[] = []
    const stop = ctx.sessionProjections.onChanged((_session, key, value) => {
      if (key === 'test/stable-view') first.push(value)
    })

    session.append('turn/start', { turn: 1 })
    stop()
    session.append('turn/start', { turn: 2 })
    expect(view).toHaveBeenCalledTimes(1)

    const resumed: unknown[] = []
    ctx.sessionProjections.onChanged((_session, key, value) => {
      if (key === 'test/stable-view') resumed.push(value)
    })
    session.append('turn/start', { turn: 3 })

    expect(first).toEqual([{ marks: [] }])
    expect(resumed).toEqual([{ marks: [] }])
    expect(view).toHaveBeenCalledTimes(2)
  })

  it('drives independently per session (cells are per-session watermarks)', async () => {
    const { ctx, session } = await harness()
    const other = ctx.sessions.create()
    ctx.sessionProjections.register(marksUnit())
    mark(session, ['one'])
    mark(other, ['two'])
    expect(ctx.sessionProjections.snapshot(session).values['test/marks']).toEqual({ marks: ['one'] })
    expect(ctx.sessionProjections.snapshot(other).values['test/marks']).toEqual({ marks: ['two'] })
  })

  it('runs every registered unit — a changing unit notifies while a same-reference unit stays silent', async () => {
    const { ctx, session } = await harness()
    ctx.sessionProjections.register(marksUnit())
    ctx.sessionProjections.register(countUnit())
    const changedKeys: string[] = []
    ctx.sessionProjections.onChanged((_session, key) => {
      changedKeys.push(key)
    })
    session.append('turn/start', { turn: 1 })
    // count applied (+1 change), marks returned the same reference.
    expect(changedKeys).toEqual(['test/count'])
    const snapshot = ctx.sessionProjections.snapshot(session)
    expect(snapshot.values['test/count']).toBe(1)
    expect(snapshot.values['test/marks']).toEqual({ marks: [] })
  })

  it('shares one unit between registrants of the same key', async () => {
    const { ctx, session } = await harness()
    ctx.sessionProjections.register(marksUnit())

    // One definition already serves every session (cells are keyed by
    // Session), and registrants are per-session now: an agent preset mounts
    // the same tool package once per agent.
    expect(() => ctx.sessionProjections.register(marksUnit())).not.toThrow()
    mark(session, ['kept'])
    expect(ctx.sessionProjections.snapshot(session).values['test/marks']).toEqual({ marks: ['kept'] })
  })

  it('keeps the unit until the last registrant releases it', async () => {
    const { ctx, session } = await harness()
    const first = ctx.sessionProjections.register(marksUnit())
    const second = ctx.sessionProjections.register(marksUnit())
    mark(session, ['kept'])

    first()

    // The regression this counts against: one session ending used to strip
    // the projection from every other live session, because the first
    // registrant owned the only disposer.
    expect(ctx.sessionProjections.snapshot(session).values['test/marks']).toEqual({ marks: ['kept'] })
    second()
    expect(ctx.sessionProjections.snapshot(session).values).toEqual({})
  })

  it('refuses to share a key across a stateVersion change', async () => {
    const { ctx } = await harness()
    ctx.sessionProjections.register(marksUnit())

    // The one incompatibility a runtime comparison can name: the versioned
    // contract says the cached state shape differs, so the two cannot share
    // cells. Everything else about a definition is functions.
    expect(() => ctx.sessionProjections.register({ ...marksUnit(), stateVersion: 9 }))
      .toThrow(/already registered at stateVersion 1; refusing to share it with stateVersion 9/)
  })

  it('rejects a non-integer or negative stateVersion at register time', async () => {
    const { ctx } = await harness()
    expect(() => ctx.sessionProjections.register({ ...marksUnit(), stateVersion: -1 })).toThrow(/stateVersion/)
    expect(() => ctx.sessionProjections.register({ ...marksUnit(), stateVersion: 1.5 })).toThrow(/stateVersion/)
  })

  it('register() disposer removes the key (with its cells) and frees it for re-registration', async () => {
    const { ctx, session } = await harness()
    const dispose = ctx.sessionProjections.register(marksUnit())
    mark(session, ['cached'])
    dispose()
    expect(ctx.sessionProjections.snapshot(session).values).toEqual({})
    ctx.sessionProjections.register(marksUnit())
    // Fresh registration rebuilds from the log, not from a stale cell.
    expect(ctx.sessionProjections.snapshot(session).values['test/marks']).toEqual({ marks: ['cached'] })
  })

  it('removes registrations and change listeners when their owning fiber unloads (HMR safety)', async () => {
    const { ctx, session } = await harness()
    const notifications: string[] = []
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      inner.sessionProjections.register(marksUnit())
      inner.sessionProjections.onChanged((_session, key) => {
        notifications.push(key)
      })
    }, { inject: ['sessionProjections'] }))
    mark(session, ['live'])
    expect(notifications).toEqual(['test/marks'])
    await fiber.dispose()
    mark(session, ['after-dispose'])
    expect(notifications).toEqual(['test/marks'])
    expect(ctx.sessionProjections.snapshot(session).values).toEqual({})
  })

  it('checkpoints every registered unit with its stateVersion and per-cell watermark', async () => {
    const { ctx, session } = await harness()
    ctx.sessionProjections.register(marksUnit())
    ctx.sessionProjections.register({ ...countUnit(), stateVersion: 7 })
    const markEvent = mark(session, ['a'])
    const rows = ctx.sessionProjections.checkpoint(session)
    expect(rows['test/marks']).toEqual({ ver: 1, seq: markEvent.seq, val: { marks: ['a'] } })
    expect(rows['test/count']).toEqual({ ver: 7, seq: markEvent.seq, val: 1 })
    // Empty log: init-derived state at watermark -1.
    const fresh = ctx.sessions.create()
    expect(ctx.sessionProjections.checkpoint(fresh)['test/marks']).toEqual({ ver: 1, seq: -1, val: null })
  })

  it('checkpoint states are detached clones — mutating them cannot corrupt the watermark cache', async () => {
    const { ctx, session } = await harness()
    ctx.sessionProjections.register(marksUnit())
    mark(session, ['a'])
    const rows = ctx.sessionProjections.checkpoint(session)
    // Hostile (or merely careless) consumer mutates the handed-out state.
    ;(rows['test/marks']?.val as { marks: string[] }).marks.push('INJECTED')
    // The registry's authoritative cell is untouched: snapshot and a fresh
    // checkpoint both still serve the committed value.
    expect(ctx.sessionProjections.snapshot(session).values['test/marks']).toEqual({ marks: ['a'] })
    expect(ctx.sessionProjections.checkpoint(session)['test/marks']?.val).toEqual({ marks: ['a'] })
  })

  it('restoreFloor anchors one below the lowest usable watermark and at 0 for missing or mismatched rows', async () => {
    const { ctx } = await harness()
    expect(ctx.sessionProjections.restoreFloor({})).toBeUndefined() // no unit registered
    ctx.sessionProjections.register(marksUnit())
    ctx.sessionProjections.register(countUnit())
    expect(ctx.sessionProjections.restoreFloor({})).toBe(0)
    // Lowest usable watermark is count's 5 → the anchored tail starts AT 5
    // (one below the first needed seq 6), so the read proves seq 5 still exists.
    expect(ctx.sessionProjections.restoreFloor({
      'test/marks': { ver: 1, seq: 10, val: { marks: [] } },
      'test/count': { ver: 1, seq: 5, val: 6 },
    })).toBe(5)
    // A version-mismatched row forces that key back to a full refold.
    expect(ctx.sessionProjections.restoreFloor({
      'test/marks': { ver: 2, seq: 10, val: { marks: [] } },
      'test/count': { ver: 1, seq: 5, val: 6 },
    })).toBe(0)
    // A fresh (-1) row still needs the whole tail from 0.
    expect(ctx.sessionProjections.restoreFloor({
      'test/marks': { ver: 1, seq: -1, val: null },
      'test/count': { ver: 1, seq: -1, val: 0 },
    })).toBe(0)
  })

  it('restore folds the tail past each usable row and refolds from init on version mismatch', async () => {
    const { ctx } = await harness()
    ctx.sessionProjections.register(marksUnit())
    ctx.sessionProjections.register(countUnit())
    const tail: SessionEvent[] = [
      { type: 'test/mark', seq: 3, time: 3, data: { marks: ['new'] } },
      { type: 'turn/end', seq: 4, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    // marks row usable (watermark 2, tail starts at 3); count row mismatched — but
    // a mismatch with baseSeq > 0 cannot silently refold: it throws for a re-read.
    expect(() => ctx.sessionProjections.restore({
      'test/marks': { ver: 1, seq: 2, val: { marks: ['old'] } },
      'test/count': { ver: 99, seq: 2, val: 3 },
    }, tail, 3)).toThrow(/re-read from seq 0/)
    // The full-log re-read (baseSeq 0) refolds the mismatched key from init.
    const full: SessionEvent[] = [
      { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } },
      { type: 'test/mark', seq: 1, time: 1, data: { marks: ['old'] } },
      { type: 'test/mark', seq: 2, time: 2, data: { marks: ['old', '2'] } },
      ...tail,
    ]
    const { snapshot, checkpoint } = ctx.sessionProjections.restore({
      'test/marks': { ver: 1, seq: 2, val: { marks: ['old', '2'] } },
      'test/count': { ver: 99, seq: 2, val: 3 },
    }, full, 0)
    expect(snapshot.asOfSeq).toBe(4)
    expect(snapshot.values['test/marks']).toEqual({ marks: ['new'] })
    expect(snapshot.values['test/count']).toBe(5) // refolded from init over all 5 events
    // The refreshed rows sit at the served cut, ready for a durable write-back.
    expect(checkpoint['test/marks']).toEqual({ ver: 1, seq: 4, val: { marks: ['new'] } })
    expect(checkpoint['test/count']).toEqual({ ver: 1, seq: 4, val: 5 })
  })

  it('restore over a suffix folds only past each row watermark and serves an exact empty-tail cut', async () => {
    const { ctx } = await harness()
    ctx.sessionProjections.register(marksUnit())
    ctx.sessionProjections.register(countUnit())
    const rows = {
      'test/marks': { ver: 1, seq: 4, val: { marks: ['done'] } },
      'test/count': { ver: 1, seq: 2, val: 3 },
    }
    const tail: SessionEvent[] = [
      { type: 'turn/start', seq: 3, time: 3, data: { turn: 2 } },
      { type: 'turn/end', seq: 4, time: 4, data: { turn: 2, reason: { kind: 'completed' } } },
    ]
    const { snapshot } = ctx.sessionProjections.restore(rows, tail, 3)
    expect(snapshot.asOfSeq).toBe(4)
    // marks already covers the tail (watermark 4): nothing re-applied.
    expect(snapshot.values['test/marks']).toEqual({ marks: ['done'] })
    // count folds exactly seqs 3 and 4 on top of its checkpoint.
    expect(snapshot.values['test/count']).toBe(5)

    // Empty tail (checkpoint is current): the cut sits at baseSeq - 1.
    const { snapshot: current } = ctx.sessionProjections.restore({
      'test/marks': { ver: 1, seq: 4, val: { marks: ['done'] } },
      'test/count': { ver: 1, seq: 4, val: 5 },
    }, [], 5)
    expect(current.asOfSeq).toBe(4)
    expect(current.values['test/count']).toBe(5)
  })

  it('hydrates a live cell from a checkpoint row and its forward tail', async () => {
    const { ctx, session } = await harness()
    session.append('turn/start', { turn: 1 })
    session.append('turn/start', { turn: 2 })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    const apply = vi.fn((state: number) => state + 1)
    ctx.sessionProjections.register({
      key: 'test/count',
      schema: z.number().int().nonnegative(),
      init: () => 0,
      apply,
      view: state => state,
      stateVersion: 1,
    })

    const snapshot = ctx.sessionProjections.hydrate(
      session,
      { 'test/count': { ver: 1, seq: 1, val: 2 } },
      [session.events[2]!],
      2,
    )

    expect(snapshot).toEqual({ asOfSeq: 2, values: { 'test/count': 3 } })
    expect(apply).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid hydration bounds and discontinuous tails without replacing live cells', async () => {
    const { ctx, session } = await harness()
    ctx.sessionProjections.register(countUnit())
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const before = ctx.sessionProjections.snapshot(session)
    const events = session.events
    for (const [baseSeq, tail] of [
      [-1, []], [0.5, []], [Number.NaN, []], [session.seq + 1, []],
      [0, events.slice(1)], [0, [...events].reverse()],
    ] as const) {
      expect(() => ctx.sessionProjections.hydrate(session, {}, tail, baseSeq))
        .toThrow('projection hydration requires a contiguous tail through the current Session end')
      expect(ctx.sessionProjections.snapshot(session)).toEqual(before)
    }
  })

  it('refuses to hydrate a nonzero-base tail when its row is invalid', async () => {
    const { ctx, session } = await harness()
    ctx.sessionProjections.register(countUnit())
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    expect(() => ctx.sessionProjections.hydrate(
      session,
      { 'test/count': { ver: 99, seq: 0, val: 1 } },
      [session.events[1]!],
      1,
    )).toThrow(/re-read from seq 0/)
  })

  it('does not lazily fold a tail again after hydration', async () => {
    const { ctx, session } = await harness()
    session.append('turn/start', { turn: 1 })
    session.append('turn/start', { turn: 2 })
    const tail = session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    const apply = vi.fn((state: number) => state + 1)
    ctx.sessionProjections.register({
      key: 'test/count',
      schema: z.number().int().nonnegative(),
      init: () => 0,
      apply,
      view: state => state,
      stateVersion: 1,
    })

    ctx.sessionProjections.hydrate(
      session,
      { 'test/count': { ver: 1, seq: 1, val: 2 } },
      [tail],
      2,
    )
    expect(ctx.sessionProjections.snapshot(session).values['test/count']).toBe(3)
    expect(ctx.sessionProjections.snapshot(session).values['test/count']).toBe(3)
    expect(apply).toHaveBeenCalledTimes(1)
  })

  it('viewCheckpoint serves version-matching rows without any log and skips mismatched keys', async () => {
    const { ctx } = await harness()
    ctx.sessionProjections.register(marksUnit())
    ctx.sessionProjections.register(countUnit())
    const values = ctx.sessionProjections.viewCheckpoint({
      'test/marks': { ver: 1, seq: 4, val: { marks: ['stored'] } },
      'test/count': { ver: 99, seq: 4, val: 5 }, // mismatched: absent
    })
    expect(values['test/marks']).toEqual({ marks: ['stored'] })
    expect('test/count' in values).toBe(false)
    expect(ctx.sessionProjections.viewCheckpoint({})).toEqual({})
  })

  it('restore rejects a row claiming events past the supplied log end (shrunk log ⇒ re-read)', async () => {
    const { ctx } = await harness()
    ctx.sessionProjections.register(countUnit())
    const rows = { 'test/count': { ver: 1, seq: 9, val: 10 } }
    // The anchored floor sits ON the watermark, so the tail read must return
    // at least seq 9 from an intact log…
    const floor = ctx.sessionProjections.restoreFloor(rows)
    expect(floor).toBe(9)
    // …an intact log serves the anchor event and the checkpoint stands as-is.
    const anchor: SessionEvent = { type: 'turn/end', seq: 9, time: 9, data: { turn: 2, reason: { kind: 'completed' } } }
    expect(ctx.sessionProjections.restore(rows, [anchor], 9).snapshot.values['test/count']).toBe(10)
    // …while a log crash-repaired down to fewer events returns an empty tail:
    // the row overreaches the proven end and a tail read cannot fix this key.
    expect(() => ctx.sessionProjections.restore(rows, [], 9)).toThrow(/re-read from seq 0/)
    // The full re-read discards the overreaching row and refolds from init.
    const events: SessionEvent[] = [
      { type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: 1, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const { snapshot } = ctx.sessionProjections.restore(rows, events, 0)
    expect(snapshot.asOfSeq).toBe(1)
    expect(snapshot.values['test/count']).toBe(2)
  })

  it('fails loud when a unit view violates its own schema (async unit output is unrepresentable)', async () => {
    const { ctx, session } = await harness()
    ctx.sessionProjections.register({
      key: 'test/marks',
      schema: z.object({ marks: z.array(z.string()) }),
      init: () => null as MarksState,
      apply: state => state,
      // A Promise (what an accidentally-async view would return) is not the
      // declared shape: the boundary parse rejects it before it leaves.
      view: () => Promise.resolve({ marks: [] }) as never,
      stateVersion: 1,
    })
    expect(() => ctx.sessionProjections.snapshot(session)).toThrow()
  })
})

describe('SessionProjectionRegistry host-only units', () => {
  it('reads a host-only unit through its face and keeps it off snapshots, summary rows and the change feed', async () => {
    const { ctx, session } = await harness()
    ctx.sessionProjections.register(marksUnit())
    const host = ctx.sessionProjections.registerHost(hostCountUnit())
    const fed: string[] = []
    ctx.sessionProjections.onChanged((_session, key) => {
      fed.push(key)
    })
    mark(session, ['a'])
    mark(session, ['b'])
    expect(host.stateOf(session)).toBe(2)
    expect(ctx.sessionProjections.snapshot(session).values).toEqual({ 'test/marks': { marks: ['b'] } })
    expect(ctx.sessionProjections.summaryKeys()).toEqual(new Set(['test/marks']))
    expect(fed).toEqual(['test/marks', 'test/marks'])
  })

  it('folds a host-only unit on its first read and folds nothing on a client read', async () => {
    const { ctx, session } = await harness()
    mark(session, ['before'])
    const apply = vi.fn((state: number, event: SessionEvent): number => (event.type === 'test/mark' ? state + 1 : state))
    const host = ctx.sessionProjections.registerHost({ ...hostCountUnit(), apply })
    ctx.sessionProjections.register(marksUnit())
    ctx.sessionProjections.snapshot(session)
    expect(apply).not.toHaveBeenCalled()
    expect(host.stateOf(session)).toBe(1)
    expect(apply).toHaveBeenCalledTimes(1)
    mark(session, ['after'])
    expect(host.stateOf(session)).toBe(2)
    expect(apply).toHaveBeenCalledTimes(2)
  })

  it('reads a host-only unit at the current cursor of a Session no drive observes', async () => {
    const { ctx } = await harness()
    const host = ctx.sessionProjections.registerHost(hostCountUnit())
    // A Session appended outside a SessionStore publishes no `session/event`.
    const detached = Session.create(SessionId('detached'))
    mark(detached, ['a'])
    expect(host.stateOf(detached)).toBe(1)
    mark(detached, ['b'])
    mark(detached, ['c'])
    expect(host.stateOf(detached)).toBe(3)
  })

  it('checkpoints and restores a host-only unit like any unit, without a client value', async () => {
    const { ctx, session } = await harness()
    const host = ctx.sessionProjections.registerHost(hostCountUnit())
    mark(session, ['a'])
    const second = mark(session, ['b'])
    const rows = ctx.sessionProjections.checkpoint(session)
    expect(rows['test/host-count']).toEqual({ ver: 1, seq: second.seq, val: 2 })
    expect(ctx.sessionProjections.restoreFloor(rows)).toBe(1)
    const tail = session.append('test/mark', { marks: ['c'] })
    const restored = ctx.sessionProjections.restore(rows, [second, tail], 1)
    expect(restored.snapshot).toEqual({ asOfSeq: tail.seq, values: {} })
    expect(restored.checkpoint).toEqual({ 'test/host-count': { ver: 1, seq: tail.seq, val: 3 } })
    expect(ctx.sessionProjections.viewCheckpoint(restored.checkpoint)).toEqual({})
    ctx.sessionProjections.hydrate(session, restored.checkpoint, [], tail.seq + 1)
    expect(host.stateOf(session)).toBe(3)
  })

  it('shares a host-only unit between registrants and ends its read with the last one', async () => {
    const { ctx, session } = await harness()
    const first = ctx.sessionProjections.registerHost(hostCountUnit())
    const second = ctx.sessionProjections.registerHost(hostCountUnit())
    mark(session, ['a'])
    expect([first.stateOf(session), second.stateOf(session)]).toEqual([1, 1])
    first.dispose()
    expect(second.stateOf(session)).toBe(1)
    second.dispose()
    expect(() => second.stateOf(session)).toThrow('session projection "test/host-count" is no longer registered')
  })

  it('refuses to share a key between a client unit and a host-only unit', async () => {
    const clientFirst = await harness()
    clientFirst.ctx.sessionProjections.register(marksUnit())
    expect(() => clientFirst.ctx.sessionProjections.registerHost({ ...hostCountUnit(), key: 'test/marks' }))
      .toThrow('is already registered as a client unit; refusing to share it with a host-only unit')
    const hostFirst = await harness()
    hostFirst.ctx.sessionProjections.registerHost({ ...hostCountUnit(), key: 'test/count' })
    expect(() => hostFirst.ctx.sessionProjections.register(countUnit()))
      .toThrow('is already registered as a host-only unit; refusing to share it with a client unit')
  })

  it('rejects an invalid stateVersion for a host-only unit', async () => {
    const { ctx } = await harness()
    expect(() => ctx.sessionProjections.registerHost({ ...hostCountUnit(), stateVersion: -1 }))
      .toThrow('stateVersion must be a non-negative integer')
  })

  it('removes a host-only unit when its owning fiber unloads', async () => {
    const { ctx } = await harness()
    let host: HostProjection<number> | undefined
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      host = inner.sessionProjections.registerHost(hostCountUnit())
    }, { inject: ['sessionProjections'] }))
    const session = ctx.sessions.create()
    mark(session, ['a'])
    expect(host?.stateOf(session)).toBe(1)
    await fiber.dispose()
    expect(() => host?.stateOf(session)).toThrow('no longer registered')
  })
})

describe('SessionProjectionRegistry windowed sessions', () => {
  /** First sequence after the completed turn of {@link sourceLog}. */
  const BASE_SEQ = 4

  /** A log whose first turn completed at seq 3; a window may open at {@link BASE_SEQ}. */
  function sourceLog(): Session {
    const source = Session.create(SessionId('window-source'))
    source.append('turn/start', { turn: 1 })
    mark(source, ['a'])
    mark(source, ['b'])
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    source.append('turn/start', { turn: 2 })
    return source
  }

  /** Stored-prefix resolver over `source`: ranges stream from the log and a one-by-one read throws. */
  function streamingResolver(source: Session, ranges: [number, number][]): SessionHistorySource {
    return {
      firstSeq: BASE_SEQ,
      eventAt: () => {
        throw new Error('stored prefix read one event at a time')
      },
      readRange: (from, to, visit) => {
        ranges.push([from, to])
        for (let seq = from; seq < to; seq += 1) visit(source.eventAt(seq)!)
      },
    }
  }

  /** Restore options for the window of `source` under the live id `id`. */
  function windowOptions(id: string, source: Session, history: SessionHistorySource) {
    return {
      seed: structuredClone(source.events.slice(BASE_SEQ)),
      meta: { ...structuredClone(source.header), id: SessionId(id) },
      seedSource: 'persistence' as const,
      history,
      surface: { nodes: [...source.surface.nodes], replaceGeneration: source.surface.replaceGeneration },
    }
  }

  /** Publish the window of `source` as live session `id`. */
  function publishWindow(ctx: Context, id: string, source: Session, history: SessionHistorySource): Session {
    const session = ctx.sessions.prepare(SessionId(id), windowOptions(id, source, history))
    ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    return session
  }

  /** Values of a window restored after the two marks and its first completed turn. */
  const WINDOW_VALUES = { 'test/marks': { marks: ['b'] }, 'test/count': BASE_SEQ + 2 }

  /** Checkpoint rows of {@link WINDOW_VALUES} at the end of the restored window. */
  const WINDOW_ROWS = {
    'test/marks': { ver: 1, seq: BASE_SEQ + 1, val: { marks: ['b'] } },
    'test/count': { ver: 1, seq: BASE_SEQ + 1, val: BASE_SEQ + 2 },
  }

  it('serves a hydrated windowed session and its live drive without reading the stored prefix', async () => {
    const { ctx } = await harness()
    ctx.sessionProjections.register(marksUnit())
    ctx.sessionProjections.register(countUnit())
    const source = sourceLog()
    const ranges: [number, number][] = []
    const session = publishWindow(ctx, 'hydrated-window', source, streamingResolver(source, ranges))
    const snapshot = ctx.sessionProjections.hydrate(
      session,
      {
        'test/marks': { ver: 1, seq: BASE_SEQ - 1, val: { marks: ['b'] } },
        'test/count': { ver: 1, seq: BASE_SEQ - 1, val: BASE_SEQ },
      },
      session.eventsFrom(BASE_SEQ),
      BASE_SEQ,
    )
    expect(snapshot).toEqual({ asOfSeq: BASE_SEQ + 1, values: WINDOW_VALUES })
    const live = mark(session, ['live'])
    expect(ctx.sessionProjections.snapshot(session)).toEqual({
      asOfSeq: live.seq,
      values: { 'test/marks': { marks: ['live'] }, 'test/count': BASE_SEQ + 3 },
    })
    expect(ctx.sessionProjections.checkpoint(session)).toEqual({
      'test/marks': { ver: 1, seq: live.seq, val: { marks: ['live'] } },
      'test/count': { ver: 1, seq: live.seq, val: BASE_SEQ + 3 },
    })
    expect(ranges).toEqual([])
    expect(session.historicalReadCount).toBe(0)
  })

  it('builds the cells a windowed session lacks by streaming the stored prefix once', async () => {
    const { ctx } = await harness()
    ctx.sessionProjections.register(marksUnit())
    ctx.sessionProjections.register(countUnit())
    const source = sourceLog()
    const ranges: [number, number][] = []
    const session = publishWindow(ctx, 'lazy-window', source, streamingResolver(source, ranges))
    // The window holds `turn/start` and its end-of-seed marker: both units streamed exactly the stored prefix, together.
    expect(ctx.sessionProjections.snapshot(session)).toEqual({ asOfSeq: BASE_SEQ + 1, values: WINDOW_VALUES })
    expect(ranges).toEqual([[0, BASE_SEQ]])
    expect(session.historicalReadCount).toBe(BASE_SEQ)
    expect(ctx.sessionProjections.checkpoint(session)).toEqual(WINDOW_ROWS)
    // A second read and a later driven event reuse the cells: nothing streams again.
    const live = mark(session, ['lazy'])
    expect(ctx.sessionProjections.snapshot(session)).toEqual({
      asOfSeq: live.seq,
      values: { 'test/marks': { marks: ['lazy'] }, 'test/count': BASE_SEQ + 3 },
    })
    expect(ranges).toEqual([[0, BASE_SEQ]])
  })

  it('folds the same state over a windowed session as over the complete log', async () => {
    const { ctx } = await harness()
    ctx.sessionProjections.register(marksUnit())
    ctx.sessionProjections.register(countUnit())
    // The source holds the six events the restored window holds once it marks its own seed end.
    const source = sourceLog()
    source.append('session/end-seed', {})
    const ranges: [number, number][] = []
    const session = ctx.sessions.prepare(SessionId('same-window'), windowOptions('same-window', source, streamingResolver(source, ranges)))
    expect(session.historicalReadCount).toBe(0)
    expect(ctx.sessionProjections.snapshot(session).values).toEqual(ctx.sessionProjections.snapshot(source).values)
    expect(ctx.sessionProjections.checkpoint(session)).toEqual(WINDOW_ROWS)
    expect(ranges).toEqual([[0, BASE_SEQ]])
  })

  it('folds history before a late-built cell by streaming the stored prefix once for every unit', async () => {
    const { ctx } = await harness()
    const source = sourceLog()
    const ranges: [number, number][] = []
    const session = publishWindow(ctx, 'late-window', source, streamingResolver(source, ranges))
    // Registered after the session went live: the first committed event builds both cells.
    ctx.sessionProjections.register(marksUnit())
    ctx.sessionProjections.register(countUnit())
    const live = mark(session, ['late'])
    expect(ctx.sessionProjections.snapshot(session)).toEqual({
      asOfSeq: live.seq,
      values: { 'test/marks': { marks: ['late'] }, 'test/count': BASE_SEQ + 3 },
    })
    expect(ranges).toEqual([[0, BASE_SEQ]])
    expect(session.historicalReadCount).toBe(BASE_SEQ)
  })

  it('catches a host-only unit up over appended events without reading the stored prefix again', async () => {
    const { ctx } = await harness()
    const host = ctx.sessionProjections.registerHost(hostCountUnit())
    const source = sourceLog()
    const ranges: [number, number][] = []
    // Unpublished: no drive observes its appends, so every read folds forward from the cell.
    const session = ctx.sessions.prepare(SessionId('catch-up-window'), windowOptions('catch-up-window', source, streamingResolver(source, ranges)))
    expect(host.stateOf(session)).toBe(2)
    expect(ranges).toEqual([[0, BASE_SEQ]])
    mark(session, ['c'])
    session.append('turn/start', { turn: 3 })
    mark(session, ['d'])
    expect(host.stateOf(session)).toBe(4)
    expect(host.stateOf(session)).toBe(4)
    expect(session.historicalReadCount).toBe(BASE_SEQ)
    expect(ranges).toEqual([[0, BASE_SEQ]])
  })
})
