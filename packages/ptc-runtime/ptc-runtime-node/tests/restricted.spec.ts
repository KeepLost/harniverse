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
  it('keeps bootstrap references separate from ordinary output and unavailable to program text', async () => {
    const { run } = await setup()
    const refs: string[] = []
    const bootstrap = 'globalThis.show = (() => { const emit = __reference; return () => emit("read") })()'
    const result = await run('show(); inspect("write"); return typeof __reference', {}, { restricted: { bootstrap, onReference: name => refs.push(name) } })
    expect(result).toEqual({ output: [{ type: 'text', text: 'write\n' }], value: 'undefined' })
    expect(refs).toEqual(['read'])
    expect((await run('show()', {}, { restricted: { bootstrap, onReference: () => { throw new Error('ref failure') } } })).error?.message).toBe('ref failure')
  })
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
      const print = inspect, api = tools;
      globalThis.tools = {jobs: {get: a => api['jobs.get'](a)}};
      globalThis.inspect = x => print(x === tools ? 'jobs' : x);
    })()`
    const args: unknown[] = []
    const stateOwner = {}
    expect(await run('inspect(tools); const j = await tools.jobs.get({id: 7}); return [typeof tools[\'jobs.get\'], j]', {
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

  it('refuses inputs a restricted run cannot take, at resolve and at run', async () => {
    const { run, runtime } = await setup()
    const base = { program: 'return 1', bindings: [], restricted: {} }
    expect(() => runtime.resolve({ ...base, cwd: '/tmp' })).toThrow(/takes no cwd or sandboxPolicy/)
    expect(() => runtime.resolve({ ...base, sandboxPolicy: {} } as never)).toThrow(/takes no cwd or sandboxPolicy/)
    expect(() => runtime.resolve({ ...base, timeoutMs: null })).toThrow(/requires a numeric timeoutMs/)
    expect(() => runtime.resolve({ ...base, bindings: [{ global: 'tools', functions: { 'a\u0001b': async () => null } }] })).toThrow(/U\+0001/)
    expect(runtime.resolve({ ...base, timeoutMs: 999_999 }).timeoutMs).toBe(runtime.timeout?.maxMs)
    expect(runtime.resolve(base).timeoutMs).toBe(runtime.timeout?.defaultMs)
    expect((await run('return 1')).value).toBe(1)
  })

  it('validates the guest limits and fails fast once disposed', async () => {
    await expect(mountRuntime(new Context(), { restrictedMemoryBytes: 1024 })).rejects.toThrow(/restrictedMemoryBytes/)
    await expect(mountRuntime(new Context(), { restrictedStackBytes: 10 })).rejects.toThrow(/restrictedStackBytes/)
    const { runtime, fiber } = await setup()
    const resolved = runtime.resolve({ program: 'return 1', bindings: [], restricted: {}, timeoutMs: 5_000 })
    await fiber.dispose()
    await expect(runtime.run(resolved)).rejects.toThrow(/after disposal/)
  })

  it('maps guest-side failures to structured outcomes', async () => {
    const { run } = await setup({ maxOutputBytes: 8 })
    const outcome = async (program: string, functions: Record<string, PtcBindingFunction> = {}, options: Partial<PtcRunRequest> = {}) => {
      const result = await run(program, functions, { timeoutMs: 3_000, ...options })
      return [result.error?.kind, result.error?.message, result.output, result.value] as const
    }
    expect(await outcome('enum Kind { A }')).toEqual(['exception', expect.stringMatching(/not erasable TypeScript/), [], undefined])
    expect(await outcome('inspect("0123456789")')).toEqual(['output-limit', expect.stringMatching(/exceeded 8 bytes/), [], undefined])
    expect(await outcome('try { await tools.boom() } catch (error) { return error.message }', { boom: async () => { throw new Error('denied by policy') } }))
      .toEqual([undefined, undefined, [], 'denied by policy'])
    expect(await outcome('await __call("tools", "missing", {})', {})).toEqual(['exception', expect.stringMatching(/no binding tools.missing/), [], undefined])
    expect(await outcome('tools.late()', { late: () => new Promise<never>(() => {}) }, { signal: AbortSignal.abort(new Error('stop')) }))
      .toEqual(['abort', expect.stringMatching(/aborted/), [], undefined])
    expect(await run('inspect(1)', {}, { timeoutMs: 3_000 })).toEqual({ output: [{ type: 'text', text: '1\n' }] })
    expect(await run('return undefined', {}, { timeoutMs: 3_000 })).toEqual({ output: [] })
    expect(await run('return typeof (await tools.nothing())', { nothing: (async () => undefined) as unknown as PtcBindingFunction }, { timeoutMs: 3_000 })).toEqual({ output: [], value: 'undefined' })
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- a non-Error failure is the subject
    expect(await outcome('try { await tools.text() } catch (error) { return error.message }', { text: () => Promise.reject('plain text') }))
      .toEqual([undefined, undefined, [], 'plain text'])
    expect(await outcome('try { await tools.boom() } catch (error) { return [error.name, error.toolName].join(":") }', {}, {
      bindings: [{
        global: 'tools',
        functions: { boom: async () => { throw new Error('denied by policy') } },
        errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
      }],
    })).toEqual([undefined, undefined, [], 'ToolCallError:boom'])
  })

  it('ignores a binding reply that lands after the run was stopped', async () => {
    const { run } = await setup()
    const reply = Promise.withResolvers<number>()
    const controller = new AbortController()
    const stopped = Promise.withResolvers<undefined>()
    await run('return await tools.late()', {
      late: (_: unknown, signal?: AbortSignal) => {
        signal?.addEventListener('abort', () => { stopped.resolve(undefined) })
        controller.abort()
        return reply.promise
      },
    }, { signal: controller.signal, timeoutMs: 3_000 })
    await stopped.promise
    reply.resolve(1)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(await run('return 42', {}, { timeoutMs: 3_000 })).toEqual({ output: [], value: 42 })
  })
})
