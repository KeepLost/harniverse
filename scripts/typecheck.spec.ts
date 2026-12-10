import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateReporting, MAX_RECHECK_PASSES, runTypecheck, typecheckPlan } from './typecheck.ts'

/** Recording fake for the spawn boundary; commands run only when released. */
class PlannedRuns {
  readonly started: string[] = []
  private readonly waiting: { label: string; resolve: (code: number) => void }[] = []

  /** Commands started and not finished yet. */
  get pending(): number {
    return this.waiting.length
  }

  run(label: string): Promise<number> {
    this.started.push(label)
    return new Promise((resolve) => { this.waiting.push({ label, resolve }) })
  }

  /** Finish every started command with the given label, keeping the rest pending. */
  finish(label: string, code = 0): void {
    for (const entry of this.waiting.splice(0, this.waiting.length)) {
      if (entry.label === label) entry.resolve(code)
      else this.waiting.push(entry)
    }
  }

  finishAll(code = 0): void {
    for (const entry of this.waiting.splice(0, this.waiting.length)) entry.resolve(code)
  }
}

/** Build-state seam that answers with a scripted list per call; the last answer repeats. */
class StaleStates {
  private calls = 0
  constructor(private readonly answers: readonly (readonly string[])[]) {}
  next = (): readonly string[] => this.answers[Math.min(this.calls++, this.answers.length - 1)] ?? []
}

/** Yield past every pending microtask so orchestration continuations run. */
const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

/** Finish every command with the given code until the orchestration settles; a rejection surfaces at the end. */
async function settle(runs: PlannedRuns, pending: Promise<number>, code = 0): Promise<number> {
  const observed = pending.then(value => ({ value }), (error: unknown) => ({ error }))
  for (;;) {
    await flush()
    if (runs.pending === 0) break
    runs.finishAll(code)
  }
  const outcome = await observed
  if ('error' in outcome) throw outcome.error
  return outcome.value
}

describe('typecheckPlan', () => {
  it('checks the host aggregate and generates typert concurrently, then the client aggregate', () => {
    const plan = typecheckPlan('/repo', 'pnpm')
    expect(plan.host.label).toBe('host tsc')
    expect(plan.host.args.join(' ').replaceAll('\\', '/')).toContain('node_modules/typescript/bin/tsc -b tsconfig.host.json')
    expect(plan.typert.label).toBe('typert generation')
    expect(plan.typert.args.join(' ')).toContain('generate-typert')
    expect(plan.client.label).toBe('client tsc')
    expect(plan.client.args.join(' ').replaceAll('\\', '/')).toContain('node_modules/typescript/bin/tsc -b tsconfig.client.json')
  })

  it('builds both aggregates cold on request', () => {
    const plan = typecheckPlan('/repo', 'pnpm')
    expect(plan.hostCold.label).toBe('host tsc, cold')
    expect(plan.hostCold.args).toEqual([...plan.host.args, '--force'])
    expect(plan.clientCold.label).toBe('client tsc, cold')
    expect(plan.clientCold.args).toEqual([...plan.client.args, '--force'])
  })
})

