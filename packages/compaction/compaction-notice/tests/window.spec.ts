/**
 * The notice consumer on a windowed session: whether the open step owes a tool
 * result is decided from the newest `step/start` and the events after it, so a
 * step inside the window is judged without reading the stored prefix.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId, createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { TokenMeasurement } from '@deepseek-ai/dsh-token-meter'
import * as CompactionNotice from '@deepseek-ai/dsh-compaction-notice'

const SOURCE = '@deepseek-ai/dsh-compaction-notice'
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

/** Register the notice consumer on a bare context over a meter that reads no log. */
function mount(): Context {
  const ctx = new Context()
  contexts.push(ctx)
  const measure = (session: Session): TokenMeasurement => {
    const nodes = session.surface.nodes.map(seq => ({ seq, tokens: 1 }))
    return {
      logRevision: session.seq,
      baseline: { kind: 'estimated', tokens: 0 },
      surfaceDeltaTokens: nodes.length,
      totalTokens: nodes.length,
      surfaceTokens: nodes.length,
      nodes,
    }
  }
  ctx.provide('tokenMeter', { measure })
  CompactionNotice.apply(ctx)
  return ctx
}

/** One closed turn; `owed` leaves its step open with a tool call that never answered. */
function sourceLog(owed: boolean): Session {
  const source = Session.create(SessionId('windowed-source'))
  source.append('turn/start', { turn: 1 })
  if (owed) {
    source.append('step/start', { turn: 1, step: 1 })
    source.append('tool/call', { turn: 1, step: 1, callId: CallId('c1'), name: 'context_compact', arguments: '{}' })
  } else {
    source.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'earlier turn' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  source.append('turn/end', { turn: 1, reason: { kind: owed ? 'interrupted' : 'completed' } })
  return source
}

/** The empty window at the last completed turn of `source`, over a resolver recording every stored read. */
function windowed(source: Session, id: SessionId, reads: number[]): Session {
  const events = [...source.events]
  const boundary = events.findLast(event => event.type === 'turn/end')!.seq + 1
  const state = source.boundaryStateAt(boundary)
  if (state === undefined) throw new Error(`no turn boundary at seq ${boundary}`)
  return Session.fromRestore(id, [] as SessionEvent[], structuredClone({ ...source.header, id }), {
    firstSeq: boundary,
    eventAt: (seq) => {
      reads.push(seq)
      return events[seq]
    },
  }, { nodes: [...source.surface.nodes], replaceGeneration: source.surface.replaceGeneration }, undefined, state)
}

/** Deliver one appended event to the listener the way the store publishes it. */
function publish(ctx: Context, session: Session, event: SessionEvent): void {
  ctx.emit('session/event', session, event)
}

/** Let the append a compaction queued run before the caller asserts. */
async function settle(): Promise<void> {
  await new Promise<void>((resolve) => { queueMicrotask(resolve) })
}

/** Open a step whose assistant message called one tool that has not answered. */
function openStepWithToolCall(session: Session, turn: number): void {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    turn,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'tool-call', id: CallId('c1'), name: 'context_compact', arguments: '{}' }],
      source: { provider: 'mock', model: 'mock' },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn, step: 1, callId: CallId('c1'), name: 'context_compact', arguments: '{}' })
}

/** Close a committed compaction bracket owned by `turn` and publish its end. */
function commitCompaction(ctx: Context, session: Session, turn: number): void {
  const compactionId = CompactionId('windowed-compaction')
  session.append('compaction/start', { compactionId, turn })
  publish(ctx, session, session.append('compaction/end', { compactionId, turn }))
}

/** The notices this plugin recorded on the surface after the window. */
function notices(session: Session): number[] {
  return session.eventsFrom(session.firstResidentSeq).flatMap((event) => {
    if (event.type !== 'user/message' || event.data.source.kind !== 'plugin' || event.data.source.plugin !== SOURCE) return []
    return [event.seq]
  })
}

describe('compaction-notice on a windowed session', () => {
  it('records at once inside a windowed open step that owes no tool result, without reading the stored prefix', async () => {
    const ctx = mount()
    const reads: number[] = []
    const session = windowed(sourceLog(false), SessionId('windowed-notice'), reads)
    expect(session.firstResidentSeq).toBeGreaterThan(0)
    session.append('turn/start', { turn: 2 })
    session.append('step/start', { turn: 2, step: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'new prompt' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    commitCompaction(ctx, session, 2)
    await settle()

    expect(notices(session)).toHaveLength(1)
    expect(reads).toEqual([])
  })

  it('waits for a windowed open step that owes a tool result and records once that step has ended, without reading the stored prefix', async () => {
    const ctx = mount()
    const reads: number[] = []
    const session = windowed(sourceLog(false), SessionId('windowed-owed-notice'), reads)
    openStepWithToolCall(session, 2)
    commitCompaction(ctx, session, 2)
    await settle()
    expect(notices(session)).toHaveLength(0)

    session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: CallId('c1'), content: [{ type: 'text', text: 'ok' }], isError: false }),
    }, { surfaceOp: 'append' })
    publish(ctx, session, session.append('step/end', { turn: 2, step: 1 }))
    await settle()

    expect(notices(session)).toHaveLength(1)
    expect(reads).toEqual([])
  })

  it('still defers behind a step left owing before the window, reading only that step start and the stretch after it', async () => {
    const ctx = mount()
    const reads: number[] = []
    const session = windowed(sourceLog(true), SessionId('stored-owed-notice'), reads)
    session.append('turn/start', { turn: 2 })
    commitCompaction(ctx, session, 2)
    await settle()

    expect(notices(session)).toHaveLength(0)
    expect(reads).toEqual([1, 2, 3])
  })
})
