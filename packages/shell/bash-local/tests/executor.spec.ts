import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocalBashExecutor, bashOutputDecoding } from '@deepseek-ai/dsh-bash-local'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type {
  SubprocessHandle, SubprocessOutputReader, SubprocessSpawnSpec, SubprocessTerminalHandle, SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { commandShellArgv, defaultCommandShellPath } from '@deepseek-ai/dsh-shell'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type { ShellProcess } from '@deepseek-ai/dsh-shell'

const spillDir = mkdtempSync(join(tmpdir(), 'dsh-bash-exec-spec-'))

/** A remote-world provider: only its locality fact is ever observed here. */
class RemoteWorldRuntime extends SubprocessRuntime {
  override get locality(): 'local' | 'remote' { return 'remote' }

  override resolveExecutable(command: string): Promise<string> {
    return Promise.resolve(`/machine/${command}`)
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    throw new Error(`unexpected spawn: ${spec.argv.join(' ')}`)
  }

  override spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    return Promise.reject(new Error(`unexpected terminal: ${spec.argv.join(' ')}`))
  }
}

/** A provider whose readers page only where a test asks, so the executor's stream exposure is observable. */
class PagingControlledRuntime extends SubprocessRuntime {
  constructor(ctx: Context, private readonly paging: { stdout: boolean; stderr: boolean }, private readonly outcome: 'exit' | 'kill' | 'spawn-failure' = 'exit') {
    super(ctx)
  }

  override resolveExecutable(command: string): Promise<string> { return Promise.resolve(command) }

  override spawnTerminal(): Promise<never> { throw new Error('bash-local spawns pipes, never terminals') }

  override spawn(_spec: SubprocessSpawnSpec): SubprocessHandle {
    // A "kill" outcome stays pending until terminate() settles it with a signal death.
    const settled = Promise.withResolvers<{ exitCode: number | null; signal: NodeJS.Signals | null }>()
    if (this.outcome === 'exit') settled.resolve({ exitCode: 0, signal: null })
    const reader = (pages: boolean): SubprocessOutputReader => ({
      readFrom: fromByte => ({ text: 'out\n'.slice(fromByte), lossy: false, nextOffset: 4 }),
      ...pages ? { totalBytes: () => 4, readPage: async () => null } : {},
    })
    return {
      pid: -1,
      control: undefined,
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      collected: { stdout: reader(this.paging.stdout), stderr: reader(this.paging.stderr) },
      done: this.outcome === 'spawn-failure' ? Promise.reject(new Error('spawn failed: ENOENT')) : settled.promise,
      terminate: () => { settled.resolve({ exitCode: null, signal: 'SIGKILL' }) },
      waitForExit: async () => true,
    }
  }
}

async function setup(config: ConstructorParameters<typeof LocalBashExecutor>[1] = {}) {
  const ctx = new Context()
  await ctx.plugin(LocalSubprocessRuntime)
  ;(ctx.subprocess as LocalSubprocessRuntime).internals = { spillDir }
  // A short kill grace via the REAL config path, so escalation tests stay fast.
  await ctx.plugin(LocalBashExecutor, { graceMs: 200, ...config })
  const bash = ctx.shell as LocalBashExecutor
  return { ctx, bash }
}

/**
 * Poll a handle's consuming readOutput until the ACCUMULATED delta contains
 * `expected`; returns the accumulation (reads never re-deliver, so the caller
 * gets everything produced up to the match).
 */
async function readUntil(proc: ShellProcess, expected: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let all = ''
  while (Date.now() < deadline) {
    all += proc.readOutput().delta
    if (all.includes(expected)) return all
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`process output did not include ${JSON.stringify(expected)}; accumulated ${JSON.stringify(all)}`)
}

/**
 * Poll one non-consuming cursor until the ACCUMULATED delta contains
 * `expected`; the cursor never consumes, so the caller reads what it needs.
 */
async function tapUntil(proc: ShellProcess, expected: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let all = ''
  while (Date.now() < deadline) {
    all += proc.tapOutput!().delta
    if (all.includes(expected)) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`tapped output did not include ${JSON.stringify(expected)}; accumulated ${JSON.stringify(all)}`)
}