describe('runTypecheck', () => {
  it('runs host and typert before the client and passes on full success', async () => {
    const runs = new PlannedRuns()
    const code = runTypecheck(typecheckPlan('/repo', 'pnpm'), label => runs.run(label))
    await flush()
    expect(runs.started).toEqual(['host tsc', 'typert generation'])
    runs.finishAll(0)
    await flush()
    runs.finishAll(0)
    await expect(code).resolves.toBe(0)
    expect(runs.started.filter(label => label === 'client tsc')).toHaveLength(1)
  })

  it('never starts the client when the host check fails', async () => {
    const runs = new PlannedRuns()
    const code = runTypecheck(typecheckPlan('/repo', 'pnpm'), label => runs.run(label))
    await flush()
    runs.finish('host tsc', 2)
    runs.finish('typert generation', 0)
    await expect(code).resolves.toBe(2)
    expect(runs.started).not.toContain('client tsc')
  })

  it('never starts the client when typert generation fails', async () => {
    const runs = new PlannedRuns()
    const code = runTypecheck(typecheckPlan('/repo', 'pnpm'), label => runs.run(label))
    await flush()
    runs.finish('host tsc', 0)
    runs.finish('typert generation', 1)
    await expect(code).resolves.toBe(1)
    expect(runs.started).not.toContain('client tsc')
  })

  it('propagates the client exit code', async () => {
    const runs = new PlannedRuns()
    const code = runTypecheck(typecheckPlan('/repo', 'pnpm'), label => runs.run(label))
    await flush()
    runs.finishAll(0)
    await flush()
    runs.finish('client tsc', 3)
    await expect(code).resolves.toBe(3)
  })

  it('reads the build state before the first build and stops once the tree is current', async () => {
    const runs = new PlannedRuns()
    const states = new StaleStates([['packages/a/tsconfig.json'], []])
    const code = await settle(runs, runTypecheck(typecheckPlan('/repo', 'pnpm'), label => runs.run(label), states.next))
    expect(code).toBe(0)
    expect(runs.started).toEqual(['host tsc', 'typert generation', 'client tsc'])
  })

  it('builds both aggregates again, without typert, while a project stays stale', async () => {
    const runs = new PlannedRuns()
    const states = new StaleStates([[], ['packages/a/tsconfig.json'], ['packages/b/tsconfig.json'], []])
    const code = await settle(runs, runTypecheck(typecheckPlan('/repo', 'pnpm'), label => runs.run(label), states.next))
    expect(code).toBe(0)
    expect(runs.started).toEqual([
      'host tsc', 'typert generation', 'client tsc',
      'host tsc', 'client tsc',
      'host tsc', 'client tsc',
    ])
  })

  it('stops rechecking when a repeated host build fails', async () => {
    const runs = new PlannedRuns()
    const states = new StaleStates([['packages/a/tsconfig.json']])
    const code = runTypecheck(typecheckPlan('/repo', 'pnpm'), label => runs.run(label), states.next)
    await flush()
    runs.finishAll(0)
    await flush()
    runs.finishAll(0)
    await flush()
    runs.finish('host tsc', 1)
    await expect(code).resolves.toBe(1)
    expect(runs.started).toEqual(['host tsc', 'typert generation', 'client tsc', 'host tsc'])
  })

  it('builds cold a tree that stays stale, and fails loud when the cold build leaves it so', async () => {
    const runs = new PlannedRuns()
    const states = new StaleStates([['packages/a/tsconfig.json']])
    const code = settle(runs, runTypecheck(typecheckPlan('/repo', 'pnpm'), label => runs.run(label), states.next))
    await expect(code).rejects.toThrow('build state stayed stale after a cold build')
    const normal = ['host tsc', 'client tsc']
    expect(runs.started).toEqual([
      'host tsc', 'typert generation', 'client tsc',
      ...Array.from({ length: MAX_RECHECK_PASSES }, () => normal).flat(),
      'host tsc, cold', 'client tsc, cold',
    ])
  })

  it('passes when the cold build makes the tree current', async () => {
    const runs = new PlannedRuns()
    const stale = [['packages/a/tsconfig.json'], ['packages/b/tsconfig.json'], ['packages/c/tsconfig.json']]
    const states = new StaleStates([...stale, ['packages/d/tsconfig.json'], ['packages/e/tsconfig.json'], []])
    const code = await settle(runs, runTypecheck(typecheckPlan('/repo', 'pnpm'), label => runs.run(label), states.next))
    expect(code).toBe(0)
    expect(runs.started.filter(label => label.endsWith(', cold'))).toEqual(['host tsc, cold', 'client tsc, cold'])
    expect(runs.started.filter(label => label === 'typert generation')).toHaveLength(1)
  })
})

describe('invalidateReporting', () => {
  const reported = (): unknown[] => vi.mocked(console.log).mock.calls.map(call => String(call[0]).replaceAll('\\', '/'))

  beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}) })
  afterEach(() => { vi.restoreAllMocks() })

  it('names up to three stale projects under the command that asked', () => {
    const configs = ['/repo/tsconfig.json']
    const stale = ['a', 'b', 'c', 'd'].map(name => `/repo/packages/${name}/tsconfig.json`)
    const deleted = invalidateReporting({ configs, root: '/repo', subject: 'build:lib', invalidate: asked => asked === configs ? stale : [] })

    expect(deleted).toEqual(stale)
    expect(reported()).toEqual([
      'build:lib: 4 project(s) hold build state older than a file they read; rebuilding packages/a/tsconfig.json, packages/b/tsconfig.json, packages/c/tsconfig.json, …',
    ])
  })

  it('stays silent over a current tree', () => {
    const deleted = invalidateReporting({ configs: ['/repo/tsconfig.json'], root: '/repo', subject: 'typecheck', invalidate: () => [] })

    expect(deleted).toEqual([])
    expect(reported()).toEqual([])
  })
})
