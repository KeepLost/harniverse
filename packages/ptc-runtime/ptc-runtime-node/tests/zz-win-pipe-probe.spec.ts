import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Duplex, Readable, Writable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { it } from 'vitest'
import type { PtcBindingFunction, PtcBindingNamespace, PtcRunRequest, PtcRunResult } from '@deepseek-ai/dsh-ptc-runtime'
import { mountRuntime } from './setup.ts'

const windowsOnly = process.platform !== 'win32' && process.env.PROBE_FORCE !== '1'
const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => { setTimeout(() => { resolve() }, ms) })

// ---------------------------------------------------------------- real scenario

const REAL = {
  exact: 'void tools.enter({}); for (;;) {}',
  markers: 'const fs = await import("node:fs"); fs.writeSync(2, "A\\n"); void tools.enter({}); fs.writeSync(2, "B\\n"); for (;;) {}',
  awaited: 'await tools.enter({}); for (;;) {}',
  yield: 'void tools.enter({}); await new Promise((resolve) => setImmediate(resolve)); for (;;) {}',
  wait: 'void tools.enter({}); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); for (;;) {}',
} as const
type RealVariant = keyof typeof REAL
const REAL_SCALE = Number(process.env.PROBE_REAL_SCALE ?? 1)
const REAL_ROUNDS: Record<RealVariant, number> = { exact: 150, markers: 150, awaited: 150, yield: 100, wait: 100 }
const roundsOf = (variant: RealVariant): number => Math.max(1, Math.ceil(REAL_ROUNDS[variant] * REAL_SCALE))

interface WorkerView {
  ready: boolean
  controlFailure: string | undefined
  stderr: string
  exitOutcome: unknown
  active?: { completion?: unknown }
  handle?: { pid: number; control?: Duplex; stdout?: Readable; stderr?: Readable }
}
interface RuntimeInternals { execution?: { workers?: Set<WorkerView> } }