/** The paged complete-output streams a handle must expose; fails the test when the handle offers none. */
function pagedStreams(proc: ShellProcess): NonNullable<ReturnType<NonNullable<ShellProcess['outputStreams']>>> {
  const streams = proc.outputStreams?.()
  if (streams === undefined) throw new Error('the handle exposes no complete-output stream')
  return streams
}

/** The concatenation of every spill file, in byte order. */
function spillContent(paths: readonly string[]): string {
  return paths.map(path => readFileSync(path, 'utf8')).join('')
}

/** 40 numbered lines of 9 bytes on each stream: 360 bytes, five spill files at a cap of 80. */
const SPILLED_LINES = 'for i in $(seq 1 40); do printf "out-%04d\\n" $i; done'
const numbered = (prefix: string): string => Array.from({ length: 40 }, (_, index) => `${prefix}-${String(index + 1).padStart(4, '0')}\n`).join('')


describe('bashOutputDecoding (pure)', () => {
  it('decodes a legacy-locale stream through its charset', () => {
    expect(bashOutputDecoding({ LC_ALL: 'zh_CN.GBK' })).toEqual({ kind: 'mixed', legacy: ['gb18030'] })
    expect(bashOutputDecoding({ LANG: 'ja_JP.eucJP' })).toEqual({ kind: 'mixed', legacy: ['eucjp'] })
  })

  it('keeps plain UTF-8 for UTF-8, C, and unset locales (byte-identical output)', () => {
    expect(bashOutputDecoding({ LC_ALL: 'en_US.UTF-8' })).toEqual({ kind: 'utf-8' })
    expect(bashOutputDecoding({ LANG: 'C' })).toEqual({ kind: 'utf-8' })
    expect(bashOutputDecoding({})).toEqual({ kind: 'utf-8' })
  })
})

describe('LocalBashExecutor.resolve workdir worlds', () => {
  it('refuses the host workdir fallback in a remote execution world', async () => {
    const ctx = new Context()
    await ctx.plugin(RemoteWorldRuntime)
    await ctx.plugin(LocalBashExecutor, { graceMs: 200, cwd: '/host/workspace' })
    const bash = ctx.shell as LocalBashExecutor
    // Neither the configured host cwd nor process.cwd() names a directory in
    // the remote world, so a missing workdir must fail loudly instead.
    expect(() => bash.resolve({ command: 'pwd' })).toThrow('remote execution world')
    expect(bash.resolve({ command: 'pwd', workdir: '/machine/work' }).workdir).toBe('/machine/work')
    await ctx.fiber.dispose()
  })

  it('keeps the configured host workdir in a local execution world', async () => {
    const { bash, ctx } = await setup({ cwd: '/host/workspace' })
    expect(bash.resolve({ command: 'pwd' }).workdir).toBe('/host/workspace')
    await ctx.fiber.dispose()
  })
})

