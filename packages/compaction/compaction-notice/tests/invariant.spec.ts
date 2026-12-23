import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId, createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import Invariants from '@deepseek-ai/dsh-invariants'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import * as CompactionNoticeInvariant from '@deepseek-ai/dsh-compaction-notice/invariant'

const SOURCE = '@deepseek-ai/dsh-compaction-notice'

/** The source of one owned notice; the token count is whole unless a case says otherwise. */
function noticeSource(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { kind: 'plugin', plugin: SOURCE, form: 'system-injection', usedTokens: 200, contextWindow: 128_000, ...overrides }
}

function noticeEvent(source: Record<string, unknown>, seq: number) {
  return {
    type: 'user/message' as const,
    seq,
    time: 0,
    data: createUserMessage({ content: [{ type: 'text', text: 'notice' }], source: source as never }),
    surfaceOp: 'append' as const,
  }
}

/** Append one committed compaction bracket. */
function commitCompaction(session: Session): void {
  const compactionId = CompactionId('committed')
  session.append('compaction/start', { compactionId, turn: null })
  session.append('compaction/end', { compactionId, turn: null })
}

async function mounted(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(Invariants)
  await ctx.plugin(CompactionNoticeInvariant)
  return ctx
}

describe('compaction-notice invariant', () => {
  it('accepts a notice that follows a committed compaction and records its numbers', async () => {
    const ctx = await mounted()
    const session = ctx.sessions.create(SessionId('valid'))
    commitCompaction(session)
    expect(() => {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'notice' }],
        source: noticeSource() as never,
      }), { surfaceOp: 'append' })
    }).not.toThrow()
  })

  it('accepts a notice whose route advertised no window', async () => {
    const ctx = await mounted()
    const session = ctx.sessions.create(SessionId('no-window'))
    commitCompaction(session)
    const source = noticeSource()
    delete source.contextWindow
    expect(() => {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'notice' }],
        source: source as never,
      }), { surfaceOp: 'append' })
    }).not.toThrow()
  })

  it.each([
    ['no token count', (source: Record<string, unknown>) => { delete source.usedTokens }],
    ['a negative token count', { usedTokens: -1 }],
    ['a fractional token count', { usedTokens: 12.5 }],
    ['a non-numeric token count', { usedTokens: '200' }],
    ['a zero window', { contextWindow: 0 }],
    ['a fractional window', { contextWindow: 128_000.5 }],
    ['a non-numeric window', { contextWindow: '128000' }],
  ] as const)('rejects a notice that records %s', async (_case, damage) => {
    const ctx = await mounted()
    const session = ctx.sessions.create(SessionId(`numbers-${_case}`))
    commitCompaction(session)
    const source = noticeSource()
    if (typeof damage === 'function') damage(source)
    else Object.assign(source, damage)
    expect(() => {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'notice' }],
        source: source as never,
      }), { surfaceOp: 'append' })
    }).toThrow(/whole non-negative context size/)
  })

  it('rejects a notice that no committed compaction precedes', async () => {
    const ctx = await mounted()
    const session = ctx.sessions.create(SessionId('orphan'))
    expect(() => {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'notice' }],
        source: noticeSource() as never,
      }), { surfaceOp: 'append' })
    }).toThrow(/must follow a committed compaction/)
  })

  it('treats a failed compaction as no compaction at all', async () => {
    const ctx = await mounted()
    const session = ctx.sessions.create(SessionId('failed'))
    const compactionId = CompactionId('failed')
    session.append('compaction/start', { compactionId, turn: null })
    session.append('compaction/end', { compactionId, turn: null, error: 'summary failed' })
    expect(() => {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'notice' }],
        source: noticeSource() as never,
      }), { surfaceOp: 'append' })
    }).toThrow(/must follow a committed compaction/)
  })

  it('ignores a message that is not an owned notice', async () => {
    const ctx = await mounted()
    const session = ctx.sessions.create(SessionId('foreign'))
    for (const source of [
      { kind: 'user' },
      { kind: 'plugin', plugin: 'other-plugin', form: 'system-injection' },
      { kind: 'plugin', plugin: SOURCE },
    ]) {
      expect(() => {
        session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: 'not a notice' }],
          source: source as never,
        }), { surfaceOp: 'append' })
      }).not.toThrow()
    }
  })

  it('rejects a notice that stands between a tool call and its result', async () => {
    const ctx = await mounted()
    const session = ctx.sessions.create(SessionId('pending'))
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
    commitCompaction(session)
    expect(() => {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'notice' }],
        source: noticeSource() as never,
      }), { surfaceOp: 'append' })
    }).toThrow(/must not stand between a tool call and its result/)

    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: CallId('c1'), content: [{ type: 'text', text: 'ok' }], isError: false }),
    }, { surfaceOp: 'append' })
    expect(() => {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'notice' }],
        source: noticeSource() as never,
      }), { surfaceOp: 'append' })
    }).not.toThrow()
  })

  it('forgets the calls a closed step owed', async () => {
    const ctx = await mounted()
    const session = ctx.sessions.create(SessionId('closed-step'))
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('tool/call', { turn: 1, step: 1, callId: CallId('c1'), name: 'context_compact', arguments: '{}' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    commitCompaction(session)
    expect(() => {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'notice' }],
        source: noticeSource() as never,
      }), { surfaceOp: 'append' })
    }).not.toThrow()
  })

  it('validates owned notices that predate the companion mount', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(Invariants)
    const session = ctx.sessions.create(SessionId('preexisting'))
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'notice' }],
      source: noticeSource() as never,
    }), { surfaceOp: 'append' })
    await expect(ctx.plugin(CompactionNoticeInvariant)).rejects.toThrow(/must follow a committed compaction/)
  })

  it('takes a restored window that opens after the compaction as already compacted', async () => {
    const ctx = await mounted()
    const id = SessionId('windowed')
    // The checkpoint window starts after the turn a compaction closed inside.
    const window = [noticeEvent(noticeSource(), 9)]
    expect(() => {
      const session = ctx.sessions.prepare(id, {
        seedSource: 'persistence',
        seed: structuredClone(window),
        meta: { id, version: SESSION_FORMAT_VERSION, createdAt: 1 },
      })
      ctx.sessions.enter(session)
      ctx.sessions.announce(session)
    }).not.toThrow()
  })

  it('validates a notice seeded into a created session', async () => {
    const ctx = await mounted()
    expect(() => {
      ctx.sessions.create(SessionId('seeded'), { seed: [
        { type: 'compaction/start', seq: 0, time: 0, data: { compactionId: CompactionId('seed'), turn: null } },
        { type: 'compaction/end', seq: 1, time: 0, data: { compactionId: CompactionId('seed'), turn: null } },
        noticeEvent(noticeSource(), 2),
      ] })
    }).not.toThrow()
    expect(() => {
      ctx.sessions.create(SessionId('seeded-orphan'), { seed: [noticeEvent(noticeSource(), 0)] })
    }).toThrow(/must follow a committed compaction/)
  })
})
