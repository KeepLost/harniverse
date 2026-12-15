import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createProcessRpc } from '../src/rpc.ts'
import { runPersistentMain } from '../src/persistent-process.ts'
import type { ProgramProcess } from '../src/process.ts'
import { decodePtcJsonWire, encodePtcJsonWire } from '../src/json-wire.ts'
import type { BindingResult, ProgramBootData, HostMethods, ProgramMethods } from '../src/protocol.ts'
import { rawPeer } from './raw-peer.ts'
import { duplexPair } from './duplex-pair.ts'

async function setup(limit = 4096, chdir: (cwd: string) => void = () => {}, programFormat: 'repl' | 'script' = 'repl') {
  const [child, host] = duplexPair()
  child.on('error', () => {})
  host.on('error', () => {})
  const state: ProgramProcess = { env: { FIXTURE_SECRET: 'test', PATH: '/native' }, stdout: { write: () => true }, stderr: { write: () => true }, chdir }
  const nativeEnvironment = state.env
  const ready = Promise.withResolvers<true>()
  const seen: Record<string, unknown>[] = []
  const methods: HostMethods = {
    ready: () => { ready.resolve(true) },
    invoke: async (global, name, args) => {
      seen.push({ type: 'call', global, name, args })
      return { value: encodePtcJsonWire(42) }
    },
    log: (text) => { seen.push({ type: 'log', text }) },
    image: () => {},
    outputLimit: () => { seen.push({ type: 'output-limit' }) },
  }
  const peer = createProcessRpc<ProgramMethods, HostMethods>(host, limit, methods, ['revoke'], () => {})
  const main = runPersistentMain(child, limit, state)
  const close = async () => { peer.$close(); host.destroy(); child.destroy(); await main }
  onTestFinished(close)
  await ready.promise
  const run = (code: string, namespaces: ProgramBootData['namespaces'] = [], maxOutputBytes = 1024) => {
    return peer.run('/', { code, namespaces, maxOutputBytes, programFormat, retainsState: true }).then((result) => {
      seen.push({ type: 'done', ...result })
      return result
    })
  }

  return { state, nativeEnvironment, run, seen, peer, main, close, host, setCall: (handler: HostMethods['invoke']) => { methods.invoke = handler } }
}

it('keeps an injected process local to the REPL while it runs and after it closes', async () => {
  const hostProcess = globalThis.process
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process')!
  try {
    const h = await setup()
    expect(globalThis.process === hostProcess).toBe(true)
    expect(decodePtcJsonWire((await h.run('Object.keys(process.env)')).value)).toEqual(['FIXTURE_SECRET', 'PATH'])
    expect(globalThis.process === hostProcess).toBe(true)
    await h.close()
    expect(globalThis.process === hostProcess).toBe(true)
  } finally {
    Object.defineProperty(globalThis, 'process', descriptor)
  }
})

