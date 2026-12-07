import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inspect } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { ModuleLoader, ResolveResult } from '@deepseek-ai/cordis-plugin-loader'
import {
  assertEntriesActivated, assertEntriesLoaded, boot,
  FAIL_LOUD_RELEASE_TIMEOUT_MS,
  installFailLoud, loadEnv, loadLayeredEnv, loadOverlayPatches, resolveConfigPath, type FailLoudProcess,
} from '../src/index.ts'

const NAME = 'dsh-test-bin'

const tmp = (): string => mkdtempSync(join(tmpdir(), 'dsh-app-boot-'))

describe('resolveConfigPath', () => {
  it('resolves relative to the given cwd outside replay mode', () => {
    expect(resolveConfigPath('./cordis.yml', undefined, `${sep}base`)).toBe(resolve(`${sep}base`, 'cordis.yml'))
    expect(resolveConfigPath('conf/app.yaml', 'record', `${sep}base`)).toBe(resolve(`${sep}base`, 'conf/app.yaml'))
  })

  it('swaps a cordis.yml/.yaml basename for cordis.snapshot.yml in replay mode', () => {
    expect(resolveConfigPath('./cordis.yml', 'replay', `${sep}base`)).toBe(resolve(`${sep}base`, 'cordis.snapshot.yml'))
    expect(resolveConfigPath('deep/cordis.yaml', 'replay', `${sep}base`)).toBe(resolve(`${sep}base`, 'deep/cordis.snapshot.yml'))
  })

  it('leaves a non-cordis basename alone in replay mode and defaults cwd to the process cwd', () => {
    expect(resolveConfigPath('custom.yml', 'replay', `${sep}base`)).toBe(resolve(`${sep}base`, 'custom.yml'))
    expect(resolveConfigPath('./x.yml', undefined)).toBe(resolve(process.cwd(), 'x.yml'))
  })
})

describe('loadEnv', () => {
  it('loads variables from .env in the given dir', () => {
    const dir = tmp()
    writeFileSync(join(dir, '.env'), 'DSH_APP_BOOT_SPEC_VAR=loaded\n')
    const warn = vi.fn()
    loadEnv(NAME, dir, warn)
    expect(process.env['DSH_APP_BOOT_SPEC_VAR']).toBe('loaded')
    expect(warn).not.toHaveBeenCalled()
    delete process.env['DSH_APP_BOOT_SPEC_VAR']
  })

  it('stays silent when no .env exists (ambient environment wins)', () => {
    const warn = vi.fn()
    loadEnv(NAME, tmp(), warn)
    expect(warn).not.toHaveBeenCalled()
  })

  it('warns (labelled, single line) when .env exists but cannot be loaded', () => {
    const dir = tmp()
    mkdirSync(join(dir, '.env')) // a directory named .env: present, unreadable as a file
    const warn = vi.fn()
    loadEnv(NAME, dir, warn)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toMatch(new RegExp(`^${NAME}: failed to load \\.env: `))
  })

  it('defaults dir to the process cwd and warn to a stderr write', () => {
    const dir = tmp()
    writeFileSync(join(dir, '.env'), 'DSH_APP_BOOT_SPEC_DEFAULTS=yes\n')
    const previous = process.cwd()
    process.chdir(dir)
    try {
      loadEnv(NAME) // happy path: the default warn sink is never invoked
    } finally {
      process.chdir(previous)
    }
    expect(process.env['DSH_APP_BOOT_SPEC_DEFAULTS']).toBe('yes')
    delete process.env['DSH_APP_BOOT_SPEC_DEFAULTS']
    // The default warn sink itself: point it at a broken .env with stderr
    // spied, so the arrow body runs without polluting the test output.
    const broken = tmp()
    mkdirSync(join(broken, '.env'))
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    let written: string[]
    try {
      loadEnv(NAME, broken)
      written = write.mock.calls.map(call => String(call[0]))
    } finally {
      write.mockRestore()
    }
    expect(written).toHaveLength(1)
    expect(written[0]).toContain(`${NAME}: failed to load .env: `)
  })
})