describe('LocalBashExecutor.run', () => {
  it('selects zsh directly on macOS and keeps bash on Linux', () => {
    expect(defaultCommandShellPath('darwin')).toBe('/bin/zsh')
    expect(defaultCommandShellPath('linux')).toBe('bash')
    expect(commandShellArgv('printf ok', 'darwin')).toEqual(['/bin/zsh', '-c', 'printf ok'])
    expect(commandShellArgv('printf ok', 'linux')).toEqual(['bash', '-c', 'printf ok'])
  })

  it('runs commands in the host platform default shell', async () => {
    const { bash } = await setup()
    const result = await bash.run(bash.resolve({ command: 'printf "%s" "${ZSH_VERSION:+zsh}${BASH_VERSION:+bash}"' }))
    expect(result.stdout.text).toBe(process.platform === 'darwin' ? 'zsh' : 'bash')
  })

  it('inherits the ambient environment verbatim, confined or not: the shell is the user\'s shell in every mode', async () => {
    const { bash } = await setup()
    const previous = process.env.BASH_LOCAL_TEST_TOKEN
    process.env.BASH_LOCAL_TEST_TOKEN = 'ambient-inheritance'
    try {
      const command = 'printf %s "${BASH_LOCAL_TEST_TOKEN-unset}"'
      const plain = await bash.run(bash.resolve({ command }))
      const confined = await bash.run(bash.resolve({
        command,
        sandboxPolicy: { mode: 'workspace-write', workspaceRoot: process.cwd() },
      }))
      expect([plain.stdout.text, confined.stdout.text]).toEqual(['ambient-inheritance', 'ambient-inheritance'])
    } finally {
      if (previous === undefined) delete process.env.BASH_LOCAL_TEST_TOKEN
      else process.env.BASH_LOCAL_TEST_TOKEN = previous
    }
  })

  it('runs the spec-materialized executable and never re-resolves it through PATH', async () => {
    const { bash } = await setup()
    const result = await bash.run(bash.resolve({ command: 'printf %s "$0"', shellPath: '/bin/sh' }))
    expect(result.stdout.text).toBe('/bin/sh')
    expect(bash.resolve({ command: 'x', shellPath: '/bin/sh' }).shellPath).toBe('/bin/sh')
  })

  it('runs a configured command shell over the platform default, and a spec materialization over both', async () => {
    const { bash } = await setup({ commandShellPath: '/bin/sh' })
    const configured = await bash.run(bash.resolve({ command: 'printf %s "$0"' }))
    expect(configured.stdout.text).toBe('/bin/sh')
    const materialized = await bash.run(bash.resolve({ command: 'printf %s "$0"', shellPath: '/bin/bash' }))
    expect(materialized.stdout.text).toBe('/bin/bash')
  })

  it('defaults foreground timeout to 60_000 ms and reports live timeoutLimits', async () => {
    const { bash, ctx } = await setup()
    expect(bash.config.timeoutMs).toBe(60_000)
    expect(bash.config.maxTimeoutMs).toBe(600_000)
    expect(bash.resolve({ command: 'true' }).timeoutMs).toBe(60_000)
    expect(bash.timeoutLimits()).toEqual({ defaultMs: 60_000, maxMs: 600_000 })
    await ctx.fiber.dispose()

    const custom = await setup({ timeoutMs: 15_000, maxTimeoutMs: 90_000 })
    expect(custom.bash.timeoutLimits()).toEqual({ defaultMs: 15_000, maxMs: 90_000 })
    await custom.ctx.fiber.dispose()
  })

  it('carries optional correlation and limits verbatim through resolve and spawn', async () => {
    const { bash, ctx } = await setup()
    const correlation = { sessionId: 'sess-1', commandId: 'cmd-1', kind: 'shell' as const }
    const limits = { maxMemoryBytes: 512 * 1024 * 1024 }
    const spec = bash.resolve({ command: 'true', correlation, limits })
    expect(spec.correlation).toEqual(correlation)
    expect(spec.limits).toEqual(limits)
    const result = await bash.run(spec)
    expect(result.exitCode).toBe(0)
    await ctx.fiber.dispose()
  })

  it('resolves with output and the effective timeout', async () => {
    const { bash } = await setup({ timeoutMs: 5_000 })
    const result = await bash.run(bash.resolve({ command: 'echo hi' }))
    expect(result.exitCode).toBe(0)
    expect(result.stdout.text).toBe('hi\n')
    expect(result.timeoutMs).toBe(5_000)
  })

  it('uses config cwd, overridable per call', async () => {
    const { bash } = await setup({ cwd: '/tmp' })
    const fromConfig = await bash.run(bash.resolve({ command: 'pwd' }))
    expect(fromConfig.stdout.text.trim()).toMatch(/\/tmp$/)
    const fromCall = await bash.run(bash.resolve({ command: 'pwd', workdir: '/' }))
    expect(fromCall.stdout.text.trim()).toBe('/')
  })

  it('defaults cwd to process.cwd()', async () => {
    const { bash } = await setup()
    const result = await bash.run(bash.resolve({ command: 'pwd' }))
    expect(result.stdout.text.trim()).toBe(process.cwd())
  })

  it('caps per-call timeouts at maxTimeoutMs', async () => {
    const { bash } = await setup({ timeoutMs: 1_000, maxTimeoutMs: 2_000 })
    const result = await bash.run(bash.resolve({ command: 'true', timeoutMs: 99_999 }))
    expect(result.timeoutMs).toBe(2_000)
  })

  it('rejects invalid numeric config and timeout overrides', async () => {
    await expect(setup({ timeoutMs: Number.NaN })).rejects.toThrow(/timeoutMs/)
    await expect(setup({ maxTimeoutMs: 0 })).rejects.toThrow(/maxTimeoutMs/)
    await expect(setup({ maxOutputBytes: -1 })).rejects.toThrow(/maxOutputBytes/)
    await expect(setup({ maxSpillBytes: 0 })).rejects.toThrow(/maxSpillBytes/)
    await expect(setup({ graceMs: 0 })).rejects.toThrow(/graceMs/)
    await expect(setup({ graceMs: MAX_TIMER_DELAY_MS + 1 }))
      .rejects.toThrow(`graceMs must be no greater than ${MAX_TIMER_DELAY_MS}`)

    const { bash } = await setup()
    expect(() => bash.resolve({ command: 'true', timeoutMs: Number.NaN })).toThrow(/request\.timeoutMs/)
    expect(() => bash.resolve({ command: 'true', timeoutMs: -1 })).toThrow(/request\.timeoutMs/)
    expect(() => bash.resolve({ command: 'true', stdoutMaxBytes: Number.NaN })).toThrow(/request\.stdoutMaxBytes/)
    expect(() => bash.resolve({ command: 'true', stdoutMaxBytes: -1 })).toThrow(/request\.stdoutMaxBytes/)
  })

  it('defaults stdoutMaxBytes to maxOutputBytes and lets foreground callers raise stdout only', async () => {
    const { bash } = await setup({ maxOutputBytes: 100 })
    expect(bash.resolve({ command: 'true' }).stdoutMaxBytes).toBe(100)

    const result = await bash.run(bash.resolve({
      command: 'printf "%.0sx" $(seq 1 500); printf "%.0se" $(seq 1 500) >&2',
      stdoutMaxBytes: 500,
    }))

    expect(result.stdout.truncated).toBe(false)
    expect(result.stdout.text).toBe('x'.repeat(500))
    expect(result.stderr.truncated).toBe(true)
    expect(result.stderr.text.length).toBeLessThanOrEqual(100)
  })

  it('per-call timeout takes precedence under the cap and kills on expiry', async () => {
    const { bash } = await setup({ timeoutMs: 60_000 })
    const result = await bash.run(bash.resolve({ command: 'sleep 60', timeoutMs: 100 }))
    expect(result.timedOut).toBe(true)
    // Mutually exclusive: a timeout classifies as timedOut, never also aborted.
    expect(result.aborted).toBe(false)
    expect(result.timeoutMs).toBe(100)
  })

  it('propagates abort signals', async () => {
    const { bash } = await setup()
    const controller = new AbortController()
    const pending = bash.run(bash.resolve({ command: 'sleep 60', signal: controller.signal }))
    setTimeout(() => { controller.abort() }, 50)
    const result = await pending
    expect(result.aborted).toBe(true)
    // Mutually exclusive: an upstream cancel classifies as aborted, never also timedOut.
    expect(result.timedOut).toBe(false)
  })

  it('classifies a self-killed command as neither timed out nor aborted', async () => {
    // The command kills itself (SIGTERM) with no timeout and no upstream abort:
    // the deadline signal never fires, so both classifications are false — the
    // fused-signal classification reports the cause that cut the command short,
    // and here nothing the executor owns did.
    const { bash } = await setup({ timeoutMs: 60_000 })
    const result = await bash.run(bash.resolve({ command: 'kill -TERM $$' }))
    expect(result.signal).toBe('SIGTERM')
    expect(result.timedOut).toBe(false)
    expect(result.aborted).toBe(false)
  })

  it('rejects on spawn failure (bad workdir)', async () => {
    const { bash } = await setup()
    await expect(bash.run(bash.resolve({ command: 'true', workdir: '/nonexistent-dsh' }))).rejects.toThrow(/ENOENT/)
  })

  it('resolve() carries stdin/env/dshEnv onto the spec, and run() threads them to the command', async () => {
    const { bash } = await setup()
    const spec = bash.resolve({
      command: 'cat; echo "[$SEAM_VAR][$DSH_SEAM_VAR]"',
      stdin: 'piped\n',
      env: { SEAM_VAR: 'env-ok' },
      dshEnv: { DSH_SEAM_VAR: 'dsh-ok' },
    })
    // resolve() keeps the optional input/environment fields verbatim.
    expect(spec.stdin).toBe('piped\n')
    expect(spec.env).toEqual({ SEAM_VAR: 'env-ok' })
    expect(spec.dshEnv).toEqual({ DSH_SEAM_VAR: 'dsh-ok' })
    const result = await bash.run(spec)
    expect(result.stdout.text).toBe('piped\n[env-ok][dsh-ok]\n')
  })

  it('resolve() omits stdin/env/dshEnv when the request supplies none', async () => {
    const { bash } = await setup()
    const spec = bash.resolve({ command: 'true' })
    expect('stdin' in spec).toBe(false)
    expect('env' in spec).toBe(false)
    expect('dshEnv' in spec).toBe(false)
  })
})

