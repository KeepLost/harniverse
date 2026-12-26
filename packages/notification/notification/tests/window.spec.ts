import { Context } from '@deepseek-ai/cordis'
import { CallId, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionStore,
  type Session,
  type SessionEvent,
  type SessionHistorySource,
  type SessionTurnBoundary,
} from '@deepseek-ai/dsh-session'
import { ApprovalRequestId } from '@deepseek-ai/dsh-user-approval'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import { describe, expect, it } from 'vitest'
import NotificationBackend, {
  NotificationCoordinator,
  type NotificationEnvelope,
} from '../src/index.ts'

class CaptureBackend extends NotificationBackend {
  readonly events: NotificationEnvelope[] = []

  protected enqueue(event: NotificationEnvelope): void {
    this.events.push(event)
  }

  shutdown(): Promise<void> {
    return Promise.resolve()
  }
}

async function setup(): Promise<{ ctx: Context; backend: CaptureBackend }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(CaptureBackend)
  // The capture mounts before any windowed session exists, so nothing is seeded for it below.
  await ctx.plugin({
    name: 'window-notification-capture',
    inject: ['sessions', 'notification'],
    apply(inner: Context) {
      new NotificationCoordinator(inner, inner.notification)
    },
  })
  return { ctx, backend: ctx.notification as CaptureBackend }
}

function session(ctx: Context, id: string): Session {
  return ctx.sessions.create(SessionId(id))
}

/** A completed turn, closed so that its end is the boundary a window opens at. */
function completedTurn(session: Session, turn: number, body: () => void): SessionTurnBoundary {
  session.append('turn/start', { turn })
  body()
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return session.turnBoundaryState() as SessionTurnBoundary
}

function call(session: Session, callId: CallId, name: string): void {
  session.append('tool/call', { turn: 1, step: 1, callId, name, arguments: '{}' })
}

function result(session: Session, callId: CallId): void {
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({ callId, content: [{ type: 'text', text: 'ok' }], isError: false }),
  }, { surfaceOp: 'append' })
}

const options = (id: string, boundary: SessionTurnBoundary, history: SessionHistorySource) => {
  const sessionId = SessionId(id)
  return {
    seed: [],
    meta: { id: sessionId, version: SESSION_FORMAT_VERSION, createdAt: 1 },
    seedSource: 'persistence' as const,
    history,
    surface: boundary.surface,
    boundary,
  }
}

/** A live unpublished window: created after capture mounted and never announced, so nothing is seeded for it. */
function unpublishedWindow(ctx: Context, id: string, boundary: SessionTurnBoundary, history: SessionHistorySource): Session {
  const window = ctx.sessions.prepare(SessionId(id), options(id, boundary, history))
  ctx.sessions.enter(window)
  return window
}

describe('NotificationCoordinator on a windowed session', () => {
  it('projects the live events of a windowed session without reading its stored prefix', async () => {
    const { ctx, backend } = await setup()
    const callId = CallId('call-window')
    const approvalId = ApprovalRequestId('approval-window')
    const source = session(ctx, 'window-live-source')
    const boundary = completedTurn(source, 1, () => { call(source, callId, 'write') })
    backend.events.length = 0
    const reads = { count: 0 }
    const window = unpublishedWindow(ctx, 'window-live', boundary, {
      firstSeq: boundary.baseSeq,
      eventAt: () => {
        reads.count += 1
        throw new Error('stored read')
      },
    })

    window.append('turn/start', { turn: 2 })
    window.append('approval/asked', { id: approvalId, toolName: 'write', callId, reason: 'needs host access' })
    window.append('approval/decided', { id: approvalId, outcome: 'allowed-once' })
    call(window, callId, 'write')
    result(window, callId)
    // A second result for the same call: the correlation table no longer holds it.
    result(window, callId)
    window.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // The window holds the seed marker, then the seven live events.
    const first = boundary.baseSeq + 2
    expect(backend.events.map(event => [event.type, event.eventId])).toEqual([
      ['approval.requested', `window-live:${first}`],
      ['approval.decided', `window-live:${first + 1}`],
      ['tool.called', `window-live:${first + 2}`],
      ['tool.settled', `window-live:${first + 3}`],
      ['tool.settled', `window-live:${first + 4}`],
      ['session.turn-settled', `window-live:${first + 5}`],
    ])
    expect(backend.events.map(event => event.data)).toMatchObject([
      { approvalId, toolName: 'write', callId, turn: 2, seq: first },
      { approvalId, outcome: 'allowed-once', turn: 2, seq: first + 1 },
      { callId, toolName: 'write', turn: 1, step: 1, seq: first + 2 },
      { callId, toolName: 'write', turn: 1, step: 1, seq: first + 3, ok: true },
      { callId, toolName: 'write', turn: 1, step: 1, seq: first + 4, ok: true },
      { turn: 2, seq: first + 5, reason: { kind: 'completed' } },
    ])
    expect(reads.count).toBe(0)
    expect(window.historicalReadCount).toBe(0)
  })

  it('correlates a result whose call precedes the window by folding the stored prefix once', async () => {
    const { ctx, backend } = await setup()
    const callId = CallId('call-early')
    const source = session(ctx, 'window-early-source')
    const boundary = completedTurn(source, 1, () => { call(source, callId, 'read') })
    backend.events.length = 0
    const reads = { count: 0 }
    const window = unpublishedWindow(ctx, 'window-early', boundary, {
      firstSeq: boundary.baseSeq,
      eventAt: (seq) => {
        reads.count += 1
        return source.eventAt(seq)
      },
    })

    result(window, callId)

    expect(backend.events).toMatchObject([{ type: 'tool.settled', data: { callId, toolName: 'read', ok: true } }])
    expect(reads.count).toBe(boundary.baseSeq)
  })

  it('streams the seeded compactions when a windowed session is created after capture mounted', async () => {
    const { ctx, backend } = await setup()
    const compactionId = CompactionId('window-compaction')
    const source = session(ctx, 'window-seeded-source')
    const boundary = completedTurn(source, 1, () => {
      source.append('compaction/start', { compactionId, turn: null })
      source.append('compaction/end', { compactionId, turn: null })
    })
    backend.events.length = 0
    const ranges: [number, number][] = []

    ctx.sessions.create(SessionId('window-seeded'), options('window-seeded', boundary, {
      firstSeq: boundary.baseSeq,
      eventAt: () => { throw new Error('a stream resolves no stored event one by one') },
      readRange: (from: number, to: number, visit: (event: SessionEvent) => void) => {
        ranges.push([from, to])
        for (let seq = from; seq < to; seq += 1) visit(source.eventAt(seq) as SessionEvent)
      },
    }))

    expect(backend.events).toMatchObject([{
      eventId: 'window-seeded:2',
      type: 'compaction.settled',
      data: { compactionId, turn: null, seq: 2, ok: true },
    }])
    expect(ranges).toEqual([[0, boundary.baseSeq]])
  })
})
