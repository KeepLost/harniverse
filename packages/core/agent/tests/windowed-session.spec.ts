/**
 * An agent over a windowed session: the inbox resumes from the state its live
 * session stored at the boundary or replays the stored prefix once, and the
 * machine continues turn numbering from the one turn start it must read.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHistorySource, SessionHistorySummary } from '@deepseek-ai/dsh-session'
import AgentRegistry, { Inbox } from '@deepseek-ai/dsh-agent'
import type { AgentHost, StepPosition } from '@deepseek-ai/dsh-agent'
import { AgentMachine } from '../src/machine.ts'

const notifications = { claimed: () => {}, discarded: () => {}, inserted: () => {} }

function message(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function turnStart(seq: number, turn: number): SessionEvent {
  return { type: 'turn/start', seq, time: 0, data: { turn } }
}

function turnEnd(seq: number, turn: number, kind: 'completed' | 'interrupted' = 'completed'): SessionEvent {
  return { type: 'turn/end', seq, time: 0, data: { turn, reason: { kind } } }
}

/** A stored splice at the head of a target list, removing `removedCount` messages and inserting others. */
function splice(seq: number, target: 'next-turn' | 'next-step', removedCount: number, inserted: readonly UserMessage[]): SessionEvent {
  return {
    type: 'agent/inbox/spliced',
    seq,
    time: 0,
    data: { target, start: 0, ...removedCount === 0 ? {} : { removedCount }, inserted: [...inserted] },
  }
}

async function harness(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  return ctx
}

/** Per-type facts about the events a window leaves in storage. */
function summaryOf(prefix: readonly SessionEvent[]): SessionHistorySummary {
  const countByType: Record<string, number> = {}
  const lastSeqByType: Record<string, number> = {}
  for (const event of prefix) {
    countByType[event.type] = (countByType[event.type] ?? 0) + 1
    lastSeqByType[event.type] = event.seq
  }
  return { countByType, lastSeqByType }
}

interface WindowOptions {
  /** The stored prefix, ending at the boundary the window opens at. */
  readonly prefix: readonly SessionEvent[]
  /** Resident events after the boundary. */
  readonly suffix?: readonly SessionEvent[]
  /** Service states the boundary carries. */
  readonly contributors?: Record<string, unknown>
  /** Fork lineage of the stored header. */
  readonly seedLength?: number
}

/** An unpublished windowed session over a stored prefix with an empty stored surface. */
function windowOf(ctx: Context, options: WindowOptions, history: SessionHistorySource): Session {
  const id = SessionId('window')
  const contributors = options.contributors
  return ctx.sessions.prepare(id, {
    seed: structuredClone([...options.suffix ?? []]),
    meta: {
      id,
      version: SESSION_FORMAT_VERSION,
      createdAt: 1,
      ...options.seedLength === undefined ? {} : { seedLength: options.seedLength },
    },
    seedSource: 'persistence',
    history,
    surface: { nodes: [], replaceGeneration: 0 },
    ...contributors === undefined ? {} : { boundary: { baseSeq: options.prefix.length, summary: summaryOf(options.prefix), contributors } },
  })
}

/** A resolver over a stored prefix that records every read by sequence. */
function recorded(prefix: readonly SessionEvent[], reads: number[]): SessionHistorySource {
  return {
    firstSeq: prefix.length,
    eventAt: (seq) => {
      reads.push(seq)
      return prefix[seq]
    },
  }
}

/** A resolver that refuses every stored read. */
const sealed = (firstSeq: number): SessionHistorySource => ({
  firstSeq,
  eventAt: () => {
    throw new Error('stored read')
  },
})

/** A driver that enters each step without appending anything, after an optional `prepare`. */
function script(machine: AgentMachine, prepare?: (position: StepPosition, host: AgentHost) => Promise<string>): void {
  machine.seal(host => ({
    async prepare(position) {
      return prepare === undefined ? 'prep' : prepare(position, host)
    },
    async run() {
      return { kind: 'completed' as const }
    },
  }))
}

const turnsStarted = (session: Session): number[] => session.eventsFrom(session.firstResidentSeq)
  .filter((event): event is SessionEvent<'turn/start'> => event.type === 'turn/start')
  .map(event => event.data.turn)

const emptyInbox = { 'next-turn': [], 'next-step': [], pending: [], interrupted: [], claimDiscarded: false }

