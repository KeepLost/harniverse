/**
 * Running markers follow every ordinary session's Turns: written when a non-`off` session's Turn opens, removed
 * at any Turn end but an interrupted one.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  COMPLETED, DISPOSED, fakeAgent, INTERRUPTED, harness, type HarnessRun, type LatestTurn, type Script,
} from './helpers/harness.ts'

const settled = (assertion: () => void | Promise<void>): Promise<void> => vi.waitFor(assertion, { timeout: 5_000, interval: 20 })

interface Bench {
  readonly run: HarnessRun
  readonly session: ReturnType<HarnessRun['log']>
  readonly script: Script
  readonly agent: Agent
}

/** Start the plugin over an idle ordinary session with a live Agent and the given mode. */
async function mounted(mode?: 'off' | 'ask' | 'on'): Promise<Bench> {
  const run = await harness()
  const session = run.log('markers', undefined, 'none')
  if (mode !== undefined) session.append('resume/mode', { mode })
  const script: Script = { session, status: 'idle', followups: [] }
  const agent = fakeAgent(run.ctx, script)
  run.live.set(session.id, agent)
  return { run, session, script, agent }
}

/** Drive the session through one Turn as the loop would: open, then end with `reason` unless `open`. */
function turn(bench: Bench, latest: LatestTurn): void {
  const number = bench.session.events.filter(event => event.type === 'turn/start').length + 1
  bench.session.append('turn/start', { turn: number })
  if (latest !== 'open' && latest !== 'none') bench.session.append('turn/end', { turn: number, reason: latest })
}

describe('running markers', () => {
  it.each([
    ['on', true],
    ['ask', true],
    ['off', false],
    [undefined, false],
  ] as const)('a Turn opening under mode %s writes a marker: %s', async (mode, marked) => {
    const bench = await mounted(mode)
    turn(bench, 'open')
    await settled(() => {
      expect(bench.run.markers()).toEqual(marked ? [bench.session.id] : [])
    })
  })

  it.each([
    ['completed', COMPLETED, false],
    ['user-stopped', { kind: 'aborted', reason: { kind: 'user' } } satisfies LatestTurn, false],
    ['failed', { kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } } satisfies LatestTurn, false],
    ['blocked', { kind: 'blocked' } satisfies LatestTurn, false],
    ['max-tokens', { kind: 'max-tokens' } satisfies LatestTurn, false],
    ['interrupted', INTERRUPTED, true],
    ['disposed', DISPOSED, true],
  ] as const)('a Turn ending %s keeps the marker: %s', async (_name, reason, marked) => {
    const bench = await mounted('on')
    turn(bench, 'open')
    await settled(() => { expect(bench.run.markers()).toEqual([bench.session.id]) })
    bench.session.append('turn/end', { turn: 1, reason })
    await settled(() => {
      expect(bench.run.markers()).toEqual(marked ? [bench.session.id] : [])
    })
  })

  it('follows mode changes while the latest Turn stands open', async () => {
    const bench = await mounted()
    turn(bench, 'open')
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(bench.run.markers()).toEqual([])
    bench.session.append('resume/mode', { mode: 'on' })
    await settled(() => { expect(bench.run.markers()).toEqual([bench.session.id]) })
    bench.session.append('resume/mode', { mode: 'off' })
    await settled(() => { expect(bench.run.markers()).toEqual([]) })
    // A mode change after the latest Turn ended leaves the table alone.
    bench.session.append('turn/end', { turn: 1, reason: COMPLETED })
    bench.session.append('resume/mode', { mode: 'on' })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(bench.run.markers()).toEqual([])
  })

  it('never marks a subagent session', async () => {
    const run = await harness()
    const child = run.log('markers-child', 'on', 'none', 'subagent')
    const script: Script = { session: child, status: 'idle', followups: [] }
    run.live.set(child.id, fakeAgent(run.ctx, script))
    child.append('turn/start', { turn: 1 })
    child.append('turn/end', { turn: 1, reason: COMPLETED })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(run.markers()).toEqual([])
  })
})
