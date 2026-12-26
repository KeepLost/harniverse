/**
 * Shared window-restore contract for backends that implement `loadStoredWindow`.
 * Each backend opens its window by its own checkpoint rule; this suite pins what
 * every open window owes its callers: the derived history and the complete log
 * read back exactly as the live session wrote them, stored facts answer on
 * demand, a resumed session keeps appending contiguously, and a backend that
 * carries boundary state reads, to derive that history, only the surface
 * nodes that lie before its window.
 *
 * The stored log is one completed turn, a plugin replacement of its user
 * message, and a second completed turn, so every rule opens the window at a
 * turn boundary the log completed.
 *
 * @module @deepseek-ai/dsh-session-persistence/tests/window-contract
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { appendLog, oneTurnLog } from './contract.ts'

/** The backend-specific mounts the window suite needs; a fresh fixture serves every test. */
export interface WindowFixture {
  /** Mount the real backend through `ctx.plugin` over the fixture's storage and return only that fiber. */
  mount: (ctx: Context) => Promise<Fiber>
  /** Tear down the storage scope (remove the temp directory). */
  cleanup: () => Promise<void>
}

/** Which window a backend opens, beyond what every window guarantees. */
export interface WindowOptions {
  /** Whether the backend hands a restored window the boundary state its live session captured. */
  readonly boundaryState: boolean
}

/** A constant absolute cwd; jsonl keys directories off it. */
const WORK = '/window-work'
const ID = SessionId('window-contract')
/** The service that stores its state while a turn is published. */
const CONTRIBUTOR = 'window-contract'
/** The sequence of the second turn's `turn/end`. */
const SECOND_END = 9

/** Everything the live session left behind, exactly as a complete restore must read it. */
interface Stored {
  readonly events: SessionEvent[]
  readonly messages: ReturnType<Session['deriveMessages']>
}

export function runWindowContract(name: string, options: WindowOptions, make: () => Promise<WindowFixture>): void {
  /** Store the shared log through a live session over one mount, then unmount it. */
  async function store(fixture: WindowFixture): Promise<Stored> {
    const ctx = new Context()
    try {
      await ctx.plugin(SessionStore)
      ctx.on('session/event', (session: Session, event: SessionEvent) => {
        if (event.type === 'turn/end') session.setCheckpointState(CONTRIBUTOR, { through: event.seq })
      })
      const fiber = await fixture.mount(ctx)
      const live = ctx.sessions.create(ID, { meta: { cwd: WORK } })
      appendLog(live, oneTurnLog())
      live.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'summary of the first message' }],
        source: { kind: 'plugin', plugin: 'compact' },
      }), { surfaceOp: { op: 'replace', start: 1, end: 1 }, sourceEventSeqs: [1] })
      live.append('turn/start', { turn: 2 })
      live.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'after the replacement' }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      live.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      await ctx.sessions.flush(live)
      const stored: Stored = { events: structuredClone(live.events) as SessionEvent[], messages: live.deriveMessages() }
      await fiber.dispose()
      return stored
    } finally {
      await ctx.fiber.dispose()
    }
  }

  /** Store the shared log, then mount a second, cold mount of the same backend over it. */
  async function cold() {
    const fixture = await make()
    const stored = await store(fixture)
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const fiber = await fixture.mount(ctx)
    return {
      ctx,
      stored,
      persistence: ctx.sessionPersistence,
      close: async () => {
        await fiber.dispose()
        await ctx.fiber.dispose()
        await fixture.cleanup()
      },
    }
  }

  describe(`window restore contract: ${name}`, () => {
    it('opens a window at a completed turn and derives the history the live session derived', async () => {
      const { stored, persistence, close } = await cold()
      try {
        using preparation = await persistence.prepare(ID)
        const { session } = preparation
        const base = session.firstResidentSeq
        expect(base).toBeGreaterThan(0)
        expect(stored.events[base - 1]?.type).toBe('turn/end')
        expect(session.historicalReadCount).toBe(0)
        expect(JSON.stringify(session.deriveMessages())).toBe(JSON.stringify(stored.messages))
        expect(session.events.slice(0, stored.events.length)).toEqual(stored.events)
      } finally {
        await close()
      }
    })

    it('answers stored facts and ranges on demand', async () => {
      const { persistence, close } = await cold()
      try {
        using preparation = await persistence.prepare(ID)
        const { session } = preparation
        expect(session.latestEvent(['turn/end'])?.seq).toBe(SECOND_END)
        // A match inside the window is resident; one before it costs that single read.
        const reads = session.historicalReadCount
        expect(reads).toBe(session.firstResidentSeq <= SECOND_END ? 0 : 1)
        expect(session.countOfEvent('turn/start')).toBe(2)
        expect(session.hasEvent('request/header')).toBe(false)
        if (options.boundaryState) expect(session.historicalReadCount).toBe(reads)
        const visited: number[] = []
        session.readEvents(1, 4, (event) => { visited.push(event.seq) })
        expect(visited).toEqual([1, 2, 3])
        expect((await persistence.readFrom(ID, 7)).events.map(event => event.seq)).toEqual([7, 8, 9])
      } finally {
        await close()
      }
    })

    it.skipIf(!options.boundaryState)('derives a window that carries its boundary state without reading before it', async () => {
      const { stored, persistence, close } = await cold()
      try {
        using preparation = await persistence.prepare(ID)
        const { session } = preparation
        expect(session.checkpointState(CONTRIBUTOR)).toEqual({ through: SECOND_END })
        expect(session.historicalReadCount).toBe(0)
        expect(JSON.stringify(session.deriveMessages())).toBe(JSON.stringify(stored.messages))
        // Every surface node lies before this window; each is read once and nothing else is.
        expect(session.historicalReadCount).toBe(stored.messages.length)
        expect(session.countOfEvent('turn/end')).toBe(2)
        expect(session.hasEvent('request/header')).toBe(false)
        expect(session.historicalReadCount).toBe(stored.messages.length)
      } finally {
        await close()
      }
    })

    it('appends contiguously after the window and stores the complete log', async () => {
      const { ctx, stored, persistence, close } = await cold()
      try {
        using preparation = await persistence.prepare(ID)
        const { session } = preparation
        const detach = ctx.sessions.enter(session)
        try {
          ctx.sessions.announce(session)
          session.append('turn/start', { turn: 3 })
          session.append('user/message', createUserMessage({
            content: [{ type: 'text', text: 'continued after resume' }], source: { kind: 'user' },
          }), { surfaceOp: 'append' })
          session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
          await ctx.sessions.flush(session)
        } finally {
          detach()
        }
        const reloaded = await persistence.load(ID)
        expect(reloaded.events.slice(0, stored.events.length)).toEqual(stored.events)
        expect(reloaded.events.map(event => event.seq)).toEqual(Array.from({ length: reloaded.events.length }, (_, seq) => seq))
        expect(reloaded.events.at(-1)?.type).toBe('turn/end')
      } finally {
        await close()
      }
    })
  })
}
