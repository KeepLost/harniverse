/**
 * The provider-drop note as a pure function of the session log: when it is
 * owed, what it says, the bounds that keep it one short message, and how
 * little of a windowed session's stored prefix it reads.
 */

import { describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { LlmReasoningDropEventData, SessionBoundaryState, SessionEvent, SessionHistorySource } from '@deepseek-ai/dsh-session'
import { modelRequestMessages } from '../src/reasoning-drop.ts'

const history: Message[] = [
  createUserMessage({ content: [{ type: 'text', text: 'earlier' }], source: { kind: 'user' } }),
]

function wire(seq: number, historyCutSeq?: number): SessionEvent<'llm/wire-attempt'> {
  return {
    type: 'llm/wire-attempt',
    seq,
    time: 0,
    data: {
      exchangeId: 'exchange',
      attempt: 1,
      api: 'mock',
      provider: 'mock',
      model: 'mock',
      url: 'mock://model',
      method: 'POST',
      request: { bytes: 0, fingerprint: 'test' },
      outcome: 'success',
      durationMs: 0,
      turn: 1,
      step: 1,
      requestHeaderSeq: 0,
      ...historyCutSeq === undefined ? {} : { historyCutSeq },
    },
  }
}

function drop(seq: number, facts: Omit<LlmReasoningDropEventData, 'turn' | 'step' | 'provider' | 'model'>): SessionEvent<'llm/reasoning-drop'> {
  return { type: 'llm/reasoning-drop', seq, time: 0, data: { ...facts, turn: 1, step: 1, provider: 'mock', model: 'mock' } }
}

const REMOVED = { origin: 'provider', count: 2, reasons: ['model_mismatch', 'turn_boundary'], api: 'mock' } as const

/** A detached session holding `placed` at their own sequences, padded with log-only todo snapshots. */
function sessionOf(...placed: SessionEvent[]): Session {
  const events: SessionEvent[] = []
  for (const event of placed) {
    while (events.length < event.seq) {
      events.push({ type: 'todo/write', seq: events.length, time: 0, data: { todos: [] } })
    }
    events.push(event)
  }
  return Session.create(SessionId('drop-note'), events)
}

function noteText(session: Session): string | undefined {
  const last = modelRequestMessages(session, history).at(-1)
  return last?.role === 'user' && last !== history.at(-1)
    ? JSON.stringify(last.content)
    : undefined
}

describe('when the note is owed', () => {
  it('is owed while no dispatched request was assembled after the drop', () => {
    const owed = noteText(sessionOf(drop(3, REMOVED), wire(5, 2)))
    expect(owed).toContain('The model provider has removed 2 earlier reasoning chains from this conversation')
    expect(owed).toContain('(reasons: model_mismatch, turn_boundary)')
    expect(noteText(sessionOf(wire(0, 0), drop(3, REMOVED), wire(5, 2)))).toEqual(owed)
    expect(noteText(sessionOf(drop(3, REMOVED), wire(5)))).toEqual(owed)
  })

  it('is retired by the first request assembled after the drop, whichever log order the record has', () => {
    // The wire attempt of the request that reported the drop follows the record.
    expect(noteText(sessionOf(drop(3, REMOVED), wire(5, 3)))).toBeUndefined()
    expect(noteText(sessionOf(drop(3, REMOVED), wire(5, 9)))).toBeUndefined()
    // A wire attempt logged before the record retired nothing.
    expect(noteText(sessionOf(wire(2, 0), drop(3, REMOVED)))).toBeDefined()
    expect(noteText(sessionOf(drop(1, REMOVED), wire(2, 1), drop(4, REMOVED)))).toBeDefined()
  })

  it('ignores route drops', () => {
    expect(noteText(sessionOf(drop(3, { origin: 'route', count: 2 }), drop(4, { origin: 'route', count: 1 })))).toBeUndefined()
    expect(noteText(sessionOf(drop(1, { origin: 'route', count: 2 }), drop(2, REMOVED)))).toContain('removed 2 earlier reasoning chains')
  })

  it('merges every untold provider drop into one note and takes its identity from the last', () => {
    const session = sessionOf(
      drop(2, { origin: 'provider', count: 1, reasons: ['model_mismatch'] }),
      drop(3, { origin: 'route', count: 5 }),
      drop(4, { origin: 'provider', count: 3, reasons: ['turn_boundary', 'model_mismatch'] }),
      wire(6, 1),
      drop(7, { origin: 'provider', count: 1 }),
    )
    const messages = modelRequestMessages(session, history)

    expect(messages).toHaveLength(history.length + 1)
    expect(messages.slice(0, history.length)).toEqual(history)
    expect(messages.at(-1)).toMatchObject({
      id: 'reasoning-drop-note-7',
      role: 'user',
      source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-agent-loop', form: 'system-injection' },
    })
    expect(noteText(session)).toContain('has removed 5 earlier reasoning chains from this conversation')
    expect(noteText(session)).toContain('(reasons: model_mismatch, turn_boundary)')
    expect(Object.isFrozen(messages.at(-1))).toBe(true)
  })

  it('names a single chain without a count plural and no reasons clause when the provider named none', () => {
    const text = noteText(sessionOf(drop(1, { origin: 'provider', count: 1 })))

    expect(text).toContain('The model provider has removed 1 earlier reasoning chain from this conversation.')
    expect(text).toContain('Only the reasoning text above survives; treat it as an incomplete record and do not assume the reasoning')
    expect(text).not.toContain('reasons:')
  })

  it('stays one short message: at most eight distinct reasons of at most 64 characters', () => {
    const reasons = Array.from({ length: 10 }, (_, index) => index === 0 ? 'r'.repeat(100) : `reason_${index}`)
    const text = noteText(sessionOf(drop(1, { origin: 'provider', count: 40, reasons: [...reasons, 'reason_1'] })))

    expect(text).toContain(`(reasons: ${'r'.repeat(64)}, reason_1, reason_2, reason_3, reason_4, reason_5, reason_6, reason_7)`)
    expect(text).not.toContain('reason_8')
    expect(text).not.toContain('reason_9')
    expect(text).toContain('has removed 40 earlier reasoning chains')
  })
})

describe('when no note is owed', () => {
  it('returns the history itself', () => {
    expect(modelRequestMessages(Session.create(SessionId('drop-free')), history)).toBe(history)
    expect(modelRequestMessages(sessionOf(wire(0, 0), drop(1, { origin: 'route', count: 1 })), history)).toBe(history)
  })
})

/** The completed turn that closes a source log, so a window can open after it. */
function turnEnd(seq: number): SessionEvent {
  return { type: 'turn/end', seq, time: 0, data: { turn: 1, reason: { kind: 'completed' } } }
}

/** A resolver over a source log that records every stored read by sequence. */
function recorded(source: Session, firstSeq: number, reads: number[]): SessionHistorySource {
  return {
    firstSeq,
    eventAt: (seq) => {
      reads.push(seq)
      return source.eventAt(seq)
    },
  }
}

/** The stored prefix of a source log: everything but the marker its construction appended. */
function prefixOf(source: Session): SessionEvent[] {
  return source.events.slice(0, -1)
}

/** Boundary state of a stored prefix no service contributed to and whose surface is empty. */
function boundaryOf(prefix: readonly SessionEvent[]): SessionBoundaryState {
  const countByType: Record<string, number> = {}
  const lastSeqByType: Record<string, number> = {}
  for (const event of prefix) {
    countByType[event.type] = (countByType[event.type] ?? 0) + 1
    lastSeqByType[event.type] = event.seq
  }
  return { baseSeq: prefix.length, summary: { countByType, lastSeqByType } }
}

/** Restore the window that opens after a stored prefix, holding `suffix` resident. */
function windowOf(prefix: readonly SessionEvent[], history: SessionHistorySource, suffix: readonly SessionEvent[] = []): Session {
  return Session.fromRestore(
    SessionId('drop-window'),
    structuredClone([...suffix]),
    { id: SessionId('drop-window'), version: SESSION_FORMAT_VERSION, createdAt: 1 },
    history,
    { nodes: [], replaceGeneration: 0 },
    undefined,
    boundaryOf(prefix),
  )
}

function ascending(reads: readonly number[]): number[] {
  return [...reads].sort((left, right) => left - right)
}

describe('a windowed session', () => {
  it('reads exactly the events from the last history cut through an untold drop recorded before the window', () => {
    const source = sessionOf(wire(3, 2), drop(6, REMOVED), turnEnd(9))
    const prefix = prefixOf(source)
    const reads: number[] = []
    const window = windowOf(prefix, recorded(source, prefix.length, reads))

    expect(noteText(window)).toContain('The model provider has removed 2 earlier reasoning chains')
    expect(modelRequestMessages(window, history).at(-1)?.id).toBe('reasoning-drop-note-6')
    expect(ascending(reads)).toEqual([3, 4, 5, 6])
    expect(window.historicalReadCount).toBe(4)
  })

  it('streams that stretch once when the source can seek', () => {
    const source = sessionOf(drop(1, REMOVED), drop(3, { origin: 'provider', count: 1 }), turnEnd(5))
    const prefix = prefixOf(source)
    const reads: number[] = []
    const ranges: [number, number][] = []
    const window = windowOf(prefix, {
      ...recorded(source, prefix.length, reads),
      readRange: (fromSeq, toSeq, visit) => {
        ranges.push([fromSeq, toSeq])
        for (let seq = fromSeq; seq < toSeq; seq += 1) visit(source.eventAt(seq)!)
      },
    })

    expect(noteText(window)).toContain('has removed 3 earlier reasoning chains')
    expect(ranges).toEqual([[0, 4]])
    expect(reads).toEqual([3])
  })

  it('owes nothing while the latest drop lies at or before the last history cut', () => {
    const source = sessionOf(drop(3, REMOVED), wire(5, 3), turnEnd(7))
    const prefix = prefixOf(source)
    const reads: number[] = []
    const window = windowOf(prefix, recorded(source, prefix.length, reads))

    expect(noteText(window)).toBeUndefined()
    expect(modelRequestMessages(window, history)).toBe(history)
    expect(ascending(reads)).toEqual([3, 5])
  })

  it('reads only the last wire attempt of a log that holds no drop', () => {
    const source = sessionOf(wire(2, 1), turnEnd(4))
    const prefix = prefixOf(source)
    const reads: number[] = []
    const window = windowOf(prefix, recorded(source, prefix.length, reads))

    expect(noteText(window)).toBeUndefined()
    expect(reads).toEqual([2])
  })

  it('serves a drop recorded after the window from memory', () => {
    const source = sessionOf(wire(1, 0), turnEnd(3))
    const window = windowOf(prefixOf(source), {
      firstSeq: 4,
      eventAt: () => { throw new Error('stored read') },
    }, [
      { type: 'turn/start', seq: 4, time: 0, data: { turn: 2 } },
      { type: 'step/start', seq: 5, time: 0, data: { turn: 2, step: 1 } },
      { ...wire(6, 5), data: { ...wire(6, 5).data, turn: 2 } },
      { ...drop(7, REMOVED), data: { ...drop(7, REMOVED).data, turn: 2 } },
    ])

    expect(noteText(window)).toContain('The model provider has removed 2 earlier reasoning chains')
    expect(window.historicalReadCount).toBe(0)
  })

  it('reads nothing once the window holds the last dispatch, even without a boundary summary', () => {
    const window = Session.fromRestore(
      SessionId('drop-window'),
      [
        { type: 'turn/start', seq: 4, time: 0, data: { turn: 2 } },
        { type: 'step/start', seq: 5, time: 0, data: { turn: 2, step: 1 } },
        { ...wire(6, 5), data: { ...wire(6, 5).data, turn: 2 } },
      ],
      { id: SessionId('drop-window'), version: SESSION_FORMAT_VERSION, createdAt: 1 },
      { firstSeq: 4, eventAt: () => { throw new Error('stored read') } },
      { nodes: [], replaceGeneration: 0 },
    )

    expect(modelRequestMessages(window, history)).toBe(history)
    expect(window.historicalReadCount).toBe(0)
  })
})
