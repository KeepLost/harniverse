import { spawn } from 'node:child_process'
import type { Duplex, Readable, Writable } from 'node:stream'
import { it } from 'vitest'

type Variant = 'hot' | 'idle' | 'yield' | 'blocking' | 'marker' | 'sync'

const READY = '{"t":"q","m":"ready"}\n'
const INVOKE = '{"t":"q","m":"invoke","a":["tools","enter",{}],"i":"1"}\n'
const RUN = '{"t":"q","m":"run","a":[],"i":"2"}\n'

function source(variant: Variant): string {
  const afterWrite = {
    hot: 'for (;;) {}',
    idle: 'await new Promise(() => {})',
    yield: 'await new Promise((resolve) => setImmediate(resolve)); for (;;) {}',
    blocking: 'for (;;) {}',
    marker: "fs.writeSync(2, 'passed\\n'); for (;;) {}",
    sync: 'fs.writeSync(7, invoke); for (;;) {}',
  }[variant]
  const lines = [
    'const net = await import(\'node:net\');',
    'const fs = await import(\'node:fs\');',
    'const sock = new net.Socket({ fd: 7, readable: true, writable: true, allowHalfOpen: true });',
    variant === 'blocking' ? 'sock._handle.setBlocking(true);' : '',
    `sock.write(${JSON.stringify(READY)});`,
    'sock.once(\'data\', async () => {',
    `  const invoke = ${JSON.stringify(INVOKE)};`,
    variant === 'sync' ? '' : '  sock.write(invoke);',
    `  ${afterWrite}`,
    '});',
  ]
  return lines.filter(Boolean).join('\n')
}

async function round(variant: Variant): Promise<string> {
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
  const errors: string[] = []
  child.stderr?.on('data', (chunk: Buffer) => {
    if (chunk.includes('passed')) marker = true
  })
  const done = Promise.withResolvers<string>()
  const received = (): string => text.includes('"invoke"') ? 'invoke' : sent ? 'timeout-after-run' : 'timeout-no-ready'
  control.on('data', (chunk: string) => {
    text += chunk
    if (!sent && text.includes('"ready"')) {
      sent = true
      control.write(RUN)
    }
    if (text.includes('"invoke"')) done.resolve('invoke')
  })
  control.on('error', (error: Error) => { errors.push(error.message) })
  const timer = setTimeout(() => { done.resolve('missing') }, 400)
  const outcome = await done.promise
  clearTimeout(timer)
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
  if (outcome === 'invoke') return 'invoke'
  return `${outcome}:${received()}${late ? ':late' : ''}${marker ? ':marker' : ''}${errors.length ? `:error(${errors.join(';')})` : ''}`
}

it.skipIf(process.platform !== 'win32' && process.env.PROBE_FORCE !== '1')('probe: unawaited control write followed by a hot loop', async () => {
  const rounds = Number(process.env.PROBE_ROUNDS ?? 50)
  for (const variant of ['hot', 'idle', 'yield', 'blocking', 'marker', 'sync'] as const satisfies Variant[]) {
    const counts: Record<string, number> = {}
    for (let i = 0; i < rounds; i++) {
      const outcome = await round(variant)
      counts[outcome] = (counts[outcome] ?? 0) + 1
    }
    console.log(`PROBE ${variant} ${JSON.stringify(counts)} node=${process.version} ${process.platform}`)
  }
}, 900_000)