describe('LocalBashExecutor.start (background process handles)', () => {
  it('start returns immediately with a running handle that settles as completed', async () => {
    const { bash } = await setup()
    const before = Date.now()
    const proc = await bash.start(bash.resolve({ command: 'sleep 0.2; echo done' }))
    expect(Date.now() - before).toBeLessThan(150)
    expect(proc.status).toBe('running')
    await proc.done
    expect(proc.status).toBe('completed')
    expect(proc.exitCode).toBe(0)
  })

  it('threads stdin and extra env into a background process', async () => {
    const { bash } = await setup()
    const proc = await bash.start(bash.resolve({
      command: 'cat; echo "[$BG_VAR][$DSH_BG_VAR]"',
      stdin: 'bg-stdin\n',
      env: { BG_VAR: 'bg-env' },
      dshEnv: { DSH_BG_VAR: 'bg-dsh-env' },
    }))
    const output = await readUntil(proc, '[bg-env][bg-dsh-env]')
    expect(output).toContain('bg-stdin')
    await proc.done
    expect(proc.exitCode).toBe(0)
  })

  it('readOutput is consuming: increments are never re-delivered, and reads stay valid after exit', async () => {
    const { bash } = await setup()
    const proc = await bash.start(bash.resolve({ command: 'echo first; sleep 1; echo second' }))
    const first = await readUntil(proc, 'first\n')
    expect(first).toBe('first\n')
    await proc.done
    // Read-after-exit returns the remaining buffered output — once.
    const second = proc.readOutput()
    expect(second.delta).toBe('second\n')
    expect(second.lossy).toBe(false)
    expect(proc.readOutput().delta).toBe('')
  })

  it('readOutput marks stderr sections', async () => {
    const { bash } = await setup()
    const proc = await bash.start(bash.resolve({ command: 'echo out; echo err >&2' }))
    await proc.done
    expect(proc.readOutput().delta).toBe('out\n[stderr]\nerr\n')
  })

  it('readOutput reports stderr-only deltas without a leading newline', async () => {
    const { bash } = await setup()
    const proc = await bash.start(bash.resolve({ command: 'echo err >&2' }))
    await proc.done
    expect(proc.readOutput().delta).toBe('[stderr]\nerr\n')
  })

  it('readOutput adds a separator only when stdout lacks a trailing newline', async () => {
    const { bash } = await setup()
    const proc = await bash.start(bash.resolve({ command: 'printf out; echo err >&2' }))
    await proc.done
    expect(proc.readOutput().delta).toBe('out\n[stderr]\nerr\n')
  })

  it('readOutput flags lossy reads and reports stdout spill paths', async () => {
    const { bash } = await setup({ maxOutputBytes: 100 })
    const proc = await bash.start(bash.resolve({ command: 'for i in $(seq 1 100); do printf "line-%04d\\n" $i; done' }))
    await proc.done
    const read = proc.readOutput()
    // Window slid past offset 0 → lossy, spill path points at the full stream.
    expect(read.lossy).toBe(true)
    expect(read.stdoutSpillPath).toBeDefined()
  })

  it('readOutput reports stderr spill paths', async () => {
    const { bash } = await setup({ maxOutputBytes: 100 })
    const proc = await bash.start(bash.resolve({ command: 'for i in $(seq 1 100); do printf "line-%04d\\n" $i >&2; done' }))
    await proc.done
    const read = proc.readOutput()
    expect(read.lossy).toBe(true)
    expect(read.stderrSpillPath).toBeDefined()
    expect(read.delta).toContain('[stderr]')
  })

  it('kill() terminates the process group: true once, false after settlement', async () => {
    const { bash } = await setup()
    const proc = await bash.start(bash.resolve({ command: 'sleep 60' }))
    expect(proc.kill()).toBe(true)
    await proc.done
    expect(proc.status).toBe('killed')
    expect(proc.signal).toBe('SIGTERM')
    expect(proc.kill()).toBe(false)
  })

  it('kill() returns false for a naturally completed process', async () => {
    const { bash } = await setup()
    const proc = await bash.start(bash.resolve({ command: 'true' }))
    await proc.done
    expect(proc.status).toBe('completed')
    expect(proc.kill()).toBe(false)
  })

  it('kill escalation uses the configured graceMs (a TERM-trapping process dies by SIGKILL)', async () => {
    const { bash } = await setup() // setup pins graceMs: 200 via config
    // The child echoes AFTER arming the trap, so waiting for the marker
    // guarantees SIGTERM is already ignored when the kill lands (a fixed sleep
    // is load-flaky: a slow spawn would take the SIGTERM before the trap).
    const proc = await bash.start(bash.resolve({ command: 'trap \'\' TERM; echo armed; sleep 60' }))
    await readUntil(proc, 'armed')
    proc.kill()
    await proc.done
    expect(proc.status).toBe('killed')
    expect(proc.signal).toBe('SIGKILL')
  })

  it('a spec.signal abort settles the handle as killed, not completed', async () => {
    const { bash } = await setup()
    const controller = new AbortController()
    const proc = await bash.start(bash.resolve({ command: 'sleep 60', signal: controller.signal }))
    controller.abort()
    await proc.done
    expect(proc.status).toBe('killed')
    expect(proc.signal).toBe('SIGTERM')
  })

  it('a self-signal exit settles the handle as killed, not completed', async () => {
    const { bash } = await setup()
    const proc = await bash.start(bash.resolve({ command: 'kill -TERM $$' }))
    await proc.done
    expect(proc.status).toBe('killed')
    expect(proc.exitCode).toBeNull()
    expect(proc.signal).toBe('SIGTERM')
  })

  it('a background spawn failure settles as killed with the error readable on stderr', async () => {
    const { bash } = await setup()
    const proc = await bash.start(bash.resolve({ command: 'true', workdir: '/nonexistent-dsh' }))
    // done resolves (never rejects) even though the process never ran.
    await expect(proc.done).resolves.toBeUndefined()
    expect(proc.status).toBe('killed')
    expect(proc.readOutput().delta).toContain('spawn failed:')
  })
})

