import { describe, expect, it } from 'vitest'

import { buildLibPlan, runBuildLib } from './build-lib.ts'
import { typecheckPlan } from './typecheck.ts'

/** Build-state seam that answers with a scripted list per call; the last answer repeats. */
function staleSeam(answers: readonly (readonly string[])[]): () => readonly string[] {
  let calls = 0
  return () => answers[Math.min(calls++, answers.length - 1)] ?? []
}

/** Spawn seam that records each label and answers with the scripted codes in order; the last code repeats. */
function scriptedRuns(codes: readonly number[]): { started: string[]; run: (label: string) => Promise<number> } {
  const started: string[] = []
  let calls = 0
  const run = (label: string): Promise<number> => {
    started.push(label)
    return Promise.resolve(codes[Math.min(calls++, codes.length - 1)] ?? 0)
  }
  return { started, run }
}

describe('buildLibPlan', () => {
  it('takes the host aggregate and its cold fallback from the typecheck plan', () => {
    const plan = typecheckPlan('/repo', 'pnpm')
    expect(buildLibPlan(plan, 'host')).toEqual({ build: plan.host, cold: plan.hostCold })
  })

  it('takes the client aggregate and its cold fallback from the typecheck plan', () => {
    const plan = typecheckPlan('/repo', 'pnpm')
    expect(buildLibPlan(plan, 'client')).toEqual({ build: plan.client, cold: plan.clientCold })
  })
})

describe('runBuildLib', () => {
  const plan = typecheckPlan('/repo', 'pnpm')
  const host = buildLibPlan(plan, 'host')

  it('builds once when the tree is current', async () => {
    const runs = scriptedRuns([0])
    const code = await runBuildLib(host, runs.run, staleSeam([[]]))
    expect(code).toBe(0)
    expect(runs.started).toEqual(['host tsc'])
  })

  it('returns the exit code of a failed first build', async () => {
    const runs = scriptedRuns([2])
    const code = await runBuildLib(host, runs.run, staleSeam([[]]))
    expect(code).toBe(2)
    expect(runs.started).toEqual(['host tsc'])
  })

  it('builds again while a project stays stale, and cold on the last pass', async () => {
    const runs = scriptedRuns([0])
    const pending = runBuildLib(host, runs.run, staleSeam([[], ['packages/a/tsconfig.json']]))
    await expect(pending).rejects.toThrow('build state stayed stale after a cold build')
    expect(runs.started).toEqual([
      'host tsc',
      'host tsc', 'host tsc', 'host tsc',
      'host tsc, cold',
    ])
  })

  it('passes when the cold build makes the tree current', async () => {
    const runs = scriptedRuns([0])
    const stale = [['packages/a/tsconfig.json'], ['packages/b/tsconfig.json'], ['packages/c/tsconfig.json']]
    const code = await runBuildLib(host, runs.run, staleSeam([[], ...stale, ['packages/d/tsconfig.json'], []]))
    expect(code).toBe(0)
    expect(runs.started.filter(label => label === 'host tsc, cold')).toHaveLength(1)
  })

  it('stops rechecking when a repeated build fails', async () => {
    const runs = scriptedRuns([0, 1])
    const code = await runBuildLib(host, runs.run, staleSeam([[], ['packages/a/tsconfig.json']]))
    expect(code).toBe(1)
    expect(runs.started).toEqual(['host tsc', 'host tsc'])
  })
})