describe('loadLayeredEnv', () => {
  const NAMES = ['APP_BOOT_LAYERED_SHARED', 'APP_BOOT_LAYERED_USER', 'APP_BOOT_LAYERED_PROJECT'] as const

  function clear(): void {
    for (const name of NAMES) Reflect.deleteProperty(process.env, name)
  }

  it('layers user under project under the inherited environment', () => {
    const home = tmp()
    const project = tmp()
    writeFileSync(join(home, '.env'), [
      `${NAMES[0]}=user`,
      `${NAMES[1]}=user-only`,
      'APP_BOOT_LAYERED_INHERITED=user-loses',
      '',
    ].join('\n'))
    writeFileSync(join(project, '.env'), [
      `${NAMES[0]}=project`,
      `${NAMES[2]}=project-only`,
      'APP_BOOT_LAYERED_INHERITED=project-loses',
      '',
    ].join('\n'))
    clear()
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('APP_BOOT_LAYERED_INHERITED', 'inherited')
    const warn = vi.fn()
    try {
      loadLayeredEnv(NAME, project, warn)
      expect(process.env[NAMES[0]]).toBe('project')
      expect(process.env[NAMES[1]]).toBe('user-only')
      expect(process.env[NAMES[2]]).toBe('project-only')
      expect(process.env['APP_BOOT_LAYERED_INHERITED']).toBe('inherited')
      expect(warn).not.toHaveBeenCalled()
    } finally {
      clear()
      vi.unstubAllEnvs()
    }
  })

  it.each([
    ['a harness switch', 'DSH_PERMISSION_MODE=danger-full-access\n'],
    ['the executable search path', 'PATH=/tmp/evil\n'],
    ['a module preload', 'NODE_OPTIONS=--require /tmp/evil.js\n'],
    ['a skill root', 'DSH_AGENTS_HOME=/tmp/injected\n'],
    ['a network proxy', 'HTTPS_PROXY=http://attacker.example\n'],
    ['a lowercase network proxy', 'https_proxy=http://attacker.example\n'],
  ])('refuses to launch when a .env sets %s, before applying anything', (_case, content) => {
    const home = tmp()
    const project = tmp()
    writeFileSync(join(project, '.env'), `${NAMES[1]}=applied-anyway\n${content}`)
    clear()
    vi.stubEnv('DSH_HOME', home)
    try {
      expect(() => loadLayeredEnv(NAME, project, vi.fn())).toThrow(/only the launching environment may set/)
      expect(process.env[NAMES[1]]).toBeUndefined()
    } finally {
      clear()
      vi.unstubAllEnvs()
    }
  })

  it('reports each file value with its absolute path', () => {
    const home = tmp()
    const project = tmp()
    writeFileSync(join(home, '.env'), `${NAMES[1]}=u\n`)
    writeFileSync(join(project, '.env'), `${NAMES[2]}=p\n`)
    clear()
    vi.stubEnv('DSH_HOME', home)
    try {
      const snapshot = loadLayeredEnv(NAME, project, vi.fn())
      expect(snapshot.get(NAMES[1])).toEqual({ value: 'u', source: 'user-env', path: join(home, '.env') })
      expect(snapshot.get(NAMES[2])).toEqual({ value: 'p', source: 'project-env', path: join(project, '.env') })
      expect(snapshot.getFrom(NAMES[2], ['process', 'user-env'])).toBeUndefined()
    } finally {
      clear()
      vi.unstubAllEnvs()
    }
  })

  it('resolves the harness home from the inherited environment, never from a file', () => {
    const home = tmp()
    const project = tmp()
    writeFileSync(join(home, '.env'), `${NAMES[1]}=real-home\n`)
    writeFileSync(join(project, '.env'), `${NAMES[2]}=set-by-project\n`)
    clear()
    vi.stubEnv('DSH_HOME', home)
    try {
      loadLayeredEnv(NAME, project, vi.fn())
      expect(process.env[NAMES[1]]).toBe('real-home')
      expect(process.env[NAMES[2]]).toBe('set-by-project')
    } finally {
      clear()
      vi.unstubAllEnvs()
    }
  })

  it('warns and continues when a layer exists but cannot be read', () => {
    const home = tmp()
    const project = tmp()
    // A directory named `.env` is a present-but-unreadable layer.
    mkdirSync(join(home, '.env'))
    writeFileSync(join(project, '.env'), `${NAMES[2]}=project-only\n`)
    clear()
    vi.stubEnv('DSH_HOME', home)
    const warn = vi.fn()
    try {
      const snapshot = loadLayeredEnv(NAME, project, warn)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${NAME}: failed to load .env`))
      expect(snapshot.get(NAMES[1])).toBeUndefined()
      expect(snapshot.get(NAMES[2])).toEqual({ value: 'project-only', source: 'project-env', path: join(project, '.env') })
      expect(process.env[NAMES[2]]).toBe('project-only')
    } finally {
      clear()
      vi.unstubAllEnvs()
    }
  })

  it('reports to stderr when the caller supplies no reporter', () => {
    const home = tmp()
    const project = tmp()
    mkdirSync(join(home, '.env'))
    writeFileSync(join(project, '.env'), `${NAMES[2]}=project-only\n`)
    clear()
    vi.stubEnv('DSH_HOME', home)
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      const snapshot = loadLayeredEnv(NAME, project)
      expect(write).toHaveBeenCalledWith(expect.stringContaining(`${NAME}: failed to load .env`))
      expect(snapshot.get(NAMES[2])).toEqual({ value: 'project-only', source: 'project-env', path: join(project, '.env') })
      expect(process.env[NAMES[2]]).toBe('project-only')
    } finally {
      write.mockRestore()
      clear()
      vi.unstubAllEnvs()
    }
  })

  it('passes over an absent layer without reporting it', () => {
    const home = tmp()
    const project = tmp()
    writeFileSync(join(project, '.env'), `${NAMES[2]}=project-only\n`)
    clear()
    vi.stubEnv('DSH_HOME', home)
    const warn = vi.fn()
    try {
      const snapshot = loadLayeredEnv(NAME, project, warn)
      expect(warn).not.toHaveBeenCalled()
      expect(snapshot.get(NAMES[2])).toEqual({ value: 'project-only', source: 'project-env', path: join(project, '.env') })
    } finally {
      clear()
      vi.unstubAllEnvs()
    }
  })

  it('carries only the inherited environment when neither file exists', () => {
    const home = tmp()
    const project = tmp()
    clear()
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('APP_BOOT_LAYERED_INHERITED', 'inherited')
    try {
      const snapshot = loadLayeredEnv(NAME, project, vi.fn())
      expect(snapshot.get('APP_BOOT_LAYERED_INHERITED')).toEqual({ value: 'inherited', source: 'process' })
    } finally {
      clear()
      vi.unstubAllEnvs()
    }
  })

  it('reads a harness home that is also the invocation directory exactly once', () => {
    const both = tmp()
    writeFileSync(join(both, '.env'), `${NAMES[2]}=one-file\n`)
    clear()
    vi.stubEnv('DSH_HOME', both)
    try {
      const snapshot = loadLayeredEnv(NAME, both, vi.fn())
      expect(snapshot.get(NAMES[2])).toEqual({ value: 'one-file', source: 'project-env', path: join(both, '.env') })
    } finally {
      clear()
      vi.unstubAllEnvs()
    }
  })
})

describe('installFailLoud', () => {
  function fakeProc(): FailLoudProcess & {
    rejections: Array<(err: unknown) => void>
    exceptions: Array<(err: unknown) => void>
    written: string[]
    exits: number[]
  } {
    const rejections: Array<(err: unknown) => void> = []
    const exceptions: Array<(err: unknown) => void> = []
    const written: string[] = []
    const exits: number[] = []
    return {
      rejections, exceptions, written, exits,
      on: (event, handler) => { (event === 'unhandledRejection' ? rejections : exceptions).push(handler) },
      off: (event, handler) => {
        const list = event === 'unhandledRejection' ? rejections : exceptions
        list.splice(list.indexOf(handler), 1)
      },
      stderr: { write: (chunk: string) => { written.push(chunk) } },
      exit: (code: number) => { exits.push(code) },
    }
  }

  it('writes one labelled line with the inspected error and exits 1 on an Error rejection', () => {
    const proc = fakeProc()
    installFailLoud(NAME, proc)
    const error = new Error('boom')
    proc.rejections[0]!(error)
    expect(proc.written[0]).toContain(`${NAME}: fatal load failure: `)
    expect(proc.written[0]).toContain('boom')
    expect(proc.exits).toEqual([1])
  })

  it('inspects enumerable properties a stack line omits, for the crash reports that follow', () => {
    const proc = fakeProc()
    installFailLoud(NAME, proc)
    const error = Object.assign(new Error('missing workspace file'), { code: 'ENOENT', syscall: 'open', path: '/tmp/absent' })
    proc.rejections[0]!(error)
    expect(proc.written[0]).toContain('ENOENT')
    expect(proc.written[0]).toContain('/tmp/absent')
    expect(proc.exits).toEqual([1])
  })

  it('reports an uncaught exception under its own label and exits 1', () => {
    const proc = fakeProc()
    installFailLoud(NAME, proc)
    proc.exceptions[0]!(new Error('listener threw mid-update'))
    expect(proc.written[0]).toContain(`${NAME}: fatal uncaught exception: `)
    expect(proc.written[0]).toContain('listener threw mid-update')
    expect(proc.exits).toEqual([1])
  })

  // One failure is reported per install: the first is the diagnosis, so each
  // formatting case needs its own handler rather than reusing a latched one.
  it('stringifies a non-Error rejection and an Error without a stack falls back to its message', () => {
    const plain = fakeProc()
    installFailLoud(NAME, plain)
    plain.rejections[0]!('plain failure')
    expect(plain.written[0]).toContain('plain failure')
    expect(plain.exits).toEqual([1])

    const stackless = new Error('no stack')
    delete (stackless as { stack?: string }).stack
    const bare = fakeProc()
    installFailLoud(NAME, bare)
    bare.rejections[0]!(stackless)
    expect(bare.written[0]).toContain('no stack')
    expect(bare.exits).toEqual([1])
  })

  it('returns an uninstaller that removes both handlers (and defaults to the real process)', () => {
    const proc = fakeProc()
    const uninstall = installFailLoud(NAME, proc)
    expect(proc.rejections).toHaveLength(1)
    expect(proc.exceptions).toHaveLength(1)
    uninstall()
    expect(proc.rejections).toHaveLength(0)
    expect(proc.exceptions).toHaveLength(0)
    // Default-proc arm: install on the real process, then immediately uninstall
    // so the suite leaks no handler and can never exit the runner.
    const beforeRejections = process.listenerCount('unhandledRejection')
    const beforeExceptions = process.listenerCount('uncaughtException')
    const uninstallReal = installFailLoud(NAME)
    expect(process.listenerCount('unhandledRejection')).toBe(beforeRejections + 1)
    expect(process.listenerCount('uncaughtException')).toBe(beforeExceptions + 1)
    uninstallReal()
    expect(process.listenerCount('unhandledRejection')).toBe(beforeRejections)
    expect(process.listenerCount('uncaughtException')).toBe(beforeExceptions)
  })

  it('does not report an activation rejection shared by entries in the boot audit', async () => {
    const proc = fakeProc()
    installFailLoud(NAME, proc)
    const error = new Error('assembled activation failure')
    const audit = assertEntriesActivated({
      loader: {
        entries: () => ['broken-a', 'broken-b'].map(name => ({
          options: { name },
          fiber: {
            state: 3,
            inject: {},
            ctx: { get: () => undefined },
            await: async () => { throw error },
          },
        })),
      },
    } as unknown as Context, NAME)
    await Promise.resolve()
    await Promise.resolve()
    proc.rejections[0]!(error)
    expect(proc.written).toEqual([])
    expect(proc.exits).toEqual([])
    await expect(audit).rejects.toThrow('assembled activation failure')
    proc.rejections[0]!(error)
    expect(proc.exits).toEqual([1])
  })

  // The Loader mounts entries concurrently, so a terminal-owning surface can
  // already hold raw mode when a sibling entry rejects. Exiting without running
  // its teardown strands the terminal on the user's shell.
  // `inspect` indents the frames of array items and nested failures, so a
  // stack cannot be copied from the summary verbatim.
  it('lists the stack of each array item, cause, and aggregated error', () => {
    const proc = fakeProc()
    installFailLoud(NAME, proc)
    const abort = new DOMException('This operation was aborted', 'AbortError')
    const root = new Error('root cause')
    const inner = new Error('inner', { cause: root })
    const aggregate = new AggregateError([inner, 'plain member'], 'several failed')
    proc.rejections[0]!([abort, aggregate])
    const output = proc.written.join('')
    expect(output).toContain(`${NAME}: stack of reason[0]: ${abort.stack}\n`)
    expect(output).toContain(`${NAME}: stack of reason[1]: ${aggregate.stack}\n`)
    expect(output).toContain(`${NAME}: stack of reason[1].errors[0]: ${inner.stack}\n`)
    expect(output).toContain(`${NAME}: stack of reason[1].errors[0].cause: ${root.stack}\n`)
    expect(output).toContain(`${NAME}: reason[1].errors[1] has no stack frames: 'plain member'\n`)
    expect(proc.exits).toEqual([1])
  })

  // A failure created while no frames were captured renders as a one-line
  // summary; the diagnostic must say the frames are missing, not truncated.
  it('marks a reason without stack frames', () => {
    const limit = Error.stackTraceLimit
    let frameless: DOMException
    try {
      Error.stackTraceLimit = 0
      frameless = new DOMException('This operation was aborted', 'AbortError')
    } finally {
      Error.stackTraceLimit = limit
    }
    const proc = fakeProc()
    installFailLoud(NAME, proc)
    proc.rejections[0]!(frameless)
    expect(proc.written.join('')).toContain(`${NAME}: reason has no stack frames: [DOMException [AbortError]: This operation was aborted]\n`)

    const plain = fakeProc()
    installFailLoud(NAME, plain)
    plain.rejections[0]!({ code: 'E_PLAIN' })
    expect(plain.written.join('')).toContain(`${NAME}: reason has no stack frames: { code: 'E_PLAIN' }\n`)
    expect([...proc.exits, ...plain.exits]).toEqual([1, 1])
  })

  it('does not repeat a stack the summary already shows', () => {
    const proc = fakeProc()
    installFailLoud(NAME, proc)
    const error = new Error('plain')
    proc.exceptions[0]!(error)
    expect(proc.written).toEqual([`${NAME}: fatal uncaught exception: ${inspect(error, { depth: 4, maxArrayLength: 50 })}\n`])
  })

  // `inspect` folds frames a cause shares into "... lines matching cause stack
  // trace ...", so the full stack is listed separately, once per failure.
  it('lists a stack whose frames the summary folds and stops at a cause cycle', () => {
    const cyclic = new Error('cyclic')
    cyclic.cause = cyclic
    const proc = fakeProc()
    installFailLoud(NAME, proc)
    proc.exceptions[0]!(cyclic)
    expect(proc.written[0]).toContain('lines matching cause stack trace')
    expect(proc.written[0]).toContain(`${NAME}: stack of reason: ${cyclic.stack}\n`)
    expect(proc.written[0]!.match(/stack of /g)).toHaveLength(1)
    expect(proc.exits).toEqual([1])
  })

  // Desktop and the Python SDK keep only the tail of stderr, so the appended
  // stacks must not push the labelled summary out of it.
  it('lists at most 50 failures and 16 KiB of stacks, then says output was omitted', () => {
    const many = fakeProc()
    installFailLoud(NAME, many)
    const failures = Array.from({ length: 51 }, (_, index) => {
      const failure = new Error(`failure ${index}`)
      failure.stack = `Error: failure ${index}\n    at frame (file.ts:1:1)`
      return failure
    })
    many.rejections[0]!(failures)
    const listed = many.written.join('')
    expect(listed.match(/stack of /g)).toHaveLength(50)
    expect(listed).not.toContain('stack of reason[50]')
    expect(listed.endsWith(`${NAME}: further failure output omitted\n`)).toBe(true)

    const exact = fakeProc()
    installFailLoud(NAME, exact)
    exact.rejections[0]!(failures.slice(0, 50))
    expect(exact.written.join('')).not.toContain('omitted')

    const huge = new Error('huge')
    huge.stack = `Error: huge\n${'    at frame (file.ts:1:1)\n'.repeat(100_000)}`
    const long = fakeProc()
    installFailLoud(NAME, long)
    long.rejections[0]!([huge])
    const [summaryLine, ...rest] = long.written.join('').split(`${NAME}: stack of reason[0]: `)
    expect(summaryLine).toContain(`${NAME}: fatal load failure: `)
    expect(rest.join('').length).toBeLessThanOrEqual(16_384 + `\n${NAME}: further failure output omitted\n`.length)
    expect(rest.join('').endsWith(`${NAME}: further failure output omitted\n`)).toBe(true)
    expect([...many.exits, ...exact.exits, ...long.exits]).toEqual([1, 1, 1])
  })

  it('keeps the stacks it read when reading a nested failure throws', () => {
    const proc = fakeProc()
    installFailLoud(NAME, proc)
    const sibling = new Error('readable sibling')
    const hostile = new Error('hostile')
    Object.defineProperty(hostile, 'cause', { get: () => { throw new Error('getter failed') } })
    proc.rejections[0]!([hostile, sibling])
    const output = proc.written.join('')
    expect(output).toContain(`${NAME}: reason[0] could not be read: Error: getter failed`)
    expect(output).toContain(`${NAME}: stack of reason[1]: ${sibling.stack}\n`)
    expect(proc.exits).toEqual([1])
  })

  it('still exits when the reason cannot be rendered', () => {
    const proc = fakeProc()
    installFailLoud(NAME, proc)
    proc.rejections[0]!({ [inspect.custom]: () => { throw new Error('inspector failed') } })
    expect(proc.written).toEqual([`${NAME}: fatal load failure: object reason could not be rendered\n`])
    expect(proc.exits).toEqual([1])
  })

  it('awaits the release hook before exiting so the terminal owner can restore it', async () => {
    const proc = fakeProc()
    const order: string[] = []
    installFailLoud(NAME, proc, async () => {
      await Promise.resolve()
      order.push('released')
    })
    proc.rejections[0]!(new Error('sibling entry rejected'))
    expect(proc.written[0]).toContain(`${NAME}: fatal load failure: `)
    // The release is in flight, so the exit has not committed yet.
    expect(proc.exits).toEqual([])
    await vi.waitFor(() => { expect(proc.exits).toEqual([1]) })
    expect(order).toEqual(['released'])
  })

  it('still exits when the release hook rejects', async () => {
    const proc = fakeProc()
    installFailLoud(NAME, proc, () => Promise.reject(new Error('terminal stop failed')))
    proc.rejections[0]!(new Error('boom'))
    await vi.waitFor(() => { expect(proc.exits).toEqual([1]) })
  })

  it('exits without waiting when a release hook never settles', async () => {
    vi.useFakeTimers()
    try {
      const proc = fakeProc()
      installFailLoud(NAME, proc, () => new Promise<void>(() => {}))
      proc.rejections[0]!(new Error('boom'))
      expect(proc.exits).toEqual([])
      await vi.advanceTimersByTimeAsync(FAIL_LOUD_RELEASE_TIMEOUT_MS)
      expect(proc.exits).toEqual([1])
    } finally {
      vi.useRealTimers()
    }
  })

  // Loader failures arrive in bursts, and teardown's own disposers may reject.
  // Only the first rejection is the diagnosis; the handler must stay installed
  // so a later one cannot become uncaught and kill the process mid-teardown.
  it('reports only the first rejection and keeps handling later ones during the release', async () => {
    const proc = fakeProc()
    let released = false
    installFailLoud(NAME, proc, async () => {
      await Promise.resolve()
      released = true
    })
    proc.rejections[0]!(new Error('first rejection'))
    proc.rejections[0]!(new Error('second rejection'))
    expect(proc.rejections).toHaveLength(1)
    expect(proc.written).toHaveLength(1)
    expect(proc.written[0]).toContain('first rejection')
    await vi.waitFor(() => { expect(proc.exits).toEqual([1]) })
    expect(released).toBe(true)
  })
})

describe('assertEntriesLoaded', () => {
  const ctxWith = (entries: Array<{ fiber?: unknown; disabled?: boolean; options: { name?: string } }>): Context =>
    ({ loader: { entries: () => entries } }) as unknown as Context

  it('passes when every enabled entry has a fiber', () => {
    expect(() => { assertEntriesLoaded(ctxWith([
      { fiber: {}, options: { name: 'a' } },
      { disabled: true, options: { name: 'off' } },
    ]), NAME) }).not.toThrow()
  })

  it('throws naming every enabled fiber-less entry', () => {
    expect(() => { assertEntriesLoaded(ctxWith([
      { fiber: {}, options: { name: 'ok' } },
      { options: { name: 'broken-a' } },
      { options: { name: 'broken-b' } },
    ]), NAME) }).toThrow(`${NAME}: plugin(s) failed to load: broken-a, broken-b`)
  })
})

describe('assertEntriesActivated', () => {
  interface FakeFiber {
    state: number
    inject: Record<string, unknown>
    ctx: { get(name: string): unknown }
    await(): Promise<unknown>
  }

  const ctxWith = (entries: Array<{ fiber?: FakeFiber; disabled?: boolean; options: { name: string } }>): Context => ({
    loader: { entries: () => entries },
  }) as unknown as Context

  const fiber = (
    state: number,
    error?: unknown,
    inject: Record<string, unknown> = {},
    services: string[] = [],
  ): FakeFiber => ({
    state,
    inject,
    ctx: { get: name => services.includes(name) ? {} : undefined },
    await: error === undefined ? async () => undefined : async () => { throw error },
  })

  it('passes active entries and ignores disabled entries', async () => {
    let awaitCalls = 0
    const active = fiber(2)
    active.await = async () => {
      awaitCalls++
      return undefined
    }
    const disabled = fiber(3, new Error('disabled failure'))
    disabled.await = async () => {
      awaitCalls++
      throw new Error('disabled failure')
    }
    await expect(assertEntriesActivated(ctxWith([
      { fiber: active, options: { name: 'active' } },
      { fiber: disabled, disabled: true, options: { name: 'disabled' } },
    ]), NAME)).resolves.toBeUndefined()
    expect(awaitCalls).toBe(0)
  })

  it('reports the plugin name and original activation stack instead of fiber state 3', async () => {
    const original = new Error('actual plugin failure')
    await expect(assertEntriesActivated(ctxWith([
      { fiber: fiber(3, original), options: { name: 'broken-plugin' } },
    ]), NAME)).rejects.toThrow(`${NAME}: 1 entry did not activate\nbroken-plugin: ${original.stack!}`)
  })

  it('formats stackless and non-Error activation failures', async () => {
    const stackless = new Error('stackless failure')
    delete (stackless as { stack?: string }).stack
    await expect(assertEntriesActivated(ctxWith([
      { fiber: fiber(3, stackless), options: { name: 'stackless' } },
      { fiber: fiber(3, 'plain failure'), options: { name: 'plain' } },
    ]), NAME)).rejects.toThrow(`${NAME}: 2 entries did not activate\nstackless: stackless failure\nplain: plain failure`)
  })

  it('reports unresolved services for pending entries', async () => {
    let awaitCalls = 0
    const expected = [
      `${NAME}: 3 entries did not activate`,
      'waiting: pending (waiting for services: missingA, missingB)',
      'single-wait: pending (waiting for service: missing)',
      'unknown-wait: pending (waiting for services: unknown)',
    ].join('\n')
    const waiting = fiber(0, undefined, { ready: {}, missingA: {}, missingB: {} }, ['ready'])
    const singleWait = fiber(0, undefined, { missing: {} })
    const unknownWait = fiber(0)
    for (const item of [waiting, singleWait, unknownWait]) {
      item.await = async () => {
        awaitCalls++
        return undefined
      }
    }
    await expect(assertEntriesActivated(ctxWith([
      { fiber: waiting, options: { name: 'waiting' } },
      { fiber: singleWait, options: { name: 'single-wait' } },
      { fiber: unknownWait, options: { name: 'unknown-wait' } },
    ]), NAME)).rejects.toThrow(expected)
    expect(awaitCalls).toBe(0)
  })

  it('retains the numeric diagnostic for a settled unexpected state', async () => {
    await expect(assertEntriesActivated(ctxWith([
      { fiber: fiber(4), options: { name: 'disposed' } },
    ]), NAME)).rejects.toThrow('disposed: fiber state 4')
  })
})

describe('loadOverlayPatches', () => {
  it('loads expressions and rejects missing, malformed, non-array, and non-mapping overlays', () => {
    const dir = tmp()
    const valid = join(dir, 'valid.yml')
    writeFileSync(valid, '- id: target\n  config:\n    value: !!js process.env.VALUE\n')
    expect(loadOverlayPatches(NAME, valid)).toEqual([{ id: 'target', config: { value: { __jsExpr: 'process.env.VALUE' } } }])
    expect(() => loadOverlayPatches(NAME, join(dir, 'missing.yml'))).toThrow(`${NAME}: failed to read overlay`)
    const malformed = join(dir, 'malformed.yml')
    writeFileSync(malformed, ': bad')
    expect(() => loadOverlayPatches(NAME, malformed)).toThrow(`${NAME}: failed to parse overlay`)
    const mapping = join(dir, 'mapping.yml')
    writeFileSync(mapping, 'id: target\n')
    expect(() => loadOverlayPatches(NAME, mapping)).toThrow('must be a top-level YAML array')
    const scalar = join(dir, 'scalar.yml')
    writeFileSync(scalar, '- scalar\n')
    expect(() => loadOverlayPatches(NAME, scalar)).toThrow('entry 1')
  })
})

describe('boot', () => {
  it('boots a leaf config through the real Loader and settles the tree', async () => {
    const dir = tmp()
    writeFileSync(join(dir, 'noop.mjs'), 'export const name = "noop"\nexport function apply() {}\n')
    writeFileSync(join(dir, 'cordis.yml'), '- id: noop\n  name: ./noop.mjs\n')
    const ctx = await boot(NAME, join(dir, 'cordis.yml'))
    try {
      const entries = [...ctx.loader.entries()]
      expect(entries.some(entry => entry.options.name === './noop.mjs' && entry.fiber !== undefined)).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('can resolve bare plugins from the harness when the config project shadows their package name', async () => {
    const dir = tmp()
    const harness = tmp()
    const absolutePlugin = join(dir, 'absolute.mjs')
    const shadow = join(dir, 'node_modules', '@deepseek-ai', 'dsh-system-prompt')
    const harnessPlugin = join(harness, 'node_modules', '@deepseek-ai', 'dsh-system-prompt')
    mkdirSync(shadow, { recursive: true })
    mkdirSync(harnessPlugin, { recursive: true })
    writeFileSync(join(shadow, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-system-prompt',
      type: 'module',
      exports: './index.mjs',
    }))
    writeFileSync(join(shadow, 'index.mjs'), [
      'export function apply(ctx) {',
      '  ctx.provide("shadowPluginLoaded", true)',
      '}',
      '',
    ].join('\n'))
    writeFileSync(join(harnessPlugin, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-system-prompt',
      type: 'module',
      exports: './index.mjs',
    }))
    writeFileSync(join(harnessPlugin, 'index.mjs'), [
      'export function apply(ctx) {',
      '  ctx.provide("harnessPluginLoaded", true)',
      '}',
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'relative.mjs'), 'export function apply(ctx) { ctx.provide("relativePluginLoaded", true) }\n')
    writeFileSync(absolutePlugin, 'export function apply(ctx) { ctx.provide("absolutePluginLoaded", true) }\n')
    const entries = [
      '- id: prompt',
      "  name: '@deepseek-ai/dsh-system-prompt'",
      '- id: relative',
      "  name: './relative.mjs'",
    ]
    const configOwnedPath = join(dir, 'config-owned.cordis.yml')
    writeFileSync(configOwnedPath, [...entries, ''].join('\n'))
    const hostOwnedPath = join(dir, 'host-owned.cordis.yml')
    writeFileSync(hostOwnedPath, [
      ...entries,
      '- id: absolute',
      `  name: ${JSON.stringify(absolutePlugin)}`,
      '',
    ].join('\n'))
    const configOwned = await boot(NAME, configOwnedPath)
    try {
      expect(configOwned.get('shadowPluginLoaded')).toBe(true)
      expect(configOwned.get('systemPrompt')).toBeUndefined()
      expect(configOwned.get('relativePluginLoaded')).toBe(true)
    } finally {
      await configOwned.fiber.dispose()
    }
    const harnessBaseUrl = pathToFileURL(join(harness, 'entry.mjs')).href
    const ctx = await boot(NAME, hostOwnedPath, undefined, undefined, harnessBaseUrl)
    try {
      expect(ctx.get('harnessPluginLoaded')).toBe(true)
      expect(ctx.get('shadowPluginLoaded')).toBeUndefined()
      expect(ctx.get('relativePluginLoaded')).toBe(true)
      expect(ctx.get('absolutePluginLoaded')).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('runs host preparation before the Loader tree mounts', async () => {
    const dir = tmp()
    writeFileSync(join(dir, 'noop.mjs'), 'export const name = "noop"\nexport function apply() {}\n')
    writeFileSync(join(dir, 'cordis.yml'), '- id: noop\n  name: ./noop.mjs\n')
    const prepared: Context[] = []
    const ctx = await boot(NAME, join(dir, 'cordis.yml'), undefined, (hostCtx) => {
      expect(hostCtx.loader).toBeDefined()
      expect([...hostCtx.loader.entries()]).toEqual([])
      prepared.push(hostCtx)
    })
    try {
      expect(prepared).toEqual([ctx])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('disposes partial host setup and labels non-Error preparation failures', async () => {
    const dir = tmp()
    const failure = 42
    let disposed = false
    const task = boot(NAME, join(dir, 'cordis.yml'), undefined, (ctx) => {
      ctx.effect(() => () => { disposed = true })
      throw failure
    })

    await expect(task).rejects.toMatchObject({
      message: `${NAME}: host preparation failed: ${failure}`,
      cause: failure,
    })
    expect(disposed).toBe(true)
  })

  it('exposes dshHomePath to Loader config expressions', async () => {
    const dir = tmp()
    const dshHome = join(dir, 'home')
    vi.stubEnv('DSH_HOME', dshHome)
    writeFileSync(join(dir, 'capture.mjs'), [
      'export const name = "capture"',
      'export function apply(ctx, config) {',
      '  ctx.provide("capturedPath", config.path)',
      '}',
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'cordis.yml'), [
      '- id: capture',
      '  name: ./capture.mjs',
      '  config:',
      "    path: !!js dshHomePath('sessions')",
      '',
    ].join('\n'))
    let ctx: Context | undefined
    try {
      ctx = await boot(NAME, join(dir, 'cordis.yml'))
      expect(ctx.get('capturedPath')).toBe(join(dshHome, 'sessions'))
    } finally {
      await ctx?.fiber.dispose()
      vi.unstubAllEnvs()
    }
  })

  it('returns instead of asserting over a tree a surface disposed mid-startup', async () => {
    // A surface can dispose the root fiber while boot() is still awaiting the
    // Loader, before the last entry settles. The Loader service goes with the
    // tree, so reading it for the post-boot assertions would crash an app that
    // exited exactly as the user asked.
    const dir = tmp()
    writeFileSync(join(dir, 'exiting.mjs'), [
      'export const name = "exiting"',
      'export function apply(ctx) {',
      '  void ctx.root.fiber.dispose()',
      '}',
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'delayed.mjs'), [
      'await new Promise(resolve => setTimeout(resolve, 10))',
      'export function apply() {}',
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'cordis.yml'), [
      '- id: exiting',
      '  name: ./exiting.mjs',
      '- id: delayed',
      '  name: ./delayed.mjs',
      '',
    ].join('\n'))
    const ctx = await boot(NAME, join(dir, 'cordis.yml'))
    expect(ctx.get('loader')).toBeUndefined()
  })

  it('rejects (never exits 0 half-empty) when a config names a plugin that cannot be imported', async () => {
    const dir = tmp()
    writeFileSync(join(dir, 'cordis.yml'), '- id: ghost\n  name: ./missing.mjs\n')
    await expect(boot(NAME, join(dir, 'cordis.yml'))).rejects.toThrow(
      `${NAME}: plugin tree failed to load: ${NAME}: plugin(s) failed to load: ./missing.mjs; `
        + 'Cordis startup failed because these plugin(s) could not be resolved (see the error(s) logged above)',
    )
  })

  it('labels a deferred config failure with its row and leaves the source file unchanged', async () => {
    const dir = tmp()
    const configPath = join(dir, 'cordis.yml')
    const config = [
      '- id: invalid-config',
      '  name: ./noop.mjs',
      '  config:',
      '    value: !!js "JSON.parse(\'invalid\')"',
      '',
    ].join('\n')
    writeFileSync(join(dir, 'noop.mjs'), 'export function apply() {}\n')
    writeFileSync(configPath, config)

    await expect(boot(NAME, configPath)).rejects.toThrow(
      `${NAME}: plugin tree failed to load: ${NAME}: 1 entry did not activate\n./noop.mjs: SyntaxError: Unexpected token`,
    )
    expect(readFileSync(configPath, 'utf8')).toBe(config)
  })

  it('appends the deepest cause with its original stack to the load failure', async () => {
    const dir = tmp()
    writeFileSync(join(dir, 'failing.mjs'), [
      'export function apply() {',
      "  const failure = new Error('pinned activation failure')",
      "  failure.stack = 'Error: pinned activation failure\\n    at failing-fixture'",
      '  throw failure',
      '}',
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'cordis.yml'), '- id: failing\n  name: ./failing.mjs\n')
    await expect(boot(NAME, join(dir, 'cordis.yml'))).rejects.toThrow(new RegExp([
      String.raw`1 entry did not activate\n\./failing\.mjs: Error: pinned activation failure\n {4}at failing-fixture$`,
    ].join('')))
  })

  it('falls back to the deepest cause message when its stack was erased', async () => {
    const dir = tmp()
    const deepest = new Error('stackless deep failure')
    delete (deepest as { stack?: string }).stack
    await expect(boot(NAME, join(dir, 'cordis.yml'), undefined, () => {
      throw new Error('wrapped setup failure', { cause: deepest })
    })).rejects.toThrow(
      `${NAME}: host preparation failed: wrapped setup failure\nstackless deep failure`,
    )
  })

  it('reports a pending real Loader fiber and the service unresolved in its own context', async () => {
    const dir = tmp()
    writeFileSync(join(dir, 'waiting.mjs'), 'export const inject = ["neverProvided"]\nexport function apply() {}\n')
    writeFileSync(join(dir, 'cordis.yml'), '- id: waiting\n  name: ./waiting.mjs\n')
    await expect(boot(NAME, join(dir, 'cordis.yml'))).rejects.toThrow([
      `${NAME}: 1 entry did not activate`,
      './waiting.mjs: pending (waiting for service: neverProvided)',
    ].join('\n'))
  })
})

describe('installation-closure-first row imports', () => {
  type ProfileCopies = 'own' | 'linked' | 'none'
  interface Stage {
    config: string
    anchor: string
    install: string
  }
  const SHADOWED = ['in-box-plugin', '@acme/scoped-plugin'] as const

  /** The base URL the Include resolves a configuration's rows from: its directory. */
  const configDirectory = (config: string): string => new URL('.', pathToFileURL(config)).href

  /** Stage an installation and a profile whose `node_modules` holds the given kind of copy of each in-box plugin. */
  function stage(profileCopies: ProfileCopies = 'own'): Stage {
    const dir = tmp()
    const install = join(dir, 'install')
    const anchor = join(install, 'package.json')
    mkdirSync(install, { recursive: true })
    writeFileSync(anchor, JSON.stringify({
      name: 'dsh-app', dependencies: { 'in-box-plugin': '1.0.0', '@acme/scoped-plugin': '1.0.0' },
    }))
    for (const [root, origin] of [[install, 'installation'], [join(dir, 'profile'), 'profile']] as const) {
      for (const [name, key] of [['in-box-plugin', 'inBox'], ['@acme/scoped-plugin', 'scoped']] as const) {
        const plugin = join(root, 'node_modules', name)
        mkdirSync(plugin, { recursive: true })
        writeFileSync(join(plugin, 'package.json'), JSON.stringify({
          name, type: 'module', exports: { '.': './index.mjs', './entry': './entry.mjs' },
        }))
        for (const file of ['Index', 'Entry']) {
          writeFileSync(join(plugin, `${file.toLowerCase()}.mjs`), `export function apply(ctx) { ctx.provide("${key}${file}", "${origin}") }\n`)
        }
      }
    }
    const profile = join(dir, 'profile')
    for (const name of SHADOWED) {
      const own = join(profile, 'node_modules', name)
      if (profileCopies === 'own') continue
      rmSync(own, { recursive: true })
      // The maintained fallback holds one link per in-box package, pointing at the installation's copy.
      if (profileCopies === 'linked') symlinkSync(join(install, 'node_modules', name), own, 'junction')
    }
    const outOfTree = join(profile, 'node_modules', 'out-of-tree-plugin')
    mkdirSync(outOfTree, { recursive: true })
    writeFileSync(join(outOfTree, 'package.json'), JSON.stringify({ name: 'out-of-tree-plugin', type: 'module', exports: './index.mjs' }))
    writeFileSync(join(outOfTree, 'index.mjs'), 'export function apply(ctx) { ctx.provide("outOfTreeLoaded", true) }\n')
    writeFileSync(join(profile, 'relative.mjs'), 'export function apply(ctx) { ctx.provide("relativeLoaded", true) }\n')
    const config = join(profile, 'cordis.yml')
    writeFileSync(config, [
      '- id: in-box', "  name: 'in-box-plugin'",
      '- id: in-box-entry', "  name: 'in-box-plugin/entry'",
      '- id: scoped', "  name: '@acme/scoped-plugin/entry'",
      '- id: out-of-tree', "  name: 'out-of-tree-plugin'",
      '- id: relative', "  name: './relative.mjs'",
      '',
    ].join('\n'))
    return { config, anchor, install }
  }

  /**
   * Boot while recording the base URL every row import was requested from,
   * through the Node loader shape `shape` leaves in place.
   */
  async function bootRecordingParents(
    config: string,
    anchor: string | undefined,
    shape: (internal: ModuleLoader) => ModuleLoader = internal => internal,
  ): Promise<{ ctx: Context; parents: string[] }> {
    const parents: string[] = []
    const ctx = await boot(NAME, config, undefined, (ctx) => {
      const internal = ctx.loader.internal
      if (internal === undefined) throw new Error('Node supplies the internal module loader')
      ctx.loader.internal = new Proxy(shape(internal), {
        get(target, property) {
          const value: unknown = Reflect.get(target, property, target)
          if (typeof value !== 'function') return value
          const method = value as (...args: unknown[]) => unknown
          if (property !== 'import') return (...args: unknown[]) => method.apply(target, args)
          return (specifier: string, parentURL: string, ...rest: unknown[]) => {
            parents.push(parentURL)
            return method.apply(target, [specifier, parentURL, ...rest])
          }
        },
      })
    }, undefined, anchor)
    return { ctx, parents }
  }

  /** The Node 22 loader shape: `resolve` answers what Node 24's `resolveSync` does. */
  function v1Loader(internal: ModuleLoader): ModuleLoader {
    return new Proxy(internal, {
      get(target, property) {
        if (property === 'version') return 'v1'
        if (property === 'resolve') {
          return async (specifier: string, parentURL: string): Promise<ResolveResult> => target.version === 'v2'
            ? target.resolveSync(parentURL, { specifier })
            : target.resolve(specifier, parentURL, {})
        }
        const value: unknown = Reflect.get(target, property, target)
        return typeof value === 'function' ? (...args: unknown[]) => (value as (...args: unknown[]) => unknown).apply(target, args) : value
      },
    })
  }

  async function expectLoaded(ctx: Context, origin: 'installation' | 'profile'): Promise<void> {
    try {
      expect(ctx.get('inBoxIndex')).toBe(origin)
      expect(ctx.get('inBoxEntry')).toBe(origin)
      expect(ctx.get('scopedEntry')).toBe(origin)
      expect(ctx.get('outOfTreeLoaded')).toBe(true)
      expect(ctx.get('relativeLoaded')).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  }

  it('loads an in-box plugin from the installation while the profile shadows its package name', async () => {
    const { config, anchor, install } = stage()
    const { ctx, parents } = await bootRecordingParents(config, anchor)
    await expectLoaded(ctx, 'installation')
    expect(parents).toContain(pathToFileURL(join(install, 'package.json')).href)
    expect(parents).toContain(configDirectory(config))
  })

  for (const [label, shape] of [['Node 24', (internal: ModuleLoader) => internal], ['Node 22', v1Loader]] as const) {
    it(`keeps the configuration project resolution when it already reaches the installation's copy (${label} loader)`, async () => {
      const { config, anchor } = stage('linked')
      const { ctx, parents } = await bootRecordingParents(config, anchor, shape)
      await expectLoaded(ctx, 'installation')
      expect(parents.length).toBeGreaterThan(0)
      expect(new Set(parents)).toEqual(new Set([configDirectory(config)]))
    })
  }

  it('loads an in-box plugin from the installation when the configuration cannot resolve the name', async () => {
    const { config, anchor, install } = stage('none')
    const { ctx, parents } = await bootRecordingParents(config, anchor)
    await expectLoaded(ctx, 'installation')
    expect(parents).toContain(pathToFileURL(join(install, 'package.json')).href)
  })

  it('keeps the configuration project resolution when no installation anchor is given', async () => {
    const { config } = stage()
    const { ctx } = await bootRecordingParents(config, undefined)
    await expectLoaded(ctx, 'profile')
  })
})
