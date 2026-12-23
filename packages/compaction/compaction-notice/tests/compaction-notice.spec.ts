import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId, createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import * as CompactionNotice from '@deepseek-ai/dsh-compaction-notice'

const SOURCE = '@deepseek-ai/dsh-compaction-notice'
const NOTICE_HEAD = 'System notice, not a user message, injected automatically by the system: this conversation was just compacted. '

/** Mount the notice consumer over the real session store and token meter. */
async function harness(): Promise<{ ctx: Context; session: Session }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(CompactionNotice)
  return { ctx, session: ctx.sessions.create(SessionId('notice')) }
}

/** Let the append a compaction queued run before the caller asserts. */
async function settle(): Promise<void> {
  await new Promise<void>((resolve) => { queueMicrotask(resolve) })
}

/** Append a durable user message. */
function appendUser(session: Session, text: string): void {
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

/**
 * Replace every surface node but the last `keep` with one checkpoint and
 * close a compaction bracket.
 * @returns the occupancy the compaction left, read before any queued notice lands.
 */
function compact(ctx: Context, session: Session, options: { error?: string; keep?: number } = {}): number {
  const nodes = session.surface.nodes
  const shadowed = nodes.slice(0, nodes.length - (options.keep ?? 0))
  if (shadowed.length > 0) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'tiny checkpoint' }],
      source: { kind: 'plugin', plugin: 'test-compaction' },
    }), {
      surfaceOp: { op: 'replace', start: shadowed[0]!, end: shadowed[shadowed.length - 1]! },
      sourceEventSeqs: shadowed,
    })
  }
  const compactionId = CompactionId(`c-${options.error ?? 'ok'}`)
  session.append('compaction/start', { compactionId, turn: null })
  session.append('compaction/end', options.error === undefined
    ? { compactionId, turn: null }
    : { compactionId, turn: null, error: options.error })
  return ctx.tokenMeter.measure(session).totalTokens
}

/** The notices this plugin recorded on the surface. */
function notices(session: Session): Array<{ text: string; source: Record<string, unknown> }> {
  return session.events.flatMap((event) => {
    if (event.type !== 'user/message') return []
    const { source, content } = event.data
    if (source.kind !== 'plugin' || source.plugin !== SOURCE) return []
    const block = content[0]
    return [{ text: block?.type === 'text' ? block.text : '', source }]
  })
}

/** Open a step whose assistant message called one tool that has not answered. */
function openStepWithToolCall(session: Session): void {
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'tool-call', id: CallId('c1'), name: 'context_compact', arguments: '{}' }],
      source: { provider: 'mock', model: 'mock' },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn: 1, step: 1, callId: CallId('c1'), name: 'context_compact', arguments: '{}' })
}

/** Let the open step's tool call answer, without ending the step. */
function answerToolCall(session: Session): void {
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({ callId: CallId('c1'), content: [{ type: 'text', text: 'ok' }], isError: false }),
  }, { surfaceOp: 'append' })
}

/** The event types of the last `count` surface nodes. */
function tail(session: Session, count: number): (string | undefined)[] {
  return session.surface.nodes.slice(-count).map(seq => session.eventAt(seq)?.type)
}

