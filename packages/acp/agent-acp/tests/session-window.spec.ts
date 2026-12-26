/** What a live session reads back from a log that resumed through a window. */

import { describe, expect, it } from 'vitest'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionTurnBoundary } from '@deepseek-ai/dsh-session'
import { appliedTitle, recordedAgent, recordedBinding, recordedContext } from '../src/session.ts'
import type { AcpSessionEventData } from '../src/session.ts'

const binding = (sessionId: string, reached: AcpSessionEventData['reached'] = 'new'): AcpSessionEventData => ({
  sessionId,
  reached,
  command: '/bin/agent',
  args: ['--serve'],
  protocol: 1,
  agentName: 'fake-external',
  cwd: '/work',
})

/** A completed turn that recorded the agent, two bindings, a title, and a context report; the resume keeps none of it in memory. */
function source(): Session {
  const session = Session.create(SessionId('recorded-source'))
  session.append('acp/agent', { agent: 'claude' })
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'hello' }],
  }), { surfaceOp: 'append' })
  session.append('acp/session', binding('external-1'))
  session.append('acp/session', binding('external-2', 'resumed'))
  session.append('acp/title', { title: 'A title' })
  session.append('agent/context', { used: 120, size: 2000 })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text: 'hi' }],
      source: { provider: 'mock', model: 'mock' },
    }),
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return session
}

/** `original` resumed through the window a resume opens after its turn; `stored` collects the events read for it. */
function resumed(original: Session, stored: Set<number>, options: { seedLength?: number; hole?: number } = {}): Session {
  const id = SessionId('recorded-window')
  const boundary = original.turnBoundaryState() as SessionTurnBoundary
  return Session.fromRestore(id, [], {
    ...structuredClone(original.header),
    id,
    ...options.seedLength === undefined ? {} : { seedLength: options.seedLength },
  }, {
    firstSeq: boundary.baseSeq,
    eventAt: (seq) => {
      stored.add(seq)
      return seq === options.hole ? undefined : original.eventAt(seq)
    },
  }, boundary.surface, undefined, boundary)
}

describe('recorded session facts over a windowed log', () => {
  it("read each fact from that fact's latest stored event alone, then from the resident log", () => {
    const stored = new Set<number>()
    const session = resumed(source(), stored)

    expect(recordedAgent(session)).toBe('claude')
    expect(recordedBinding(session)).toEqual(binding('external-2', 'resumed'))
    expect(appliedTitle(session)).toBe('A title')
    expect(recordedContext(session)).toEqual({ used: 120, size: 2000 })
    expect(readSoFar(stored)).toEqual([0, 4, 5, 6])

    session.append('acp/agent', { agent: 'codex' })
    session.append('acp/session', binding('external-3'))
    session.append('acp/title', { title: 'Renamed' })
    session.append('agent/context', { used: 90 })
    expect(recordedAgent(session)).toBe('codex')
    expect(recordedBinding(session)).toEqual(binding('external-3'))
    expect(appliedTitle(session)).toBe('Renamed')
    expect(recordedContext(session)).toEqual({ used: 90 })
    expect(readSoFar(stored)).toEqual([0, 4, 5, 6])
  })

  it('walks back past a binding the caller does not accept, to the one before it', () => {
    const stored = new Set<number>()
    const session = resumed(source(), stored)

    expect(recordedBinding(session, data => data.sessionId === 'external-1')).toEqual(binding('external-1'))
    expect(readSoFar(stored)).toEqual([3, 4])

    expect(recordedBinding(session, () => false)).toBeUndefined()
    expect(readSoFar(stored)).toEqual([0, 1, 2, 3, 4])
  })

  it('fails the read when storage cannot supply an event the search must pass', () => {
    const stored = new Set<number>()
    const session = resumed(source(), stored, { hole: 2 })

    expect(() => { recordedBinding(session, () => false) }).toThrow('has no event at seq 2')
  })

  it("stops at a fork's seed boundary: a replayed binding below it is the parent's", () => {
    const stored = new Set<number>()
    const session = resumed(source(), stored, { seedLength: 5 })

    expect(recordedBinding(session)).toBeUndefined()
    // The latest binding is read once to learn that it sits below the boundary.
    expect(readSoFar(stored)).toEqual([4])
  })
})

/** The stored sequences read so far, lowest first. */
function readSoFar(stored: Set<number>): number[] {
  return [...stored].sort((a, b) => a - b)
}
