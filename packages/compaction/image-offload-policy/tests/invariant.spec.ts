import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { type Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import InvariantRegistry, { InvariantError } from '@deepseek-ai/dsh-invariants'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import * as ImageOffloadInvariant from '@deepseek-ai/dsh-image-offload-policy/invariant'

async function setup(): Promise<{ ctx: Context; session: Session }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(InvariantRegistry, { enabled: true })
  await ctx.plugin(ImageOffloadInvariant)
  return { ctx, session: ctx.sessions.create() }
}

function carrierData(imageCount: number): UserMessage {
  return {
    id: 'carrier',
    role: 'user',
    content: [{ type: 'text', text: 'hi' }, ...Array.from({ length: imageCount }, () => ({ type: 'image', attachment: {} }))],
    source: { kind: 'direct' },
  } as unknown as UserMessage
}

/** Append one image-carrying user message and return its assigned seq. */
async function appendCarrier(session: Session, imageCount: number): Promise<number> {
  session.append('user/message', carrierData(imageCount), { surfaceOp: 'append' })
  return session.events[session.events.length - 1]!.seq
}

describe('image-offload-policy invariants', () => {
  it('accepts an offload whose targets name real image blocks', async () => {
    const { session } = await setup()
    const carrierSeq = await appendCarrier(session, 2)
    expect(() => session.append('image/offload', { targets: [{ messageSeq: carrierSeq, imageIndex: 1 }] })).not.toThrow()
  })

  it('rejects a target naming no earlier event, an imageless carrier, or no image block', async () => {
    const { session } = await setup()
    const carrierSeq = await appendCarrier(session, 1)
    expect(() => session.append('image/offload', { targets: [{ messageSeq: carrierSeq + 40, imageIndex: 0 }] }))
      .toThrow(new InvariantError('@deepseek-ai/dsh-image-offload-policy', `image/offload targets seq ${carrierSeq + 40}, which no earlier event carries`))
    expect(() => session.append('image/offload', { targets: [{ messageSeq: carrierSeq, imageIndex: 1 }] }))
      .toThrow(new InvariantError('@deepseek-ai/dsh-image-offload-policy', `image/offload target (${carrierSeq}, 1) names no image block of its carrier event`))
    session.append('turn/start', { turn: 1 })
    const turnSeq = session.events[session.events.length - 1]!.seq
    expect(() => session.append('image/offload', { targets: [{ messageSeq: turnSeq, imageIndex: 0 }] }))
      .toThrow(new InvariantError('@deepseek-ai/dsh-image-offload-policy', `image/offload target (${turnSeq}, 0) names no image block of its carrier event`))
  })

  it('rejects duplicate targets within one event and re-settling an earlier offload', async () => {
    const { session } = await setup()
    const carrierSeq = await appendCarrier(session, 2)
    expect(() => session.append('image/offload', {
      targets: [{ messageSeq: carrierSeq, imageIndex: 0 }, { messageSeq: carrierSeq, imageIndex: 0 }],
    })).toThrow(new InvariantError('@deepseek-ai/dsh-image-offload-policy', `image/offload repeats target (${carrierSeq}, 0) in one event`))
    session.append('image/offload', { targets: [{ messageSeq: carrierSeq, imageIndex: 0 }] })
    expect(() => session.append('image/offload', { targets: [{ messageSeq: carrierSeq, imageIndex: 0 }] }))
      .toThrow(new InvariantError('@deepseek-ai/dsh-image-offload-policy', `image/offload re-settles target (${carrierSeq}, 0) an earlier offload already recorded`))
  })

  it('accepts a tool-result carrier and offload targets inside its image blocks', async () => {
    const { session } = await setup()
    session.append('user/message', carrierData(1), { surfaceOp: 'append' })
    const toolImages = Array.from({ length: 2 }, () => ({ type: 'image', attachment: {} }))
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: {
        id: 'tool-carrier',
        role: 'user',
        content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'see' }, ...toolImages] }],
        source: { kind: 'tool', callId: 'c1' },
      },
    } as never, { surfaceOp: 'append' })
    const carrierSeq = session.events[session.events.length - 1]!.seq
    expect(() => session.append('image/offload', { targets: [{ messageSeq: carrierSeq, imageIndex: 1 }] })).not.toThrow()
  })

  it('rejects an invalid offload already present when the companion registers late', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create()
    const carrierSeq = await appendCarrier(session, 1)
    session.append('image/offload', { targets: [{ messageSeq: carrierSeq + 40, imageIndex: 0 }] })
    await ctx.plugin(InvariantRegistry, { enabled: true })
    await expect(ctx.plugin(ImageOffloadInvariant).then(() => undefined)).rejects.toMatchObject({
      code: 'INVARIANT',
      packageName: '@deepseek-ai/dsh-image-offload-policy',
    })
  })

  it('ignores unrelated appends', async () => {
    const { session } = await setup()
    expect(() => session.append('turn/start', { turn: 1 })).not.toThrow()
  })

  it('validates a dispatched offload the log does not hold against the session’s settled targets', async () => {
    const { ctx, session } = await setup()
    const carrierSeq = await appendCarrier(session, 1)
    session.append('image/offload', { targets: [{ messageSeq: carrierSeq, imageIndex: 0 }] })
    expect(() => { ctx.emit('session/event', session, offload(session.seq, [{ messageSeq: carrierSeq, imageIndex: 0 }])) })
      .toThrow(/re-settles target/)
    // A session seen for the first time through a dispatch is replayed before that dispatch is validated.
    const fresh = ctx.sessions.create()
    expect(() => { ctx.emit('session/event', fresh, offload(0, [{ messageSeq: 3, imageIndex: 0 }])) })
      .toThrow(/which no earlier event carries/)
  })

  it('keeps the targets a stored offload settled across a restored window, adding no stored read per later event', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const source = ctx.sessions.create(SessionId('windowed-source'))
    await appendCarrier(source, 1)
    source.append('image/offload', { targets: [{ messageSeq: 0, imageIndex: 0 }] })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const events = [...source.events]
    const boundary = source.seq
    const state = source.boundaryStateAt(boundary)
    if (state === undefined) throw new Error(`no turn boundary at seq ${boundary}`)
    const reads: number[] = []
    const id = SessionId('windowed')
    const windowed = ctx.sessions.prepare(id, {
      seedSource: 'persistence',
      seed: [] as SessionEvent[],
      meta: { ...source.header, id },
      history: {
        firstSeq: boundary,
        eventAt: (seq) => {
          reads.push(seq)
          return events[seq]
        },
      },
      surface: { nodes: [...source.surface.nodes], replaceGeneration: source.surface.replaceGeneration },
      boundary: state,
    })
    const detach = ctx.sessions.enter(windowed)
    try {
      ctx.sessions.announce(windowed)
      await ctx.plugin(InvariantRegistry, { enabled: true })
      await ctx.plugin(ImageOffloadInvariant)
      // The late registration replays the whole log once; every later event reads nothing more.
      expect(reads).toEqual([0, 1, 2])
      windowed.append('turn/start', { turn: 2 })
      expect(() => windowed.append('image/offload', { targets: [{ messageSeq: 0, imageIndex: 0 }] }))
        .toThrow(/re-settles target \(0, 0\) an earlier offload already recorded/)
      expect(reads).toEqual([0, 1, 2])
    } finally {
      detach()
    }
  })
})

function offload(seq: number, targets: { messageSeq: number; imageIndex: number }[]): SessionEvent {
  return { type: 'image/offload', seq, time: seq, data: { targets } }
}
