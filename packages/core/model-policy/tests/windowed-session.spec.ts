/**
 * The policy service over a windowed session: it answers from the one stored
 * event each of a profile and a target lives in, and from memory once the
 * window holds the session's own policy events.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHistorySource, SessionTurnBoundary } from '@deepseek-ai/dsh-session'
import { SettingsProvider } from '@deepseek-ai/dsh-settings'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import ModelPolicyService, { UNRESTRICTED_MODEL_PROFILE_ID } from '../src/index.ts'

class MemorySettings extends SettingsProvider {
  doc: Record<string, unknown> = {}

  get writable(): boolean {
    return true
  }

  protected load(): Promise<Record<string, unknown>> {
    return Promise.resolve(structuredClone(this.doc))
  }

  protected persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void> {
    this.doc = { ...this.doc, [ns]: structuredClone(section) }
    return Promise.resolve()
  }
}

async function boot(): Promise<{ ctx: Context; policy: ModelPolicyService }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySettings)
  await ctx.plugin(ModelPolicyService, {
    profiles: {
      focused: {
        name: 'Focused',
        models: [{ provider: 'deepseek', model: 'chat' }],
        routes: ['fallback'],
        defaultTarget: { kind: 'route', route: 'fallback' },
      },
    },
    routes: {
      fallback: {
        targets: [
          { provider: 'deepseek', model: 'chat' },
          { provider: 'backup', model: 'chat' },
        ],
      },
    },
  })
  return { ctx, policy: ctx.modelPolicy }
}

/** The window opening at the boundary of `source`, resolved through `history`. */
function windowOver(ctx: Context, source: Session, history: SessionHistorySource): Session {
  const id = SessionId('window')
  const boundary = source.turnBoundaryState() as SessionTurnBoundary
  return ctx.sessions.prepare(id, {
    seed: [],
    meta: { id, version: SESSION_FORMAT_VERSION, createdAt: 1 },
    seedSource: 'persistence',
    history,
    surface: boundary.surface,
    boundary,
  })
}

describe('ModelPolicyService over a windowed session', () => {
  it('answers from the one stored event each of the profile and the target lives in', async () => {
    const { ctx, policy } = await boot()
    const source = ctx.sessions.create(SessionId('stored'))
    const snapshot = policy.initialize(source, 'focused')
    source.append('turn/start', { turn: 1 })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const reads: number[] = []
    const events = source.events
    const window = windowOver(ctx, source, {
      firstSeq: (source.turnBoundaryState() as SessionTurnBoundary).baseSeq,
      eventAt: (seq) => {
        reads.push(seq)
        return events[seq]
      },
    })

    expect(policy.targetOf(window)).toEqual({ kind: 'route', route: 'fallback' })
    expect(policy.profileOf(window)).toEqual(snapshot)
    // An initialized session keeps its snapshot, whatever profile is proposed.
    expect(policy.initialize(window, UNRESTRICTED_MODEL_PROFILE_ID)).toEqual(snapshot)
    expect(policy.concreteTarget(window, { kind: 'route', route: 'fallback' })).toEqual({ provider: 'deepseek', model: 'chat' })
    expect(window.eventsFrom(window.firstResidentSeq).map(event => event.type)).toEqual(['session/end-seed'])
    expect([...new Set(reads)].sort()).toEqual([0, 1])
    await ctx.fiber.dispose()
  })

  it('serves a windowed session from memory once the window holds its own policy events', async () => {
    const { ctx, policy } = await boot()
    const source = ctx.sessions.create(SessionId('unpinned'))
    source.append('turn/start', { turn: 1 })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const boundary = source.turnBoundaryState() as SessionTurnBoundary
    const window = windowOver(ctx, source, {
      firstSeq: boundary.baseSeq,
      eventAt: () => {
        throw new Error('stored read')
      },
    })

    // A legacy session is pinned on first use, inside the window.
    expect(policy.profileOf(window).id).toBe(UNRESTRICTED_MODEL_PROFILE_ID)
    policy.setProfile(window, 'focused')
    policy.setTarget(window, { kind: 'model', selection: { provider: 'deepseek', model: 'chat' } })

    expect(policy.profileOf(window).id).toBe('focused')
    expect(policy.targetOf(window)).toEqual({ kind: 'model', selection: { provider: 'deepseek', model: 'chat' } })
    expect(policy.initialize(window, UNRESTRICTED_MODEL_PROFILE_ID).id).toBe('focused')
    expect(policy.concreteTarget(window, { kind: 'route', route: 'fallback' })).toEqual({ provider: 'deepseek', model: 'chat' })
    expect(window.historicalReadCount).toBe(0)
    await ctx.fiber.dispose()
  })
})