describe('Inbox over a windowed session', () => {
  const queued = message('queued before the window')
  const claimed = message('claimed by a step that never opened')
  const interrupted = message('claimed by a turn that was interrupted')
  const appended = message('queued after the window')
  const closed: readonly SessionEvent[] = [turnStart(0, 1), turnEnd(1, 1)]

  /** A window opening after `closed` whose boundary stored `state`, optionally holding `suffix`. */
  const stored = (ctx: Context, state: unknown, suffix: readonly SessionEvent[] = []): Session => windowOf(ctx, {
    prefix: closed,
    suffix,
    contributors: { 'agent-inbox': state },
  }, sealed(closed.length))

  it('resumes from the state stored at its boundary and replays only the window', async () => {
    const ctx = await harness()
    const session = stored(ctx, {
      'next-turn': [structuredClone(queued)],
      'next-step': [],
      pending: [structuredClone(claimed)],
      interrupted: [structuredClone(interrupted)],
      claimDiscarded: true,
    }, [splice(2, 'next-step', 0, [appended])])
    const inbox = new Inbox(session, notifications)

    expect(inbox.nextTurn).toEqual([queued])
    expect(inbox.nextStep).toEqual([appended])
    // The restored lists take new durable splices like any live ones.
    const steered = message('steering after the window')
    inbox.prepend('next-step', steered)
    expect(inbox.nextStep).toEqual([steered, appended])
    // The discarded flag travelled with the state: the restored claim is not returned.
    inbox.returnClaims()
    expect(inbox.nextTurn).toEqual([queued])
    inbox.restoreInterrupted()
    expect(inbox.nextTurn).toEqual([interrupted, queued])
    expect(inbox.claim('next-turn', 2)).toEqual([steered, appended, interrupted])
    // A cancellation after the window leaves the restored claim record intact.
    inbox.append('next-turn', message('queued after the claim'))
    inbox.clear()
    expect(inbox.hasPending).toBe(false)
    inbox.returnClaims()
    expect(inbox.hasPending).toBe(false)
    expect(session.historicalReadCount).toBe(0)
  })

  it('returns the claim a restored state kept for a step that never opened', async () => {
    const ctx = await harness()
    const inbox = new Inbox(stored(ctx, {
      'next-turn': [structuredClone(queued)],
      'next-step': [],
      pending: [structuredClone(claimed)],
      interrupted: [],
      claimDiscarded: false,
    }), notifications)

    inbox.returnClaims()
    expect(inbox.nextTurn).toEqual([claimed, queued])
    inbox.restoreInterrupted()
    expect(inbox.nextTurn).toEqual([claimed, queued])
  })

  const prompt = message('prompt')
  const claimedTurn: readonly SessionEvent[] = [
    splice(0, 'next-turn', 0, [prompt]),
    splice(1, 'next-turn', 1, []),
    turnStart(2, 1),
    turnEnd(3, 1, 'interrupted'),
  ]

  /** Rebuild the inbox of a window over `claimedTurn` from whatever `state` its boundary stored. */
  async function replayed(state: unknown, suffix: readonly SessionEvent[] = []): Promise<{ inbox: Inbox; reads: number[] }> {
    const ctx = await harness()
    const reads: number[] = []
    const session = windowOf(ctx, { prefix: claimedTurn, suffix, ...state === undefined ? {} : { contributors: { 'agent-inbox': state } } }, recorded(claimedTurn, reads))
    const inbox = new Inbox(session, notifications)
    inbox.restoreInterrupted()
    return { inbox, reads }
  }

  it('replays the stored prefix once when its boundary stored no state', async () => {
    const { inbox, reads } = await replayed(undefined)

    expect(inbox.nextTurn).toEqual([prompt])
    expect(reads).toEqual([0, 1, 2, 3])
  })

  const valid = { 'next-turn': [prompt], 'next-step': [], pending: [], interrupted: [], claimDiscarded: false }

  it.each([
    ['a string', 'queued'],
    ['null', null],
    ['an array', []],
    ['a next-turn list that is not a list', { ...valid, 'next-turn': prompt }],
    ['a next-step list holding a non-message', { ...valid, 'next-step': [42] }],
    ['a pending list that is not a list', { ...valid, pending: null }],
    ['an interrupted list holding a non-message', { ...valid, interrupted: ['claim'] }],
    ['a discarded flag that is not a boolean', { ...valid, claimDiscarded: 'yes' }],
    ['one identity queued in both lists', { ...valid, 'next-step': [prompt] }],
  ])('replays the stored prefix when the stored state is %s', async (_case, state) => {
    const { inbox, reads } = await replayed(state)

    expect(inbox.nextTurn).toEqual([prompt])
    expect(reads).toEqual([0, 1, 2, 3])
  })

  it.each([
    ['not an object', 42],
    ['an array', []],
    ['unidentified', { ...prompt, id: undefined }],
    ['identified by a non-string', { ...prompt, id: 7 }],
    ['identified by an empty string', { ...prompt, id: '' }],
    ['not a user message', { ...prompt, role: 'assistant' }],
    ['without content blocks', { ...prompt, content: 'prompt' }],
    ['without a source', { ...prompt, source: undefined }],
    ['whose source is not an object', { ...prompt, source: 'user' }],
    ['whose source kind is not a string', { ...prompt, source: { kind: 7 } }],
  ])('replays the stored prefix when a queued message is %s', async (_case, malformed) => {
    const { inbox, reads } = await replayed({ ...valid, 'next-turn': [malformed] })

    expect(inbox.nextTurn).toEqual([prompt])
    expect(reads).toEqual([0, 1, 2, 3])
  })

  it('replays the stored part of a forked session from its seed boundary only', async () => {
    const ctx = await harness()
    const inherited = message('inherited from the parent')
    const own = message('queued by the fork')
    const prefix = [splice(0, 'next-turn', 0, [inherited]), splice(1, 'next-step', 0, [own])]
    const reads: number[] = []
    const inbox = new Inbox(windowOf(ctx, { prefix, seedLength: 1 }, recorded(prefix, reads)), notifications)

    expect(inbox.nextStep).toEqual([own])
    expect(inbox.nextTurn).toEqual([])
    expect(reads).toEqual([1])
  })
})