describe('process lifecycle ownership (the subprocess service, not the executor)', () => {
  it('a background process survives executor-fiber disposal and dies with the subprocess service', async () => {
    const ctx = new Context()
    const managerFiber = await ctx.plugin(LocalSubprocessRuntime)
    ;(ctx.subprocess as LocalSubprocessRuntime).internals = { spillDir }
    const executorFiber = await ctx.plugin(LocalBashExecutor, { graceMs: 200 })
    const bash = ctx.shell as LocalBashExecutor

    // The child prints its own pid ($$ = the detached bash group leader) so
    // the test can probe liveness through the public read API alone.
    const proc = await bash.start(bash.resolve({ command: 'echo $$; sleep 60' }))
    const pid = Number((await readUntil(proc, '\n')).trim())
    expect(Number.isInteger(pid) && pid > 0).toBe(true)

    // Executor reload/disposal leaves background work running — the
    // handle stays live and readable, mirroring the job runtime's
    // registrations-outlive-producer-fibers contract.
    await executorFiber.dispose()
    expect(proc.status).toBe('running')
    expect(() => process.kill(pid, 0)).not.toThrow()

    // Service disposal kills the group and AWAITS its exit (no orphans).
    await managerFiber.dispose()
    expect(() => process.kill(pid, 0)).toThrow()
    await proc.done
    expect(proc.status).toBe('killed')
  })

  it('service disposal escalates to SIGKILL for TERM-trapping children and settles handles', async () => {
    const ctx = new Context()
    const managerFiber = await ctx.plugin(LocalSubprocessRuntime)
    ;(ctx.subprocess as LocalSubprocessRuntime).internals = { spillDir }
    await ctx.plugin(LocalBashExecutor, { graceMs: 200 })
    const bash = ctx.shell as LocalBashExecutor

    const finished = await bash.start(bash.resolve({ command: 'echo done' }))
    await finished.done
    expect(finished.status).toBe('completed')
    const trapping = await bash.start(bash.resolve({ command: 'trap \'\' TERM; echo armed; sleep 60' }))
    await readUntil(trapping, 'armed')

    await managerFiber.dispose()
    // A settled process was untouched; the live one died by escalation.
    expect(finished.status).toBe('completed')
    await trapping.done
    expect(trapping.status).toBe('killed')
    expect(trapping.signal).toBe('SIGKILL')
  })
})

