/** The `/resume` command: bare report, mode persistence, validation, and the continue / dismiss decisions. */
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CONTINUATION_TEXT, foldResume, isResumeMode, resumeModeOf } from '../src/domain.ts'
import type { ResumeView } from '../src/types.ts'
import { COMPLETED, fakeAgent, harness, type HarnessRun, type Script } from './helpers/harness.ts'

interface Bench {
  readonly run: HarnessRun
  readonly session: ReturnType<HarnessRun['log']>
}

async function mounted(): Promise<Bench> {
  const run = await harness()
  const session = run.log('resume-command', undefined, 'none')
  return { run, session }
}

/** Register a live Agent stand-in over the bench's session. */
function live(bench: Bench, status: 'idle' | 'running' = 'idle'): Script {
  const script: Script = { session: bench.session, status, followups: [] }
  const agent = fakeAgent(bench.run.ctx, script)
  bench.run.live.set(bench.session.id, agent)
  return script
}

async function exec(bench: Bench, suffix: string) {
  const agent = bench.run.live.get(bench.session.id) ?? { ctx: bench.run.ctx, session: bench.session } as unknown as Agent
  const execution = await bench.run.ctx.commands.execute(agent, `/resume${suffix}`, [], new AbortController().signal)
  if (execution === undefined) throw new Error('the /resume command was not registered')
  return execution.result
}

describe('/resume command', () => {
  it('reports the current mode on a bare invocation without recording anything', async () => {
    const bench = await mounted()
    expect(resumeModeOf(bench.session)).toBe('off')
    expect(await exec(bench, '')).toEqual({ kind: 'success', text: 'resume off' })
    bench.session.append('resume/mode', { mode: 'ask' })
    expect(await exec(bench, ' ')).toEqual({ kind: 'success', text: 'resume ask' })
    expect(bench.session.events.filter(event => event.type === 'resume/mode')).toHaveLength(1)
  })

  it.each(['off', 'ask', 'on'] as const)('records every /resume %s and projects the latest', async (mode) => {
    const bench = await mounted()
    expect(await exec(bench, ` ${mode}`)).toEqual({ kind: 'success', text: `resume ${mode}` })
    expect(await exec(bench, `  ${mode}  `)).toEqual({ kind: 'success', text: `resume ${mode}` })
    expect(bench.session.events.filter(event => event.type === 'resume/mode').map(event => event.data))
      .toEqual([{ mode }, { mode }])
    expect(resumeModeOf(bench.session)).toBe(mode)
    expect(bench.run.ctx.sessionProjections.snapshot(bench.session).values.resume).toEqual({ mode, pending: false })
  })

  it('keeps the latest of several modes and rejects unknown input locally', async () => {
    const bench = await mounted()
    await exec(bench, ' on')
    await exec(bench, ' off')
    expect(bench.session.events.filter(event => event.type === 'resume/mode')).toHaveLength(2)
    expect(resumeModeOf(bench.session)).toBe('off')
    expect(await exec(bench, ' sometimes')).toEqual({
      kind: 'error',
      text: 'unknown resume mode "sometimes" (available: off, ask, on)',
    })
    expect(bench.session.events.filter(event => event.type === 'resume/mode')).toHaveLength(2)
    expect(isResumeMode('on')).toBe(true)
    expect(isResumeMode('On')).toBe(false)
  })

  it('dismiss records the answer of a pending question and sends nothing', async () => {
    const bench = await mounted()
    const script = live(bench)
    bench.session.append('resume/mode', { mode: 'ask' })
    bench.session.append('resume/asked', { pending: true })
    expect(await exec(bench, ' dismiss')).toEqual({
      kind: 'success',
      text: 'resume dismiss: the interrupted work stays stopped',
    })
    expect(bench.session.latestEvent(['resume/decided'])?.data).toEqual({ decision: 'dismiss' })
    expect(bench.run.ctx.sessionProjections.snapshot(bench.session).values.resume).toEqual({ mode: 'ask', pending: false })
    expect(script.followups).toEqual([])
    // Without a pending question the decision records nothing.
    await exec(bench, ' dismiss')
    expect(bench.session.events.filter(event => event.type === 'resume/decided')).toHaveLength(1)
  })

  it('continue sends one sourced continuation request to an interrupted idle session', async () => {
    const bench = await mounted()
    bench.session.append('turn/start', { turn: 1 })
    bench.session.append('resume/asked', { pending: true })
    const script = live(bench)
    expect(await exec(bench, ' continue')).toEqual({
      kind: 'success',
      text: 'resume continue: continuing the interrupted work',
    })
    expect(bench.session.latestEvent(['resume/decided'])?.data).toEqual({ decision: 'continue' })
    expect(script.followups).toHaveLength(1)
    expect(script.followups[0]!.source).toEqual({ kind: 'session-resume' })
    expect(script.followups[0]!.content).toEqual([{ type: 'text', text: CONTINUATION_TEXT }])
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(bench.run.flushes).toContain(bench.session)
  })

  it('continue refuses a session whose latest Turn already ended or that is running', async () => {
    const bench = await mounted()
    bench.session.append('turn/start', { turn: 1 })
    bench.session.append('turn/end', { turn: 1, reason: COMPLETED })
    const refused = { kind: 'error', text: 'nothing to continue: the latest turn already ended or the session is running' }
    live(bench)
    expect(await exec(bench, ' continue')).toEqual(refused)
    bench.session.append('turn/start', { turn: 2 })
    live(bench, 'running')
    expect(await exec(bench, ' continue')).toEqual(refused)
    expect(bench.session.hasEvent('resume/decided')).toBe(false)
  })

  it('folds the projection with last-write-wins modes and pending questions', () => {
    const fold = (events: readonly { type: string; data?: unknown }[]): unknown =>
      events.reduce<ResumeView>((state, event) => foldResume(state, event as never), { mode: 'off', pending: false })
    const initial: ResumeView = { mode: 'off', pending: false }
    expect(fold([])).toEqual(initial)
    expect(fold([{ type: 'resume/mode', data: { mode: 'on' } }, { type: 'user/message' }])).toEqual({ mode: 'on', pending: false })
    expect(fold([{ type: 'resume/mode', data: { mode: 'ask' } }, { type: 'resume/asked', data: { pending: true } }]))
      .toEqual({ mode: 'ask', pending: true })
    expect(fold([{ type: 'resume/asked', data: { pending: true } }, { type: 'resume/decided', data: { decision: 'continue' } }]))
      .toEqual(initial)
    expect(fold([{ type: 'resume/asked', data: { pending: true } }, { type: 'turn/start', data: { turn: 1 } }]))
      .toEqual(initial)
    // Unchanged transitions return the same reference, so nothing republishes.
    const same = foldResume(initial, { type: 'resume/asked', data: { pending: true } } as never)
    expect(foldResume(same, { type: 'resume/asked', data: { pending: true } } as never)).toBe(same)
    const off = foldResume(initial, { type: 'resume/mode', data: { mode: 'off' } } as never)
    expect(foldResume(off, { type: 'resume/decided', data: { decision: 'dismiss' } } as never)).toBe(off)
  })

  it('disappears with the plugin (HMR safety)', async () => {
    const bench = await mounted()
    await exec(bench, ' on')
    await bench.run.fiber.dispose()
    const agent = { ctx: bench.run.ctx, session: bench.session } as unknown as Agent
    expect(await bench.run.ctx.commands.execute(agent, '/resume', [], new AbortController().signal)).toBeUndefined()
  })
})
