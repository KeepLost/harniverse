import { Context } from '@deepseek-ai/cordis'
import type { PtcBindingFunction, PtcRunRequest } from '@deepseek-ai/dsh-ptc-runtime'
import { describe, expect, it } from 'vitest'
import type { Config } from '../src/index.ts'
import { mountRuntime, programEntered } from './setup.ts'

async function setup(config: Config = {}) {
  const { runtime, fiber } = await mountRuntime(new Context(), config)
  const run = (program: string, functions: Record<string, PtcBindingFunction> = {}, options: Partial<PtcRunRequest> = {}) =>
    runtime.run(runtime.resolve({ program, bindings: [{ global: 'tools', functions }], restricted: {}, ...options }))
  return { run, runtime, fiber }
}

describe('restricted programs', () => {
  it('runs erasable TypeScript with computation and inspect alone, independently of the general evaluator', async () => {
    const { run, runtime } = await setup({ executionMode: 'vm-script', scriptPersistence: true })
    expect(runtime.supportsRestricted).toBe(true)
    const result = await run(`const n: number = 6; inspect(n * 7);
      return [typeof process, typeof require, typeof fetch, typeof Buffer, typeof console, typeof tools,
        typeof setTimeout, typeof WebAssembly, typeof std, typeof os]`, {}, { bindings: [] })
    expect(result).toEqual({ output: [{ type: 'text', text: '42\n' }], value: Array(10).fill('undefined') })
    expect((await run('await import("node:fs")')).error?.kind).toBe('exception')
    expect((await run('await import("data:text/javascript,export default 42")')).error?.kind).toBe('exception')
  })

  it('installs navigation inside the guest and drops all state and grants at the end of each run', async () => {
    const { run } = await setup()
    const bootstrap = `(() => {
      const print = inspect, api = tools; delete globalThis.tools;
      globalThis.hv = {jobs: {get: a => api['jobs.get'](a)}};
      globalThis.inspect = x => print(x === hv ? 'jobs' : x);
    })()`
    const args: unknown[] = []
    const stateOwner = {}
    expect(await run('inspect(hv); const j = await hv.jobs.get({id: 7}); return [typeof tools,j]', {
      'jobs.get': async (a) => { args.push(a); return { status: 'done' } },
    }, { restricted: { bootstrap }, stateOwner })).toEqual({
      output: [{ type: 'text', text: 'jobs\n' }], value: ['undefined', { status: 'done' }],
    })
    expect(args).toEqual([{ id: 7 }])
    expect(await run('return [typeof hv, typeof tools[\'jobs.get\'],typeof tools.constructor]', {}, { stateOwner }))
      .toEqual({ output: [], value: ['undefined', 'undefined', 'undefined'] })
  })

  it('releases a cold guest after a 10 MiB asynchronous reply and allocation during a Promise job', async () => {
    const { run } = await setup()
    const bytes = 10 * 1024 ** 2
    const result = await run('return (await tools.data()).rows[0].length', { data: async () => ({ rows: ['x'.repeat(bytes)] }) })
    expect(result).toEqual({ output: [], value: bytes })
    expect(await run('await 0; return new Uint8Array(32 * 1024 ** 2).length')).toEqual({ output: [], value: 32 * 1024 ** 2 })
  })

  it('stops on abort before queued dispatch and ignores a late reply', async () => {
    const { run } = await setup()
    const controller = new AbortController()
    const reply = Promise.withResolvers<number>()
    const calls: string[] = []
    let active: AbortSignal | undefined
    const result = await run('tools.first().then(tools.late); await tools.late()', {
      first: async (_, signal) => { active = signal; controller.abort(); return reply.promise },
      late: async () => { calls.push('late'); return null },
    }, { signal: controller.signal })
    expect(result.error?.kind).toBe('abort')
    expect(active?.aborted).toBe(true)
    reply.resolve(1)
    expect((await run('return 42')).value).toBe(42)
    expect(calls).toEqual([])
  })

  it('includes approval waits and busy loops in the deadline and disposes concurrent workers', async () => {
    const { run, fiber } = await setup()
    const waits: AbortSignal[] = []
    const entered = Promise.withResolvers<undefined>()
    const wait = async (_: unknown, signal?: AbortSignal) => {
      if (signal) waits.push(signal)
      if (waits.length === 3) entered.resolve(undefined)
      return new Promise<never>(() => {})
    }
    const timeouts = await Promise.all([run('for(;;){}', {}, { timeoutMs: 800 }), run('await tools.wait()', { wait }, { timeoutMs: 800 })])
    expect(timeouts.map(result => result.error?.kind)).toEqual(['timeout', 'timeout'])
    expect(waits[0]?.aborted).toBe(true)
    const workers = [run('tools.wait(); for(;;){}', { wait }), run('await tools.wait()', { wait })]
    await programEntered(workers[0]!, entered.promise)
    await fiber.dispose()
    expect((await Promise.all(workers)).map(result => result.error?.kind)).toEqual(['abort', 'abort'])
    expect(waits.every(signal => signal.aborted)).toBe(true)
  })
})