it('keeps an environment while capturing each evaluation and binding replies separately', async () => {
  // REPL diagnostics include Node-version-dependent frames and checkout paths.
  const diagnosticBudget = 65_536
  const h = await setup(diagnosticBudget)
  const declarations = [{ global: 'tools', names: ['echo'], errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' } }]
  expect(await h.run('let count = 1; const saved = tools.echo;', declarations)).toEqual({})
  const result = await h.run('count++; process.stdout.write("raw"); inspect("value", count); await saved({})', declarations)
  expect(decodePtcJsonWire(result.value)).toBe(42)
  expect(h.seen.filter(item => item.type === 'log').map(item => item.text)).toEqual(['raw', 'value 2\n'])
  expect(h.state.env).toBe(h.nativeEnvironment)
  expect(h.nativeEnvironment).toEqual({ FIXTURE_SECRET: 'test', PATH: '/native' })
  const failed = await h.run('throw new Error("failed")', [], diagnosticBudget)
  expect(failed).toMatchObject({ error: { kind: 'exception' } })
  expect((failed.error as { message: string }).message).toContain('failed')
  const syntax = await h.run('const =', [], diagnosticBudget)
  expect(syntax).toMatchObject({ error: { kind: 'exception' } })
  expect(syntax.error?.message).toContain('SyntaxError')
  expect(decodePtcJsonWire((await h.run('count')).value)).toBe(2)
})

it('does not let an old asynchronous exception finish a later evaluation', async () => {
  const h = await setup()
  const declarations = [{ global: 'tools', names: ['echo'] }]
  const first = await h.run('let count = 1; let resume; const pause = new Promise(resolve => { resume = resolve }); setImmediate(() => { throw new Error("async failure") }); await pause; count', declarations)
  expect(first).toMatchObject({ error: { kind: 'exception' } })
  const second = await h.run('resume(); await tools.echo({})', declarations)
  expect(decodePtcJsonWire(second.value)).toBe(42)
  expect(decodePtcJsonWire((await h.run('count')).value)).toBe(1)
  expect(h.seen.filter(item => item.type === 'done')).toHaveLength(3)
})

it('treats leading braces as a statement block with reusable local declarations', async () => {
  const h = await setup()
  await h.run('let count = 0;')
  const block = '{ const local = await Promise.resolve(2); count += local; }'
  await h.run(block)
  await h.run(block)
  expect(decodePtcJsonWire((await h.run('({ count, local: typeof local })')).value)).toEqual({ count: 4, local: 'undefined' })
})

it('contains directory failures and output overflow in the active evaluation', async () => {
  const badDirectory = await setup(4096, () => {
    const error = new Error('directory missing')
    error.stack = 'Error: directory missing'
    throw error
  })
  const failed = await badDirectory.run('1')
  expect(failed).toMatchObject({ error: { kind: 'exception' } })
  expect((failed.error as { message: string }).message).toContain('directory missing')
  const h = await setup()
  await h.run('inspect("x".repeat(100))', [], 20)
  expect(h.seen.some(item => item.type === 'output-limit')).toBe(true)
})

it('closes the process channel when a terminal result cannot fit its write budget', async () => {
  const h = await setup(1024)
  await expect(h.run('"x".repeat(2000)', [], 8000)).rejects.toThrow()
  await h.main
})

it('ignores output and rejects new tool calls from a completed evaluation', async () => {
  const h = await setup()
  const declarations = [{ global: 'tools', names: ['echo'] }]
  await h.run('let finish; let old; const trigger = new Promise(resolve => { finish = resolve }); void trigger.then(async () => { inspect("late"); try { await tools.echo({}) } catch (error) { old = error.message } });', declarations)
  const result = await h.run('finish(); await new Promise(resolve => setImmediate(resolve)); old', declarations)
  expect(decodePtcJsonWire(result.value)).toBe('PTC evaluation ended')
  expect(h.seen.some(item => item.type === 'log' || item.type === 'call')).toBe(false)
  expect(decodePtcJsonWire((await h.run('await tools.echo({})', declarations)).value)).toBe(42)
  expect(h.seen.filter(item => item.type === 'call')).toHaveLength(1)
})

it.each(['resolve', 'reject'] as const)('rejects an unfinished binding once when a completed program receives a late %s', async (outcome) => {
  const h = await setup()
  const pending = Promise.withResolvers<BindingResult>()
  onTestFinished(() => { pending.resolve({ value: encodePtcJsonWire(null) }) })
  h.setCall(() => pending.promise)
  await h.run('let effects = []; void tools.echo({}).then(() => effects.push("then")).catch(() => effects.push("catch")).finally(() => effects.push("finally"));', [{ global: 'tools', names: ['echo'] }])
  if (outcome === 'resolve') pending.resolve({ value: encodePtcJsonWire(42) })
  else pending.reject(new Error('late failure'))
  await setImmediate()
  expect(decodePtcJsonWire((await h.run('effects')).value)).toEqual(['catch', 'finally'])
})

it.each([['resolve', 'repl'], ['reject', 'repl'], ['resolve', 'script'], ['reject', 'script']] as const)('revokes an awaiting program after a late %s in %s', async (outcome, format) => {
  const h = await setup(4096, undefined, format)
  const pending = Promise.withResolvers<BindingResult>()
  const started: PromiseWithResolvers<void> = Promise.withResolvers()
  onTestFinished(() => { pending.resolve({ value: encodePtcJsonWire(null) }) })
  h.setCall(() => { started.resolve(); return pending.promise })
  const declarations = [{ global: 'tools', names: ['echo'] }]
  await h.peer.revoke()
  const first = h.run('let kept = 42; let effects = []; try { await tools.echo({}); effects.push("then") } catch { effects.push("catch") } finally { effects.push("finally") }', declarations)
  await started.promise
  await h.peer.revoke()
  expect(await first).toEqual({})
  await h.peer.revoke()
  if (outcome === 'resolve') pending.resolve({ value: encodePtcJsonWire(42) })
  else pending.reject(new Error('late failure'))
  await setImmediate()
  expect(decodePtcJsonWire((await h.run('({ kept, effects })')).value)).toEqual({ kept: 42, effects: ['catch', 'finally'] })
  await h.peer.revoke()
  expect(decodePtcJsonWire((await h.run('kept + 1')).value)).toBe(43)
})

it.each(['repl', 'script'] as const)('rejects a binding result followed by revocation before %s user code resumes', async (format) => {
  const h = await setup(4096, undefined, format)
  const request = Promise.withResolvers<string>()
  const response = Promise.withResolvers<BindingResult>()
  h.setCall(() => response.promise)
  const wire = rawPeer(h.host, (message) => {
    if (typeof message === 'object' && message !== null && 'm' in message && message.m === 'invoke'
      && 'i' in message && typeof message.i === 'string') request.resolve(message.i)
  })
  const first = h.run('var effects = []; try { await tools.echo({}); effects.push("then") } catch { effects.push("catch") } finally { effects.push("finally") }', [{ global: 'tools', names: ['echo'] }])
  try {
    const id = await request.promise
    await Promise.all([
      wire.send({ t: 's', i: id, r: encodePtcJsonWire(42) }),
      wire.send({ t: 'q', m: 'revoke', a: [] }),
    ])
    expect(await first).toEqual({})
    expect(decodePtcJsonWire((await h.run('effects')).value)).toEqual(['catch', 'finally'])
  } finally {
    response.resolve({ value: encodePtcJsonWire(null) })
    wire.close()
    await first
  }
})

it.each(['repl', 'script'] as const)('keeps run pending until an arbitrary user Promise settles after %s revocation', async (format) => {
  const h = await setup(4096, undefined, format)
  const resume = Promise.withResolvers<undefined>()
  onTestFinished(() => { resume.resolve(undefined) })
  const started = Promise.withResolvers<undefined>()
  // A host-controlled Promise models asynchronous work outside the managed binding wait.
  Object.defineProperty(h.state, 'wait', { value: () => { started.resolve(undefined); return resume.promise } })
  const first = h.run('var mutation = 0; var serialized = 0; await process.wait(); mutation++; console.log("late"); ({ get value() { serialized++; return 1 } })')
  await started.promise
  const settled = vi.fn()
  void first.then(settled)
  await h.peer.revoke()
  await setImmediate()
  expect(settled).not.toHaveBeenCalled()
  await expect(h.peer.run('/', { code: '1', namespaces: [], maxOutputBytes: 1024, retainsState: true })).rejects.toThrow('overlapping PTC evaluation')
  resume.resolve(undefined)
  expect(await first).toEqual({})
  expect(decodePtcJsonWire((await h.run('({ mutation, serialized })')).value)).toEqual({ mutation: 1, serialized: 0 })
  expect(h.seen.filter(item => item.type === 'log')).toEqual([])
})

it.each([0, 1.5])('rejects an invalid control limit %s', async (limit) => {
  const stream = new PassThrough()
  try {
    await expect(runPersistentMain(stream, limit, { env: {}, stdout: { write: () => true }, stderr: { write: () => true }, chdir: () => {} })).rejects.toThrow('invalid control message limit')
  } finally { stream.destroy() }
})

it('shuts down an idle REPL without creating an evaluation', async () => {
  const h = await setup()
  await h.close()
  expect(h.seen).toEqual([])
})

it('ignores a REPL asynchronous diagnostic after its evaluation has completed', async () => {
  const h = await setup()
  await h.run('setImmediate(() => { throw new Error("completed callback") }); 1')
  await setImmediate()
  expect(decodePtcJsonWire((await h.run('2')).value)).toBe(2)
  expect(h.seen.filter(message => message.type === 'done')).toHaveLength(2)
})


it('routes process-level unhandledRejection and uncaughtException to active or next evaluation without crashing', async () => {
  const listeners = new Map<string, Set<(error: unknown) => void>>()
  const [child, host] = duplexPair()
  child.on('error', () => {})
  host.on('error', () => {})
  const state = {
    env: {}, stdout: { write: () => true }, stderr: { write: () => true }, chdir: () => {},
    on: (event: 'unhandledRejection' | 'uncaughtException', listener: (error: unknown) => void) => {
      let set = listeners.get(event)
      if (!set) { set = new Set(); listeners.set(event, set) }
      set.add(listener)
    },
    off: (event: 'unhandledRejection' | 'uncaughtException', listener: (error: unknown) => void) => { listeners.get(event)?.delete(listener) },
    emitProcessError: (event: 'unhandledRejection' | 'uncaughtException', error: unknown) => {
      for (const listener of listeners.get(event) ?? []) listener(error)
    },
  }
  const emitProcessError = state.emitProcessError
  const logs: string[] = []
  const ready = Promise.withResolvers<true>()
  const peer = createProcessRpc<ProgramMethods, HostMethods>(host, 4096, {
    ready: () => { ready.resolve(true) },
    invoke: async () => ({ value: encodePtcJsonWire(null) }),
    log: (text) => { logs.push(text) },
    image: () => {},
    outputLimit: () => {},
  }, ['revoke'], () => {})
  const main = runPersistentMain(child, 4096, state)
  try {
    await ready.promise
    // 1. A single oversized idle error fits within maxMessageBytes (including RPC envelope and JSON escapes) without protocol failure.
    emitProcessError('uncaughtException', new Error('"\n'.repeat(3000)))
    emitProcessError('uncaughtException', new Error('overflow-dropped'))
    const afterOversized = await peer.run('/', { code: '1 + 1', namespaces: [], maxOutputBytes: 8192, retainsState: true })
    expect(decodePtcJsonWire(afterOversized.value)).toBe(2)
    expect(logs.join('')).toContain('[background async error]')
    expect(logs.join('')).not.toContain('overflow-dropped')

    // 1b. Multiple smaller idle errors fit within the remaining budget, and overflow entries are dropped.
    logs.length = 0
    emitProcessError('unhandledRejection', new Error('idle boom'))
    emitProcessError('uncaughtException', new Error('x'.repeat(5000)))
    emitProcessError('uncaughtException', new Error('second-overflow'))
    const afterIdle = await peer.run('/', { code: '2 + 2', namespaces: [], maxOutputBytes: 8192, retainsState: true })
    expect(decodePtcJsonWire(afterIdle.value)).toBe(4)
    expect(logs.join('')).toContain('idle boom')
    expect(logs.join('')).toContain('x'.repeat(100))
    expect(logs.join('')).not.toContain('x'.repeat(5000))
    expect(logs.join('')).not.toContain('second-overflow')

    // 2. Active evaluation receives process-level async failure without ALS.
    const pending = peer.run('/', { code: 'await new Promise(() => {})', namespaces: [], maxOutputBytes: 4096, retainsState: true })
    await setImmediate()
    emitProcessError('unhandledRejection', new Error('active process rejection'))
    expect((await pending).error?.message).toContain('active process rejection')

    // 3. ALS-bound active failure settles, and reusable completed ALS-bound failure is buffered for the next call.
    logs.length = 0
    const alsActive = await peer.run('/', {
      code: 'setImmediate(() => process.emitProcessError("unhandledRejection", new Error("als active"))); await new Promise(() => {})',
      namespaces: [], maxOutputBytes: 4096, retainsState: true,
    })
    expect(alsActive.error?.message).toContain('als active')
    await peer.run('/', {
      code: 'let fire; globalThis.__fire = () => fire(); new Promise(r => { fire = r }).then(() => process.emitProcessError("unhandledRejection", new Error("als completed")))',
      namespaces: [], maxOutputBytes: 4096, retainsState: true,
    })
    await peer.run('/', { code: 'globalThis.__fire(); await new Promise(resolve => setImmediate(resolve))', namespaces: [], maxOutputBytes: 4096, retainsState: true })
    const afterCompleted = await peer.run('/', { code: '42', namespaces: [], maxOutputBytes: 4096, retainsState: true })
    expect(afterCompleted.error).toBeUndefined()
    expect(decodePtcJsonWire(afterCompleted.value)).toBe(42)
    expect(logs.join('')).toContain('[background async error]')
    expect(logs.join('')).toContain('als completed')

    // 4. Non-reusable completed ALS-bound failure is ignored and not buffered.
    logs.length = 0
    await peer.run('/', {
      code: 'setTimeout(() => process.emitProcessError("unhandledRejection", new Error("non-reusable completed")), 0)',
      namespaces: [], maxOutputBytes: 4096, retainsState: false,
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    await peer.run('/', { code: '1', namespaces: [], maxOutputBytes: 4096, retainsState: true })
    expect(logs.join('')).not.toContain('non-reusable completed')
  } finally {
    peer.$close()
    host.destroy()
    child.destroy()
    await main
    expect(listeners.get('unhandledRejection')?.size ?? 0).toBe(0)
    expect(listeners.get('uncaughtException')?.size ?? 0).toBe(0)
  }
})

it('throws for a host-revoked binding and runs user cleanup', async () => {
  const h = await setup()
  const invoked: PromiseWithResolvers<void> = Promise.withResolvers()
  h.setCall(async () => { invoked.resolve(); throw new Error('binding canceled by host') })
  const first = h.run('let resumed = false; try { await tools.echo({}); resumed = true } finally { resumed = true }', [{ global: 'tools', names: ['echo'] }])
  await invoked.promise
  expect((await first).error?.kind).toBe('exception')
  await h.peer.revoke()
  expect(decodePtcJsonWire((await h.run('resumed')).value)).toBe(true)
})
