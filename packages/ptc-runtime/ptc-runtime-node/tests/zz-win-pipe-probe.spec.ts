import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Duplex, Readable, Writable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { it } from 'vitest'
import type { PtcBindingFunction, PtcBindingNamespace, PtcRunRequest } from '@deepseek-ai/dsh-ptc-runtime'
import { mountRuntime } from './setup.ts'

type Variant = 'hot' | 'idle' | 'yield' | 'blocking' | 'marker' | 'sync' | 'buffer' | 'prepared' | 'first'

const READY = '{"t":"q","m":"ready"}\n'
const PREPARED = '{"t":"q","m":"prepared"}\n'
const INVOKE = '{"t":"q","m":"invoke","a":["tools","enter",{}],"i":"1"}\n'
const RUN = '{"t":"q","m":"run","a":[],"i":"2"}\n'
const windowsOnly = process.platform !== 'win32' && process.env.PROBE_FORCE !== '1'

function source(variant: Variant): string {
  const afterWrite = {
    hot: 'for (;;) {}',
    idle: 'await new Promise(() => {})',
    yield: 'await new Promise((resolve) => setImmediate(resolve)); for (;;) {}',
    blocking: 'for (;;) {}',
    marker: "fs.writeSync(2, 'passed\\n'); for (;;) {}",
    sync: 'fs.writeSync(7, invoke); for (;;) {}',
    buffer: 'sock.write(Buffer.from(invoke)); for (;;) {}',
    prepared: 'for (;;) {}',
    first: 'for (;;) {}',
  }[variant]
  const announce = variant === 'first'
    ? ''
    : variant === 'prepared'
      ? `sock.write(${JSON.stringify(READY)}, () => { sock.write(${JSON.stringify(PREPARED)}); });`
      : `sock.write(${JSON.stringify(READY)});`
  const lines = [
    'const net = await import(\'node:net\');',
    'const fs = await import(\'node:fs\');',
    'const sock = new net.Socket({ fd: 7, readable: true, writable: true, allowHalfOpen: true });',
    variant === 'blocking' ? 'sock._handle.setBlocking(true);' : '',
    announce,
    'sock.once(\'data\', async () => {',
    `  const invoke = ${JSON.stringify(INVOKE)};`,
    variant === 'sync' || variant === 'buffer' ? '' : '  sock.write(invoke);',
    `  ${afterWrite}`,
    '});',
  ]
  return lines.filter(Boolean).join('\n')
}

async function round(variant: Variant): Promise<{ outcome: string; waited: number }> {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', source(variant)], {
    stdio: ['ignore', 'ignore', 'pipe', 'ignore', 'ignore', 'ignore', 'ignore', 'overlapped'], env: {},
  })
  // Node's type declaration names only the first five descriptor slots.
  const streams = child.stdio as ReadonlyArray<Readable | Writable | null | undefined>
  const control = streams[7] as Duplex | undefined
  if (!control) throw new Error('expected the overlapped control pipe')
  control.setEncoding('utf8')
  let text = ''
  let sent = false
  let marker = false
  let sentAt = 0
  const errors: string[] = []
  child.stderr?.on('data', (chunk: Buffer) => {
    if (chunk.includes('passed')) marker = true
  })
  const done = Promise.withResolvers<string>()
  const received = (): string => text.includes('"invoke"') ? 'invoke' : sent ? 'timeout-after-run' : `timeout-${variant === 'prepared' ? 'no-prepared' : 'no-ready'}`
  const send = (): void => {
    if (sent) return
    sent = true
    sentAt = performance.now()
    control.write(RUN)
  }
  control.on('data', (chunk: string) => {
    text += chunk
    if (variant === 'prepared' ? text.includes('"prepared"') : text.includes('"ready"')) send()
    if (text.includes('"invoke"')) done.resolve('invoke')
  })
  control.on('error', (error: Error) => { errors.push(error.message) })
  const unscheduled = setTimeout(() => { done.resolve('missing') }, variant === 'first' ? 700 : 400)
  if (variant === 'first') setTimeout(() => { send() }, 150)
  const outcome = await done.promise
  clearTimeout(unscheduled)
  const waited = sentAt === 0 ? -1 : performance.now() - sentAt
  let late = false
  if (outcome === 'missing') {
    await new Promise<void>((resolve) => {
      const extra = setTimeout(() => { resolve() }, 2000)
      control.on('data', () => {
        if (!text.includes('"invoke"')) return
        late = true
        clearTimeout(extra)
        resolve()
      })
    })
  }
  control.destroy()
  child.kill()
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => {
      child.once('exit', () => { resolve() })
    })
  }
  if (outcome === 'invoke') return { outcome, waited }
  const suffix = `${received()}${late ? ':late' : ''}${marker ? ':marker' : ''}${errors.length ? `:error(${errors.join(';')})` : ''}`
  return { outcome: `missing:${suffix}`, waited }
}

