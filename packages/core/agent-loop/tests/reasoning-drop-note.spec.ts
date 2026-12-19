/**
 * The provider-drop note as a pure function of the session log: when it is
 * owed, what it says, and the bounds that keep it one short message.
 */

import { describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { LlmReasoningDropEventData, SessionEvent } from '@deepseek-ai/dsh-session'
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

function noteText(events: readonly SessionEvent[]): string | undefined {
  const last = modelRequestMessages(events, history).at(-1)
  return last?.role === 'user' && last !== history.at(-1)
    ? JSON.stringify(last.content)
    : undefined
}

describe('when the note is owed', () => {
  it('is owed while no dispatched request was assembled after the drop', () => {
    const owed = noteText([drop(3, REMOVED), wire(5, 2)])
    expect(owed).toContain('The model provider has removed 2 earlier reasoning chains from this conversation')
    expect(owed).toContain('(reasons: model_mismatch, turn_boundary)')
    expect(noteText([wire(0, 0), drop(3, REMOVED), wire(5, 2)])).toEqual(owed)
    expect(noteText([drop(3, REMOVED), wire(5)])).toEqual(owed)
  })

  it('is retired by the first request assembled after the drop, whichever log order the record has', () => {
    // The wire attempt of the request that reported the drop follows the record.
    expect(noteText([drop(3, REMOVED), wire(5, 3)])).toBeUndefined()
    expect(noteText([drop(3, REMOVED), wire(5, 9)])).toBeUndefined()
    // A wire attempt logged before the record retired nothing.
    expect(noteText([wire(2, 0), drop(3, REMOVED)])).toBeDefined()
    expect(noteText([drop(1, REMOVED), wire(2, 1), drop(4, REMOVED)])).toBeDefined()
  })

  it('ignores route drops', () => {
    expect(noteText([drop(3, { origin: 'route', count: 2 }), drop(4, { origin: 'route', count: 1 })])).toBeUndefined()
    expect(noteText([drop(1, { origin: 'route', count: 2 }), drop(2, REMOVED)])).toContain('removed 2 earlier reasoning chains')
  })

  it('merges every untold provider drop into one note and takes its identity from the last', () => {
    const events = [
      drop(2, { origin: 'provider', count: 1, reasons: ['model_mismatch'] }),
      drop(3, { origin: 'route', count: 5 }),
      drop(4, { origin: 'provider', count: 3, reasons: ['turn_boundary', 'model_mismatch'] }),
      wire(6, 1),
      drop(7, { origin: 'provider', count: 1 }),
    ]
    const messages = modelRequestMessages(events, history)

    expect(messages).toHaveLength(history.length + 1)
    expect(messages.slice(0, history.length)).toEqual(history)
    expect(messages.at(-1)).toMatchObject({
      id: 'reasoning-drop-note-7',
      role: 'user',
      source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-agent-loop', form: 'system-injection' },
    })
    expect(noteText(events)).toContain('has removed 5 earlier reasoning chains from this conversation')
    expect(noteText(events)).toContain('(reasons: model_mismatch, turn_boundary)')
    expect(Object.isFrozen(messages.at(-1))).toBe(true)
  })

  it('names a single chain without a count plural and no reasons clause when the provider named none', () => {
    const text = noteText([drop(1, { origin: 'provider', count: 1 })])

    expect(text).toContain('The model provider has removed 1 earlier reasoning chain from this conversation.')
    expect(text).toContain('Only the reasoning text above survives; treat it as an incomplete record and do not assume the reasoning')
    expect(text).not.toContain('reasons:')
  })

  it('stays one short message: at most eight distinct reasons of at most 64 characters', () => {
    const reasons = Array.from({ length: 10 }, (_, index) => index === 0 ? 'r'.repeat(100) : `reason_${index}`)
    const text = noteText([drop(1, { origin: 'provider', count: 40, reasons: [...reasons, 'reason_1'] })])

    expect(text).toContain(`(reasons: ${'r'.repeat(64)}, reason_1, reason_2, reason_3, reason_4, reason_5, reason_6, reason_7)`)
    expect(text).not.toContain('reason_8')
    expect(text).not.toContain('reason_9')
    expect(text).toContain('has removed 40 earlier reasoning chains')
  })
})

describe('when no note is owed', () => {
  it('returns the history itself', () => {
    expect(modelRequestMessages([], history)).toBe(history)
    expect(modelRequestMessages([wire(0, 0), drop(1, { origin: 'route', count: 1 })], history)).toBe(history)
  })
})