describe('compaction-notice', () => {
  it('records a notice right after a committed compaction that states the context, the window, and the share used', async () => {
    const { ctx, session } = await harness()
    session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: 128_000 })
    appendUser(session, 'earlier turn '.repeat(400))

    const left = compact(ctx, session)
    // Nothing is on the surface before the publication of the close returns.
    expect(notices(session)).toHaveLength(0)
    await settle()

    const [notice] = notices(session)
    expect(notice?.source).toEqual({
      kind: 'plugin', plugin: SOURCE, form: 'system-injection', usedTokens: left, contextWindow: 128_000,
    })
    expect(notice?.text).toBe(
      NOTICE_HEAD
      + `Context after compaction: ~${left} tokens, excluding what the system injects after this message. `
      + `Context window limit: 128,000 tokens, ${((left / 128_000) * 100).toFixed(1)}% used.`,
    )
    // The notice is the surface tail, and its count covers neither its own text nor anything added later.
    expect(tail(session, 1)).toEqual(['user/message'])
    expect(left).toBeLessThan(ctx.tokenMeter.measure(session).totalTokens)
  })

  it('groups a four-digit context size by thousands', async () => {
    const { ctx, session } = await harness()
    session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: 1_000_000 })
    appendUser(session, 'a'.repeat(24_000))
    appendUser(session, 'b'.repeat(24_000))
    const left = compact(ctx, session, { keep: 1 })
    await settle()

    expect(left).toBeGreaterThan(1_000)
    expect(notices(session)[0]?.text).toContain(`Context after compaction: ~${left.toLocaleString('en-US')} tokens,`)
  })

  it('says the window limit is unknown when the route advertised none', async () => {
    const { ctx, session } = await harness()
    appendUser(session, 'earlier turn '.repeat(8))
    const left = compact(ctx, session)
    await settle()

    const [notice] = notices(session)
    expect(notice?.text).toBe(
      NOTICE_HEAD
      + `Context after compaction: ~${left} tokens, excluding what the system injects after this message. `
      + 'Context window limit: not known.',
    )
    expect(notice?.source).toEqual({ kind: 'plugin', plugin: SOURCE, form: 'system-injection', usedTokens: left })
  })

  it('stays silent when the compaction failed', async () => {
    const { ctx, session } = await harness()
    appendUser(session, 'earlier turn '.repeat(8))
    compact(ctx, session, { error: 'summary failed' })
    await settle()
    expect(notices(session)).toHaveLength(0)

    compact(ctx, session)
    await settle()
    expect(notices(session)).toHaveLength(1)
  })

  it('records at once inside an open step that owes no tool result', async () => {
    const { ctx, session } = await harness()
    appendUser(session, 'earlier turn '.repeat(8))
    // A request-boundary compaction runs inside the step it is about to serve.
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    appendUser(session, 'new prompt')

    const left = compact(ctx, session)
    await settle()
    expect(notices(session)[0]?.source.usedTokens).toBe(left)
    expect(session.events.slice(-2).map(event => event.type)).toEqual(['compaction/end', 'user/message'])
  })

  it('waits for a step that owes a tool result and records the notice once that step has ended', async () => {
    const { ctx, session } = await harness()
    appendUser(session, 'earlier turn '.repeat(8))
    openStepWithToolCall(session)

    const left = compact(ctx, session, { keep: 1 })
    await settle()
    // Nothing may stand between the tool call and its result.
    expect(notices(session)).toHaveLength(0)

    answerToolCall(session)
    await settle()
    expect(notices(session)).toHaveLength(0)

    session.append('step/end', { turn: 1, step: 1 })
    await settle()
    expect(notices(session)[0]?.source.usedTokens).toBe(left)
    expect(tail(session, 3)).toEqual(['assistant/message', 'tool/result', 'user/message'])
  })

  it('records at once once the open step\'s tool calls have all answered, and again after that step closed', async () => {
    const { ctx, session } = await harness()
    appendUser(session, 'earlier turn '.repeat(8))
    openStepWithToolCall(session)
    answerToolCall(session)

    const answered = compact(ctx, session, { keep: 2 })
    await settle()
    expect(notices(session).map(notice => notice.source.usedTokens)).toEqual([answered])
    expect(tail(session, 3)).toEqual(['assistant/message', 'tool/result', 'user/message'])

    // A step that ends with no notice owed ends quietly.
    session.append('step/end', { turn: 1, step: 1 })
    const closed = compact(ctx, session)
    await settle()
    expect(notices(session).map(notice => notice.source.usedTokens)).toEqual([answered, closed])
  })

  it('keeps only the latest notice when a step that owes a tool result sees two compactions', async () => {
    const { ctx, session } = await harness()
    appendUser(session, 'earlier turn '.repeat(8))
    openStepWithToolCall(session)
    compact(ctx, session, { keep: 1 })
    const latest = compact(ctx, session, { keep: 1 })
    answerToolCall(session)
    session.append('step/end', { turn: 1, step: 1 })
    await settle()
    expect(notices(session).map(notice => notice.source.usedTokens)).toEqual([latest])
  })

  it('contains a refused append and keeps listening', async () => {
    const { ctx, session } = await harness()
    appendUser(session, 'earlier turn '.repeat(8))
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    compact(ctx, session)
    // The refused append is the one the compaction queued, not the compaction's own.
    const append = vi.spyOn(session, 'append').mockImplementationOnce(() => {
      throw new Error('session closed')
    })
    await settle()
    expect(notices(session)).toHaveLength(0)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain('could not record the notice')
    warn.mockRestore()
    append.mockRestore()

    compact(ctx, session)
    await settle()
    expect(notices(session)).toHaveLength(1)
  })
})
