/**
 * Consumer-surface tests for the search tools over a FAKE subprocess service
 * and a FAKE spill backend, exercised through `ctx.tools.execute()` so nothing
 * bypasses the tool registry. The fake service makes every seam outcome
 * scriptable — spawn failure, chunked or hanging stdout, abort/timeout kills,
 * signal kills, ripgrep exit codes — so these tests verify schemas, argument
 * validation, argv construction, workdir derivation, signal forwarding,
 * `SEARCH_*` error classification, streamed acquisition and its byte cap,
 * incremental parsing, the ignore-respecting candidate pass, retention,
 * incomplete results, the content-free diagnostics line, formatted-result
 * spill handoff, and the no-background-job invariant.
 * Real-`rg` behavior is pinned separately in integration.spec.ts.
 */

import { describe, expect, it } from 'vitest'
import { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { Context } from '@deepseek-ai/cordis'
import { join, sep } from 'node:path'
import { createUserMessage, CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { TOOL_ABORTED_BEFORE_DISPATCH, type ToolExecutionResult, type ToolExecutionToken, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessCollectedOutputs, SubprocessHandle, SubprocessOutcome, SubprocessOutputRead, SubprocessOutputReader, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { rgPath } from '@vscode/ripgrep'
import { SpillLocator, SpillStore } from '@deepseek-ai/dsh-spill'
import type { ReadTextSpill, ReadTextSpillPage, SaveTextSpill, SpillRef } from '@deepseek-ai/dsh-spill'
import * as ToolFsSearch from '@deepseek-ai/dsh-tool-fs-search'
import {
  buildGlobCommand,
  buildGrepCommand,
  formatGrepMatches,
  parseGrepMatches,
  presentGlobCall,
  presentGlobResult,
  presentGrepCall,
  presentGrepResult,
  previewLine,
  resolveRgPath,
  sampleAcrossTopLevel,
  toWorkdirRelative,
} from '@deepseek-ai/dsh-tool-fs-search'
import { GrepRecordParser, PathLineParser, runSearch, searchBudgetMs, startSearchTrace } from '../src/search-core.ts'
import { buildGrepCandidates } from '../src/grep.ts'

const testToolSignal = new AbortController().signal

/**
 * Normalize a POSIX-style test path to the platform separator: the sampler and
 * the workdir-relative display conversion group by `node:path.sep`, so
 * `/`-literal paths would collapse into per-path groups on Windows.
 */
const w = (path: string): string => path.replaceAll('/', sep)

/** One scripted collect-mode stream, returned by `readFrom(0)` after settlement. */
interface ScriptedStream {
  text: string
  lossy?: boolean
  spillPath?: string
}

/** One scripted stdout pipe: the bytes the process writes, one `data` event per entry, in order. */
interface ScriptedPipe {
  chunks: readonly (string | Buffer)[]
  /** The process never exits by itself: it settles only once its tree is terminated. */
  hang?: boolean
  /** The pipe fails with this error instead of delivering its chunks. */
  error?: Error
}

/** One scripted spawn: exit facts, the stdout pipe, and the collected stderr tail. */
interface ScriptedRun {
  outcome: SubprocessOutcome
  stdout: ScriptedPipe
  stderr: ScriptedStream
  /** What `terminate()` settles the run with; defaults to a SIGTERM kill. */
  terminated?: Partial<SubprocessOutcome>
}

/** Overrides for a scripted run; `stdout` turns the plain text into a chunked or hanging pipe. */
interface ScriptedOverrides {
  exitCode?: number | null
  signal?: NodeJS.Signals | null
  stderr?: ScriptedStream
  stdout?: ScriptedPipe
  /** What `terminate()` settles the run with; defaults to a SIGTERM kill. */
  terminated?: Partial<SubprocessOutcome>
}

/** A successful run writing the given stdout; overrides script the failure shapes. */
function runResult(stdout: string | ScriptedPipe = '', overrides: ScriptedOverrides = {}): ScriptedRun {
  const { exitCode, signal, stderr, stdout: pipe, terminated } = overrides
  const chunks = typeof stdout === 'string' ? (stdout.length > 0 ? [stdout] : []) : stdout.chunks
  const hang = (typeof stdout === 'object' ? stdout.hang : undefined) ?? pipe?.hang ?? false
  return {
    outcome: { exitCode: exitCode === undefined ? 0 : exitCode, signal: signal === undefined ? null : signal },
    stdout: { chunks, ...(hang ? { hang } : {}), ...(typeof stdout === 'object' && stdout.error !== undefined ? { error: stdout.error } : {}) },
    stderr: stderr ?? { text: '' },
    ...terminated !== undefined ? { terminated } : {},
  }
}

/** A fixed-response collect-mode reader: the tools read the stream once, from 0, after settlement. */
class FakeReader implements SubprocessOutputReader {
  constructor(private readonly read: ScriptedStream) {}

  readFrom(_fromByte: number): SubprocessOutputRead {
    return {
      text: this.read.text,
      nextOffset: 0,
      lossy: this.read.lossy ?? false,
      ...this.read.spillPath !== undefined ? { spillPath: this.read.spillPath } : {},
    }
  }
}

/**
 * A scripted stdout pipe. Each queued entry is pushed as its own chunk; a
 * process that is not hanging closes the pipe after its last chunk, and a
 * hanging one closes it only from `closePipe` (its tree was terminated).
 */
class FakePipe extends Readable {
  private readonly queue: Buffer[]
  private pipeClosed = false

  constructor(chunks: readonly (string | Buffer)[], private readonly hang: boolean, private readonly failure?: Error) {
    super()
    this.queue = chunks.map(chunk => (typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk))
  }

  override _read(): void {
    if (this.failure !== undefined) {
      this.destroy(this.failure)
      return
    }
    const next = this.queue.shift()
    if (next !== undefined) {
      this.push(next)
      return
    }
    if (!this.hang) this.closePipe()
  }

  closePipe(): void {
    if (this.pipeClosed) return
    this.pipeClosed = true
    this.queue.length = 0
    this.push(null)
  }
}

/**
 * A scriptable subprocess handle: `done` resolves with the scripted outcome
 * once the pipe closed (or rejects with the scripted error), `terminate()`
 * records the call, closes the pipe, and settles with the terminated outcome,
 * and the spec's abort signal terminates the handle — mirroring the seam's
 * abort→terminate escalation.
 */
class FakeHandle implements SubprocessHandle {
  readonly pid = 4242
  readonly stdin = undefined
  readonly stdout: Readable | undefined
  readonly stderr = undefined
  readonly control = undefined
  readonly collected: SubprocessCollectedOutputs
  readonly done: Promise<SubprocessOutcome>
  /** True once `done` settled — the search tools must never leave a spawn running. */
  settled = false
  /** True when the handle's termination path ran (abort signal or explicit terminate). */
  terminated = false

  constructor(spec: SubprocessSpawnSpec, script: () => ScriptedRun | { reject: Error }, dropReaders: boolean, dropPipe: boolean) {
    const scripted = script()
    const settle = Promise.withResolvers<SubprocessOutcome>()
    this.done = settle.promise
    this.done.then(
      () => { this.settled = true },
      () => { this.settled = true },
    )
    // The abort listener attaches BEFORE the scripted run settles, mirroring
    // a real spawn: the escalation is armed when the process starts.
    if ('reject' in scripted) {
      // A spawn failure produces no process output, so no streams exist.
      this.collected = {}
      settle.reject(scripted.reject)
      return
    }
    this.collected = dropReaders ? {} : { stderr: new FakeReader(scripted.stderr) }
    const pipe = dropPipe ? undefined : new FakePipe(scripted.stdout.chunks, scripted.stdout.hang === true, scripted.stdout.error)
    this.stdout = pipe
    if (dropPipe) setImmediate(() => { settle.resolve(scripted.outcome) })
    // A process that exits by itself settles once its output was written out.
    pipe?.on('end', () => {
      if (scripted.stdout.hang !== true) settle.resolve(scripted.outcome)
    })
    this.terminateTree = () => {
      pipe?.closePipe()
      settle.resolve({ exitCode: null, signal: 'SIGTERM', ...scripted.terminated })
    }
    // The abort listener attaches once the handle is complete, mirroring a
    // real spawn: the escalation is armed when the process starts.
    spec.signal?.addEventListener('abort', () => { this.terminate() }, { once: true })
    if (spec.signal?.aborted) this.terminate()
  }

  private terminateTree: () => void = () => {}

  terminate(): void {
    this.terminated = true
    // A real tree dies a moment after the signal; the pipe closes first.
    setImmediate(() => { this.terminateTree() })
  }

  waitForExit(_signal?: AbortSignal): Promise<boolean> {
    return Promise.resolve(true)
  }
}

/**
 * A scriptable fake subprocess service: `spawn()` records every spec and
 * returns a handle scripted by the armed `handler`. The search tools must
 * never spawn outside a single awaited search, so every test can assert on
 * the exact spawn specs and settled handles.
 */
class FakeSubprocess extends SubprocessRuntime {
  spawns: SubprocessSpawnSpec[] = []
  override async resolveExecutable(command: string): Promise<string> { return command }
  override spawnTerminal(): Promise<never> { throw new Error('search tools spawn pipes, never terminals') }
  handles: FakeHandle[] = []
  /** Arms the per-spawn script; a `{ reject }` return scripts a spawn-level failure. */
  handler: (spec: SubprocessSpawnSpec, index: number) => ScriptedRun | { reject: Error } = () => runResult('')
  /** When true, spawned handles drop their collect readers (the defensive branch). */
  dropReaders = false
  /** When true, spawned handles expose no stdout pipe (a nonconforming provider). */
  dropPipe = false
  /** When true, the provider claims a remote execution world. */
  remote = false

  override get locality(): 'local' | 'remote' {
    return this.remote ? 'remote' : 'local'
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.spawns.push(spec)
    const handle = new FakeHandle(spec, () => this.handler(spec, this.spawns.length - 1), this.dropReaders, this.dropPipe)
    this.handles.push(handle)
    return handle
  }
}

/** A recording spill backend; arm `failWith` to script a storage failure. */
class FakeSpill extends SpillStore {
  saves: SaveTextSpill[] = []
  failWith?: Error

  override saveText(input: SaveTextSpill): Promise<SpillRef> {
    if (this.failWith) return Promise.reject(this.failWith)
    this.saves.push(input)
    return Promise.resolve({
      locator: SpillLocator(`/spill/${input.suggestedName}`),
      bytes: Buffer.byteLength(input.content, 'utf8'),
    })
  }

  override readText(_input: ReadTextSpill): Promise<ReadTextSpillPage> {
    return Promise.reject(new Error('not used by search tests'))
  }
}

interface SetupOptions {
  config?: Partial<ToolFsSearch.Config>
  spill?: boolean
}

const DEFAULT_CONFIG = { sampleOverCapGlobResults: true } satisfies ToolFsSearch.Config

async function setup(options: SetupOptions = {}) {
  const ctx = new Context()
  const warnings: string[] = []
  const infos: string[] = []
  ctx.logger.warn = ((message: unknown) => { warnings.push(String(message)) }) as typeof ctx.logger.warn
  ctx.logger.info = ((message: unknown) => { infos.push(String(message)) }) as typeof ctx.logger.info
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(FakeSubprocess)
  const subprocess = ctx.subprocess as FakeSubprocess
  if (options.spill === true) await ctx.plugin(FakeSpill)
  const fiber = await ctx.plugin(ToolFsSearch, { ...DEFAULT_CONFIG, ...options.config })
  const spill = options.spill === true ? ctx.get('spillStore') as FakeSpill : undefined
  return { ctx, subprocess, spill, fiber, warnings, infos }
}

/** A stand-in agent whose session header carries the given cwd (and a stable id). */
const agent = (cwd?: string) => ({ session: { header: { id: 'session-1', ...cwd !== undefined ? { cwd } : {} } } })

let callCounter = 0
/**
 * Run one call as a genuine nested dispatch: a composite tool's live
 * execution token is the parent, the way `run_code` bridges a sub-call. A
 * caller cannot declare itself nested by supplying any other value.
 */
async function nestedCall(
  ctx: Context,
  name: string,
  args: unknown,
  options: { agent?: object; signal?: AbortSignal } = {},
): Promise<ToolExecutionResult> {
  let inner: ToolExecutionResult | undefined
  const composite = `composite-${++callCounter}`
  ctx.tools.register({
    name: composite,
    description: 'Runs one tool as a nested dispatch.',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: () => [] },
    async execute(_args: unknown, exec: ToolRunContext) {
      inner = await call(ctx, name, args, { ...options, parent: exec.token })
      return 'done'
    },
  })
  const outer = await call(ctx, composite, {}, options)
  if (outer.isError) throw new Error(outer.error.message)
  /* v8 ignore next -- the composite sets `inner` before it settles successfully */
  if (inner === undefined) throw new Error('nested call did not settle')
  return inner
}

function call(
  ctx: Context,
  name: string,
  args: unknown,
  options: { agent?: object; signal?: AbortSignal; parent?: ToolExecutionToken } = {},
) {
  return ctx.tools.execute({
    signal: testToolSignal,
    callId: CallId(`call-${++callCounter}`),
    name,
    arguments: args,
    ...options.agent ? { agent: options.agent as never } : {},
    ...options.signal ? { signal: options.signal } : {},
    ...options.parent ? { parent: options.parent } : {},
  })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(b => b.type === 'text').map(b => b.text).join('')
}

/** One bounded rg match record, without its output-record LF. */
function matchLine(path: string, lineNumber: number, lineText: string): string {
  return `${path}\0${lineNumber}\0${lineText.replace(/\r?\n$/, '')}`
}

/** The VCS exclusion arguments every search carries, in order. */
const VCS_EXCLUDES = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl'].flatMap(name => [`--glob=!**/${name}`, `--glob=!**/${name}/**`])

/** The two argv vectors a default (ignore-respecting) search spawns. */
function spawnedArgv(subprocess: FakeSubprocess, index: number): string[] {
  return (subprocess.spawns[index]?.argv ?? []).slice(2)
}

/** The error `info` of a failed result, narrowed for assertions. */
function errorCode(result: { isError: boolean; error?: { info?: { code?: string } } }): string | undefined {
  return result.error?.info?.code
}

describe('registration', () => {
  it('registers glob and grep unconditionally with their prompt sections', async () => {
    const { ctx, subprocess } = await setup()
    // Registration performs NO load-time probe: the packaged binary is always
    // available, so nothing spawns until a tool call.
    expect(subprocess.spawns).toHaveLength(0)
    expect(ctx.tools.schemas().map(s => s.name).sort()).toEqual(['glob', 'grep'])
    const prompt = renderPrompt(await ctx.systemPrompt.assemble())
    expect(prompt).toContain('Use the glob tool')
    expect(prompt).toContain('Use the grep tool')
    expect(prompt).toContain('sampled across top-level entries')
    expect(prompt).not.toContain('sampled across top-level directories')
    const glob = ctx.tools.schemas().find(schema => schema.name === 'glob')
    expect(glob?.description).toContain('sampled across top-level entries')
  })

  it('declares the order, scope, and completeness contracts in both prompts and schemas', async () => {
    const { ctx } = await setup()
    const prompt = renderPrompt(await ctx.systemPrompt.assemble())
    expect(prompt).toContain('The order is unspecified unless sort is set')
    expect(prompt).toContain('skipped unless respectIgnore is false (VCS metadata directories are always excluded)')
    expect(prompt).toContain('Hidden files are searched; files the project ignores')
    expect(prompt.split('A result headed "Search incomplete"')).toHaveLength(3)
    expect(prompt).not.toContain('modification-time')
    const glob = ctx.tools.schemas().find(schema => schema.name === 'glob')
    const grep = ctx.tools.schemas().find(schema => schema.name === 'grep')
    expect(glob?.description).toContain('in an unspecified order unless sort is set')
    expect(grep?.description).toContain('Includes hidden files and skips files the project ignores')
    expect(glob?.parameters.properties).toMatchObject({
      sort: { type: 'string', enum: ['none', 'modified-asc', 'modified-desc'] },
      respectIgnore: { type: 'boolean' },
    })
    expect(grep?.parameters.properties).toMatchObject({ respectIgnore: { type: 'boolean' } })
    expect(glob?.parameters.required).toEqual(['pattern'])
    expect(grep?.parameters.required).toEqual(['pattern'])
  })

  it('declares glob and grep concurrency-safe', async () => {
    const { ctx } = await setup()
    expect(ctx.tools.executionMode({ signal: testToolSignal, callId: CallId('glob-safe'), name: 'glob', arguments: { pattern: '*.ts' } }))
      .toEqual({ kind: 'parallel' })
    expect(ctx.tools.executionMode({ signal: testToolSignal, callId: CallId('grep-safe'), name: 'grep', arguments: { pattern: 'needle' } }))
      .toEqual({ kind: 'parallel' })
  })

  it('stays pending until ctx.subprocess exists (inject)', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(ToolFsSearch, DEFAULT_CONFIG) // no subprocess service
    expect(ctx.tools.schemas()).toHaveLength(0)
  })

  it('unregisters everything on fiber disposal (HMR safety)', async () => {
    const { ctx, fiber } = await setup()
    expect(ctx.tools.schemas()).toHaveLength(2)
    await fiber.dispose()
    expect(ctx.tools.schemas()).toHaveLength(0)
    const sections = (await ctx.systemPrompt.assemble()).sections.map(s => s.name)
    expect(sections).not.toContain('tool:glob')
    expect(sections).not.toContain('tool:grep')
  })

  it('attaches the configured timeoutMs to both tool definitions', async () => {
    const { ctx } = await setup({ config: { timeoutMs: 5000 } })
    expect(ctx.tools.get('glob')?.timeoutMs).toBe(5000)
    expect(ctx.tools.get('grep')?.timeoutMs).toBe(5000)
  })

  it('defaults the timeout budget to 30 seconds', async () => {
    const { ctx } = await setup()
    expect(ctx.tools.get('glob')?.timeoutMs).toBe(30_000)
    expect(ctx.tools.get('grep')?.timeoutMs).toBe(30_000)
  })

  it('describes the head of the listing when over-cap sampling is disabled', async () => {
    const { ctx } = await setup({ config: { sampleOverCapGlobResults: false } })
    const prompt = renderPrompt(await ctx.systemPrompt.assemble())
    expect(prompt).toContain('a larger one keeps the head of the listing')
    expect(prompt).not.toContain('sampled across top-level entries')
    const glob = ctx.tools.schemas().find(schema => schema.name === 'glob')
    expect(glob?.description).toContain('a larger result returns the first 100 paths of the listing')
    expect(glob?.description).not.toContain('sampled across top-level entries')
  })
})

describe('config validation', () => {
  it('requires an explicit over-cap glob sampling choice', () => {
    expect(() => new ToolFsSearch.Config()).toThrow(/sampleOverCapGlobResults/)
    expect(new ToolFsSearch.Config({ sampleOverCapGlobResults: false })).toMatchObject({
      sampleOverCapGlobResults: false,
      globMaxResults: 100,
      diagnostics: false,
    })
  })

  it.each([
    ['globMaxResults', { globMaxResults: 0 }],
    ['grepMaxMatches', { grepMaxMatches: -1 }],
    ['grepMaxLineBytes', { grepMaxLineBytes: 1.5 }],
    ['rawOutputMaxBytes', { rawOutputMaxBytes: 0 }],
    ['graceMs', { graceMs: 0 }],
    ['stderrMaxBytes', { stderrMaxBytes: -1 }],
    ['timeoutMs', { timeoutMs: -100 }],
  ] as const)('rejects a non-positive or fractional %s at load', async (name, config) => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(FakeSubprocess)
    await expect(ctx.plugin(ToolFsSearch, { ...DEFAULT_CONFIG, ...config })).rejects.toThrow(new RegExp(`tool-fs-search: ${name} must be a positive integer`))
  })

  it('rejects a grace beyond the Node timer range at load', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(FakeSubprocess)
    await expect(ctx.plugin(ToolFsSearch, {
      ...DEFAULT_CONFIG,
      graceMs: MAX_TIMER_DELAY_MS + 1,
    })).rejects.toThrow(`tool-fs-search: graceMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
  })
})

describe('command construction (plain argv)', () => {
  it('glob: the pattern search and the candidate listing share the ignore-respecting scope and the VCS excludes', () => {
    expect(buildGlobCommand({ pattern: '**/*.ts', sort: 'none', respectIgnore: true })).toEqual({
      argv: ['--files', '--hidden', '--no-require-git', '--glob=**/*.ts', ...VCS_EXCLUDES],
      candidates: ['--files', '--hidden', '--no-require-git', ...VCS_EXCLUDES],
    })
  })

  it('glob: the search root rides behind -- as a plain element of both passes', () => {
    expect(buildGlobCommand({ pattern: '*.md', path: 'docs dir', sort: 'none', respectIgnore: true })).toEqual({
      argv: ['--files', '--hidden', '--no-require-git', '--glob=*.md', ...VCS_EXCLUDES, '--', 'docs dir'],
      candidates: ['--files', '--hidden', '--no-require-git', ...VCS_EXCLUDES, '--', 'docs dir'],
    })
  })

  it('glob: a requested modification-time order is ripgrep\'s own sort flag', () => {
    const asc = buildGlobCommand({ pattern: '*.ts', sort: 'modified-asc', respectIgnore: true }).argv
    expect(asc.slice(0, 5)).toEqual(['--files', '--hidden', '--no-require-git', '--glob=*.ts', '--sort=modified'])
    const desc = buildGlobCommand({ pattern: '*.ts', sort: 'modified-desc', respectIgnore: true }).argv
    expect(desc.slice(0, 5)).toEqual(['--files', '--hidden', '--no-require-git', '--glob=*.ts', '--sortr=modified'])
    // The default passes no ordering flag, so ripgrep keeps its parallel traversal.
    expect(buildGlobCommand({ pattern: '*.ts', sort: 'none', respectIgnore: true }).argv).not.toContain('--sort=modified')
  })

  it('glob: respectIgnore false is one exact --no-ignore search with no candidate pass', () => {
    expect(buildGlobCommand({ pattern: '*.ts', sort: 'none', respectIgnore: false })).toEqual({
      argv: ['--files', '--hidden', '--no-ignore', '--glob=*.ts', ...VCS_EXCLUDES],
    })
  })

  it('grep: fixed bounded rg argv with the pattern in --regexp= form, hidden files, and the ignore rules', () => {
    expect(buildGrepCommand({ pattern: 'foo.*bar', respectIgnore: true }, 2000)).toEqual([
      '--with-filename',
      '--line-number',
      '--no-heading',
      '--color=never',
      '--hidden',
      '--field-match-separator=\\x00',
      '--max-columns=2000',
      '--max-columns-preview',
      '--regexp=foo.*bar',
      '--no-require-git',
      ...VCS_EXCLUDES,
    ])
  })

  it('grep: include in --glob= form, path behind --, both plain elements', () => {
    expect(buildGrepCommand({ pattern: 'x', path: '-leading-dash', include: '*.{ts,tsx}', respectIgnore: true }, 17))
      .toEqual([
        '--with-filename',
        '--line-number',
        '--no-heading',
        '--color=never',
        '--hidden',
        '--field-match-separator=\\x00',
        '--max-columns=17',
        '--max-columns-preview',
        '--regexp=x',
        '--no-require-git',
        '--glob=*.{ts,tsx}',
        ...VCS_EXCLUDES,
        '--',
        '-leading-dash',
      ])
  })

  it('grep: respectIgnore false searches ignored files and needs no candidate pass', () => {
    expect(buildGrepCommand({ pattern: 'x', include: '*.ts', respectIgnore: false }, 2000)).toEqual([
      '--with-filename',
      '--line-number',
      '--no-heading',
      '--color=never',
      '--hidden',
      '--field-match-separator=\\x00',
      '--max-columns=2000',
      '--max-columns-preview',
      '--regexp=x',
      '--no-ignore',
      '--glob=*.ts',
      ...VCS_EXCLUDES,
    ])
    expect(buildGrepCandidates({ pattern: 'x', include: '*.ts', respectIgnore: false })).toBeUndefined()
  })

  it('grep: only an include filter under the ignore rules needs the candidate listing', () => {
    expect(buildGrepCandidates({ pattern: 'x', respectIgnore: true })).toBeUndefined()
    expect(buildGrepCandidates({ pattern: 'x', path: 'src', include: '*.ts', respectIgnore: true }))
      .toEqual(['--files', '--hidden', '--no-require-git', ...VCS_EXCLUDES, '--', 'src'])
  })

  it('defaults sort to none and respectIgnore to true', () => {
    expect(ToolFsSearch.parseGlobArgs({ pattern: '*.ts' })).toEqual({ pattern: '*.ts', sort: 'none', respectIgnore: true })
    expect(ToolFsSearch.parseGlobArgs({ pattern: '*.ts', sort: 'modified-desc', respectIgnore: false }))
      .toEqual({ pattern: '*.ts', sort: 'modified-desc', respectIgnore: false })
    expect(ToolFsSearch.parseGrepArgs({ pattern: 'x', respectIgnore: false })).toEqual({ pattern: 'x', respectIgnore: false })
  })

  it.each([
    ['a command-substitution pattern', '$(rm -rf /)'],
    ['a backtick pattern', '`touch pwned`'],
    ['a pattern with double quotes and spaces', 'say "hi there"'],
    ['a pattern with single quotes', "it's"],
    ['a pattern with newlines', 'a\nb'],
    ['a leading-dash pattern', '--flag'],
    ['glob metacharacters', '*?[a-z]{x,y}'],
  ])('keeps %s as ONE inert argv element (no shell layer to escape)', (_label, raw) => {
    // The argv vector is handed to rg verbatim: hostile text cannot break out
    // of its argument because there is no shell between the vector and rg.
    expect(buildGrepCommand({ pattern: raw, respectIgnore: true }, 2000)).toContain(`--regexp=${raw}`)
    expect(buildGlobCommand({ pattern: raw, sort: 'none', respectIgnore: true }).argv[3]).toBe(`--glob=${raw}`)
  })
})

describe('workdir derivation and signal forwarding', () => {
  it('forwards the session cwd as the spawn cwd of both passes', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('a.ts\n')
    await call(ctx, 'glob', { pattern: '*' }, { agent: agent('/sessions/s1') })
    expect(subprocess.spawns).toHaveLength(2)
    expect(subprocess.spawns.map(spec => spec.cwd)).toEqual(['/sessions/s1', '/sessions/s1'])
  })

  it('defaults the spawn cwd to process.cwd() without a session cwd', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('a.ts\n')
    await call(ctx, 'glob', { pattern: '*' }, { agent: agent() })
    expect(subprocess.spawns[0]?.cwd).toBe(process.cwd())
    // A non-agent caller takes the same default.
    await call(ctx, 'grep', { pattern: 'x' })
    expect(subprocess.spawns[2]?.cwd).toBe(process.cwd())
  })

  it('refuses the process.cwd() fallback in a remote execution world', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.remote = true
    subprocess.handler = () => runResult('a.ts\n')
    const result = await call(ctx, 'glob', { pattern: '*' }, { agent: agent() })
    expect(result.isError).toBe(true)
    expect(errorCode(result)).toBe('SEARCH_FAILED')
    expect((result.error as { message?: string }).message).toContain('remote execution world')
    expect(subprocess.spawns).toHaveLength(0)
    // An explicit session cwd still names a directory in that world.
    const located = await call(ctx, 'glob', { pattern: '*', respectIgnore: false }, { agent: agent('/machine/work') })
    expect(located.isError).toBe(false)
    expect(subprocess.spawns[0]?.cwd).toBe('/machine/work')
  })

  it('spawns the packaged ripgrep binary with --no-config, a stdout pipe, and a budgeted stderr tail', async () => {
    const { ctx, subprocess } = await setup({
      config: { rawOutputMaxBytes: 1234, graceMs: 5000, stderrMaxBytes: 4096 },
    })
    subprocess.handler = () => runResult('', { exitCode: 1 })
    await call(ctx, 'grep', { pattern: 'needle' })
    const spec = subprocess.spawns[0]
    // --no-config keeps a host RIPGREP_CONFIG_PATH from injecting a
    // preprocessor into this unconfined spawn.
    expect(spec?.argv).toEqual([
      rgPath,
      '--no-config',
      '--with-filename',
      '--line-number',
      '--no-heading',
      '--color=never',
      '--hidden',
      '--field-match-separator=\\x00',
      '--max-columns=2000',
      '--max-columns-preview',
      '--regexp=needle',
      '--no-require-git',
      ...VCS_EXCLUDES,
    ])
    expect(spec?.stdio.stdin).toBe('ignore')
    // stdout is the tool's own pipe, drained and capped by the tool; stderr
    // stays the seam's diagnostic-tail shape (no spill files requested).
    expect(spec?.stdio.stdout).toBe('pipe')
    expect((spec?.stdio.stderr as { maxBytes: number }).maxBytes).toBe(4096)
    expect(spec?.graceMs).toBe(5_000)
  })

  it('defaults the stderr tail budget and grace period when the config omits them', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('', { exitCode: 1 })
    await call(ctx, 'grep', { pattern: 'needle' })
    const spec = subprocess.spawns[0]
    expect((spec?.stdio.stderr as { maxBytes: number }).maxBytes).toBe(64 * 1024)
    expect(spec?.graceMs).toBe(3_000)
  })

  it('forwards exec.signal into every spawn spec', async () => {
    const { ctx, subprocess } = await setup()
    const controller = new AbortController()
    subprocess.handler = () => runResult('')
    const result = await call(ctx, 'glob', { pattern: 'x' }, { signal: controller.signal })
    expect(subprocess.spawns).toHaveLength(2)
    expect(subprocess.spawns.every(spec => spec.signal === controller.signal)).toBe(true)
    expect(result.isError).toBe(false)
  })

  it('reports an abort fired during the run as SEARCH_ABORTED', async () => {
    // The cooperative tool timeout or caller cancellation aborts exec.signal;
    // the subprocess seam then kills every process tree. The tool classifies
    // the first cause it owns: the abort.
    const { ctx, subprocess } = await setup()
    const controller = new AbortController()
    subprocess.handler = () => {
      controller.abort('timeout')
      return runResult('')
    }
    const result = await call(ctx, 'glob', { pattern: '*', respectIgnore: false }, { signal: controller.signal })
    expect(result.isError).toBe(true)
    expect(errorCode(result)).toBe('SEARCH_ABORTED')
    expect(text(result)).toContain('aborted before completion')
    expect(subprocess.handles[0]?.terminated).toBe(true)
  })

  it('the runner itself refuses a pre-aborted signal before spawning', async () => {
    // The registry intercepts most pre-aborted calls; a signal that aborts
    // between the registry check and the body reaches the runner's own guard.
    const { ctx } = await setup()
    const controller = new AbortController()
    controller.abort()
    const trace = startSearchTrace('glob', ctx, { respectIgnore: true, candidates: false })
    const exec = { signal: controller.signal, name: 'glob', callId: CallId('direct-pre-abort') } as unknown as ToolExecution
    await expect(runSearch(ctx, exec, [{ argv: ['--files'], records: new PathLineParser(undefined) }], 1_000, 1_000_000, 3_000, 64 * 1024, trace))
      .rejects.toMatchObject({ name: 'SearchError', code: 'SEARCH_ABORTED' })
    expect(trace.outcome).toBe('aborted')
    expect((ctx.subprocess as FakeSubprocess).spawns).toHaveLength(0)
  })

  it('skips a pre-aborted registry call before spawn()', async () => {
    const { ctx, subprocess } = await setup()
    const controller = new AbortController()
    controller.abort()
    subprocess.handler = () => { throw new Error('aborted before spawn') }
    const result = await call(ctx, 'grep', { pattern: 'x' }, { signal: controller.signal })
    expect(result.isError).toBe(true)
    expect(errorCode(result)).toBe(TOOL_ABORTED_BEFORE_DISPATCH)
    expect(subprocess.spawns).toHaveLength(0)
  })

  it('translates a spawn rejection into SEARCH_FAILED even when the signal aborts concurrently', async () => {
    // The seam rejects only for infrastructure failures (unusable workdir,
    // missing binary); the abort happened after dispatch, so the launch
    // failure is the reportable cause with the original error chained.
    const { ctx, subprocess } = await setup()
    const controller = new AbortController()
    subprocess.handler = () => {
      controller.abort('cancel search')
      return { reject: new Error('spawn ENOENT') }
    }

    const result = await call(ctx, 'grep', { pattern: 'x' }, { signal: controller.signal })

    expect(result.isError).toBe(true)
    expect(errorCode(result)).toBe('SEARCH_FAILED')
    expect(text(result)).toContain('could not start')
  })

  it('classifies a synchronous spawn-creation throw as SEARCH_FAILED', async () => {
    // Node's spawn() throws synchronously for a NUL in argv, and the local
    // impl can throw synchronously for other invalid specs. Creation-time
    // failures must join the error vocabulary instead of escaping raw.
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => { throw new Error('spawn ERR_INVALID_ARG_VALUE') }

    const result = await call(ctx, 'grep', { pattern: 'x' })

    expect(result.isError).toBe(true)
    expect(errorCode(result)).toBe('SEARCH_FAILED')
    expect(text(result)).toContain('could not start')
  })

  it('classifies a synchronous spawn-creation throw after an abort as SEARCH_ABORTED', async () => {
    // The local impl can throw synchronously when the signal aborts between
    // the pre-spawn check and the spawn call; no process was launched, so the
    // abort is the reportable cause.
    const { ctx, subprocess } = await setup()
    const controller = new AbortController()
    subprocess.handler = () => {
      controller.abort('timeout')
      throw new Error('aborted during spawn')
    }

    const result = await call(ctx, 'glob', { pattern: '*' }, { signal: controller.signal })

    expect(result.isError).toBe(true)
    expect(errorCode(result)).toBe('SEARCH_ABORTED')
    expect(text(result)).toContain('aborted before completion')
  })

  it('settles the first pass when the second spawn fails', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = (_spec, index) => (index === 0 ? runResult('a.ts\n') : { reject: new Error('spawn ENOENT') })
    const result = await call(ctx, 'glob', { pattern: '*' })
    expect(result.isError).toBe(true)
    expect(errorCode(result)).toBe('SEARCH_FAILED')
    expect(subprocess.handles.every(handle => handle.settled)).toBe(true)
    expect(subprocess.handles[0]?.terminated).toBe(true)
  })

  it('resolves the packaged ripgrep path lazily, once per process', async () => {
    // The module must not touch @vscode/ripgrep at load (a missing platform
    // package would otherwise fail the whole composition), and repeated
    // resolution reuses the first result. The resolution-failure path is
    // pinned separately in rg-path.spec.ts.
    await setup()
    expect(await resolveRgPath()).toBe(rgPath)
    expect(resolveRgPath()).toBe(resolveRgPath())
  })

  it('rejects when the subprocess implementation drops the requested stderr collector', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.dropReaders = true
    subprocess.handler = () => runResult('', { exitCode: 2 })
    const result = await call(ctx, 'glob', { pattern: '*', respectIgnore: false })
    expect(result.isError).toBe(true)
    expect(errorCode(result)).toBe('SEARCH_FAILED')
    expect(text(result)).toContain('no collected output streams')
  })

  it('rejects when the subprocess implementation exposes no stdout pipe', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.dropPipe = true
    const result = await call(ctx, 'grep', { pattern: 'x' })
    expect(result.isError).toBe(true)
    expect(errorCode(result)).toBe('SEARCH_FAILED')
    expect(text(result)).toContain('no stdout pipe')
  })
})

describe('exit semantics and failure classification', () => {
  it('exit 1 is a successful empty search', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('', { exitCode: 1 })
    const glob = await call(ctx, 'glob', { pattern: '*.nope' })
    expect(glob.isError).toBe(false)
    expect(text(glob)).toBe('No files found')
    const grep = await call(ctx, 'grep', { pattern: 'nope' })
    expect(grep.isError).toBe(false)
    expect(text(grep)).toBe('No matches found')
  })

  it('a regex parse error classifies as SEARCH_INVALID_PATTERN', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('', { exitCode: 2, stderr: { text: 'rg: regex parse error:\n    (\nerror: unclosed group' } })
    const result = await call(ctx, 'grep', { pattern: '(' })
    expect(errorCode(result)).toBe('SEARCH_INVALID_PATTERN')
    expect(text(result)).toContain('regex parse error')
  })

  it('a glob parse error classifies as SEARCH_INVALID_PATTERN', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('', { exitCode: 2, stderr: { text: "rg: error parsing glob '[': unclosed character class" } })
    const result = await call(ctx, 'glob', { pattern: '[' })
    expect(errorCode(result)).toBe('SEARCH_INVALID_PATTERN')
  })

  it('a failed candidate pass fails the search with its own classification', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = (_spec, index) => (index === 0 ? runResult('a.ts\n') : runResult('', { exitCode: 2, stderr: { text: 'rg: missing.dir: IO error: no such file or directory' } }))
    const result = await call(ctx, 'glob', { pattern: '*' })
    expect(errorCode(result)).toBe('SEARCH_FAILED')
    expect(text(result)).toContain('IO error')
  })

  it('other nonzero exits are SEARCH_FAILED carrying the stderr excerpt', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('', { exitCode: 2, stderr: { text: 'rg: missing.dir: IO error: no such file or directory' } })
    const result = await call(ctx, 'grep', { pattern: 'x', path: 'missing.dir' })
    expect(errorCode(result)).toBe('SEARCH_FAILED')
    expect(text(result)).toContain('IO error')
  })

  it('a nonzero exit with EMPTY stderr still reports the exit code', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('', { exitCode: 3 })
    const result = await call(ctx, 'glob', { pattern: '*', respectIgnore: false })
    expect(errorCode(result)).toBe('SEARCH_FAILED')
    expect(text(result)).toContain('exit 3')
  })

  it('truncated stderr gains a truncation note and stderr.spillPath is never read', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('', {
      exitCode: 2,
      stderr: { text: 'tail of diagnostics', lossy: true, spillPath: '/does/not/exist-and-never-read' },
    })
    const result = await call(ctx, 'grep', { pattern: 'x' })
    expect(text(result)).toContain('tail of diagnostics [stderr truncated]')
  })

  it('a signal kill (not timeout, not abort) is SEARCH_FAILED', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('', { exitCode: null, signal: 'SIGKILL' })
    const result = await call(ctx, 'grep', { pattern: 'x' })
    expect(errorCode(result)).toBe('SEARCH_FAILED')
    expect(text(result)).toContain('SIGKILL')
  })

  it('a null exit with no signal (defensive) is SEARCH_FAILED', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('', { exitCode: null, signal: null })
    const result = await call(ctx, 'glob', { pattern: '*', respectIgnore: false })
    expect(errorCode(result)).toBe('SEARCH_FAILED')
    expect(text(result)).toContain('killed by signal (unknown)')
  })
})

describe('raw output acquisition', () => {
  it('fails with SEARCH_RAW_OUTPUT_OVERFLOW and stops the process once the cap is passed', async () => {
    // 17 bytes of output against a 16-byte cap: the process is stopped at the
    // offending chunk instead of running to completion, and nothing it wrote
    // after the cap is parsed.
    const { ctx, subprocess } = await setup({ config: { rawOutputMaxBytes: 16 } })
    subprocess.handler = () => runResult({ chunks: ['0123456789', '6789012345', 'never-parsed'], hang: true })
    const result = await call(ctx, 'grep', { pattern: 'x' })
    expect(errorCode(result)).toBe('SEARCH_RAW_OUTPUT_OVERFLOW')
    expect(text(result)).toContain('20 bytes were read before the search was stopped')
    expect(text(result)).toContain('narrow pattern, path, or include')
    expect(subprocess.handles[0]?.terminated).toBe(true)
    expect(subprocess.handles[0]?.settled).toBe(true)
  })

  it('accepts output that reaches the cap exactly', async () => {
    const record = `${matchLine('a.ts', 1, 'hit')}\n`
    expect(Buffer.byteLength(record)).toBe(11)
    const { ctx, subprocess } = await setup({ config: { rawOutputMaxBytes: 11 } })
    subprocess.handler = () => runResult({ chunks: [record.slice(0, 4), record.slice(4)] })
    const result = await call(ctx, 'grep', { pattern: 'x' })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('Found 1 match\n\na.ts\nLine 1: hit')
  })

  it('fails a candidate pass that overflows the same way', async () => {
    const { ctx, subprocess } = await setup({ config: { rawOutputMaxBytes: 8 } })
    subprocess.handler = (_spec, index) => (index === 0 ? runResult('a.ts\n') : runResult('a-very-long-listing.ts\n'))
    const result = await call(ctx, 'glob', { pattern: '*' })
    expect(errorCode(result)).toBe('SEARCH_RAW_OUTPUT_OVERFLOW')
    expect(subprocess.handles.every(handle => handle.settled)).toBe(true)
  })

  it('stops the process when a record is malformed and reports SEARCH_FAILED', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult({ chunks: ['a.ts\0one\0text\n'], hang: true })
    const result = await call(ctx, 'grep', { pattern: 'x' })
    expect(errorCode(result)).toBe('SEARCH_FAILED')
    expect(text(result)).toContain('invalid line number')
    expect(subprocess.handles[0]?.terminated).toBe(true)
    expect(subprocess.handles[0]?.settled).toBe(true)
  })
})

describe('streamed parsing', () => {
  it('parses grep records identically at every chunk boundary, including inside multi-byte characters', () => {
    const records = [
      matchLine('src/odd\nname.ts', 12, 'héllo wörld'),
      matchLine('b.ts', 3, 'windows line\r'),
      matchLine('c.ts', 1, ''),
    ].join('\n') + '\n'
    const whole = new GrepRecordParser(undefined)
    whole.push(records)
    const expected = whole.complete()
    expect(expected).toEqual([
      { path: 'src/odd\nname.ts', lineNumber: 12, line: 'héllo wörld' },
      { path: 'b.ts', lineNumber: 3, line: 'windows line' },
      { path: 'c.ts', lineNumber: 1, line: '' },
    ])
    for (let cut = 1; cut < records.length; cut++) {
      const split = new GrepRecordParser(undefined)
      split.push(records.slice(0, cut))
      split.push(records.slice(cut))
      expect(split.complete()).toEqual(expected)
    }
    // The runner decodes raw bytes with one StringDecoder across chunks: a
    // multi-byte character cut in half must reassemble.
    const bytes = Buffer.from(records, 'utf8')
    for (const cut of [1, 2, 3, bytes.indexOf(0xc3) + 1, bytes.length - 1]) {
      const decoder = new StringDecoder('utf8')
      const split = new GrepRecordParser(undefined)
      split.push(decoder.write(bytes.subarray(0, cut)))
      split.push(decoder.write(bytes.subarray(cut)))
      split.push(decoder.end())
      expect(split.complete()).toEqual(expected)
    }
  })

  it('a stopped run keeps its complete records and drops the unterminated tail', () => {
    const parser = new GrepRecordParser(undefined)
    parser.push(`${matchLine('a.ts', 1, 'one')}\na.ts\0`)
    expect(parser.partial()).toEqual([{ path: 'a.ts', lineNumber: 1, line: 'one' }])
    // A run that exited normally owes a terminator for every record.
    expect(() => parser.complete()).toThrow('no line terminator')
  })

  it('a path listing splits at line boundaries, keeps a final unterminated line of a complete run, and drops it when stopped', () => {
    const complete = new PathLineParser(undefined)
    complete.push('a.ts\n')
    complete.push('b.')
    complete.push('ts\n')
    complete.push('c.ts\n\nd.ts')
    expect(complete.complete()).toEqual(['a.ts', 'b.ts', 'c.ts', 'd.ts'])
    const stopped = new PathLineParser(undefined)
    stopped.push('a.ts\nb.')
    expect(stopped.partial()).toEqual(['a.ts'])
    const noLine = new PathLineParser(undefined)
    noLine.push('partial')
    expect(noLine.partial()).toEqual([])
  })

  it('a path chunk that ends inside a multi-byte character reassembles it', async () => {
    const line = Buffer.from('src/ünïcödé.ts\n', 'utf8')
    const cut = line.indexOf(0xc3) + 1
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult({ chunks: [line.subarray(0, cut), line.subarray(cut)] })
    const result = await call(ctx, 'glob', { pattern: '*.ts', respectIgnore: false })
    expect(result.value).toEqual({ root: '.', paths: ['src/ünïcödé.ts'] })
  })

  it('a large listing drains in pieces, yielding to the event loop between them', async () => {
    const line = `${'p'.repeat(98)}.ts\n`
    const perChunk = Math.ceil(60 * 1024 / line.length)
    const chunk = line.repeat(perChunk)
    const { ctx, subprocess } = await setup({ config: { globMaxResults: 100 } })
    subprocess.handler = () => runResult({ chunks: [chunk, chunk, chunk, chunk, chunk, chunk] })
    const result = await call(ctx, 'glob', { pattern: '*.ts', respectIgnore: false })
    if (result.isError) throw new Error('expected glob success')
    expect(result.value).toMatchObject({ paths: { length: perChunk * 6 } })
    expect((result.value as { paths: string[] }).paths.every(path => path === `${'p'.repeat(98)}.ts`)).toBe(true)
  })

  it('a multi-byte character cut off at the end of the output decodes as a replacement character', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult({ chunks: ['a.ts\n', Buffer.from([0x63, 0x3a, 0xc3])] })
    const result = await call(ctx, 'glob', { pattern: '*', respectIgnore: false })
    expect(result.value).toEqual({ root: '.', paths: ['a.ts', 'c:\uFFFD'] })
  })

  it('a stdout pipe that fails mid-stream fails the search and stops the process', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult({ chunks: ['a.ts\n'], hang: true, error: new Error('EPIPE') })
    const result = await call(ctx, 'glob', { pattern: '*', respectIgnore: false })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('EPIPE')
    expect(subprocess.handles[0]?.terminated).toBe(true)
    expect(subprocess.handles[0]?.settled).toBe(true)
  })

  it('parses matches as they stream through a real tool call', async () => {
    const { ctx, subprocess } = await setup()
    const first = matchLine('a.ts', 3, 'const x = 1')
    const second = matchLine('b.ts', 1, 'const z = 3')
    subprocess.handler = () => runResult({ chunks: [first.slice(0, 6), `${first.slice(6)}\n${second.slice(0, 2)}`, `${second.slice(2)}\n`] })
    const result = await call(ctx, 'grep', { pattern: 'const' })
    expect(result.isError).toBe(false)
    expect(result.value).toEqual({
      matches: [
        { path: 'a.ts', lineNumber: 3, line: 'const x = 1' },
        { path: 'b.ts', lineNumber: 1, line: 'const z = 3' },
      ],
    })
  })
})

describe('the ignore-respecting candidate pass', () => {
  it('glob keeps a path only when the candidate listing also found it', async () => {
    // The pattern's --glob is a whitelist that overrides ignore rules, so the
    // pattern search lists the ignored file too; the listing does not.
    const { ctx, subprocess } = await setup()
    subprocess.handler = (_spec, index) => runResult(index === 0 ? ['src/a.ts', 'ignored.ts', 'build/x.ts'].map(w).join('\n') + '\n' : `${w('src/a.ts')}\n`)
    const result = await call(ctx, 'glob', { pattern: '*.ts' }, { agent: agent('/w') })
    expect(result.value).toEqual({ root: '.', paths: [join('src', 'a.ts')] })
    expect(spawnedArgv(subprocess, 0)).toEqual(['--files', '--hidden', '--no-require-git', '--glob=*.ts', ...VCS_EXCLUDES])
    expect(spawnedArgv(subprocess, 1)).toEqual(['--files', '--hidden', '--no-require-git', ...VCS_EXCLUDES])
  })

  it('glob with respectIgnore false runs one pass and keeps ignored files', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult(`${w('src/a.ts')}\nignored.ts\n`)
    const result = await call(ctx, 'glob', { pattern: '*.ts', respectIgnore: false }, { agent: agent('/w') })
    expect(result.value).toEqual({ root: '.', paths: [join('src', 'a.ts'), 'ignored.ts'] })
    expect(subprocess.spawns).toHaveLength(1)
  })

  it('grep keeps a match only when the include filter\'s candidate listing found its file', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = (_spec, index) => runResult(index === 0
      ? `${matchLine(w('src/a.ts'), 1, 'hit')}\n${matchLine('ignored.ts', 2, 'hit')}\n${matchLine(w('build/x.ts'), 3, 'hit')}\n`
      : `${w('src/a.ts')}\nnotes.md\n`)
    const result = await call(ctx, 'grep', { pattern: 'hit', include: '*.ts' })
    expect(result.value).toEqual({ matches: [{ path: join('src', 'a.ts'), lineNumber: 1, line: 'hit' }] })
    expect(spawnedArgv(subprocess, 1)).toEqual(['--files', '--hidden', '--no-require-git', ...VCS_EXCLUDES])
  })

  it('grep without an include filter runs one pass', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('', { exitCode: 1 })
    await call(ctx, 'grep', { pattern: 'x' })
    expect(subprocess.spawns).toHaveLength(1)
  })
})

describe('cross-directory sampling', () => {
  it('gives every top-level entry a slot before any entry gets a second', () => {
    const paths = ['v/a', 'v/b', 'v/c', 'v/d', 'src/e', 'guide/f'].map(w)
    // The head of 3 would be all `v/`; the sample reaches all three entries.
    expect(sampleAcrossTopLevel(paths, 3)).toEqual({ items: ['v/a', 'src/e', 'guide/f'].map(w), shown: 3, total: 3 })
    // Extra slots go round again — to the only entry with paths left — and the
    // page stays grouped by entry rather than interleaved.
    expect(sampleAcrossTopLevel(paths, 5)).toEqual({ items: ['v/a', 'v/b', 'v/c', 'src/e', 'guide/f'].map(w), shown: 3, total: 3 })
  })

  it('hands an exhausted entry the remaining slots go to entries that still have paths', () => {
    const paths = ['solo/a', 'many/b', 'many/c', 'many/d'].map(w)
    expect(sampleAcrossTopLevel(paths, 3)).toEqual({ items: ['solo/a', 'many/b', 'many/c'].map(w), shown: 2, total: 2 })
  })

  it('does not rescan exhausted entries while filling a skewed page', () => {
    const singletonCount = 12_500
    const paths = [
      ...Array.from({ length: singletonCount }, (_, index) => `group-${index}${sep}only`),
      ...Array.from({ length: singletonCount }, (_, index) => `late${sep}${index}`),
    ]
    expect(sampleAcrossTopLevel(paths, paths.length - 1)).toMatchObject({
      shown: singletonCount + 1,
      total: singletonCount + 1,
      items: { length: paths.length - 1 },
    })
  }, 500)

  it('reports the entries it could not reach when the page is smaller than the top level', () => {
    const paths = ['a/1', 'b/1', 'c/1', 'd/1'].map(w)
    expect(sampleAcrossTopLevel(paths, 2)).toEqual({ items: ['a/1', 'b/1'].map(w), shown: 2, total: 4 })
  })

  it('groups an absolute path by its first real name, not by its empty root segment', () => {
    // Paths outside the workdir stay absolute; without stripping the leading
    // separator every one of them would collapse into a single empty group.
    expect(sampleAcrossTopLevel(['/out/a', '/out/b', '/away/c', '/away/d'].map(w), 2))
      .toEqual({ items: ['/out/a', '/away/c'].map(w), shown: 2, total: 2 })
  })

  it('reproduces the head of a flat result', () => {
    expect(sampleAcrossTopLevel(['a.ts', 'b.ts', 'c.ts'], 2)).toEqual({ items: ['a.ts', 'b.ts'], shown: 2, total: 3 })
  })

  it('groups paths relative to an explicit search root', () => {
    expect(sampleAcrossTopLevel([
      'workspace/vendor/a.ts',
      'workspace/vendor/b.ts',
      'workspace/source/c.ts',
      'workspace/guides/d.md',
    ].map(w), 3, 'workspace')).toEqual({
      items: ['workspace/vendor/a.ts', 'workspace/source/c.ts', 'workspace/guides/d.md'].map(w),
      shown: 3,
      total: 3,
    })
    expect(sampleAcrossTopLevel(['./vendor/a.ts', './src/b.ts'].map(w), 2, '.'))
      .toEqual({ items: ['./vendor/a.ts', './src/b.ts'].map(w), shown: 2, total: 2 })
    expect(sampleAcrossTopLevel(['/vendor/a.ts', '/src/b.ts'].map(w), 2, w('/')))
      .toEqual({ items: ['/vendor/a.ts', '/src/b.ts'].map(w), shown: 2, total: 2 })
    const rooted = [
      ['root', 'a', 'one'].join(sep),
      ['root', 'a', 'two'].join(sep),
      ['root', 'b', 'three'].join(sep),
    ]
    expect(sampleAcrossTopLevel(rooted, 2, 'root'))
      .toEqual({ items: [rooted[0], rooted[2]], shown: 2, total: 2 })
    expect(sampleAcrossTopLevel(['other/a.ts'].map(w), 1, 'src'))
      .toEqual({ items: ['other/a.ts'].map(w), shown: 1, total: 1 })
    expect(sampleAcrossTopLevel(['src'], 1, 'src'))
      .toEqual({ items: ['src'], shown: 1, total: 1 })
  })

  it.skipIf(process.platform === 'win32')('treats POSIX backslashes as filename characters', () => {
    const paths = ['old\\one', 'old\\two', 'src/a']
    expect(sampleAcrossTopLevel(paths, 2)).toEqual({
      items: ['old\\one', 'old\\two'],
      shown: 2,
      total: 3,
    })
  })

  it('handles more top-level groups than the JavaScript argument limit', () => {
    const paths = Array.from({ length: 125_000 }, (_, index) => `dir-${index}/file.txt`)
    expect(sampleAcrossTopLevel(paths, 100)).toMatchObject({ shown: 100, total: 125_000 })
  })
})

describe('glob results', () => {
  it('lists workdir-relative paths (absolute output under the workdir is relativized)', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('/sessions/s1/src/a.ts\n/elsewhere/b.ts\nrel/c.ts\n')
    const result = await call(ctx, 'glob', { pattern: '*' }, { agent: agent('/sessions/s1') })
    if (result.isError) throw new Error('expected glob success')
    // A relative line is listed as printed; only an absolute path under the workdir is relativized.
    expect(result.value).toEqual({ root: '.', paths: [join('src', 'a.ts'), '/elsewhere/b.ts', 'rel/c.ts'] })
    expect(text(result)).toBe(`${join('src', 'a.ts')}\n/elsewhere/b.ts\nrel/c.ts`)
  })

  it('validates arguments (blank pattern, blank path)', async () => {
    const { ctx } = await setup()
    expect(text(await call(ctx, 'glob', { pattern: '  ' }))).toContain('pattern must be a non-empty string')
    expect(text(await call(ctx, 'glob', { pattern: '*', path: ' ' }))).toContain('path must be a non-empty string when given')
  })

  it('threads a valid path through to both spawns as the plain search root element', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('sub/a.ts\n')
    const result = await call(ctx, 'glob', { pattern: '*.ts', path: 'sub' })
    expect(result.isError).toBe(false)
    expect(subprocess.spawns[0]?.argv).toEqual([rgPath, '--no-config', '--files', '--hidden', '--no-require-git', '--glob=*.ts',
      ...VCS_EXCLUDES, '--', 'sub'])
    expect(subprocess.spawns[1]?.argv).toEqual([rgPath, '--no-config', '--files', '--hidden', '--no-require-git',
      ...VCS_EXCLUDES, '--', 'sub'])
  })

  it('caps at globMaxResults and saves the FULL listing through spillStore', async () => {
    const { ctx, subprocess, spill } = await setup({ config: { globMaxResults: 2 }, spill: true })
    ctx.on('tools/post-execute', async () => ({
      kind: 'accept',
      additionalContexts: [createUserMessage({
        content: [{ type: 'text', text: 'glob context' }], source: { kind: 'plugin', plugin: 'test' },
      })],
    }))
    subprocess.handler = () => runResult('a.ts\nb.ts\nc.ts\nd.ts\n')
    const result = await call(ctx, 'glob', { pattern: '*.ts' }, { agent: agent('/w') })
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected glob success')
    expect(result.value).toEqual({ root: '.', paths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] })
    expect(text(result)).toBe('a.ts\nb.ts\n\n(Showing 2 of 4 paths. Full result stored at: /spill/glob-results.txt. Pass this locator unchanged to the configured artifact reader.)')
    expect(spill?.saves).toHaveLength(1)
    expect(spill?.saves[0]).toMatchObject({
      owner: { sessionId: 'session-1' },
      source: { toolName: 'glob', label: 'result' },
      suggestedName: 'glob-results.txt',
      content: 'a.ts\nb.ts\nc.ts\nd.ts',
    })
    expect(spill?.saves[0]?.source.callId).toBeDefined()
    expect(result.additionalContexts?.[0]?.content).toEqual([{ type: 'text', text: 'glob context' }])
  })

  it('samples an over-cap result across top-level entries instead of taking its head', async () => {
    // The shipped failure: `*` matches the whole tree, one freshly-unpacked
    // subtree comes first, and a head-of-3 reads like the entire workspace.
    // The sample reaches every top-level entry instead.
    const { ctx, subprocess } = await setup({ config: { globMaxResults: 3 } })
    subprocess.handler = () => runResult(['vendor/a.ts', 'vendor/b.ts', 'vendor/c.ts', 'src/d.ts', 'guide/e.md', 'top.txt'].map(w).join('\n') + '\n')
    const result = await call(ctx, 'glob', { pattern: '*' }, { agent: agent('/w') })
    expect(text(result)).toBe(['vendor/a.ts', 'src/d.ts', 'guide/e.md'].map(w).join('\n') + '\n\n'
      + '(Showing 3 of 6 paths, sampled across 3 of the 4 top-level entries this pattern matched. '
      + 'Narrow path to inspect a specific subtree. '
      + 'The complete result could not be saved; narrow pattern or path to see more.)')
  })

  it('keeps the head of the listing when over-cap sampling is disabled', async () => {
    const { ctx, subprocess } = await setup({
      config: { globMaxResults: 3, sampleOverCapGlobResults: false },
    })
    subprocess.handler = () => runResult(['vendor/a.ts', 'vendor/b.ts', 'vendor/c.ts', 'src/d.ts', 'guide/e.md'].join('\n') + '\n')
    expect(text(await call(ctx, 'glob', { pattern: '*' }, { agent: agent('/w') })))
      .toBe('vendor/a.ts\nvendor/b.ts\nvendor/c.ts\n\n'
        + '(Showing 3 of 5 paths. The complete result could not be saved; narrow pattern or path to see more.)')
  })

  it('samples relative to the explicit search root instead of its workdir prefix', async () => {
    const { ctx, subprocess } = await setup({ config: { globMaxResults: 3 } })
    subprocess.handler = () => runResult([
      'workspace/vendor/a.ts',
      'workspace/vendor/b.ts',
      'workspace/source/c.ts',
      'workspace/guides/d.md',
    ].map(w).join('\n') + '\n')
    const result = await call(ctx, 'glob', { pattern: '*', path: w('workspace') }, { agent: agent('/w') })
    expect(text(result)).toContain(['workspace/vendor/a.ts', 'workspace/source/c.ts', 'workspace/guides/d.md'].map(w).join('\n'))
    expect(text(result)).toContain('sampled across 3 of the 3 top-level entries')
  })

  it('samples relative to an absolute search root after workdir display conversion', async () => {
    const { ctx, subprocess } = await setup({ config: { globMaxResults: 3 } })
    subprocess.handler = () => runResult([
      '/w/workspace/vendor/a.ts',
      '/w/workspace/vendor/b.ts',
      '/w/workspace/source/c.ts',
      '/w/workspace/guides/d.md',
    ].map(w).join('\n') + '\n')
    const result = await call(ctx, 'glob', { pattern: '*', path: w('/w/workspace') }, { agent: agent(w('/w')) })
    expect(text(result)).toContain(['workspace/vendor/a.ts', 'workspace/source/c.ts', 'workspace/guides/d.md'].map(w).join('\n'))
    expect(text(result)).toContain('sampled across 3 of the 3 top-level entries')
  })

  it('drops the narrowing hint when the sample reaches every top-level entry', async () => {
    const { ctx, subprocess } = await setup({ config: { globMaxResults: 3 } })
    subprocess.handler = () => runResult(['vendor/a.ts', 'vendor/b.ts', 'vendor/c.ts', 'src/d.ts'].map(w).join('\n') + '\n')
    expect(text(await call(ctx, 'glob', { pattern: '*' }, { agent: agent('/w') })))
      .toBe(['vendor/a.ts', 'vendor/b.ts', 'src/d.ts'].map(w).join('\n') + '\n\n'
        + '(Showing 3 of 4 paths, sampled across 2 of the 2 top-level entries this pattern matched. '
        + 'The complete result could not be saved; narrow pattern or path to see more.)')
  })

  it('keeps the listing order untouched when the whole result fits', async () => {
    const { ctx, subprocess } = await setup({ config: { globMaxResults: 4 } })
    subprocess.handler = () => runResult('vendor/a.ts\nvendor/b.ts\nsrc/c.ts\n')
    expect(text(await call(ctx, 'glob', { pattern: '*' }, { agent: agent('/w') })))
      .toBe('vendor/a.ts\nvendor/b.ts\nsrc/c.ts')
  })

  it('keeps the plain footer for a flat result, where the sample is the head', async () => {
    const { ctx, subprocess } = await setup({ config: { globMaxResults: 2 } })
    subprocess.handler = () => runResult('a.ts\nb.ts\nc.ts\n')
    expect(text(await call(ctx, 'glob', { pattern: '*' }, { agent: agent('/w') })))
      .toBe('a.ts\nb.ts\n\n(Showing 2 of 3 paths. The complete result could not be saved; narrow pattern or path to see more.)')
  })

  it('does not create a spill file when the result fits inline', async () => {
    const { ctx, subprocess, spill } = await setup({ spill: true })
    subprocess.handler = () => runResult('a.ts\nb.ts\n')
    const result = await call(ctx, 'glob', { pattern: '*' }, { agent: agent('/w') })
    expect(text(result)).toBe('a.ts\nb.ts')
    expect(spill?.saves).toHaveLength(0)
  })

  it('preserves a downstream canonical value replacement instead of spilling the old value', async () => {
    const { ctx, subprocess, spill } = await setup({ config: { globMaxResults: 1 }, spill: true })
    ctx.on('tools/post-execute', async () => ({
      kind: 'accept' as const,
      value: { root: '.', paths: ['replacement-a.ts', 'replacement-b.ts'] },
    }))
    subprocess.handler = () => runResult('old-a.ts\nold-b.ts\n')

    const result = await call(ctx, 'glob', { pattern: '*.ts' }, { agent: agent('/w') })

    if (result.isError) throw new Error('expected glob replacement success')
    expect(result.value).toEqual({ root: '.', paths: ['replacement-a.ts', 'replacement-b.ts'] })
    expect(text(result)).toContain('replacement-a.ts')
    expect(text(result)).not.toContain('old-a.ts')
    expect(spill?.saves).toHaveLength(0)
  })

  it('keeps the full nested Code value without creating a top-level spill', async () => {
    const { ctx, subprocess, spill } = await setup({ config: { globMaxResults: 2 }, spill: true })
    subprocess.handler = () => runResult('a.ts\nb.ts\nc.ts\nd.ts\n')
    const result = await nestedCall(ctx, 'glob', { pattern: '*.ts' }, { agent: agent('/w') })
    if (result.isError) throw new Error('expected glob success')
    expect(result.value).toEqual({ root: '.', paths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] })
    expect(text(result)).toBe('a.ts\nb.ts\n\n(Showing 2 of 4 paths. The complete result could not be saved; narrow pattern or path to see more.)')
    expect(spill?.saves).toHaveLength(0)
  })

  it.each([
    ['no spill backend loaded', { fail: false, spill: false, ownerless: false }],
    ['saveText fails', { fail: true, spill: true, ownerless: false }],
    ['no session owner', { fail: false, spill: true, ownerless: true }],
  ])('keeps the inline page and reports the unsaved remainder when %s', async (_label, mode) => {
    const { ctx, subprocess, spill } = await setup({ config: { globMaxResults: 1 }, spill: mode.spill })
    if (mode.fail && spill) spill.failWith = new Error('disk full')
    subprocess.handler = () => runResult('a.ts\nb.ts\n')
    const result = await call(ctx, 'glob', { pattern: '*' }, mode.ownerless ? {} : { agent: agent('/w') })
    expect(result.isError).toBe(false) // spill unavailability never fails the search
    expect(text(result)).toBe('a.ts\n\n(Showing 1 of 2 paths. The complete result could not be saved; narrow pattern or path to see more.)')
  })
})

describe('grep results', () => {
  it('groups matches by file with line numbers', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult([
      matchLine('a.ts', 3, 'const x = 1\n'),
      matchLine('a.ts', 9, 'const y = 2\n'),
      matchLine('b.ts', 1, 'const z = 3'),
      '',
    ].join('\n'))
    const result = await call(ctx, 'grep', { pattern: 'const' })
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected grep success')
    expect(result.value).toEqual({
      matches: [
        { path: 'a.ts', lineNumber: 3, line: 'const x = 1' },
        { path: 'a.ts', lineNumber: 9, line: 'const y = 2' },
        { path: 'b.ts', lineNumber: 1, line: 'const z = 3' },
      ],
    })
    expect(text(result)).toBe('Found 3 matches\n\na.ts\nLine 3: const x = 1\nLine 9: const y = 2\n\nb.ts\nLine 1: const z = 3')
  })

  it('reports a single match in the singular', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult(`${matchLine('a.ts', 1, 'hit')}\n`)
    expect(text(await call(ctx, 'grep', { pattern: 'hit' }))).toBe('Found 1 match\n\na.ts\nLine 1: hit')
  })

  it('relativizes absolute match paths against the resolved workdir', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult(`${matchLine('/sessions/s1/deep/a.ts', 2, 'hit')}\n`)
    const result = await call(ctx, 'grep', { pattern: 'hit', path: '/sessions/s1' }, { agent: agent('/sessions/s1') })
    expect(text(result)).toContain(`${join('deep', 'a.ts')}\nLine 2: hit`)
  })

  it('previews a long matched line at grepMaxLineBytes preserving UTF-8', async () => {
    const { ctx, subprocess } = await setup({ config: { grepMaxLineBytes: 7 } })
    // 'héllo wörld' cut at 7 bytes lands mid-'é'? h(1)é(2)l(1)l(1)o(1)=6, space=7 → clean cut at 7.
    // Use a multibyte straddle instead: 'aé' repeated — cut at 7 bytes: a(1)é(2)a(1)é(2)=6 +a(1)=7 → next é straddles: trimmed.
    subprocess.handler = () => runResult(`${matchLine('a.txt', 1, 'aéaéaéaé')}\n`)
    const result = await call(ctx, 'grep', { pattern: 'a' })
    if (result.isError) throw new Error('expected grep success')
    expect(result.value).toEqual({ matches: [{ path: 'a.txt', lineNumber: 1, line: 'aéaéaéaé' }] })
    expect(text(result)).toContain('Line 1: aéaéa (line truncated)')
  })

  it('leaves a multi-byte line that fits the byte budget untouched', async () => {
    // 'aéaéaé' is exactly 9 UTF-8 bytes.
    const { ctx, subprocess } = await setup({ config: { grepMaxLineBytes: 9 } })
    subprocess.handler = () => runResult(`${matchLine('a.txt', 1, 'aéaéaé')}\n`)
    const result = await call(ctx, 'grep', { pattern: 'a' })
    expect(text(result)).toBe('Found 1 match\n\na.txt\nLine 1: aéaéaé')
  })

  it('strips a CRLF terminator from the matched line text', () => {
    const matches = parseGrepMatches('a.txt\0' + '1\0windows line\r\n')
    expect(matches[0]?.line).toBe('windows line')
  })

  it('preserves newlines inside the NUL-framed path field', () => {
    expect(parseGrepMatches('odd\nname.txt\0' + '3\0match\n')).toEqual([
      { path: 'odd\nname.txt', lineNumber: 3, line: 'match' },
    ])
  })

  it('caps at grepMaxMatches and spills the full formatted match list', async () => {
    const { ctx, subprocess, spill } = await setup({ config: { grepMaxMatches: 2 }, spill: true })
    ctx.on('tools/post-execute', async () => ({
      kind: 'accept',
      additionalContexts: [createUserMessage({
        content: [{ type: 'text', text: 'grep context' }], source: { kind: 'plugin', plugin: 'test' },
      })],
    }))
    subprocess.handler = () => runResult([
      matchLine('a.ts', 1, 'one'),
      matchLine('a.ts', 2, 'two'),
      matchLine('b.ts', 3, 'three'),
      '',
    ].join('\n'))
    const result = await call(ctx, 'grep', { pattern: 'e' }, { agent: agent('/w') })
    if (result.isError) throw new Error('expected grep success')
    expect(result.value).toEqual({
      matches: [
        { path: 'a.ts', lineNumber: 1, line: 'one' },
        { path: 'a.ts', lineNumber: 2, line: 'two' },
        { path: 'b.ts', lineNumber: 3, line: 'three' },
      ],
    })
    expect(text(result)).toBe('Found 2 of 3 matches\n\na.ts\nLine 1: one\nLine 2: two\n\n(Full grep result stored at: /spill/grep-results.txt. Pass this locator unchanged to the configured artifact reader.)')
    expect(spill?.saves[0]).toMatchObject({
      source: { toolName: 'grep', label: 'result' },
      suggestedName: 'grep-results.txt',
      content: 'Found 3 matches\n\na.ts\nLine 1: one\nLine 2: two\n\nb.ts\nLine 3: three',
    })
    expect(result.additionalContexts?.[0]?.content).toEqual([{ type: 'text', text: 'grep context' }])
  })

  it('preserves a downstream canonical value replacement instead of spilling the old matches', async () => {
    const { ctx, subprocess, spill } = await setup({ config: { grepMaxMatches: 1 }, spill: true })
    ctx.on('tools/post-execute', async () => ({
      kind: 'accept' as const,
      value: {
        matches: [
          { path: 'replacement.ts', lineNumber: 7, line: 'first' },
          { path: 'replacement.ts', lineNumber: 8, line: 'second' },
        ],
      },
    }))
    subprocess.handler = () => runResult(`${matchLine('old.ts', 1, 'old')}\n`)

    const result = await call(ctx, 'grep', { pattern: 'old' }, { agent: agent('/w') })

    if (result.isError) throw new Error('expected grep replacement success')
    expect(result.value).toEqual({
      matches: [
        { path: 'replacement.ts', lineNumber: 7, line: 'first' },
        { path: 'replacement.ts', lineNumber: 8, line: 'second' },
      ],
    })
    expect(text(result)).toContain('replacement.ts')
    expect(text(result)).not.toContain('old.ts')
    expect(spill?.saves).toHaveLength(0)
  })

  it('keeps every nested Code match in the value without creating a top-level spill', async () => {
    const { ctx, subprocess, spill } = await setup({ config: { grepMaxMatches: 1 }, spill: true })
    subprocess.handler = () => runResult(`${matchLine('a.ts', 1, 'one')}\n${matchLine('b.ts', 2, 'two')}\n`)
    const result = await nestedCall(ctx, 'grep', { pattern: 'o' }, { agent: agent('/w') })
    if (result.isError) throw new Error('expected grep success')
    expect(result.value).toEqual({
      matches: [
        { path: 'a.ts', lineNumber: 1, line: 'one' },
        { path: 'b.ts', lineNumber: 2, line: 'two' },
      ],
    })
    expect(text(result)).toBe('Found 1 of 2 matches\n\na.ts\nLine 1: one\n\n(The complete result could not be saved; narrow pattern, path, or include to see more.)')
    expect(spill?.saves).toHaveLength(0)
  })

  it('reports the unsaved remainder when capped with no spill backend', async () => {
    const { ctx, subprocess } = await setup({ config: { grepMaxMatches: 1 } })
    subprocess.handler = () => runResult(`${matchLine('a.ts', 1, 'one')}\n${matchLine('a.ts', 2, 'two')}\n`)
    const result = await call(ctx, 'grep', { pattern: 'o' }, { agent: agent('/w') })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('Found 1 of 2 matches\n\na.ts\nLine 1: one\n\n(The complete result could not be saved; narrow pattern, path, or include to see more.)')
  })

  it('validates arguments (empty pattern, blank path, bad include)', async () => {
    const { ctx } = await setup()
    expect(text(await call(ctx, 'grep', { pattern: '' }))).toContain('pattern must be a non-empty string')
    expect(text(await call(ctx, 'grep', { pattern: 'x', path: '  ' }))).toContain('path must be a non-empty string when given')
    expect(text(await call(ctx, 'grep', { pattern: 'x', include: '  ' }))).toContain('include must be a non-empty glob')
    expect(text(await call(ctx, 'grep', { pattern: 'x', include: '!*.ts' }))).toContain('negated patterns')
    expect(text(await call(ctx, 'grep', { pattern: 'x', include: '*.ts,*.js' }))).toContain('comma-separated list')
  })

  it('treats an exact empty include as omitted', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('', { exitCode: 1 })
    const result = await call(ctx, 'grep', { pattern: 'x', include: '' })
    expect(result.isError).toBe(false)
  })

  it('accepts a whitespace-only pattern (a legitimate regex) and brace alternation in include', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('', { exitCode: 1 })
    const result = await call(ctx, 'grep', { pattern: '  ', include: '*.{ts,tsx}' })
    expect(result.isError).toBe(false)
  })
})

describe('bounded rg transport failures (SEARCH_FAILED)', () => {
  it.each([
    ['no path separator', 'not a record'],
    ['no line-number separator', 'a.ts\0no second separator'],
    ['no line terminator', 'a.ts\0' + '1\0unterminated'],
    ['an empty path', '\0' + '1\0text\n'],
    ['an empty line number', 'a.ts\0\0text\n'],
    ['a zero line number', 'a.ts\0' + '0\0text\n'],
    ['a non-numeric line number', 'a.ts\0one\0text\n'],
  ])('%s fails the search', async (_label, line) => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult(line)
    const result = await call(ctx, 'grep', { pattern: 'x' })
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_FAILED' } })
  })
})

describe('incomplete results (the time budget)', () => {
  /** A budget of 400 ms with a 10 ms grace stops a hanging search after 200 ms. */
  const BUDGET_CONFIG = { timeoutMs: 400, graceMs: 10 }

  it('the search budget keeps the terminate grace and the finalization allowance inside half of the tool-call budget', () => {
    expect(searchBudgetMs(30_000, 3_000)).toBe(25_000)
    expect(searchBudgetMs(400, 10)).toBe(200)
    // A budget too small for the full reserve still keeps half for the search.
    expect(searchBudgetMs(100, 3_000)).toBe(50)
  })

  it('grep: a direct call stopped by the budget returns the matches found so far, flagged incomplete', async () => {
    const { ctx, subprocess } = await setup({ config: { ...BUDGET_CONFIG, grepMaxMatches: 2 } })
    subprocess.handler = () => runResult({ chunks: [`${matchLine('a.ts', 1, 'one')}\n`, `${matchLine('a.ts', 2, 'two')}\n${matchLine('b.ts', 3, 'three')}\n`, 'b.ts\0'], hang: true })
    const result = await call(ctx, 'grep', { pattern: 'e' }, { agent: agent('/w') })
    expect(result.isError).toBe(false)
    expect(result.value).toEqual({
      matches: [
        { path: 'a.ts', lineNumber: 1, line: 'one' },
        { path: 'a.ts', lineNumber: 2, line: 'two' },
        { path: 'b.ts', lineNumber: 3, line: 'three' },
      ],
      incomplete: { reason: 'timeout' },
    })
    expect(text(result)).toBe(
      'Search incomplete: grep stopped at its time budget before finishing.\n'
      + 'At least 3 matches were found in the part that was searched; more may exist, so a file missing here is not proven free of them.\n'
      + 'Showing 2 of them.\n\n'
      + 'a.ts\nLine 1: one\nLine 2: two\n\n'
      + '(The observed matches could not be saved; narrow pattern, path, or include to retry.)\n\n'
      + 'Narrow pattern, path, or include and retry.',
    )
    // No search card: the generic fallback shows the text that states the fact.
    expect(presentGrepResult({ pattern: 'e' }, result)).toBeUndefined()
    expect(result.meta).toMatchObject({ shape: 'matches', truncated: true, total: 3, incomplete: true })
    expect(subprocess.handles[0]?.terminated).toBe(true)
    expect(subprocess.handles[0]?.settled).toBe(true)
  })

  it('grep: an incomplete direct call saves its observed matches as the artifact', async () => {
    const { ctx, subprocess, spill } = await setup({ config: { ...BUDGET_CONFIG, grepMaxMatches: 1 }, spill: true })
    subprocess.handler = () => runResult({ chunks: [`${matchLine('a.ts', 1, 'one')}\n${matchLine('b.ts', 2, 'two')}\n`], hang: true })
    const result = await call(ctx, 'grep', { pattern: 'o' }, { agent: agent('/w') })
    expect(text(result)).toBe(
      'Search incomplete: grep stopped at its time budget before finishing.\n'
      + 'At least 2 matches were found in the part that was searched; more may exist, so a file missing here is not proven free of them.\n'
      + 'Showing 1 of them.\n\n'
      + 'a.ts\nLine 1: one\n\n'
      + '(Observed matches stored at: /spill/grep-results.txt. Pass this locator unchanged to the configured artifact reader.)\n\n'
      + 'Narrow pattern, path, or include and retry.',
    )
    expect(spill?.saves[0]?.content).toBe(
      'Search incomplete: grep stopped at its time budget before finishing; these are at least the 2 matches found.\n\n'
      + 'a.ts\nLine 1: one\n\nb.ts\nLine 2: two',
    )
  })

  it('grep: an incomplete direct call with nothing found says so instead of reporting no matches', async () => {
    const { ctx, subprocess } = await setup({ config: BUDGET_CONFIG })
    subprocess.handler = () => runResult({ chunks: [], hang: true })
    const result = await call(ctx, 'grep', { pattern: 'x' })
    expect(result.isError).toBe(false)
    expect(result.value).toEqual({ matches: [], incomplete: { reason: 'timeout' } })
    expect(text(result)).toBe(
      'Search incomplete: grep stopped at its time budget before finishing.\n'
      + 'No match had been found in the part that was searched; this is not proof that none exists.\n\n'
      + 'Narrow pattern, path, or include and retry.',
    )
  })

  it('grep: a nested Code call stopped by the budget fails explicitly instead of returning a lower bound', async () => {
    // A program that reads `matches` must never mistake a partial list for the complete result.
    const { ctx, subprocess } = await setup({ config: BUDGET_CONFIG })
    subprocess.handler = () => runResult({ chunks: [`${matchLine('a.ts', 1, 'one')}\n`], hang: true })
    const result = await nestedCall(ctx, 'grep', { pattern: 'o' }, { agent: agent('/w') })
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_INCOMPLETE' } })
    expect(text(result)).toContain('the 1 match it had found is a lower bound, not the complete result')
  })

  it('glob: a direct call stopped by the budget returns the paths listed so far, flagged incomplete', async () => {
    const { ctx, subprocess } = await setup({ config: BUDGET_CONFIG })
    subprocess.handler = (_spec, index) => runResult(index === 0 ? { chunks: ['a.ts\nb.ts\nc'], hang: true } : { chunks: ['a.ts\nb.ts\n'], hang: true })
    const result = await call(ctx, 'glob', { pattern: '*.ts' }, { agent: agent('/w') })
    expect(result.isError).toBe(false)
    expect(result.value).toEqual({ root: '.', paths: ['a.ts', 'b.ts'], incomplete: { reason: 'timeout' } })
    expect(text(result)).toBe(
      'Search incomplete: glob stopped at its time budget before finishing.\n'
      + 'At least 2 paths were found in the part that was searched; more may exist.\n\n'
      + 'a.ts\nb.ts\n\n'
      + 'Narrow pattern or path and retry.',
    )
    expect(presentGlobResult({ pattern: '*.ts' }, result)).toBeUndefined()
    expect(subprocess.handles.every(handle => handle.terminated && handle.settled)).toBe(true)
  })

  it('glob: an incomplete listing is not presented as the requested sort', async () => {
    const { ctx, subprocess } = await setup({ config: BUDGET_CONFIG })
    subprocess.handler = () => runResult({ chunks: ['b.ts\na.ts\n'], hang: true })
    const result = await call(ctx, 'glob', { pattern: '*.ts', sort: 'modified-desc' })
    expect(text(result)).toContain('They are not the requested order: the listing was cut before it could be sorted.')
  })

  it('glob: an incomplete direct call with nothing listed says so instead of reporting no files', async () => {
    const { ctx, subprocess } = await setup({ config: BUDGET_CONFIG })
    subprocess.handler = () => runResult({ chunks: [], hang: true })
    const result = await call(ctx, 'glob', { pattern: '*.ts' })
    expect(result.value).toEqual({ root: '.', paths: [], incomplete: { reason: 'timeout' } })
    expect(text(result)).toBe(
      'Search incomplete: glob stopped at its time budget before finishing.\n'
      + 'No matching file had been found in the part that was searched; this is not proof that none exists.\n\n'
      + 'Narrow pattern or path and retry.',
    )
  })

  it('glob: an incomplete over-cap direct call saves the observed listing with a header that says so', async () => {
    const { ctx, subprocess, spill } = await setup({ config: { ...BUDGET_CONFIG, globMaxResults: 1 }, spill: true })
    subprocess.handler = () => runResult({ chunks: ['a.ts\nb.ts\n'], hang: true })
    const result = await call(ctx, 'glob', { pattern: '*.ts', respectIgnore: false }, { agent: agent('/w') })
    expect(text(result)).toBe(
      'Search incomplete: glob stopped at its time budget before finishing.\n'
      + 'At least 2 paths were found in the part that was searched; more may exist.\n\n'
      + 'a.ts\n\n'
      + '(Showing 1 of 2 paths. Observed paths stored at: /spill/glob-results.txt. Pass this locator unchanged to the configured artifact reader.)\n\n'
      + 'Narrow pattern or path and retry.',
    )
    expect(spill?.saves[0]?.content).toBe(
      'Search incomplete: glob stopped at its time budget before finishing; these are at least the 2 paths found.\n\na.ts\nb.ts',
    )
  })

  it('glob: a nested Code call stopped by the budget fails explicitly', async () => {
    const { ctx, subprocess } = await setup({ config: BUDGET_CONFIG })
    subprocess.handler = () => runResult({ chunks: ['a.ts\n'], hang: true })
    const result = await call(ctx, 'glob', { pattern: '*.ts' }, {
      parent: Symbol('run_code') as ToolExecutionToken,
    })
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({ info: { code: 'SEARCH_INCOMPLETE' } })
    expect(text(result)).toContain('the 1 path it had listed is a lower bound')
  })

  it('nested Code calls name the lower-bound count in the plural', async () => {
    const { ctx, subprocess } = await setup({ config: BUDGET_CONFIG })
    subprocess.handler = () => runResult({ chunks: [`${matchLine('a.ts', 1, 'one')}\n${matchLine('b.ts', 2, 'two')}\n`], hang: true })
    const grep = await call(ctx, 'grep', { pattern: 'o' }, { parent: Symbol('run_code') as ToolExecutionToken })
    expect(text(grep)).toContain('the 2 matches it had found are a lower bound')
    subprocess.handler = () => runResult({ chunks: ['a.ts\nb.ts\n'], hang: true })
    const glob = await call(ctx, 'glob', { pattern: '*.ts' }, { parent: Symbol('run_code') as ToolExecutionToken })
    expect(text(glob)).toContain('the 2 paths it had listed are a lower bound')
  })

  it('a process that exited normally as the budget fired is a complete result', async () => {
    // The stop raced the natural exit: nothing of the tree was left unreached.
    const { ctx, subprocess } = await setup({ config: BUDGET_CONFIG })
    subprocess.handler = () => runResult({ chunks: [], hang: true }, { terminated: { exitCode: 0, signal: null } })
    const result = await call(ctx, 'grep', { pattern: 'x', respectIgnore: false }, { agent: agent('/w') })
    expect(result.isError).toBe(false)
    expect(result.value).toEqual({ matches: [] })
    expect(text(result)).toBe('No matches found')
  })

  it('a caller cancellation before the budget is SEARCH_ABORTED, never a partial result', async () => {
    const { ctx, subprocess } = await setup({ config: BUDGET_CONFIG })
    const controller = new AbortController()
    subprocess.handler = () => {
      setTimeout(() => { controller.abort('user cancelled') }, 20)
      return runResult({ chunks: [`${matchLine('a.ts', 1, 'one')}\n`], hang: true })
    }
    const result = await call(ctx, 'grep', { pattern: 'o' }, { signal: controller.signal })
    expect(result.isError).toBe(true)
    expect(errorCode(result)).toBe('SEARCH_ABORTED')
    expect(text(result)).not.toContain('Search incomplete')
  })
})

describe('diagnostics', () => {
  it('is silent by default', async () => {
    const { ctx, infos } = await setup()
    await call(ctx, 'grep', { pattern: 'x' })
    expect(infos).toEqual([])
  })

  it('logs one content-free line per search with the stage timings, sizes, and outcome', async () => {
    const { ctx, subprocess, infos } = await setup({ config: { diagnostics: true } })
    subprocess.handler = () => runResult(`${matchLine('src/secret-dir/secret-file.ts', 1, 'secret-line')}\n`)
    await call(ctx, 'grep', { pattern: 'secret-pattern' })
    subprocess.handler = () => runResult('')
    await call(ctx, 'glob', { pattern: 'secret-glob' })
    expect(infos).toHaveLength(2)
    const parseLine = (line: string): Record<string, string> =>
      Object.fromEntries(line.replace(/^tool-fs-search: /, '').split(' ').map(field => field.split('=') as [string, string]))
    const [grep, glob] = infos.map(parseLine) as [Record<string, string>, Record<string, string>]
    expect(grep).toMatchObject({
      tool: 'grep',
      locality: 'local',
      platform: process.platform,
      outcome: 'complete',
      ignore: 'project',
      candidates: 'no',
      raw_bytes: String(Buffer.byteLength(`${matchLine('src/secret-dir/secret-file.ts', 1, 'secret-line')}\n`)),
      records: '1',
      shown: '1',
    })
    for (const field of ['spawn_ms', 'first_output_ms', 'process_ms', 'parse_ms', 'finalize_ms', 'total_ms']) {
      expect(grep[field]).toMatch(/^\d+$/)
    }
    expect(grep).not.toHaveProperty('artifact_ms')
    expect(glob).toMatchObject({ tool: 'glob', outcome: 'complete', ignore: 'project', candidates: 'yes', records: '0', shown: '0', sort: 'none' })
    // A process that wrote nothing has no first-output stage to report.
    expect(glob.total_ms).toMatch(/^\d+$/)
    expect(glob).not.toHaveProperty('first_output_ms')
  })

  it('never contains a path, a pattern, matched text, or a command line', async () => {
    const { ctx, subprocess, infos } = await setup({ config: { diagnostics: true, timeoutMs: 400, graceMs: 10 } })
    subprocess.handler = () => runResult({ chunks: [`${matchLine('SECRET-PATH-FILE.ts', 1, 'SECRET-LINE-TEXT')}\n`], hang: true })
    await call(ctx, 'grep', { pattern: 'SECRET-PATTERN', path: 'SECRET-DIRECTORY' }, { agent: agent('/SECRET-WORKDIR') })
    await call(ctx, 'glob', { pattern: 'SECRET-GLOB', sort: 'modified-asc' })
    subprocess.handler = () => runResult('', { exitCode: 2, stderr: { text: 'SECRET-MISSING: IO error' } })
    await call(ctx, 'grep', { pattern: 'x', path: 'SECRET-MISSING' })
    expect(infos.length).toBeGreaterThanOrEqual(3)
    for (const line of infos) expect(line).not.toMatch(/SECRET/)
    expect(infos.join('\n')).toContain('outcome=incomplete error=SEARCH_INCOMPLETE')
    expect(infos.join('\n')).toContain('error=SEARCH_FAILED')
    expect(infos.join('\n')).toContain('sort=modified-asc')
  })

  it('reports a search that ignores the project rules as such', async () => {
    const { ctx, infos } = await setup({ config: { diagnostics: true } })
    await call(ctx, 'grep', { pattern: 'x', respectIgnore: false })
    expect(infos).toHaveLength(1)
    expect(infos[0]).toContain('ignore=none candidates=no')
  })

  it('an incomplete or failed search reports its outcome and code', async () => {
    const { ctx, subprocess, infos } = await setup({ config: { diagnostics: true, timeoutMs: 400, graceMs: 10 } })
    subprocess.handler = () => runResult({ chunks: [`${matchLine('a.ts', 1, 'one')}\n`], hang: true })
    await call(ctx, 'grep', { pattern: 'o' }, { agent: agent('/w') })
    expect(infos).toHaveLength(1)
    expect(infos[0]).toContain('tool=grep locality=local')
    expect(infos[0]).toContain('outcome=incomplete error=SEARCH_INCOMPLETE')
    expect(infos[0]).toMatch(/records=1 shown=1/)
  })
})

describe('the no-background-job invariant', () => {
  it('settles every spawned search handle across successful and failed searches', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult('a.ts\n')
    await call(ctx, 'glob', { pattern: '*' })
    subprocess.handler = () => runResult('', { exitCode: 2, stderr: { text: 'boom' } })
    await call(ctx, 'grep', { pattern: 'x' })
    // Every spawn is awaited to settlement before the tool returns — the
    // searches never leave a background handle running.
    expect(subprocess.spawns).toHaveLength(3)
    expect(subprocess.handles.every(handle => handle.settled)).toBe(true)
  })
})

describe('presentation', () => {
  it('glob titles carry the pattern and optional root', () => {
    expect(presentGlobCall({ pattern: '**/*.ts' })).toMatchObject({ card: 'generic', title: 'Glob **/*.ts', kind: 'search' })
    expect(presentGlobCall({ pattern: '*.md', path: 'docs' }).title).toBe('Glob *.md in docs')
  })

  it('grep titles carry the pattern, target, and include filter', () => {
    expect(presentGrepCall({ pattern: 'todo' })).toMatchObject({ card: 'generic', title: 'Grep todo', kind: 'search' })
    expect(presentGrepCall({ pattern: 'todo', path: 'src', include: '*.ts' }).title).toBe('Grep todo in src (*.ts)')
  })

  it('grep projects a search card from a real execute, grouped by file with total and truncation', async () => {
    const { ctx, subprocess } = await setup({ config: { grepMaxMatches: 2 } })
    subprocess.handler = () => runResult([
      matchLine('a.ts', 1, 'one'),
      matchLine('a.ts', 2, 'two'),
      matchLine('b.ts', 3, 'three'),
      '',
    ].join('\n'))
    const result = await call(ctx, 'grep', { pattern: 'e' }, { agent: agent('/w') })
    if (result.isError) throw new Error('expected grep success')
    // The presentationMeta projection rides the result meta (a surface call).
    expect(result.meta).toEqual({
      shape: 'matches',
      files: [{ path: 'a.ts', matches: [{ lineNumber: 1, line: 'one' }, { lineNumber: 2, line: 'two' }] }],
      truncated: true,
      total: 3,
    })
    const view = presentGrepResult({ pattern: 'e' }, result)
    expect(view).toEqual({
      card: 'search',
      shape: 'matches',
      files: [{ path: 'a.ts', matches: [{ lineNumber: 1, line: 'one' }, { lineNumber: 2, line: 'two' }] }],
      truncated: true,
      total: 3,
    })
  })

  it('glob projects a search card from a real execute, a flat path list with total and truncation', async () => {
    const { ctx, subprocess } = await setup({ config: { globMaxResults: 2 } })
    subprocess.handler = () => runResult('a.ts\nb.ts\nc.ts\n')
    const result = await call(ctx, 'glob', { pattern: '*.ts' }, { agent: agent('/w') })
    if (result.isError) throw new Error('expected glob success')
    expect(result.meta).toEqual({ shape: 'paths', paths: ['a.ts', 'b.ts'], truncated: true, total: 3 })
    const view = presentGlobResult({ pattern: '*.ts' }, result)
    expect(view).toEqual({ card: 'search', shape: 'paths', paths: ['a.ts', 'b.ts'], truncated: true, total: 3 })
  })

  it('nested Code dispatch computes no meta, so presentResult falls back to the generic card', async () => {
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => runResult(`${matchLine('a.ts', 1, 'one')}\n`)
    const result = await nestedCall(ctx, 'grep', { pattern: 'o' }, { agent: agent('/w') })
    if (result.isError) throw new Error('expected grep success')
    expect(result.meta).toBeUndefined()
    expect(presentGrepResult({ pattern: 'o' }, result)).toBeUndefined()
  })

  it('presentResult returns undefined for a failed result and for the other tool’s meta shape', () => {
    const errorResult = { content: [{ type: 'text' as const, text: 'boom' }], isError: true }
    expect(presentGrepResult({ pattern: 'x' }, errorResult)).toBeUndefined()
    expect(presentGlobResult({ pattern: '*' }, errorResult)).toBeUndefined()
    // A grep result carrying a paths-shaped meta (and vice versa) is not this
    // tool's shape: each presenter narrows to its own shape and otherwise falls back.
    const pathsResult = { content: [], isError: false, meta: { shape: 'paths', paths: ['a.ts'], truncated: false, total: 1 } }
    const matchesResult = { content: [], isError: false, meta: { shape: 'matches', files: [], truncated: false, total: 0 } }
    expect(presentGrepResult({ pattern: 'x' }, pathsResult)).toBeUndefined()
    expect(presentGlobResult({ pattern: '*' }, matchesResult)).toBeUndefined()
  })

  it('presentResult falls back to the generic card on malformed replayed meta', () => {
    const malformed = { content: [], isError: false, meta: { shape: 'matches', files: 'nope', truncated: false, total: 0 } }
    expect(presentGrepResult({ pattern: 'x' }, malformed)).toBeUndefined()
    expect(presentGlobResult({ pattern: '*' }, { content: [], isError: false, meta: 42 })).toBeUndefined()
  })
})

describe('helpers', () => {
  it('toWorkdirRelative maps inside-workdir absolutes and passes everything else through', () => {
    expect(toWorkdirRelative('/w/a/b.ts', '/w')).toBe(join('a', 'b.ts'))
    expect(toWorkdirRelative('/w', '/w')).toBe('.')
    expect(toWorkdirRelative('/other/b.ts', '/w')).toBe('/other/b.ts')
    expect(toWorkdirRelative('/w-sibling/b.ts', '/w')).toBe('/w-sibling/b.ts')
    expect(toWorkdirRelative('rel/b.ts', '/w')).toBe('rel/b.ts')
    expect(toWorkdirRelative('/w/a/b.ts', undefined)).toBe('/w/a/b.ts')
    // Normalization makes this land OUTSIDE the workdir → original path kept.
    expect(toWorkdirRelative('/w/../up.ts', '/w')).toBe('/w/../up.ts')
  })

  it('previewLine keeps a within-budget line untouched and cuts an over-budget one at a UTF-8 boundary', () => {
    expect(previewLine('short', 100)).toBe('short')
    expect(previewLine('aéaéaé', 7)).toBe('aéaéa (line truncated)')
  })

  it('formatGrepMatches groups by first-seen file order', () => {
    const grouped = formatGrepMatches([
      { path: 'b.ts', lineNumber: 2, line: 'x' },
      { path: 'a.ts', lineNumber: 1, line: 'y' },
      { path: 'b.ts', lineNumber: 5, line: 'z' },
    ])
    expect(grouped).toBe('b.ts\nLine 2: x\nLine 5: z\n\na.ts\nLine 1: y')
  })
})