function bindings(functions: Record<string, PtcBindingFunction>): PtcBindingNamespace[] {
  return [{ global: 'tools', functions, errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' } }]
}

async function realRound(variant: RealVariant): Promise<{ outcome: string; report: string }> {
  const root = await mkdtemp(join(homedir(), '.dsh-node-runtime-probe-'))
  const cwd = join(root, 'workspace')
  await mkdir(cwd)
  const ctx = new Context()
  const { runtime } = await mountRuntime(ctx, {}, { mode: 'danger-full-access', workspaceRoot: cwd })
  const run = (request: PtcRunRequest) => runtime.run(runtime.resolve(request))
  const worker = (): WorkerView | undefined => [...(runtime as unknown as RuntimeInternals).execution?.workers ?? []][0]
  const entered = Promise.withResolvers<undefined>()
  const controller = new AbortController()
  const started = performance.now()
  const trace: string[] = []
  const mark = (note: string): void => { trace.push(`${(performance.now() - started).toFixed(0)}ms ${note}`) }
  const show = (chunk: Buffer): string => JSON.stringify(chunk.toString().slice(0, 90))
  const active = run({ program: process.env.PROBE_MISS ? 'for (;;) {}' : REAL[variant], signal: controller.signal, bindings: bindings({ enter: async () => { entered.resolve(undefined); return null } }) })
  // Attach before the child's first message: the worker exists before its process spawns.
  for (let tries = 0; tries < 500; tries++) {
    const handle = worker()?.handle
    if (handle?.control) {
      handle.control.on('data', (chunk: Buffer) => { mark(`rx ${show(chunk)}`) })
      type Write = (chunk: unknown, ...rest: unknown[]) => boolean
      const write = handle.control.write.bind(handle.control) as unknown as Write
      handle.control.write = ((chunk: unknown, ...rest: unknown[]) => {
        mark(`tx ${JSON.stringify(String(chunk).slice(0, 90))}`)
        return write(chunk, ...rest)
      }) as typeof handle.control.write
      handle.stdout?.on('data', (chunk: Buffer) => { mark(`out ${JSON.stringify(chunk.toString().slice(0, 50))}`) })
      handle.stderr?.on('data', (chunk: Buffer) => { mark(`err ${JSON.stringify(chunk.toString().slice(0, 50))}`) })
      break
    }
    await sleep(1)
  }
  let settled: string | undefined
  void active.then((result: PtcRunResult) => { settled = JSON.stringify(result).slice(0, 400) }, (error: unknown) => { settled = `rejected ${String(error)}` })
  let outcome = 'missing'
  await Promise.race([
    entered.promise.then(() => { outcome = 'entered' }),
    active.then(() => { if (outcome === 'missing') outcome = 'ended' }, () => { if (outcome === 'missing') outcome = 'ended' }),
    sleep(2000),
  ])
  // A binding that arrives late is a slow program, not a lost message.
  if (outcome === 'missing') await Promise.race([entered.promise.then(() => { outcome = 'late' }), sleep(8000)])
  if (outcome === 'entered') {
    controller.abort('stop')
    await active
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
    return { outcome: 'entered', report: '' }
  }
  // The abort below settles the run; snapshot what was observed before it.
  const final = outcome
  const state = worker()
  const dispatched = state?.active?.completion !== undefined
  controller.abort('probe')
  const after = await Promise.race([active, sleep(8000)])
  const report = [
    `-- ${variant}: ${final} ready=${state?.ready} dispatched=${dispatched} pid=${state?.handle?.pid}`,
    `settled=${settled} controlFailure=${state?.controlFailure} exit=${JSON.stringify(state?.exitOutcome)} after=${after ? JSON.stringify(after.error) : 'pending'}`,
    `stderr=${JSON.stringify((state?.stderr ?? '').slice(0, 160))}`,
    ...trace,
  ].join('\n')
  await ctx.fiber.dispose()
  await rm(root, { recursive: true, force: true })
  return { outcome: final, report }
}

it.skipIf(windowsOnly)('probe: the real cancel scenario with an early control trace', async () => {
  const summary: string[] = [`node=${process.version} ${process.platform}`]
  const reports: string[] = []
  for (const variant of Object.keys(REAL) as RealVariant[]) {
    const counts: Record<string, number> = {}
    for (let i = 0; i < roundsOf(variant); i++) {
      const { outcome, report } = await realRound(variant)
      counts[outcome] = (counts[outcome] ?? 0) + 1
      if (outcome !== 'entered') reports.push(report)
    }
    summary.push(`PROBE real ${variant} ${roundsOf(variant)} ${JSON.stringify(counts)}`)
  }
  // The gate prints a passing test's output nowhere; a failing assertion is the only channel.
  throw new Error([...summary, ...reports].join('\n'))
}, 1800_000)

// ---------------------------------------------------------------- minimal scenario

type Variant = 'base' | 'hide' | 'realistic'
const READY = '{"t":"q","m":"ready"}\n'
const INVOKE = '{"t":"q","m":"invoke","a":["tools","enter",{}],"i":"1"}\n'
const RUN = `{"t":"q","m":"run","a":["${'x'.repeat(400)}"],"i":"2"}\n`

function source(variant: Variant): string {
  const compile = [
    'const AsyncFunction = (async () => {}).constructor;',
    `const fn = new AsyncFunction('tools', ${JSON.stringify('void tools.enter({}); for (;;) {}')});`,
    'fn({ enter: () => sock.write(invoke) });',
  ]
  const program = variant === 'realistic' ? compile : ['sock.write(invoke); for (;;) {}']
  const lines = [
    variant === 'realistic' ? 'process.emitWarning(\'probe\');' : '',
    'const net = await import(\'node:net\');',
    'const sock = new net.Socket({ fd: 7, readable: true, writable: true, allowHalfOpen: true });',
    `sock.write(${JSON.stringify(READY)});`,
    'sock.once(\'data\', async () => {',
    `  const invoke = ${JSON.stringify(INVOKE)};`,
    ...program.map(line => `  ${line}`),
    '});',
  ]
  return lines.filter(Boolean).join('\n')
}

async function round(variant: Variant): Promise<string> {
  const realistic = variant === 'realistic'
  const args = realistic ? ['--experimental-vm-modules', '--max-old-space-size=512', '--input-type=module', '--eval', source(variant)] : ['--input-type=module', '--eval', source(variant)]
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', realistic ? 'pipe' : 'ignore', realistic ? 'pipe' : 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'overlapped'],
    env: {}, windowsHide: variant !== 'base', cwd: homedir(),
  })
  child.stdout?.resume()
  child.stderr?.resume()
  // Node's type declaration names only the first five descriptor slots.
  const streams = child.stdio as ReadonlyArray<Readable | Writable | null | undefined>
  const control = streams[7] as Duplex | undefined
  if (!control) throw new Error('expected the overlapped control pipe')
  control.setEncoding('utf8')
  let text = ''
  let sent = false
  const done = Promise.withResolvers<string>()
  control.on('data', (chunk: string) => {
    text += chunk
    if (!sent && text.includes('"ready"')) {
      sent = true
      control.write(RUN)
    }
    if (text.includes('"invoke"')) done.resolve('invoke')
  })
  control.on('error', () => { done.resolve('error') })
  const timer = setTimeout(() => { done.resolve(sent ? 'missing-after-run' : 'missing-no-ready') }, 1500)
  const outcome = await done.promise
  clearTimeout(timer)
  control.destroy()
  child.kill()
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => {
      child.once('exit', () => { resolve() })
    })
  }
  return outcome
}

it.skipIf(windowsOnly)('probe: the minimal shape drawn toward the real child', async () => {
  const rounds = Number(process.env.PROBE_ROUNDS ?? 100)
  const summary: string[] = [`node=${process.version} ${process.platform} rounds=${rounds}`]
  for (const variant of ['base', 'hide', 'realistic'] as const satisfies Variant[]) {
    const counts: Record<string, number> = {}
    for (let i = 0; i < rounds; i++) {
      const outcome = await round(variant)
      counts[outcome] = (counts[outcome] ?? 0) + 1
    }
    summary.push(`PROBE minimal ${variant} ${JSON.stringify(counts)}`)
  }
  throw new Error(summary.join('\n'))
}, 900_000)