it.skipIf(windowsOnly)('probe: unawaited control write followed by a hot loop', async () => {
  const rounds = Number(process.env.PROBE_ROUNDS ?? 60)
  const summary: string[] = [`node=${process.version} ${process.platform} rounds=${rounds}`]
  for (const variant of ['hot', 'idle', 'yield', 'blocking', 'marker', 'sync', 'buffer', 'prepared', 'first'] as const satisfies Variant[]) {
    const counts: Record<string, number> = {}
    let totalWaited = 0
    let arrived = 0
    for (let i = 0; i < rounds; i++) {
      const { outcome, waited } = await round(variant)
      counts[outcome] = (counts[outcome] ?? 0) + 1
      if (outcome === 'invoke') {
        arrived += 1
        totalWaited += waited
      }
    }
    summary.push(`PROBE ${variant} ${JSON.stringify(counts)} meanRunToInvoke=${arrived ? Math.round(totalWaited / arrived) : -1}ms`)
  }
  // The gate prints a passing test's output nowhere; a failing assertion is the only channel.
  throw new Error(summary.join('\n'))
}, 900_000)

interface WorkerView {
  ready: boolean
  controlFailure: string | undefined
  stderr: string
  exitOutcome: unknown
  active?: { completion?: unknown }
  handle?: { pid: number; control?: Duplex }
}

interface RuntimeInternals { execution?: { workers?: Set<WorkerView> } }

function bindings(functions: Record<string, PtcBindingFunction>): PtcBindingNamespace[] {
  return [{ global: 'tools', functions, errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' } }]
}

it.skipIf(windowsOnly)('probe: the real cancel scenario with a host-side control trace', async () => {
  const rounds = Number(process.env.PROBE_REAL_ROUNDS ?? 60)
  const misses: string[] = []
  let arrived = 0
  for (let i = 0; i < rounds; i++) {
    const root = await mkdtemp(join(homedir(), '.dsh-node-runtime-probe-'))
    const cwd = join(root, 'workspace')
    await mkdir(cwd)
    const ctx = new Context()
    const { runtime } = await mountRuntime(ctx, {}, { mode: 'danger-full-access', workspaceRoot: cwd })
    const run = (request: PtcRunRequest) => runtime.run(runtime.resolve(request))
    const entered = Promise.withResolvers<undefined>()
    const controller = new AbortController()
    const started = performance.now()
    const trace: string[] = []
    const mark = (note: string): void => { trace.push(`${(performance.now() - started).toFixed(1)}ms ${note}`) }
    const active = run({
      ...(i % 2 ? { timeoutMs: null } : {}), program: 'void tools.enter({}); for (;;) {}', signal: controller.signal,
      bindings: bindings({ enter: async () => { entered.resolve(undefined); return null } }),
    })
    await new Promise<void>((resolve) => { setImmediate(() => { resolve() }) })
    const worker = [...(runtime as unknown as RuntimeInternals).execution?.workers ?? []][0]
    const control = worker?.handle?.control
    let settled: string | undefined
    void active.then((result) => { settled = JSON.stringify(result).slice(0, 400) }, (error: unknown) => { settled = `rejected ${String(error)}` })
    control?.on('data', (chunk: Buffer) => { mark(`rx ${JSON.stringify(chunk.toString().slice(0, 70))}`) })
    if (control) {
      type Write = (chunk: unknown, ...rest: unknown[]) => boolean
      const write = control.write.bind(control) as unknown as Write
      control.write = ((chunk: unknown, ...rest: unknown[]) => {
        mark(`tx ${JSON.stringify(String(chunk).slice(0, 70))}`)
        return write(chunk, ...rest)
      }) as typeof control.write
    }
    let outcome: string = 'missing'
    await Promise.race([
      entered.promise.then(() => { outcome = 'entered' }),
      active.then(() => { outcome = 'ended' }, () => { outcome = 'ended' }),
      new Promise<void>((resolve) => { setTimeout(() => { resolve() }, 1500) }),
    ])
    if (outcome === 'entered') {
      arrived += 1
      controller.abort('stop')
      await active
    } else {
      misses.push([
        `#${i} variant=${i % 2 ? 'null' : 'default'} outcome=${outcome} pid=${worker?.handle?.pid} ready=${worker?.ready} dispatched=${worker?.active?.completion !== undefined}`,
        `settled=${settled} controlFailure=${worker?.controlFailure} exit=${JSON.stringify(worker?.exitOutcome)} stderr=${JSON.stringify((worker?.stderr ?? '').slice(0, 200))}`,
        ...trace,
      ].join('\n'))
      controller.abort('probe')
      await Promise.race([active, new Promise<void>((resolve) => { setTimeout(() => { resolve() }, 5000) })])
    }
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
  if (misses.length) throw new Error(`PROBE real misses ${misses.length}/${rounds}\n${misses.join('\n')}`)
  console.log(`PROBE real {"entered":${arrived}}`)
}, 900_000)
