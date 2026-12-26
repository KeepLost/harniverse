/** Epoch telemetry of a continuable Activation whose child resumed through a window. */

import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionTurnBoundary } from '@deepseek-ai/dsh-session'
import { createActivationObserver } from '../src/lifecycle.ts'
import type { ActivationObserver, LifecycleEmitter } from '../src/lifecycle.ts'
import { SubagentRunId } from '../src/types.ts'
import type { SubagentRunEndInfo, SubagentRunInfo } from '../src/types.ts'

const childId = SessionId('windowed-child')

type Edge = [name: string, info: SubagentRunInfo | SubagentRunEndInfo]

/** A source session whose completed first turn precedes the window a resume opens. */
function completedSource(): Session {
  const source = Session.create(SessionId('windowed-source'))
  source.append('turn/start', { turn: 1 })
  source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return source
}

/** The source restored as the window a resume opens after its completed turn; any stored read fails the test. */
function windowedChild(source: Session): Session {
  const boundary = source.turnBoundaryState() as SessionTurnBoundary
  return Session.fromRestore(childId, [], { ...structuredClone(source.header), id: childId }, {
    firstSeq: boundary.baseSeq,
    eventAt: () => { throw new Error('the stored prefix was read') },
  }, boundary.surface, undefined, boundary)
}

/** Run one epoch over `session` and return the lifecycle edges it published, their per-epoch run id masked. */
function observeEpoch(session: Session): Edge[] {
  const edges: Edge[] = []
  const emit: LifecycleEmitter = (name, info) => {
    if (typeof info !== 'string') edges.push([name, info])
  }
  const observer: ActivationObserver = createActivationObserver(emit, 'test', childId, { id: SessionId('parent') } as Agent)
  const child = { session } as Agent
  observer.start(child)
  session.append('turn/start', { turn: 2 })
  session.append('step/start', { turn: 2, step: 1 })
  session.append('assistant/message', {
    turn: 2,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'text', text: 'epoch answer' }],
      source: { provider: 'mock', model: 'mock' },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 2, step: 1 })
  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  observer.capture(child)
  observer.settle(undefined)
  return edges.map(([name, info]) => [name, { ...info, runId: SubagentRunId('epoch') }])
}

describe('Activation observer', () => {
  it('reports the epoch of a windowed child from its resident suffix alone', () => {
    expect(observeEpoch(windowedChild(completedSource()))).toEqual([
      ['subagent/start', { runId: SubagentRunId('epoch'), provider: 'test', id: childId, local: true }],
      ['subagent/end', {
        runId: SubagentRunId('epoch'),
        provider: 'test',
        id: childId,
        local: true,
        stopReason: 'completed',
        lastAssistantMessage: [{ type: 'text', text: 'epoch answer' }],
      }],
    ])
  })

  it('reports the same epoch for a child whose whole log stayed resident', () => {
    const resident = completedSource()
    const windowed = observeEpoch(windowedChild(resident))
    expect(observeEpoch(resident)).toEqual(windowed)
  })
})