describe('AgentMachine over a windowed session', () => {
  const closed: readonly SessionEvent[] = [turnStart(0, 7), turnEnd(1, 7)]

  it('numbers its first turn after the one turn start it must read', async () => {
    const ctx = await harness()
    const reads: number[] = []
    const session = windowOf(ctx, { prefix: closed, contributors: { 'agent-inbox': emptyInbox } }, recorded(closed, reads))
    ctx.sessions.enter(session)
    const machine = new AgentMachine(ctx, session.id, {}, session)
    script(machine)

    machine.followup(message('go'))
    await machine.whenIdle()

    expect(turnsStarted(session)).toEqual([8])
    expect(reads).toEqual([0])
  })

  it('stores the inbox state while its own turn end is published, and a window restores it', async () => {
    const ctx = await harness()
    const session = ctx.sessions.create(SessionId('boundary'))
    const machine = new AgentMachine(ctx, session.id, {}, session)
    script(machine, async (position, host) => {
      host.agent.cancel({ kind: 'user' }, { keepInbox: true })
      position.signal.throwIfAborted()
      return 'prep'
    })
    const go = message('go')

    machine.followup(go)
    await machine.whenIdle()

    const boundary = session.turnBoundaryState()
    expect(boundary?.contributors).toEqual({ 'agent-inbox': { ...emptyInbox, 'next-turn': [go] } })
    expect(machine.inbox.nextTurn).toEqual([go])

    const prefix = session.events.slice(0, boundary?.baseSeq)
    const restored = new Inbox(windowOf(ctx, { prefix, contributors: boundary?.contributors ?? {} }, sealed(prefix.length)), notifications)
    expect(restored.nextTurn).toEqual([go])
  })

  it('leaves the inbox alone and stores nothing for a turn end it did not append', async () => {
    const ctx = await harness()
    const session = ctx.sessions.create(SessionId('foreign-end'))
    const machine = new AgentMachine(ctx, session.id, {}, session)
    const go = message('go')
    machine.inbox.append('next-turn', go)
    machine.inbox.claim('next-turn', 1)

    ctx.sessions.create(SessionId('another-session')).append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
    session.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })

    expect(session.turnBoundaryState()?.contributors).toBeUndefined()
    // The claim is neither settled into the interrupted record nor returned.
    machine.inbox.restoreInterrupted()
    expect(machine.inbox.nextTurn).toEqual([])
    machine.inbox.returnClaims()
    expect(machine.inbox.nextTurn).toEqual([go])
  })
})
