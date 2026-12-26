/**
 * A resumed session may be WINDOWED: only the events from
 * `session.firstResidentSeq` on are resident, and its history resolver
 * serves every earlier event. Each live gateway read below serves such a
 * session without the resolver seeing the stored prefix — and answers exactly
 * what the same log answers as a non-windowed session — unless the request
 * itself reaches before the window.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { Inbox } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CallId, createMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { paginateRawEventPage, paginateSessionHistory } from '@deepseek-ai/dsh-session-persistence'
import type { SessionHistoryPageRequest } from '@deepseek-ai/dsh-session-persistence'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import type { ApiProxy, MuxFrame, RpcRequest, SessionWorkStatus } from '@deepseek-ai/dsh-host-apiproxy/api'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'

const sid = (value: string): SessionId => SessionId(value)

let nextRpc = 1
function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`windowed-${String(nextRpc++)}`), payload }
}

async function harness(): Promise<{ ctx: Context; api: ApiProxy }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(AgentRegistry)
  return { ctx, api: createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' }) }
}

const prompt = (text: string): UserMessage => createUserMessage({
  content: [{ type: 'text', text }], source: { kind: 'user' },
})
const notice = (text: string): UserMessage => createUserMessage({
  content: [{ type: 'text', text }], source: { kind: 'plugin', plugin: 'queue' },
})

function appendUser(session: Session, message: UserMessage): SessionEvent {
  return session.append('user/message', message, { surfaceOp: 'append' })
}

function appendAssistant(session: Session, turn: number, text: string): void {
  session.append('assistant/message', {
    turn,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: { kind: 'model', provider: 'p', model: 'm' },
    }),
  }, { surfaceOp: 'append' })
}

/** One completed turn: `message` and its reply. */
function appendTurn(session: Session, turn: number, message: UserMessage): SessionEvent {
  session.append('turn/start', { turn })
  const asked = appendUser(session, message)
  appendAssistant(session, turn, 'reply')
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return asked
}

/** Three completed human turns: four events each, so the third one starts at seq 8. */
function threeTurns(session: Session): void {
  appendTurn(session, 1, prompt('one'))
  appendTurn(session, 2, prompt('two'))
  appendTurn(session, 3, prompt('three'))
}

interface Restored {
  readonly session: Session
  /** Every sequence the history resolver served: one entry per stored-prefix read. */
  readonly reads: number[]
  /** Every `[fromSeq, toSeq)` range the resolver streamed. */
  readonly ranges: Array<[number, number]>
  readonly detach: () => void
}

/** What a completed-turn boundary carries about the events before it. */
function summaryOf(events: readonly SessionEvent[]): { countByType: Record<string, number>; lastSeqByType: Record<string, number> } {
  const countByType: Record<string, number> = {}
  const lastSeqByType: Record<string, number> = {}
  for (const event of events) {
    countByType[event.type] = (countByType[event.type] ?? 0) + 1
    lastSeqByType[event.type] = event.seq
  }
  return { countByType, lastSeqByType }
}

interface WindowedOptions {
  readonly lineage?: Pick<SessionHeader, 'origin' | 'parentSession' | 'delegationDepth'>
  /** Service states the window's boundary carries. */
  readonly contributors?: Record<string, unknown>
}

/**
 * Attach the tail of an authored log as a live windowed session. Events from
 * `windowStart` on are resident; the prefix is served only by a counting
 * resolver, so every read of the stored prefix is observable.
 */
function attachWindowed(
  ctx: Context,
  id: string,
  source: Session,
  windowStart: number,
  options: WindowedOptions = {},
): Restored {
  const events = [...source.events]
  const stored = events.slice(0, windowStart).map(event => structuredClone(event))
  const reads: number[] = []
  const ranges: Array<[number, number]> = []
  const sessionId = sid(id)
  const session = ctx.sessions.prepare(sessionId, {
    seed: events.slice(windowStart).map(event => structuredClone(event)),
    meta: { ...structuredClone(source.header), id: sessionId, ...options.lineage },
    seedSource: 'persistence',
    history: {
      firstSeq: windowStart,
      eventAt: (seq) => {
        reads.push(seq)
        return structuredClone(stored[seq] as SessionEvent)
      },
      readRange: (fromSeq, toSeq, visit) => {
        ranges.push([fromSeq, toSeq])
        for (let seq = fromSeq; seq < toSeq; seq += 1) {
          reads.push(seq)
          visit(structuredClone(stored[seq] as SessionEvent))
        }
      },
    },
    surface: { nodes: [...source.surface.nodes], replaceGeneration: source.surface.replaceGeneration },
    boundary: {
      baseSeq: windowStart,
      summary: summaryOf(stored),
      ...options.contributors === undefined ? {} : { contributors: options.contributors },
    },
  })
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return { session, reads, ranges, detach }
}

interface Built<T> {
  /**
   * The same log as a live non-windowed session: the reference every windowed
   * answer must equal. Both adoptions end with the `session/end-seed` marker
   * a seeded Session appends at construction.
   */
  readonly whole: Session
  readonly windowed: Restored
  /** The events before the window: what a persistence backend holds. */
  readonly stored: SessionEvent[]
  readonly facts: T
}

