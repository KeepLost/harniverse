import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import * as AgentLoopInvariant from '@deepseek-ai/dsh-agent-loop/invariant'
import { createUserMessage, markAgentLoopRequest, type GenerateOptions  } from '@deepseek-ai/dsh-llm'
import type { LlmReasoningDropEventData } from '@deepseek-ai/dsh-session'
import { modelRequestMessages } from '../src/reasoning-drop.ts'

async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(InvariantRegistry)
  await ctx.plugin(AgentLoopInvariant)
  return ctx
}

function dispatch(ctx: Context, options: unknown): void {
  void ctx.waterfall('llm/stream', options as never, () => (async function* () {})() as never)
}

function loopRequest<T extends object>(options: T): Readonly<T> {
  markAgentLoopRequest(options as GenerateOptions)
  return Object.freeze(options)
}

async function requestSetup() {
  const ctx = await setup()
  const session = ctx.sessions.create(SessionId('req-check'))
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const boundary = session.deriveMessages()
  session.append('step/start', { turn: 1, step: 1 })
  session.append('request/header', { header: { config: { provider: 'mock', model: 'm' } }, reason: 'initial' })
  return { ctx, session, boundary }
}

describe('request-reconstruction invariant', () => {
  it('accepts a frozen request equal to the boundary derivation and folded header', async () => {
    const { ctx, session, boundary } = await requestSetup()
    const options = loopRequest({ model: 'm', messages: Object.freeze(boundary), sessionId: session.id })
    expect(() => { dispatch(ctx, options) }).not.toThrow()
  })

  it('includes context appended inside the open step before dispatch', async () => {
    const { ctx, session } = await requestSetup()
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '[step context]' }], source: { kind: 'plugin', plugin: 'x' },
    }), { surfaceOp: 'append' })
    const options = loopRequest({
      model: 'm',
      messages: Object.freeze(session.deriveMessages()),
      sessionId: session.id,
    })
    expect(() => { dispatch(ctx, options) }).not.toThrow()
  })

  it('requires the messages to equal the boundary derivation exactly (no unlogged prefix)', async () => {
    const { ctx, session, boundary } = await requestSetup()
    const extra = { role: 'user' as const, content: [{ type: 'text' as const, text: '<system-reminder>catalog</system-reminder>' }] }
    expect(() => { dispatch(ctx, loopRequest({ model: 'm', messages: Object.freeze([...boundary]), sessionId: session.id })) })
      .not.toThrow()
    expect(() => { dispatch(ctx, loopRequest({ model: 'm', messages: Object.freeze([extra, ...boundary]), sessionId: session.id })) })
      .toThrow(/diverges from the dispatch-time durable derivation/)
    expect(() => { dispatch(ctx, loopRequest({ model: 'm', messages: Object.freeze([...boundary, extra]), sessionId: session.id })) })
      .toThrow(/diverges from the dispatch-time durable derivation/)
  })

  /** A provider drop logged inside the open step of `requestSetup()`. */
  function providerDrop(): LlmReasoningDropEventData {
    return { origin: 'provider', count: 2, reasons: ['model_mismatch'], api: 'mock', turn: 1, step: 1, provider: 'mock', model: 'm' }
  }

  /** A note shaped like the derived one, supplied by hand. */
  function handMadeNote() {
    return createUserMessage({
      content: [{ type: 'text', text: '<system-reminder>The model provider has removed 2 earlier reasoning chains</system-reminder>' }],
      source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-agent-loop', form: 'system-injection' },
    })
  }

  it('requires exactly the provider-drop note the log derives, as the last message', async () => {
    const { ctx, session } = await requestSetup()
    // Nothing is owed: the derived request carries no note, and an invented one diverges.
    expect(() => {
      dispatch(ctx, loopRequest({ model: 'm', messages: Object.freeze(modelRequestMessages(session, session.deriveMessages())), sessionId: session.id }))
    }).not.toThrow()
    expect(() => {
      dispatch(ctx, loopRequest({ model: 'm', messages: Object.freeze([...session.deriveMessages(), handMadeNote()]), sessionId: session.id }))
    }).toThrow(/diverges from the dispatch-time durable derivation/)

    session.append('llm/reasoning-drop', { ...providerDrop(), origin: 'route' })
    expect(() => {
      dispatch(ctx, loopRequest({ model: 'm', messages: Object.freeze(session.deriveMessages()), sessionId: session.id }))
    }).not.toThrow()

    const drop = session.append('llm/reasoning-drop', providerDrop())
    const derived = modelRequestMessages(session, session.deriveMessages())
    expect(derived.at(-1)?.id).toBe(`reasoning-drop-note-${drop.seq}`)
    expect(() => {
      dispatch(ctx, loopRequest({ model: 'm', messages: Object.freeze(derived), sessionId: session.id }))
    }).not.toThrow()
    expect(() => {
      dispatch(ctx, loopRequest({ model: 'm', messages: Object.freeze(session.deriveMessages()), sessionId: session.id }))
    }).toThrow(/diverges from the dispatch-time durable derivation/)
    // A dispatch recorded after the drop retires the note.
    const headerSeq = session.events.findLast(event => event.type === 'request/header')?.seq
    if (headerSeq === undefined) throw new Error('request/header was not logged')
    session.append('llm/wire-attempt', {
      exchangeId: 'retire',
      attempt: 1,
      api: 'mock',
      provider: 'mock',
      model: 'm',
      url: 'mock://model',
      method: 'POST',
      request: { bytes: 0, fingerprint: 'test' },
      outcome: 'success',
      durationMs: 0,
      turn: 1,
      step: 1,
      historyCutSeq: drop.seq,
      requestHeaderSeq: headerSeq,
    })
    expect(() => {
      dispatch(ctx, loopRequest({ model: 'm', messages: Object.freeze(derived), sessionId: session.id }))
    }).toThrow(/diverges from the dispatch-time durable derivation/)
  })

  it('rejects message and header divergence', async () => {
    const { ctx, session, boundary } = await requestSetup()
    const divergent = [...boundary, { role: 'user', content: [{ type: 'text', text: 'phantom' }] }]
    expect(() => { dispatch(ctx, loopRequest({ model: 'm', messages: Object.freeze(divergent), sessionId: session.id })) })
      .toThrow(/diverges from the dispatch-time durable derivation/)
    expect(() => { dispatch(ctx, loopRequest({ model: 'other', messages: Object.freeze(boundary), sessionId: session.id })) })
      .toThrow(/diverges from the folded request header/)
  })

  it('rejects loop requests with no boundary or header', async () => {
    const ctx = await setup()
    const session = ctx.sessions.create(SessionId('req-bare'))
    session.append('turn/start', { turn: 1 })
    const bare = loopRequest({ model: 'm', messages: Object.freeze([]), sessionId: session.id })
    expect(() => { dispatch(ctx, bare) }).toThrow(/no step\/start/)
    session.append('step/start', { turn: 1, step: 1 })
    expect(() => { dispatch(ctx, bare) }).toThrow(/no request\/header event/)
  })

  it('rejects an unfrozen messages array but skips requests outside the loop contract', async () => {
    const { ctx, session, boundary } = await requestSetup()
    expect(() => { dispatch(ctx, loopRequest({ model: 'm', messages: [...boundary], sessionId: session.id })) })
      .toThrow(/frozen messages array/)
    expect(() => { dispatch(ctx, { model: 'summarizer', messages: [], sessionId: session.id }) }).not.toThrow()
    expect(() => { dispatch(ctx, Object.freeze({ model: 'm', messages: Object.freeze([]) })) }).not.toThrow()
    expect(() => { dispatch(ctx, Object.freeze({ model: 'm', messages: Object.freeze([]), sessionId: SessionId('ghost') })) })
      .not.toThrow()

    const directSession = ctx.sessions.create(SessionId('direct-one-shot'))
    expect(() => {
      dispatch(ctx, Object.freeze({ model: 'one-shot', messages: Object.freeze([]), sessionId: directSession.id }))
    }).not.toThrow()
  })

  it('rejects malformed requests carrying the loop marker', async () => {
    const { ctx, session } = await requestSetup()
    const messages: GenerateOptions['messages'] = []
    Object.freeze(messages)
    expect(() => {
      dispatch(ctx, markAgentLoopRequest({ provider: 'p', model: 'm', messages, sessionId: session.id }))
    }).toThrow(/request must be frozen/)
    expect(() => {
      dispatch(ctx, loopRequest({ model: 'm', messages: Object.freeze([]) }))
    }).toThrow(/carry a session id/)
    expect(() => {
      dispatch(ctx, loopRequest({
        model: 'm',
        messages: Object.freeze([]),
        sessionId: SessionId('missing-loop-session'),
      }))
    }).toThrow(/live session id/)
  })

  it('prepends ahead of a short-circuiting stream listener', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    ctx.on('llm/stream', () => (async function* () {})() as never)
    await ctx.plugin(InvariantRegistry)
    await ctx.plugin(AgentLoopInvariant)
    const session = ctx.sessions.create(SessionId('prepend-check'))
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('request/header', { header: { config: { provider: 'mock', model: 'm' } }, reason: 'initial' })
    const divergent = loopRequest({
      model: 'm',
      messages: Object.freeze([{ role: 'user', content: [{ type: 'text', text: 'phantom' }] }]),
      sessionId: session.id,
    })
    expect(() => { dispatch(ctx, divergent) }).toThrow(/diverges from the dispatch-time durable derivation/)
  })

  it('rebuilds a loop request over a windowed session without reading its stored prefix', async () => {
    const ctx = await setup()
    const id = SessionId('req-window')
    const session = ctx.sessions.prepare(id, {
      seed: [],
      meta: { id, version: SESSION_FORMAT_VERSION, createdAt: 1 },
      seedSource: 'persistence',
      history: { firstSeq: 2, eventAt: () => { throw new Error('stored read') } },
      surface: { nodes: [], replaceGeneration: 0 },
      boundary: {
        baseSeq: 2,
        summary: { countByType: { 'turn/start': 1, 'turn/end': 1 }, lastSeqByType: { 'turn/start': 0, 'turn/end': 1 } },
      },
    })
    const detach = ctx.sessions.enter(session)
    try {
      session.append('turn/start', { turn: 2 })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'after resume' }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      session.append('step/start', { turn: 2, step: 1 })
      session.append('request/header', { header: { config: { provider: 'mock', model: 'm' } }, reason: 'resume' })

      const messages = Object.freeze(modelRequestMessages(session, session.deriveMessages()))
      expect(() => { dispatch(ctx, loopRequest({ model: 'm', messages, sessionId: id })) }).not.toThrow()
      expect(() => { dispatch(ctx, loopRequest({ model: 'm', messages: Object.freeze([]), sessionId: id })) })
        .toThrow(/diverges from the dispatch-time durable derivation/)
      expect(session.historicalReadCount).toBe(0)
    } finally {
      detach()
    }
  })
})