describe('LocalBashExecutor live process observer and output cursors', () => {
  it('resolve() carries onProcess verbatim and omits it when the request has none', async () => {
    const { bash, ctx } = await setup()
    const onProcess = (): void => {}
    expect(bash.resolve({ command: 'true', onProcess }).onProcess).toBe(onProcess)
    expect('onProcess' in bash.resolve({ command: 'true' })).toBe(false)
    await ctx.fiber.dispose()
  })

  it('run() hands onProcess a live handle whose tapOutput, outputStreams, and kill work', async () => {
    const { bash } = await setup({ timeoutMs: 60_000 })
    let live: ShellProcess | undefined
    // The observer runs right after the spawn, before run() awaits the process.
    const pending = bash.run(bash.resolve({
      command: 'echo first; sleep 60',
      onProcess: (process) => { live = process },
    }))
    try {
      const proc = live!
      expect(proc.status).toBe('running')

      await tapUntil(proc, 'first\n')
      const streams = pagedStreams(proc)
      expect(Object.keys(streams).sort()).toEqual(['stderr', 'stdout'])
      expect(await streams.stdout!.readPage(0, 1_000)).toEqual({ text: 'first\n', nextOffsetBytes: 6, totalBytes: 6 })
      expect(streams.stdout!.totalBytes()).toBe(6)
      expect(await streams.stderr!.readPage(0, 1_000)).toEqual({ text: '', nextOffsetBytes: 0, totalBytes: 0 })

      expect(proc.kill()).toBe(true)
      const result = await pending
      expect(result).toMatchObject({
        exitCode: null,
        signal: 'SIGTERM',
        timedOut: false,
        aborted: false,
        stdout: { text: 'first\n', truncated: false },
      })
      expect(proc.status).toBe('killed')
      await expect(proc.done).resolves.toBeUndefined()
    } finally {
      // A failed assertion must not leave the sleeping command behind.
      live?.kill()
      await pending.catch(() => {})
    }
  })

  it('a throwing onProcess observer neither fails the run nor orphans the command', async () => {
    const { bash, ctx } = await setup()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    try {
      // The run still awaits the command: its output was collected after the exit.
      const result = await bash.run(bash.resolve({
        command: 'echo survived',
        onProcess: () => { throw new Error('observer exploded') },
      }))
      expect(result).toMatchObject({ exitCode: 0, signal: null, stdout: { text: 'survived\n' } })
      expect(warn).toHaveBeenCalledOnce()
      expect(String(warn.mock.calls[0]![0])).toContain('observer exploded')
    } finally {
      warn.mockRestore()
    }
  })

  it('exposes a complete-output stream only when the provider pages that stream', async () => {
    const exposed = async (paging: { stdout: boolean; stderr: boolean }): Promise<string[] | undefined> => {
      const ctx = new Context()
      new PagingControlledRuntime(ctx, paging)
      await ctx.plugin(LocalBashExecutor, { graceMs: 200 })
      let live: ShellProcess | undefined
      await ctx.shell.run(ctx.shell.resolve({ command: 'unused', onProcess: (process) => { live = process } }))
      const streams = live!.outputStreams!()
      await ctx.fiber.dispose()
      return streams === undefined ? undefined : Object.keys(streams).sort()
    }
    expect(await exposed({ stdout: false, stderr: false })).toBeUndefined()
    expect(await exposed({ stdout: true, stderr: false })).toEqual(['stdout'])
    expect(await exposed({ stdout: false, stderr: true })).toEqual(['stderr'])
  })

  it('kill() through the foreground handle settles it as killed and ends the run with the signal outcome', async () => {
    const ctx = new Context()
    new PagingControlledRuntime(ctx, { stdout: true, stderr: true }, 'kill')
    await ctx.plugin(LocalBashExecutor, { graceMs: 200 })
    let live: ShellProcess | undefined
    // The provider settles only on terminate(), so the run ends through the handle and nothing else.
    const pending = ctx.shell.run(ctx.shell.resolve({ command: 'unused', onProcess: (process) => { live = process } }))
    expect(live!.status).toBe('running')
    expect(live!.kill()).toBe(true)
    const result = await pending
    expect(result).toMatchObject({ exitCode: null, signal: 'SIGKILL', timedOut: false, aborted: false })
    expect(live!.status).toBe('killed')
    expect(live!.signal).toBe('SIGKILL')
    await ctx.fiber.dispose()
  })

  it('readOutput and tapOutput are independent cursors: interleaved reads each see every byte exactly once', async () => {
    const { bash } = await setup()
    const proc = await bash.start(bash.resolve({ command: 'for i in 1 2 3 4 5 6; do echo "line-$i"; sleep 0.05; done' }))
    const model: string[] = []
    const tap: string[] = []
    while (proc.status === 'running') {
      model.push(proc.readOutput().delta)
      tap.push(proc.tapOutput!().delta)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    model.push(proc.readOutput().delta)
    tap.push(proc.tapOutput!().delta)

    const expected = Array.from({ length: 6 }, (_, index) => `line-${index + 1}\n`).join('')
    expect(model.join('')).toBe(expected)
    expect(tap.join('')).toBe(expected)
    // Both cursors are drained, and neither re-delivers.
    expect(proc.readOutput().delta).toBe('')
    expect(proc.tapOutput!().delta).toBe('')
  })

  it('tapOutput applies the same stdout/[stderr] merge and never consumes what readOutput read', async () => {
    const { bash } = await setup()
    const proc = await bash.start(bash.resolve({ command: 'echo out; echo err >&2' }))
    await proc.done
    expect(proc.readOutput().delta).toBe('out\n[stderr]\nerr\n')
    expect(proc.readOutput().delta).toBe('')
    expect(proc.tapOutput!().delta).toBe('out\n[stderr]\nerr\n')
    expect(proc.tapOutput!().delta).toBe('')
  })

  it('delivers a spawn-failure note once to each cursor', async () => {
    const { bash } = await setup()
    const proc = await bash.start(bash.resolve({ command: 'true', workdir: '/nonexistent-dsh' }))
    await expect(proc.done).resolves.toBeUndefined()
    expect(proc.readOutput().delta).toContain('spawn failed:')
    expect(proc.readOutput().delta).toBe('')
    expect(proc.tapOutput!().delta).toContain('spawn failed:')
    expect(proc.tapOutput!().delta).toBe('')
  })

  it('readOutput and tapOutput report every spill file of both streams', async () => {
    const { bash } = await setup({ maxOutputBytes: 100, maxSpillBytes: 80 })
    const proc = await bash.start(bash.resolve({
      command: 'for i in $(seq 1 40); do printf "out-%04d\\n" $i; printf "err-%04d\\n" $i >&2; done',
    }))
    await proc.done

    const read = proc.readOutput()
    expect(read.lossy).toBe(true)
    expect(read.stdoutSpillPath).toBe(read.stdoutSpillPaths![0])
    expect(read.stderrSpillPath).toBe(read.stderrSpillPaths![0])
    expect(read.stdoutSpillPaths).toHaveLength(5)
    expect(read.stderrSpillPaths).toHaveLength(5)
    expect(spillContent(read.stdoutSpillPaths!)).toBe(numbered('out'))
    expect(spillContent(read.stderrSpillPaths!)).toBe(numbered('err'))

    const tap = proc.tapOutput!()
    expect(tap.stdoutSpillPaths).toEqual(read.stdoutSpillPaths)
    expect(tap.stderrSpillPaths).toEqual(read.stderrSpillPaths)
  })

  it('a foreground result reports every spill file of a truncated stream', async () => {
    const { bash } = await setup({ maxOutputBytes: 100, maxSpillBytes: 80 })
    const result = await bash.run(bash.resolve({ command: SPILLED_LINES }))
    expect(result.stdout.truncated).toBe(true)
    expect(result.stdout.spillPath).toBe(result.stdout.spillPaths![0])
    expect(result.stdout.spillPaths).toHaveLength(5)
    expect(spillContent(result.stdout.spillPaths!)).toBe(numbered('out'))
    expect(result.stderr).toEqual({ text: '', truncated: false })
  })
})