/** Log one script, then adopt it twice: as a windowed session and as a non-windowed one. */
function build<T>(
  ctx: Context,
  name: string,
  windowStart: number,
  script: (session: Session) => T,
  options: WindowedOptions = {},
): Built<T> {
  const author = ctx.sessions.prepare(sid(`${name}-author`), { meta: { cwd: '/proj', createdAt: 100 } })
  const facts = script(author)
  const events = [...author.events]
  const whole = ctx.sessions.create(sid(`${name}-whole`), {
    seed: events.map(event => structuredClone(event)),
    meta: { cwd: '/proj', createdAt: 100 },
  })
  return {
    whole,
    windowed: attachWindowed(ctx, `${name}-windowed`, author, windowStart, options),
    stored: events.slice(0, windowStart).map(event => structuredClone(event)),
    facts,
  }
}

/** A persistence service whose stored log is exactly `stored`: page readers page it, `inspect` is observable. */
function persistenceOf(stored: readonly SessionEvent[], meta: SessionHeader) {
  const readHistoryPage = vi.fn((_id: SessionId, page: SessionHistoryPageRequest) => {
    const { events, hasMore } = paginateSessionHistory(stored, page)
    return Promise.resolve({ meta, events: events.map(event => structuredClone(event)), hasMore })
  })
  const readRawEventPage = vi.fn((_id: SessionId, page: { beforeSeq?: number; maxEvents: number }) => {
    const { events, hasMore } = paginateRawEventPage(stored, page)
    return Promise.resolve({ meta, events: events.map(event => structuredClone(event)), hasMore })
  })
  const inspect = vi.fn(() => Promise.resolve({ meta, events: stored.map(event => structuredClone(event)) }))
  const list = () => Promise.resolve([meta])
  const locate = () => undefined
  return { readHistoryPage, readRawEventPage, inspect, service: { list, locate, inspect, readHistoryPage, readRawEventPage } }
}

/** A history request minus the address `pageOf` supplies. */
type HistoryOptions<T = Parameters<ApiProxy['sessions']['history']>[0]['payload']> =
  T extends { sessionId: SessionId } ? Omit<T, 'sessionId'> : never

async function pageOf(api: ApiProxy, sessionId: SessionId, options: HistoryOptions): Promise<{ seqs: number[]; hasMore: boolean }> {
  const response = await api.sessions.history(request({ sessionId, ...options }))
  if (!response.result.ok) throw new Error(response.result.error.message)
  return {
    seqs: response.result.value.events.map(entry => entry.event.seq),
    hasMore: response.result.value.hasMore,
  }
}

/** Drain frames from an open mux stream until `count` session/event frames arrived. */
async function collect(iterable: AsyncIterable<RpcRequest<MuxFrame>>, count: number, abort: AbortController): Promise<MuxFrame[]> {
  const frames: MuxFrame[] = []
  for await (const frame of iterable) {
    frames.push(frame.payload)
    if (frames.filter(item => item.type === 'session/event').length >= count) abort.abort()
  }
  return frames
}

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, index) => from + index)

