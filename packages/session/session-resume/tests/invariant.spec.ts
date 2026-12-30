import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import * as SessionResumeInvariant from '../src/invariant.ts'

const PACKAGE_NAME = '@deepseek-ai/dsh-session-resume'

async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(InvariantRegistry)
  await ctx.plugin(SessionResumeInvariant)
  return ctx
}

/** A resume event carrying an arbitrary value, bypassing the typed append surface. */
const event = (type: string, data: unknown, seq: number): SessionEvent => ({
  type, seq, time: 0, data,
} as unknown as SessionEvent)

describe('session-resume invariant companion', () => {
  it('accepts every supported mode and decision appended to a live session', async () => {
    const ctx = await setup()
    const session = ctx.sessions.create()
    expect(() => session.append('resume/mode', { mode: 'on' })).not.toThrow()
    expect(() => session.append('resume/asked', { pending: true })).not.toThrow()
    expect(() => session.append('resume/decided', { decision: 'continue' })).not.toThrow()
    expect(() => session.append('resume/decided', { decision: 'dismiss' })).not.toThrow()
  })

  it('rejects an unknown mode dispatched as a session event', async () => {
    const ctx = await setup()
    const session = ctx.sessions.create()
    expect(() => {
      ctx.emit('internal/dispatch', 'emit', 'session/event', [session, event('resume/mode', { mode: 'autopilot' }, 1)], null)
    }).toThrow(/resume\/mode contains unknown mode "autopilot"/)
  })

  it('rejects an unknown decision dispatched as a session event', async () => {
    const ctx = await setup()
    const session = ctx.sessions.create()
    expect(() => {
      ctx.emit('internal/dispatch', 'emit', 'session/event', [session, event('resume/decided', { decision: 'later' }, 1)], null)
    }).toThrow(/resume\/decided contains unknown decision "later"/)
  })

  it('ignores dispatches that are not session events and session events of other types', async () => {
    const ctx = await setup()
    const session = ctx.sessions.create()
    expect(() => {
      ctx.emit('internal/dispatch', 'emit', 'session/created', [session, event('resume/mode', { mode: 'autopilot' }, 1)], null)
    }).not.toThrow()
    expect(() => {
      ctx.emit('internal/dispatch', 'emit', 'session/event', [session, event('session/title', { title: 'x' }, 1)], null)
    }).not.toThrow()
  })

  it('validates events already stored on a session at registration', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(InvariantRegistry)
    const session = ctx.sessions.create()
    session.append('resume/mode', { mode: 'ask' })
    await expect(ctx.plugin(SessionResumeInvariant)).resolves.toBeDefined()
  })

  it('reserves the package name against duplicate registration', async () => {
    const ctx = await setup()
    expect(() => { ctx.invariants.register(PACKAGE_NAME, () => {}) }).toThrow(/already registered/)
  })
})