describe('windowed session.history', () => {
  it('serves a page that lies in the window from memory, asking storage only for the tail behind it', async () => {
    const { ctx, api } = await harness()
    const { whole, windowed, stored } = build(ctx, 'history-window', 8, threeTurns)
    const { readHistoryPage, service } = persistenceOf(stored, whole.header)
    ctx.provide('sessionPersistence', service as never)
    try {
      const expected = { seqs: [9, 10, 11, 12], hasMore: true }
      expect(await pageOf(api, windowed.session.id, { maxMessages: 2 })).toEqual(expected)
      expect(await pageOf(api, whole.id, { maxMessages: 2 })).toEqual(expected)
      expect(readHistoryPage).toHaveBeenCalledWith(windowed.session.id, { beforeSeq: 8, maxMessages: 2 }, undefined)
      expect(windowed.reads).toEqual([])
      expect(windowed.session.historicalReadCount).toBe(0)
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it('extends a page that reaches before the window with the stored tail the persistence reader supplies', async () => {
    const { ctx, api } = await harness()
    const { whole, windowed, stored } = build(ctx, 'history-cross', 8, threeTurns)
    const { readHistoryPage, service } = persistenceOf(stored, whole.header)
    ctx.provide('sessionPersistence', service as never)
    try {
      const crossing = { seqs: [...range(5, 11), 12], hasMore: true }
      expect(await pageOf(api, windowed.session.id, { maxMessages: 4 })).toEqual(crossing)
      expect(await pageOf(api, whole.id, { maxMessages: 4 })).toEqual(crossing)
      expect(readHistoryPage).toHaveBeenCalledWith(windowed.session.id, { beforeSeq: 8, maxMessages: 4 }, undefined)

      const everything = { seqs: range(0, 12), hasMore: false }
      expect(await pageOf(api, windowed.session.id, { maxMessages: 7 })).toEqual(everything)
      expect(await pageOf(api, whole.id, { maxMessages: 7 })).toEqual(everything)

      const bounded = { seqs: range(5, 9), hasMore: true }
      expect(await pageOf(api, windowed.session.id, { beforeSeq: 10, maxMessages: 3 })).toEqual(bounded)
      expect(await pageOf(api, whole.id, { beforeSeq: 10, maxMessages: 3 })).toEqual(bounded)
      expect(readHistoryPage).toHaveBeenLastCalledWith(windowed.session.id, { beforeSeq: 8, maxMessages: 3 }, undefined)
      expect(windowed.reads).toEqual([])
      expect(windowed.session.historicalReadCount).toBe(0)
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it('serves a page that ends at or below the window from storage alone', async () => {
    const { ctx, api } = await harness()
    const { whole, windowed, stored } = build(ctx, 'history-stored', 8, threeTurns)
    const { readHistoryPage, service } = persistenceOf(stored, whole.header)
    ctx.provide('sessionPersistence', service as never)
    try {
      const atWindow = { seqs: [6, 7], hasMore: true }
      expect(await pageOf(api, windowed.session.id, { beforeSeq: 8, maxMessages: 1 })).toEqual(atWindow)
      expect(await pageOf(api, whole.id, { beforeSeq: 8, maxMessages: 1 })).toEqual(atWindow)
      expect(readHistoryPage).toHaveBeenLastCalledWith(windowed.session.id, { beforeSeq: 8, maxMessages: 1 }, undefined)

      const inside = { seqs: [1, 2], hasMore: true }
      expect(await pageOf(api, windowed.session.id, { beforeSeq: 3, maxMessages: 2 })).toEqual(inside)
      expect(await pageOf(api, whole.id, { beforeSeq: 3, maxMessages: 2 })).toEqual(inside)
      expect(readHistoryPage).toHaveBeenLastCalledWith(windowed.session.id, { beforeSeq: 3, maxMessages: 2 }, undefined)
      expect(windowed.reads).toEqual([])
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it('carries the latest-checkpoint preference into the stored tail it asks for', async () => {
    const { ctx, api } = await harness()
    const { whole, windowed, stored } = build(ctx, 'history-checkpoint', 8, threeTurns)
    const { readHistoryPage, service } = persistenceOf(stored, whole.header)
    ctx.provide('sessionPersistence', service as never)
    try {
      const expected = await pageOf(api, whole.id, { projectionMode: 'omit', maxMessages: 4 })
      expect(expected.seqs).toEqual([...range(5, 11), 12])
      expect(await pageOf(api, windowed.session.id, { projectionMode: 'omit', maxMessages: 4 })).toEqual(expected)
      expect(readHistoryPage).toHaveBeenCalledWith(
        windowed.session.id,
        { beforeSeq: 8, maxMessages: 4, preferLatestCheckpoint: true },
        undefined,
      )
      expect(windowed.reads).toEqual([])
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it('reads exactly the missed range of a forward page, streaming the part before the window', async () => {
    const { ctx, api } = await harness()
    const { whole, windowed } = build(ctx, 'history-forward', 8, threeTurns)
    try {
      const resident = { seqs: [10, 11, 12], hasMore: false }
      expect(await pageOf(api, windowed.session.id, { afterSeq: 9, maxEvents: 5 })).toEqual(resident)
      expect(await pageOf(api, whole.id, { afterSeq: 9, maxEvents: 5 })).toEqual(resident)
      expect(windowed.reads).toEqual([])

      const gap = { seqs: [2, 3, 4], hasMore: true }
      expect(await pageOf(api, windowed.session.id, { afterSeq: 1, maxEvents: 3 })).toEqual(gap)
      expect(await pageOf(api, whole.id, { afterSeq: 1, maxEvents: 3 })).toEqual(gap)
      expect(windowed.reads).toEqual([2, 3, 4])
      expect(windowed.session.historicalReadCount).toBe(3)
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it('refuses a page that needs the stored tail when no persistence service is configured', async () => {
    const { ctx, api } = await harness()
    const { windowed } = build(ctx, 'history-unstored', 8, threeTurns)
    try {
      const response = await api.sessions.history(request({ sessionId: windowed.session.id, maxMessages: 4 }))
      expect(response.result).toMatchObject({
        ok: false,
        error: {
          code: 'internal',
          message: expect.stringContaining('session persistence is not configured') as string,
        },
      })
      expect(windowed.reads).toEqual([])
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })
})

/** Adopt one authored log as a live non-windowed session. */
function attachWhole(ctx: Context, id: string, author: Session): Session {
  return ctx.sessions.create(sid(id), {
    seed: [...author.events].map(event => structuredClone(event)),
    meta: { cwd: '/proj', createdAt: 100 },
  })
}

/** The one list row of `sessionId`. */
async function rowOf(api: ApiProxy, sessionId: SessionId): Promise<Record<string, unknown>> {
  const response = await api.sessions.list(request({}))
  if (!response.result.ok) throw new Error(response.result.error.message)
  const row = response.result.value.items.find(item => item.sessionId === sessionId)
  expect(row).toBeDefined()
  return row as unknown as Record<string, unknown>
}

describe('windowed session.status', () => {
  it('reports the attached last sequence from the live cursor without reading the log', async () => {
    const { ctx, api } = await harness()
    const { windowed } = build(ctx, 'status-attached', 8, threeTurns)
    try {
      const response = await api.sessions.status(request({ sessionId: windowed.session.id }))
      expect(response.result).toMatchObject({ ok: true, value: { attached: true, lastSeq: windowed.session.seq - 1 } })
      expect(windowed.reads).toEqual([])
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it('reads a cold session\u2019s last sequence from one tail event', async () => {
    const { ctx, api } = await harness()
    const author = ctx.sessions.prepare(sid('status-cold'), { meta: { cwd: '/proj', createdAt: 100 } })
    threeTurns(author)
    const { readRawEventPage, inspect, service } = persistenceOf([...author.events], { ...author.header })
    ctx.provide('sessionPersistence', service as never)
    const response = await api.sessions.status(request({ sessionId: author.id }))
    expect(response.result).toMatchObject({ ok: true, value: { attached: false, lastSeq: author.seq - 1 } })
    expect(readRawEventPage).toHaveBeenCalledWith(author.id, { maxEvents: 1 }, undefined)
    expect(inspect).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })
})

describe('windowed work status', () => {
  async function statusOf(api: ApiProxy, sessionId: SessionId, messageId: string): Promise<SessionWorkStatus> {
    const response = await api.sessions.workStatus(request({ sessionId, messageId: messageId as MessageId }))
    if (!response.result.ok) throw new Error(response.result.error.message)
    return response.result.value.status
  }

  /**
   * Turn three, still open: one message claimed, one discarded, one still
   * queued behind a later prompt that takes the head of its lane and is then
   * claimed — each splice around the queued one moves its position.
   */
  function openTurn(session: Session): { claimed: UserMessage; discarded: UserMessage; pending: UserMessage; late: UserMessage } {
    appendTurn(session, 1, prompt('one'))
    appendTurn(session, 2, prompt('two'))
    session.append('turn/start', { turn: 3 })
    const claimed = prompt('claimed')
    const discarded = prompt('discarded')
    const pending = prompt('pending')
    const late = prompt('late')
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [claimed] })
    session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [discarded] })
    session.append('agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' })
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [pending] })
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [late] })
    session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    return { claimed, discarded, pending, late }
  }

  it('classifies a message from the turn that queued it, without touching the stored prefix', async () => {
    const { ctx, api } = await harness()
    const { whole, windowed, facts } = build(ctx, 'work-status', 8, openTurn)
    try {
      const expected = {
        claimed: { state: 'claimed', turn: 3, delivery: 'queue' },
        discarded: { state: 'discarded', delivery: 'steer' },
        pending: { state: 'queued', delivery: 'queue' },
        late: { state: 'claimed', turn: 3, delivery: 'queue' },
        missing: { state: 'unknown' },
      }
      for (const [name, message] of [
        ['claimed', facts.claimed], ['discarded', facts.discarded], ['pending', facts.pending], ['late', facts.late],
      ] as const) {
        expect(await statusOf(api, windowed.session.id, message.id), name).toEqual(expected[name])
        expect(await statusOf(api, whole.id, message.id), name).toEqual(expected[name])
      }
      expect(windowed.reads).toEqual([])
      expect(windowed.session.historicalReadCount).toBe(0)
      // An identity no resident splice inserted may have been queued before
      // the window, so only the whole log can rule that out.
      expect(await statusOf(api, windowed.session.id, 'missing')).toEqual(expected.missing)
      expect(await statusOf(api, whole.id, 'missing')).toEqual(expected.missing)
      expect(windowed.reads).toEqual(range(0, 7))
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it('streams the log once for a message queued before the window', async () => {
    const { ctx, api } = await harness()
    /** A message queued during the second turn; the window opens after that turn. */
    const staleQueue = (session: Session): UserMessage => {
      appendTurn(session, 1, prompt('one'))
      session.append('turn/start', { turn: 2 })
      const stale = prompt('stale')
      session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [stale] })
      session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      return stale
    }
    const { whole, windowed, facts } = build(ctx, 'work-stale', 7, staleQueue)
    try {
      for (const session of [windowed.session, whole]) {
        session.append('turn/start', { turn: 3 })
        session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
      }
      const expected = { state: 'claimed', turn: 3, delivery: 'queue' }
      expect(await statusOf(api, windowed.session.id, facts.id)).toEqual(expected)
      expect(await statusOf(api, whole.id, facts.id)).toEqual(expected)
      expect(windowed.reads).toEqual(range(0, 6))
      expect(windowed.session.historicalReadCount).toBe(7)
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it('reports a queue mutation of a windowed agent session from its resident turn', async () => {
    const { ctx, api } = await harness()
    const { windowed } = build(ctx, 'work-queue', 8, threeTurns)
    const session = windowed.session
    // The Inbox replays the whole log when it is built; the reads below start after that.
    const inbox = new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} })
    ctx.agents.register({ id: session.id, session, status: 'idle', ctx, inbox } as Agent)
    const message = prompt('steer me')
    inbox.append('next-step', message)
    const replayed = [...windowed.reads]
    try {
      const mutation = (action: { kind: 'remove' }) => api.sessions.updateQueue(request({
        sessionId: session.id, itemId: message.id, action,
      }))
      const removed = await mutation({ kind: 'remove' })
      expect(removed.result).toMatchObject({
        ok: true,
        value: { accepted: true, messageId: message.id, status: { state: 'discarded', delivery: 'steer' } },
      })
      const again = await mutation({ kind: 'remove' })
      expect(again.result).toMatchObject({
        ok: false,
        error: {
          code: 'queue-item-not-found',
          details: { itemId: message.id, status: { state: 'discarded', delivery: 'steer' } },
        },
      })
      expect(windowed.reads).toEqual(replayed)
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })
})

describe('windowed session.list', () => {
  const CHECKPOINT = 'host-apiproxy/sessionListMetadata'

  /** A human turn, then two turns a plugin notice drove: the latest human prompt is the first turn's. */
  function noticeTurns(session: Session): SessionEvent {
    const asked = appendTurn(session, 1, prompt('one'))
    appendTurn(session, 2, notice('job finished'))
    appendTurn(session, 3, notice('job finished again'))
    return asked
  }

  /** List both adoptions of one authored log: the windowed row, and the non-windowed row it must equal. */
  async function rowsOf(api: ApiProxy, windowed: Restored, whole: Session): Promise<void> {
    const row = await rowOf(api, windowed.session.id)
    expect(row).toMatchObject({ sessionId: windowed.session.id, blank: false, running: false, cwd: '/proj' })
    expect(await rowOf(api, whole.id)).toEqual({ ...row, sessionId: whole.id })
  }

  it('lists from the state its boundary carries, without reading the stored prefix', async () => {
    const { ctx, api } = await harness()
    const author = ctx.sessions.prepare(sid('list-author'), { meta: { cwd: '/proj', createdAt: 100 } })
    const asked = noticeTurns(author)
    const windowed = attachWindowed(ctx, 'list-windowed', author, 8, {
      contributors: { [CHECKPOINT]: { blank: false, lastPromptAt: asked.time } },
    })
    const whole = attachWhole(ctx, 'list-whole', author)
    try {
      await rowsOf(api, windowed, whole)
      expect(await rowOf(api, windowed.session.id)).toMatchObject({ updatedAt: asked.time })
      expect(windowed.reads).toEqual([])
      expect(windowed.session.historicalReadCount).toBe(0)
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it('folds the stored prefix once when its boundary carries no state, and keeps the result', async () => {
    const { ctx, api } = await harness()
    const author = ctx.sessions.prepare(sid('list-author'), { meta: { cwd: '/proj', createdAt: 100 } })
    const asked = noticeTurns(author)
    const windowed = attachWindowed(ctx, 'list-windowed', author, 8)
    const whole = attachWhole(ctx, 'list-whole', author)
    try {
      await rowsOf(api, windowed, whole)
      expect(await rowOf(api, windowed.session.id)).toMatchObject({ updatedAt: asked.time })
      expect(windowed.reads).toEqual(range(0, 7))
      await rowsOf(api, windowed, whole)
      expect(windowed.reads).toEqual(range(0, 7))
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it.each([
    ['null', null],
    ['a non-boolean blank bit', { blank: 'no', lastPromptAt: 1 }],
    ['a non-numeric prompt time', { blank: false, lastPromptAt: 'yesterday' }],
  ])('folds the stored prefix once when the boundary state is %s', async (_, value) => {
    const { ctx, api } = await harness()
    const author = ctx.sessions.prepare(sid('list-author'), { meta: { cwd: '/proj', createdAt: 100 } })
    const asked = noticeTurns(author)
    const windowed = attachWindowed(ctx, 'list-windowed', author, 8, { contributors: { [CHECKPOINT]: value } })
    const whole = attachWhole(ctx, 'list-whole', author)
    try {
      await rowsOf(api, windowed, whole)
      expect(await rowOf(api, windowed.session.id)).toMatchObject({ updatedAt: asked.time })
      expect(windowed.reads).toEqual(range(0, 7))
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it('keeps the blank bit and the null prompt time a boundary carries', async () => {
    const { ctx, api } = await harness()
    const driven = ctx.sessions.prepare(sid('list-driven'), { meta: { cwd: '/proj', createdAt: 100 } })
    appendTurn(driven, 1, notice('job finished'))
    const untouched = ctx.sessions.prepare(sid('list-untouched'), { meta: { cwd: '/proj', createdAt: 100 } })
    untouched.append('session/title', { title: 'standalone title', messageSeqs: [], source: { kind: 'fallback' } })
    const windows = [
      attachWindowed(ctx, 'list-driven-windowed', driven, 4, { contributors: { [CHECKPOINT]: { blank: false, lastPromptAt: null } } }),
      attachWindowed(ctx, 'list-untouched-windowed', untouched, 1, { contributors: { [CHECKPOINT]: { blank: true, lastPromptAt: null } } }),
    ]
    try {
      expect(await rowOf(api, windows[0]!.session.id)).toMatchObject({ blank: false, updatedAt: 100 })
      expect(await rowOf(api, windows[1]!.session.id)).toMatchObject({ blank: true, updatedAt: 100 })
      expect(windows.map(window => window.reads)).toEqual([[], []])
    } finally {
      for (const window of windows) window.detach()
      await ctx.fiber.dispose()
    }
  })

  it('stores the list metadata while a completed turn is published, for the boundary the session captures', async () => {
    const { ctx, api } = await harness()
    const live = ctx.sessions.create(sid('list-live'), { meta: { cwd: '/proj', createdAt: 100 } })
    const first = appendTurn(live, 1, prompt('one'))
    expect(live.turnBoundaryState()).toMatchObject({
      baseSeq: live.seq,
      contributors: { [CHECKPOINT]: { blank: false, lastPromptAt: first.time } },
    })
    live.append('turn/start', { turn: 2 })
    live.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    expect(live.turnBoundaryState()).toMatchObject({
      baseSeq: live.seq,
      contributors: { [CHECKPOINT]: { blank: false, lastPromptAt: first.time } },
    })

    // A resumed window with no boundary state folds its prefix once; the next
    // completed turn then publishes the state for the window that follows.
    const author = ctx.sessions.prepare(sid('list-author'), { meta: { cwd: '/proj', createdAt: 100 } })
    noticeTurns(author)
    const resumed = attachWindowed(ctx, 'list-resumed', author, 8)
    try {
      await rowOf(api, resumed.session.id)
      expect(resumed.reads).toEqual(range(0, 7))
      const next = appendTurn(resumed.session, 4, prompt('four'))
      expect(resumed.session.turnBoundaryState()).toMatchObject({
        baseSeq: resumed.session.seq,
        contributors: { [CHECKPOINT]: { blank: false, lastPromptAt: next.time } },
      })
      expect(await rowOf(api, resumed.session.id)).toMatchObject({ updatedAt: next.time, blank: false })
      // The stored prefix was streamed for that one fold and never again.
      expect(resumed.ranges).toEqual([[0, 8]])
    } finally {
      resumed.detach()
      await ctx.fiber.dispose()
    }
  })
})

type SessionEventFrame = Extract<MuxFrame, { type: 'session/event' }>

function eventsOf(frames: MuxFrame[], sessionId: SessionId): number[] {
  return frames
    .filter((frame): frame is SessionEventFrame => frame.type === 'session/event' && frame.sessionId === sessionId)
    .map(frame => frame.event.seq)
}

describe('windowed mux replay', () => {
  it('replays a reconnect cursor that lies inside the window from memory', async () => {
    const { ctx, api } = await harness()
    const { windowed } = build(ctx, 'mux-window', 8, threeTurns)
    try {
      const abort = new AbortController()
      const frames = await collect(api.events.mux({
        rpcId: RpcId('mux-window'), payload: { since: { [windowed.session.id]: 9 } },
      }, abort.signal), 3, abort)
      expect(frames).toContainEqual(expect.objectContaining({
        type: 'session/subscribed', sessionId: windowed.session.id, lastSeq: 12,
      }))
      expect(eventsOf(frames, windowed.session.id)).toEqual([10, 11, 12])
      expect(windowed.reads).toEqual([])
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it('streams exactly the gap when the reconnect cursor precedes the window', async () => {
    const { ctx, api } = await harness()
    const { windowed } = build(ctx, 'mux-gap', 8, threeTurns)
    try {
      const abort = new AbortController()
      const frames = await collect(api.events.mux({
        rpcId: RpcId('mux-gap'), payload: { since: { [windowed.session.id]: 1 } },
      }, abort.signal), 11, abort)
      expect(eventsOf(frames, windowed.session.id)).toEqual(range(2, 12))
      expect(windowed.reads).toEqual(range(2, 7))
      expect(windowed.ranges).toEqual([[2, 8]])
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })
})

describe('windowed mux result views', () => {
  async function tooled(): Promise<{ ctx: Context; api: ApiProxy }> {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt, { persona: '' })
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(AgentRegistry)
    ctx.tools.register(defineContentToolFixture({
      name: 'gen',
      description: 'tool gen',
      parameters: {},
      execute: () => Promise.resolve([{ type: 'text', text: 'ran:gen' }]),
      presentCall: () => ({ card: 'generic', title: 'gen call' }),
      presentResult: args => ({ card: 'generic', title: `done ${String((args as { x?: number }).x ?? '')}` }),
    }))
    return { ctx, api: createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' }) }
  }

  function appendCall(session: Session, turn: number, callId: string, args: string): void {
    session.append('tool/call', { turn, step: 1, callId: CallId(callId), name: 'gen', arguments: args })
  }

  function appendResult(session: Session, turn: number, callId: string): void {
    session.append('tool/result', {
      turn,
      step: 1,
      message: createToolResultMessage({ callId: CallId(callId), content: [{ type: 'text', text: 'ok' }], isError: false }),
    }, { surfaceOp: 'append' })
  }

  /** Two completed tool turns; the third opens at the window with one call already logged. */
  function toolTurns(session: Session): void {
    for (const [turn, callId, args] of [[1, 'a', '{"x":1}'], [2, 'b', '{"x":2}']] as const) {
      session.append('turn/start', { turn })
      appendCall(session, turn, callId, args)
      appendResult(session, turn, callId)
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    session.append('turn/start', { turn: 3 })
    appendCall(session, 3, 'c', '{"x":3}')
  }

  /** Result frames by call id; a frame without a view pairs with `undefined`. */
  function viewsOf(frames: MuxFrame[], sessionId: SessionId): Map<string, unknown> {
    const results = frames
      .filter((frame): frame is SessionEventFrame => frame.type === 'session/event' && frame.sessionId === sessionId)
      .filter(frame => frame.event.type === 'tool/result')
    return new Map(results.map((frame) => {
      const callId = frame.event.type === 'tool/result' ? String(frame.event.data.message.source.callId) : ''
      return [callId, 'view' in frame ? frame.view : undefined]
    }))
  }

  it('pairs a live result with its resident call after a call-table miss, and soft-falls past the rest', async () => {
    const { ctx, api } = await tooled()
    const { windowed } = build(ctx, 'views-live', 8, toolTurns)
    const session = windowed.session
    try {
      const abort = new AbortController()
      // The stream opens once the call is logged, so the per-session call table never saw it.
      const frames = collect(api.events.mux({ rpcId: RpcId('views-live'), payload: {} }, abort.signal), 4, abort)
      appendResult(session, 3, 'c')
      appendCall(session, 3, 'd', '{broken')
      appendResult(session, 3, 'd')
      appendResult(session, 3, 'orphan')
      const views = viewsOf(await frames, session.id)
      expect(views.get('c')).toEqual({ for: 'result', view: { card: 'generic', title: 'done 3' } })
      expect(views.get('d')).toBeUndefined()
      expect(views.get('orphan')).toBeUndefined()
      // The orphan's search reached the newest stored call once and stopped there.
      expect(windowed.reads).toEqual([5])
      expect(session.historicalReadCount).toBe(1)
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it('pairs a replayed stored result with the newest stored call it may read', async () => {
    const { ctx, api } = await tooled()
    const { windowed } = build(ctx, 'views-replay', 8, toolTurns)
    const session = windowed.session
    try {
      const abort = new AbortController()
      // The cursor sits after call b, so its result replays without entering the call table.
      const frames = await collect(api.events.mux({
        rpcId: RpcId('views-replay'), payload: { since: { [session.id]: 5 } },
      }, abort.signal), 5, abort)
      expect(viewsOf(frames, session.id).get('b')).toEqual({ for: 'result', view: { card: 'generic', title: 'done 2' } })
      expect(windowed.reads).toEqual([6, 7, 5])
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })
})

describe('windowed subagent history and addressed replay', () => {
  const PARENT = sid('subagent-parent')
  const CHILD = sid('subagent-child-windowed')
  const address = { parentSessionId: PARENT, childSessionId: CHILD, mode: 'continuable' as const }

  /** A resumed continuable child — three human turns, windowed after the second — over a persisted prefix. */
  function resumedChild(ctx: Context): { windowed: Restored; persistence: ReturnType<typeof persistenceOf> } {
    ctx.provide('subagents', {
      listChildren: () => Promise.resolve([
        { kind: 'child', id: CHILD, mode: 'continuable', label: 'worker', activity: 'inactive', hasChildren: false },
      ]),
      listChildProfiles: () => [],
    } as never)
    const author = ctx.sessions.prepare(sid('child-author'), { meta: { cwd: '/proj', createdAt: 100 } })
    threeTurns(author)
    const windowed = attachWindowed(ctx, String(CHILD), author, 8, {
      lineage: { origin: 'subagent', parentSession: PARENT, delegationDepth: 1 },
    })
    const persistence = persistenceOf([...author.events].slice(0, 8), { ...windowed.session.header })
    ctx.provide('sessionPersistence', persistence.service as never)
    return { windowed, persistence }
  }

  it('pages a windowed child like an ordinary session', async () => {
    const { ctx, api } = await harness()
    const { windowed, persistence } = resumedChild(ctx)
    try {
      const latest = await api.subagents.history(request({ ...address, maxMessages: 2 }))
      expect(latest.result).toMatchObject({ ok: true, value: { hasMore: true } })
      if (latest.result.ok) expect(latest.result.value.events.map(entry => entry.event.seq)).toEqual([9, 10, 11, 12])
      expect(persistence.readHistoryPage).toHaveBeenLastCalledWith(CHILD, { beforeSeq: 8, maxMessages: 2 }, undefined)

      const stored = await api.subagents.history(request({ ...address, beforeSeq: 8, maxMessages: 1 }))
      expect(stored.result).toMatchObject({ ok: true, value: { hasMore: true } })
      if (stored.result.ok) expect(stored.result.value.events.map(entry => entry.event.seq)).toEqual([6, 7])
      expect(persistence.readHistoryPage).toHaveBeenLastCalledWith(CHILD, { beforeSeq: 8, maxMessages: 1 }, undefined)
      expect(windowed.reads).toEqual([])
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it('replays a windowed child\u2019s whole log to an addressed stream, streaming the stored prefix', async () => {
    const { ctx, api } = await harness()
    const { windowed } = resumedChild(ctx)
    const principal = { kind: 'bypass' as const, capabilities: [] }
    const abort = new AbortController()
    const stream = api.events.mux({ rpcId: RpcId('subagent-mux'), payload: {}, principal }, abort.signal)[Symbol.asyncIterator]()
    try {
      const subscribed = stream.next()
      const viewed = await api.subagents.history({ ...request(address), principal }, abort.signal)
      expect(viewed.result).toMatchObject({ ok: true })
      await expect(subscribed).resolves.toMatchObject({
        value: { payload: { type: 'session/subscribed', sessionId: CHILD, lastSeq: 12 } },
      })
      const replayed: number[] = []
      for (let count = 0; count < 13; count += 1) {
        const next = await stream.next()
        if (next.done || next.value.payload.type !== 'session/event') throw new Error('expected a replayed session event')
        replayed.push(next.value.payload.event.seq)
      }
      expect(replayed).toEqual(range(0, 12))
      expect(windowed.reads).toEqual(range(0, 7))
      expect(windowed.ranges).toEqual([[0, 8]])
    } finally {
      abort.abort()
      await stream.return?.()
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it('maps a failed or cancelled stored-tail read of a windowed child', async () => {
    const { ctx, api } = await harness()
    const { windowed, persistence } = resumedChild(ctx)
    try {
      persistence.readHistoryPage.mockRejectedValueOnce(new Error('disk gone'))
      const failed = await api.subagents.history(request({ ...address, maxMessages: 2 }))
      expect(failed.result).toMatchObject({
        ok: false,
        error: { code: 'internal', message: 'subagent history read failed' },
      })

      const controller = new AbortController()
      persistence.readHistoryPage.mockImplementationOnce(async () => {
        controller.abort(new Error('caller left'))
        throw new Error('aborted')
      })
      const cancelled = await api.subagents.history(
        { ...request({ ...address, maxMessages: 2 }) },
        controller.signal,
      )
      expect(cancelled.result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })
})

describe('cold reads beside the window', () => {
  it('reports -1 for a cold session whose stored log is empty, from either reader', async () => {
    const { ctx, api } = await harness()
    const meta: SessionHeader = { version: 0, id: sid('cold-empty'), createdAt: 100, cwd: '/proj' }
    const { readRawEventPage, service } = persistenceOf([], meta)
    ctx.provide('sessionPersistence', service as never)
    expect(await api.sessions.status(request({ sessionId: meta.id }))).toMatchObject({
      result: { ok: true, value: { attached: false, lastSeq: -1 } },
    })
    expect(readRawEventPage).toHaveBeenCalledWith(meta.id, { maxEvents: 1 }, undefined)
    await ctx.fiber.dispose()

    // A backend without the raw page reader answers from an inspection.
    const bare = await harness()
    bare.ctx.provide('sessionPersistence', {
      list: () => Promise.resolve([meta]),
      inspect: () => Promise.resolve({ meta, events: [] }),
      locate: () => undefined,
    } as never)
    expect(await bare.api.sessions.status(request({ sessionId: meta.id }))).toMatchObject({
      result: { ok: true, value: { attached: false, lastSeq: -1 } },
    })
    await bare.ctx.fiber.dispose()
  })

  it('inspects a cold session whole when a projection registry has no cache to page through', async () => {
    const { ctx, api } = await harness()
    const author = ctx.sessions.prepare(sid('cold-whole'), { meta: { cwd: '/proj', createdAt: 100 } })
    threeTurns(author)
    const { inspect, readHistoryPage, service } = persistenceOf([...author.events], { ...author.header })
    ctx.provide('sessionPersistence', service as never)
    const block = { asOfSeq: 11, values: { 'test/last-user': { text: 'three' } } }
    ctx.provide('sessionProjections', {
      register: () => () => {},
      onChanged: () => () => {},
      summaryKeys: () => new Set<string>(),
      snapshot: () => block,
      restore: () => ({ snapshot: block }),
    } as never)
    const response = await api.sessions.history(request({ sessionId: author.id }))
    expect(response.result).toMatchObject({ ok: true, value: { hasMore: false, projections: block } })
    if (response.result.ok) expect(response.result.value.events.map(entry => entry.event.seq)).toEqual(range(0, 11))
    expect(inspect).toHaveBeenCalledTimes(1)
    expect(readHistoryPage).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })
})

describe('cold forward page', () => {
  it('pages a cold session forward from an inspected log, answering what the windowed stream answers', async () => {
    const { ctx, api } = await harness()
    const author = ctx.sessions.prepare(sid('cold-forward'), { meta: { cwd: '/proj', createdAt: 100 } })
    threeTurns(author)
    const { inspect, service } = persistenceOf([...author.events], { ...author.header })
    ctx.provide('sessionPersistence', service as never)
    const gap = await pageOf(api, author.id, { afterSeq: 1, maxEvents: 3 })
    expect(gap).toEqual({ seqs: [2, 3, 4], hasMore: true })
    expect(await pageOf(api, author.id, { afterSeq: 10, maxEvents: 5 })).toEqual({ seqs: [11], hasMore: false })
    expect(inspect).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })
})

describe('attachment walk', () => {
  const ref = { attachmentId: 'att-walk', mediaType: 'image/png' as const, bytes: 2, width: 1, height: 1 }

  it('names the header in effect at the first turn boundary after the carrier', async () => {
    const { ctx, api } = await harness()
    const resolveModelInfo = vi.fn(() => Promise.resolve({ provider: 'first', id: 'one', name: 'one' }))
    ctx.provide('llm', { resolveModelInfo } as never)
    ctx.provide('attachments', { readImage: () => Promise.resolve({ ref, data: Uint8Array.of(1, 2) }) } as never)
    /** The carrier, a header, more work, the boundary, then a later header and more work. */
    const carried = (session: Session): void => {
      session.append('turn/start', { turn: 1 })
      session.append('user/message', createUserMessage({
        content: [{ type: 'image', attachment: ref } as never], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      session.append('request/header', { header: { config: { provider: 'first', model: 'one' } }, reason: 'initial' })
      appendAssistant(session, 1, 'working')
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      session.append('turn/start', { turn: 2 })
      session.append('request/header', { header: { config: { provider: 'second', model: 'two' } }, reason: 'initial' })
      appendAssistant(session, 2, 'later')
      session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    }
    const { windowed } = build(ctx, 'attachment-carried', 5, carried)
    try {
      const response = await api.sessions.attachment(request({
        sessionId: windowed.session.id, attachmentId: ref.attachmentId as never, variant: 'model',
      }))
      expect(response.result).toMatchObject({
        ok: true,
        value: { attachment: ref, data: 'AQI=', projected: false },
      })
      expect(resolveModelInfo).toHaveBeenCalledWith('first', 'one')
      // Both searches are whole-log needs: each streamed the stored prefix once, unretained.
      expect(windowed.reads).toEqual([...range(0, 4), ...range(0, 4)])
      expect(windowed.ranges).toEqual([[0, 5], [0, 5]])
    } finally {
      windowed.detach()
      await ctx.fiber.dispose()
    }
  })

  it('walks a cold session\\u2019s inspected log the same way', async () => {
    const { ctx, api } = await harness()
    const author = ctx.sessions.prepare(sid('attachment-cold'), { meta: { cwd: '/proj', createdAt: 100 } })
    author.append('user/message', createUserMessage({
      content: [{ type: 'image', attachment: ref } as never], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const readImage = vi.fn(() => Promise.resolve({ ref, data: Uint8Array.of(1, 2) }))
    ctx.provide('attachments', { readImage } as never)
    const { inspect, service } = persistenceOf([...author.events], { ...author.header })
    ctx.provide('sessionPersistence', service as never)
    const served = await api.sessions.attachment(request({
      sessionId: author.id, attachmentId: ref.attachmentId as never,
    }))
    expect(served.result).toMatchObject({ ok: true, value: { attachment: ref, data: 'AQI=' } })
    const unknown = await api.sessions.attachment(request({ sessionId: author.id, attachmentId: 'att-other' as never }))
    expect(unknown.result).toMatchObject({
      ok: false,
      error: { code: 'attachment-error', details: { reason: 'ATTACHMENT_NOT_REFERENCED' } },
    })
    expect(readImage).toHaveBeenCalledTimes(1)
    expect(inspect).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })
})
