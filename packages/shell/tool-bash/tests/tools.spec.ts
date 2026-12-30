import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { spawn as realSpawn } from 'node:child_process'
import { CallId } from '@deepseek-ai/dsh-llm'
import { ShellExecutor } from '@deepseek-ai/dsh-shell'
import type { ShellExecRequest, ShellExecSpec, ShellProcess, ShellProcessRead, ShellRunResult } from '@deepseek-ai/dsh-shell'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { TOOL_ABORTED, TOOL_ABORTED_BEFORE_DISPATCH } from '@deepseek-ai/dsh-tools'
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { JobId } from '@deepseek-ai/dsh-jobs'
import type { JobHooks, JobSnapshot, JobStart } from '@deepseek-ai/dsh-jobs'
import * as ToolTasks from '@deepseek-ai/dsh-tool-jobs'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import * as BashEnvPlugin from '@deepseek-ai/dsh-shell-env'
import { processOutcome } from '../src/background.ts'
import { hasSandboxNotice, renderProcessRead, renderResult } from '../src/render.ts'

const testToolSignal = new AbortController().signal

const spillDir = mkdtempSync(join(tmpdir(), 'dsh-tool-bash-spec-'))

/** Foreground-only harness: no job runtime (backgrounding fails loud here). */
async function setup() {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalSubprocessRuntime)
  ;(ctx.subprocess as LocalSubprocessRuntime).internals = { spillDir }
  await ctx.plugin(BashEnvPlugin)
  await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000, graceMs: 200 })
  await ctx.plugin(ToolBash)
  return ctx
}

/** Full harness: the generic job runtime + its controller, then the bash tool. */
async function setupWithTasks() {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalJobRegistry)
  await ctx.plugin(ToolTasks)
  await ctx.plugin(LocalSubprocessRuntime)
  ;(ctx.subprocess as LocalSubprocessRuntime).internals = { spillDir }
  await ctx.plugin(BashEnvPlugin)
  await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000, graceMs: 200 })
  await ctx.plugin(ToolBash)
  return ctx
}

/**
 * Build a fake {@link Agent} with the shared agent/session identity, give it a
 * dedicated lifecycle fiber for `Agent.ctx`, and register it in `ctx.agents`.
 */
function registerFakeAgent(ctx: Context, sessionId: string, inject: (...args: unknown[]) => void = () => {}): Agent {
  const scopeFiber = ctx.plugin(() => {})
  const id = SessionId(sessionId)
  const agent = {
    id,
    ctx: scopeFiber.ctx,
    inject,
    session: { id, header: { version: 0, id, createdAt: 0 }, latestEvent: () => undefined },
  } as unknown as Agent
  ctx.agents.register(agent)
  return agent
}
let callCounter = 0
function call(ctx: Context, name: string, args: unknown, agent?: Agent) {
  return ctx.tools.execute({ signal: testToolSignal, callId: CallId(`call-${++callCounter}`), name, arguments: args, ...agent ? { agent } : {} })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

async function callUntilText(
  ctx: Context,
  name: string,
  args: unknown,
  expected: string,
  timeoutMs = 5_000,
): Promise<Awaited<ReturnType<typeof call>>> {
  const deadline = Date.now() + timeoutMs
  let last: Awaited<ReturnType<typeof call>> | undefined
  while (Date.now() < deadline) {
    last = await call(ctx, name, args)
    if (text(last).includes(expected)) return last
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`${name} output did not include ${JSON.stringify(expected)}; last text was ${JSON.stringify(last !== undefined ? text(last) : '')}`)
}

class RecordingSandboxExecutor extends ShellExecutor {
  readonly modes: Array<string | undefined> = []

  override get sandboxMode() {
    return 'read-only' as const
  }

  resolve(request: ShellExecRequest): ShellExecSpec {
    return {
      command: request.command,
      workdir: request.workdir ?? process.cwd(),
      stdoutMaxBytes: request.stdoutMaxBytes ?? 64_000,
      timeoutMs: request.timeoutMs ?? 1000,
      ...request.signal ? { signal: request.signal } : {},
      sandboxPolicy: request.sandboxPolicy ?? { mode: 'read-only', workspaceRoot: process.cwd() },
    }
  }

  run(spec: ShellExecSpec): Promise<ShellRunResult> {
    this.modes.push(spec.sandboxPolicy?.mode)
    return Promise.resolve({
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs: spec.timeoutMs,
      stdout: { text: 'ok', truncated: false },
      stderr: { text: '', truncated: false },
      sandbox: {
        mode: spec.sandboxPolicy?.mode ?? 'read-only',
        denied: false,
        ...spec.command === 'without optional sandbox facts'
          ? {}
          : { enforcement: 'full' as const, runnerFailed: false },
      },
    })
  }

  start(spec: ShellExecSpec): ShellProcess {
    this.modes.push(spec.sandboxPolicy?.mode)
    return {
      status: 'completed',
      exitCode: 0,
      signal: null,
      done: Promise.resolve(),
      sandbox: { mode: spec.sandboxPolicy?.mode ?? 'read-only', denied: false },
      readOutput: () => ({ delta: '', lossy: false }),
      kill: () => false,
    }
  }
}

/** Test executor that records whether the background start boundary was crossed. */
class CountingStartExecutor extends ShellExecutor {
  starts = 0

  resolve(request: ShellExecRequest): ShellExecSpec {
    return {
      command: request.command,
      workdir: request.workdir ?? '/x',
      timeoutMs: request.timeoutMs ?? 0,
      stdoutMaxBytes: request.stdoutMaxBytes ?? 64_000,
      sandboxPolicy: request.sandboxPolicy,
    }
  }

  run(): Promise<ShellRunResult> { return Promise.reject(new Error('unused')) }

  start(): ShellProcess {
    this.starts += 1
    return {
      status: 'completed',
      exitCode: 0,
      signal: null,
      done: Promise.resolve(),
      readOutput: () => ({ delta: '', lossy: false }),
      kill: () => false,
    }
  }
}

/** A successful foreground result over the given stdout; overrides script the other shapes. */
function runResult(stdout: string, overrides?: Partial<ShellRunResult>): ShellRunResult {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: 1000,
    stdout: { text: stdout, truncated: false },
    stderr: { text: '', truncated: false },
    ...overrides,
  }
}

/** A live-looking process handle: it settles only when its kill runs, and its output is readable. */
function observedProcess(delta = ''): ShellProcess {
  const process: ShellProcess = {
    status: 'running',
    exitCode: null,
    signal: null,
    done: new Promise(() => {}),
    readOutput: () => ({ delta, lossy: false }),
    kill: () => {
      process.status = 'killed'
      process.signal = 'SIGTERM'
      return true
    },
  }
  return process
}

/**
 * A stand-in executor that publishes its foreground process handle through
 * `spec.onProcess`, the way a live-followable executor does, and records each
 * resolved request.
 */
class ObservingExecutor extends ShellExecutor {
  readonly requests: ShellExecRequest[] = []
  handler: (spec: ShellExecSpec) => ShellRunResult = () => runResult('ok\n')
  process: () => ShellProcess = () => observedProcess()

  override resolve(request: ShellExecRequest): ShellExecSpec {
    this.requests.push(request)
    return {
      command: request.command,
      workdir: request.workdir ?? process.cwd(),
      timeoutMs: request.timeoutMs ?? 1000,
      stdoutMaxBytes: request.stdoutMaxBytes ?? 64_000,
      ...request.signal !== undefined ? { signal: request.signal } : {},
      ...request.onProcess !== undefined ? { onProcess: request.onProcess } : {},
      sandboxPolicy: request.sandboxPolicy,
    }
  }

  override async run(spec: ShellExecSpec): Promise<ShellRunResult> {
    spec.onProcess?.(this.process())
    return this.handler(spec)
  }

  override start(): ShellProcess {
    throw new Error('unused')
  }
}

/**
 * A stand-in job registry for the contract members the bash tool uses: it
 * records registrations, runs each starter for its hooks the way a registry
 * does, and lets a test script the lifecycle state a later lookup returns.
 */
class StandInJobs extends Service {
  readonly starts: JobStart[] = []
  readonly hooks: JobHooks[] = []
  readonly snapshots = new Map<JobId, JobSnapshot>()
  refuse = false
  lookupFailure: Error | undefined

  constructor(ctx: Context) {
    super(ctx, 'jobs')
  }

  start(spec: JobStart): JobId {
    if (this.refuse) throw new Error('no job controller serves this agent')
    this.starts.push(spec)
    this.hooks.push(spec.run())
    const id = JobId(`bash-${this.starts.length}`)
    this.snapshots.set(id, {
      id,
      kind: spec.kind,
      label: spec.label,
      status: 'running',
      startedAt: 0,
      reported: false,
      ...spec.foreground !== undefined ? { foreground: spec.foreground } : {},
    })
    return id
  }

  get(id: JobId): JobSnapshot {
    if (this.lookupFailure !== undefined) throw this.lookupFailure
    const snapshot = this.snapshots.get(id)
    if (snapshot === undefined) throw new Error(`unknown job ${id}`)
    return snapshot
  }

  /** Ask a registered job's hooks to cancel, as a registry stop does. */
  cancel(jobId: string): void {
    this.hooks[Number(jobId.slice('bash-'.length)) - 1]?.cancel('stopped by the user')
  }

  /** Rewrite the lifecycle state a later lookup of the job returns. */
  settle(jobId: string, status: JobSnapshot['status'], reported = false): void {
    const snapshot = this.snapshots.get(JobId(jobId))
    if (snapshot === undefined) return
    snapshot.status = status
    snapshot.reported = reported
  }
}

async function setupSandboxed(withApproval = false, toolConfig: { enableRunInBackground?: boolean } = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalJobRegistry)
  await ctx.plugin(ToolTasks)
  await ctx.plugin(SandboxPolicyService, {})
  await ctx.plugin(RecordingSandboxExecutor)
  if (withApproval) await ctx.plugin(ApprovalService)
  await ctx.plugin(BashEnvPlugin)
  await ctx.plugin(ToolBash, toolConfig)
  return { ctx, bash: ctx.shell as RecordingSandboxExecutor }
}

function sandboxAgent(
  mode?: 'read-only' | 'workspace-write' | 'danger-full-access',
  ctx?: Context,
  onAppend?: (type: string) => void,
): Agent {
  const events: Array<{ type: string; data?: Record<string, unknown> }> = [{ type: 'turn/start' }]
  if (mode !== undefined) events.push({ type: 'sandbox/mode', data: { mode } })
  const id = SessionId('sandbox-session')
  return {
    id,
    ...ctx === undefined ? {} : { ctx: ctx.plugin(() => {}).ctx },
    session: {
      id,
      header: { version: 0, id, createdAt: 0 },
      events,
      latestEvent: (types: readonly string[]) => events.findLast(event => types.includes(event.type)),
      append: (type: string, data: Record<string, unknown>) => {
        const event = { type, data }
        events.push(event)
        onAppend?.(type)
        return event
      },
    },
  } as unknown as Agent
}

/** A session-shell double stamping a frozen promise for the calling agent. */
class StubSessionShell extends Service {
  constructor(ctx: Context, private readonly target: { entryId: string; stack: 'bash' | 'pwsh'; executablePath: string } | undefined) {
    super(ctx, 'sessionShell')
  }

  dispatchTarget(): { entryId: string; stack: 'bash' | 'pwsh'; executablePath: string } | undefined {
    return this.target
  }
}

describe('bash tool', () => {
  it('runs the session promise shell verbatim when its stack matches', async () => {
    const ctx = await setup()
    await ctx.plugin(StubSessionShell, { entryId: 'my-zsh', stack: 'bash', executablePath: '/bin/sh' })
    const agent = registerFakeAgent(ctx, 'sess-promise')
    // /bin/sh prints itself as $0, proving the call ran the promised shell.
    const result = await call(ctx, 'bash', { command: 'printf %s "$0"', description: 'promise' }, agent)
    expect(text(result)).toBe('/bin/sh')
  })

  it('stamps nothing when the promise belongs to the other stack', async () => {
    const ctx = await setup()
    await ctx.plugin(StubSessionShell, { entryId: 'pwsh', stack: 'pwsh', executablePath: '/usr/bin/pwsh' })
    const agent = registerFakeAgent(ctx, 'sess-other-stack')
    const result = await call(ctx, 'bash', { command: 'printf %s "$0"', description: 'mismatch' }, agent)
    expect(text(result)).toMatch(/bash|zsh/u)
  })

  it('returns stdout for a successful command', async () => {
    const ctx = await setup()
    const result = await call(ctx, 'bash', { command: 'echo hello', description: 'test command' })
    expect(result.isError).toBe(false)
    if (result.isError) throw new Error('expected bash success')
    expect(result.value).toMatchObject({
      kind: 'foreground',
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      stdout: { text: 'hello\n', truncated: false },
      stderr: { text: '', truncated: false },
    })
    expect(text(result)).toBe('hello\n')
  })

  it('reports (no output) for silent commands', async () => {
    const ctx = await setup()
    const result = await call(ctx, 'bash', { command: 'true', description: 'test command' })
    expect(text(result)).toBe('(no output)')
  })

  it('marks stderr sections', async () => {
    const ctx = await setup()
    const result = await call(ctx, 'bash', { command: 'echo out; echo err >&2', description: 'test command' })
    expect(text(result)).toBe('out\n[stderr]\nerr\n')
    expect(result.isError).toBe(false)
  })

  it('reports non-zero exits without isError', async () => {
    const ctx = await setup()
    const result = await call(ctx, 'bash', { command: 'echo failing; exit 3', description: 'test command' })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('failing\n[exit code: 3]')
  })

  it('reports timeout kills with both markers (timeout first)', async () => {
    const ctx = await setup()
    const result = await call(ctx, 'bash', { command: 'sleep 60', description: 'test command', timeoutMs: 100 })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('(no output)\n[timed out after 100ms]\n[killed by signal: SIGTERM]')
  })

  it('reports a timeout even when the command traps the signal and exits 0', async () => {
    // The signal-independent timeout marker: a trapped SIGTERM that exits 0
    // after our timer fired must NOT look like a clean success. (bash may
    // print "Terminated" to stderr for the killed sleep — environment
    // dependent — so assert the marker, not the exact body.)
    const ctx = await setup()
    const result = await call(ctx, 'bash', { command: 'trap "exit 0" TERM; sleep 60', description: 'test command', timeoutMs: 100 })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('[timed out after 100ms]')
    expect(text(result)).not.toContain('[exit code:')
  })

  it('reports truncation with the spill path', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    ;(ctx.subprocess as LocalSubprocessRuntime).internals = { spillDir }
    await ctx.plugin(LocalBashExecutor, { maxOutputBytes: 100, graceMs: 200 })
    await ctx.plugin(BashEnvPlugin)
    await ctx.plugin(ToolBash)
    const result = await call(ctx, 'bash', { command: 'for i in $(seq 1 100); do printf "line-%04d\\n" $i; done', description: 'test command' })
    expect(text(result)).toContain('[output truncated; full output: ')
    expect(text(result)).toContain('line-0100')
  })

  it('honors workdir', async () => {
    const ctx = await setup()
    const result = await call(ctx, 'bash', { command: 'pwd', description: 'test command', workdir: '/tmp' })
    expect(text(result).trim()).toMatch(/\/tmp$/)
  })

  it('surfaces spawn failures as isError', async () => {
    const ctx = await setup()
    const result = await call(ctx, 'bash', { command: 'true', description: 'test command', workdir: '/nonexistent-dsh' })
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(/ENOENT/)
  })

  it('surfaces foreground aborts as the structured TOOL_ABORTED error', async () => {
    const ctx = await setup()
    const controller = new AbortController()
    const pending = ctx.tools.execute({
      callId: CallId('call-abort'),
      name: 'bash',
      arguments: { command: 'sleep 60', description: 'test command' },
      signal: controller.signal,
    })
    setTimeout(() => { controller.abort() }, 50)
    const result = await pending
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({
      message: 'tool call aborted',
      info: { name: 'AbortError', code: TOOL_ABORTED },
    })
  })

  // Type and required-key violations are rejected by the harness
  // (defineTool validates against the ParameterSchemaSpec — the arg-validation Agent Note) before execute.
  it.each([
    [{}, /missing required property "command"/],
    [{ command: 42, description: 'd' }, /"command" must be a string/],
    [{ command: 'x' }, /missing required property "description"/],
    [{ command: 'x', description: 7 }, /"description" must be a string/],
    [{ command: 'x', description: 'd', timeoutMs: 'soon' }, /"timeoutMs" must be a number/],
    [{ command: 'x', description: 'd', workdir: 7 }, /"workdir" must be a string/],
    [{ command: 'x', description: 'd', run_in_background: 'yes' }, /"run_in_background" must be a boolean/],
  ])('rejects schema-invalid args %j', async (args, pattern) => {
    const ctx = await setup()
    const result = await call(ctx, 'bash', args)
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(pattern)
  })

  // Value constraints the ParameterSchemaSpec can't express stay in the tool body.
  it.each([
    [{ command: '  ', description: 'd' }, /invalid command/],
    [{ command: 'x', description: '   ' }, /invalid description/],
    [{ command: 'x', description: 'd', timeoutMs: -1 }, /invalid timeoutMs/],
  ])('rejects value-invalid args %j', async (args, pattern) => {
    const ctx = await setup()
    const result = await call(ctx, 'bash', args)
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(pattern)
  })

  it('rejects a non-JSON numeric argument before tool-specific validation', async () => {
    const ctx = await setup()
    const result = await call(ctx, 'bash', {
      command: 'x', description: 'd', timeoutMs: Number.NaN,
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('tool execution arguments must be losslessly JSON-serializable')
  })

  it('registers the bash schema with run_in_background exposed by default', async () => {
    const ctx = await setup()
    const schemas = ctx.tools.schemas()
    expect(schemas.map(schema => schema.name)).toEqual(['bash'])
    const bashSchema = schemas[0]!
    expect(bashSchema.parameters).toMatchObject({
      type: 'object',
      required: ['command', 'description'],
    })
    expect(Object.keys(bashSchema.parameters.properties as Record<string, unknown>))
      .toContain('run_in_background')
    expect(bashSchema.description).toContain('job_output')
  })

  it('states live timeout limits, expiry behavior, and per-call control without naming promoteOnTimeout', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(BashEnvPlugin)
    await ctx.plugin(LocalBashExecutor, {})
    await ctx.plugin(ToolBash)

    const schema = ctx.tools.schemas().find(s => s.name === 'bash')!
    const timeoutDesc = (schema.parameters.properties as Record<string, { description?: string }>)['timeoutMs']?.description ?? ''
    for (const textBlock of [schema.description, timeoutDesc]) {
      expect(textBlock).toContain('60000 ms')
      expect(textBlock).toContain('600000 ms')
      expect(textBlock).toContain('capped')
      expect(textBlock).toContain('killed')
      expect(textBlock).toContain('keeps running as a background job')
      expect(textBlock).toContain('job_output')
      expect(textBlock).toContain('job_kill')
      expect(textBlock).toContain('run_in_background: true')
      expect(textBlock).not.toContain('promoteOnTimeout')
    }
    expect(schema.description).toContain('only for commands expected to finish within the 60000 ms default')
    expect(schema.description).not.toContain('when the default is sufficient')
    await ctx.fiber.dispose()
  })

  it('switches expiry wording to kill when promoteOnTimeout is false and falls back cleanly when executor reports no limits', async () => {
    const killCtx = new Context()
    await killCtx.plugin(SystemPrompt)
    await killCtx.plugin(ToolRuntime)
    await killCtx.plugin(LocalSubprocessRuntime)
    await killCtx.plugin(BashEnvPlugin)
    await killCtx.plugin(LocalBashExecutor, { timeoutMs: 30_000, maxTimeoutMs: 120_000 })
    await killCtx.plugin(ToolBash, { promoteOnTimeout: false })
    const killSchema = killCtx.tools.schemas().find(s => s.name === 'bash')!
    const killTimeoutDesc = (killSchema.parameters.properties as Record<string, { description?: string }>)['timeoutMs']?.description ?? ''
    for (const textBlock of [killSchema.description, killTimeoutDesc]) {
      expect(textBlock).toContain('30000 ms')
      expect(textBlock).toContain('120000 ms')
      expect(textBlock).toContain('is killed and the result reports a timeout')
      expect(textBlock).not.toContain('keeps running as a background job')
      expect(textBlock).not.toContain('promoteOnTimeout')
    }
    await killCtx.fiber.dispose()

    const genericCtx = new Context()
    await genericCtx.plugin(SystemPrompt)
    await genericCtx.plugin(ToolRuntime)
    await genericCtx.plugin(CountingStartExecutor)
    await genericCtx.plugin(BashEnvPlugin)
    await genericCtx.plugin(ToolBash)
    const genericSchema = genericCtx.tools.schemas().find(s => s.name === 'bash')!
    const genericTimeoutDesc = (genericSchema.parameters.properties as Record<string, { description?: string }>)['timeoutMs']?.description ?? ''
    for (const textBlock of [genericSchema.description, genericTimeoutDesc]) {
      expect(textBlock).toContain('configured')
      expect(textBlock).toContain('capped')
      expect(textBlock).toContain('keeps running as a background job')
      expect(textBlock).not.toMatch(/\d+ ms/)
      expect(textBlock).not.toContain('promoteOnTimeout')
    }
    expect(genericSchema.description).toContain('within the executor\'s configured default timeout')
    await genericCtx.fiber.dispose()
  })

  it('registers with the number-free wording over a stand-in executor that carries no timeoutLimits member', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    ctx.provide('shell', {
      sandboxMode: undefined,
      resolve() { throw new Error('not executed') },
      run() { throw new Error('not executed') },
      start() { throw new Error('not executed') },
    })
    await ctx.plugin(BashEnvPlugin)
    await ctx.plugin(ToolBash)
    const schema = ctx.tools.schemas().find(s => s.name === 'bash')!
    expect(schema.description).toContain("within the executor's configured default timeout")
    expect(schema.description).not.toMatch(/\d+ ms/)
    await ctx.fiber.dispose()
  })

  it('contributes the exit-code habit as its prompt section (guidance the descriptions cannot carry)', async () => {
    const ctx = await setup()
    ctx.systemPrompt.section({ name: 'test:before-bash', order: 104, text: 'before' })
    ctx.systemPrompt.section({ name: 'test:after-bash', order: 106, text: 'after' })
    const assembly = await ctx.systemPrompt.assemble()
    const section = assembly.sections.find(s => s.name === 'tool:bash')
    expect(assembly.sections.map(s => s.name)).toEqual([
      'harness:identity',
      'test:before-bash',
      'tool:bash',
      'test:after-bash',
    ])
    expect(section?.text).toContain('[exit code: N]')
    expect(section?.text).toContain('Omit optional arguments that do not change this call.')
    expect(section?.text).not.toContain('sandbox_permissions')
  })

  it('unregisters everything when the plugin fiber is disposed (HMR safety)', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalBashExecutor, {})
    await ctx.plugin(BashEnvPlugin)
    const fiber = await ctx.plugin(ToolBash)
    expect(ctx.tools.schemas()).toHaveLength(1)
    expect((await ctx.systemPrompt.assemble()).sections.map(s => s.name)).toEqual(['harness:identity', 'tool:bash'])
    await fiber.dispose()
    expect(ctx.tools.schemas()).toHaveLength(0)
    // Only the system-prompt plugin's own built-in sections remain.
    expect((await ctx.systemPrompt.assemble()).sections.map(s => s.name)).toEqual(['harness:identity'])
  })

  it('tools depend on the executor: no registration without ctx.shell', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    // inject: ['tools', 'bash'] keeps the plugin pending until bash exists.
    await ctx.plugin(BashEnvPlugin)
    await ctx.plugin(ToolBash)
    expect(ctx.tools.schemas()).toHaveLength(0)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalBashExecutor, {})
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(ctx.tools.schemas()).toHaveLength(1)
  })

  it('applies the built-in background default when apply() receives a bare config', async () => {
    // Bypasses the schemastery defaults on purpose: apply() must stand on its
    // own `?? true` fallback when embedded programmatically without the schema.
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalBashExecutor, {})
    ToolBash.apply(ctx, {})
    const schema = ctx.tools.schemas()[0]!
    expect(Object.keys(schema.parameters.properties as Record<string, unknown>))
      .toContain('run_in_background')
  })
})

describe('background execution through the job runtime', () => {
  it('run_in_background acks with the job id, readable through the REAL job_output tool', async () => {
    const ctx = await setupWithTasks()
    const started = await call(ctx, 'bash', { command: 'echo bg-ok', description: 'test command', run_in_background: true })
    expect(started.isError).toBe(false)
    if (started.isError) throw new Error('expected background bash success')
    expect(started.value).toEqual({ kind: 'background', jobId: 'bash-1' })
    expect(text(started)).toBe('started background job bash-1')
    expect(started.meta).toEqual({ jobId: 'bash-1' })

    const read = await callUntilText(ctx, 'job_output', { job_id: 'bash-1' }, 'bg-ok')
    expect(text(read)).toContain('bg-ok')
    // A later read reports the terminal outcome in the generic status line.
    const final = await callUntilText(ctx, 'job_output', { job_id: 'bash-1' }, '[status: completed, exit code: 0]')
    expect(final.isError).toBe(false)
  })

  it('a running background job is killable through the REAL job_kill tool', async () => {
    const ctx = await setupWithTasks()
    await call(ctx, 'bash', { command: 'sleep 60', description: 'test command', run_in_background: true })

    const killed = await call(ctx, 'job_kill', { job_id: 'bash-1' })
    expect(text(killed)).toBe('requested cancellation of job bash-1')
    // The cancel reached the process handle; the task settles as killed with
    // the signal detail mapped by processOutcome.
    const final = await call(ctx, 'job_output', { job_id: 'bash-1', wait: true })
    expect(text(final)).toContain('[status: killed, signal: SIGTERM]')
  })

  it('a self-signal background exit is reported as killed through the REAL job_output tool', async () => {
    const ctx = await setupWithTasks()
    await call(ctx, 'bash', { command: 'kill -TERM $$', description: 'test command', run_in_background: true })

    const final = await call(ctx, 'job_output', { job_id: 'bash-1', wait: true })
    expect(text(final)).toContain('[status: killed, signal: SIGTERM]')
  })

  it('a background job started by an agent is registered with that agent as owner', async () => {
    // The producer must forward exec.agent as the job owner.
    const ctx = await setupWithTasks()
    const agent = registerFakeAgent(ctx, 'sess-owner')
    const started = await call(ctx, 'bash', { command: 'sleep 60', description: 'test command', run_in_background: true }, agent)
    expect(text(started)).toBe('started background job bash-1')

    const anon = await call(ctx, 'job_output', { job_id: 'bash-1' })
    expect(anon.isError).toBe(true)
    expect(text(anon)).toMatch(/belongs to another session/)

    const killed = await call(ctx, 'job_kill', { job_id: 'bash-1' }, agent)
    expect(killed.isError).toBe(false)
    await call(ctx, 'job_output', { job_id: 'bash-1', wait: true }, agent) // await settlement — no orphan
  })

  it('promotes an expired explicit timeout to a background job instead of killing it', async () => {
    const ctx = await setupWithTasks()
    const started = await call(ctx, 'bash', { command: 'sleep 60', description: 'test command', timeoutMs: 100 })
    expect(started.isError).toBe(false)
    if (started.isError) throw new Error('expected promotable success')
    expect(started.value).toEqual({ kind: 'timeout-background', jobId: 'bash-1', timeoutMs: 100 })
    expect(started.meta).toEqual({ jobId: 'bash-1' })

    const killed = await call(ctx, 'job_kill', { job_id: 'bash-1' })
    expect(killed.isError).toBe(false)
    const final = await call(ctx, 'job_output', { job_id: 'bash-1', wait: true })
    expect(text(final)).toContain('[status: killed, signal: SIGTERM]')
  })

  it('kills on timeout again when promoteOnTimeout is disabled', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LocalJobRegistry)
    await ctx.plugin(ToolTasks)
    await ctx.plugin(LocalSubprocessRuntime)
    ;(ctx.subprocess as LocalSubprocessRuntime).internals = { spillDir }
    await ctx.plugin(BashEnvPlugin)
    await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000, graceMs: 200 })
    await ctx.plugin(ToolBash, { promoteOnTimeout: false })
    const result = await call(ctx, 'bash', { command: 'sleep 60', description: 'test command', timeoutMs: 100 })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('[timed out after 100ms]')
  })

  it('surfaces caller aborts of a promotable run as the structured TOOL_ABORTED error', async () => {
    const ctx = await setupWithTasks()
    const controller = new AbortController()
    const pending = ctx.tools.execute({
      callId: CallId('call-promotable-abort'),
      name: 'bash',
      arguments: { command: 'sleep 60', description: 'test command', timeoutMs: 10_000 },
      signal: controller.signal,
    })
    setTimeout(() => { controller.abort() }, 50)
    const result = await pending
    expect(result.isError).toBe(true)
    expect(result.error).toMatchObject({
      message: 'tool call aborted',
      info: { name: 'AbortError', code: TOOL_ABORTED },
    })
  })

  it('fails loud when the job runtime is not loaded', async () => {
    const ctx = await setup() // no LocalJobRegistry / ToolTasks
    const result = await call(ctx, 'bash', { command: 'sleep 60', description: 'test command', run_in_background: true })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs')
  })

  it('a pre-aborted call is skipped before the process starts', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LocalJobRegistry)
    await ctx.plugin(ToolTasks)
    await ctx.plugin(CountingStartExecutor)
    await ctx.plugin(BashEnvPlugin)
    await ctx.plugin(ToolBash)

    const controller = new AbortController()
    controller.abort()
    const result = await ctx.tools.execute({
      callId: CallId('call-pre-aborted'),
      name: 'bash',
      arguments: { command: 'sleep 60', description: 'test command', run_in_background: true },
      signal: controller.signal,
    })
    expect(result.isError).toBe(true)
    expect(result.error).toEqual({
      message: 'tool call aborted before dispatch',
      info: { name: 'AbortError', code: TOOL_ABORTED_BEFORE_DISPATCH },
    })
    expect(text(result)).toBe('Error: tool call aborted before dispatch')
    expect((ctx.shell as CountingStartExecutor).starts).toBe(0)
  })

  it('never spawns the process when tasks.start preflight throws (no orphan, by construction)', async () => {
    // With no job controller, preflight fails before the executor can spawn.
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LocalJobRegistry)
    await ctx.plugin(CountingStartExecutor)
    await ctx.plugin(BashEnvPlugin)
    await ctx.plugin(ToolBash)

    const result = await call(ctx, 'bash', { command: 'sleep 60', description: 'test command', run_in_background: true })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('no job controller serves this agent')
    // Declare-then-execute: the failed preflight means no process ever ran.
    expect((ctx.shell as CountingStartExecutor).starts).toBe(0)
  })

  it('enableRunInBackground: false removes the parameter and flips the description', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(BashEnvPlugin)
    await ctx.plugin(LocalBashExecutor, {})
    await ctx.plugin(ToolBash, { enableRunInBackground: false })

    const schema = ctx.tools.schemas().find(s => s.name === 'bash')!
    expect(Object.keys(schema.parameters.properties as Record<string, unknown>))
      .toEqual(['command', 'description', 'timeoutMs', 'workdir'])
    expect(schema.description).toContain('Background execution is not available')
    expect(schema.description).not.toContain('run_in_background')
    const timeoutDesc = (schema.parameters.properties as Record<string, { description?: string }>)['timeoutMs']?.description ?? ''
    expect(timeoutDesc).not.toContain('run_in_background')
    // The registry-held definition agrees (schema and capability never disagree).
    const parameters = ctx.tools.get('bash')!.parameters as { properties: Record<string, unknown> }
    expect('run_in_background' in parameters.properties).toBe(false)

    // Schema omission is advertising; execution must also enforce the opt-out.
    const forced = await call(ctx, 'bash', { command: 'echo hi', description: 'test command', run_in_background: true })
    expect(forced.isError).toBe(true)
    expect(text(forced)).toContain('run_in_background is disabled for this deployment')
    const foreground = await call(ctx, 'bash', { command: 'echo hi', description: 'test command' })
    expect(foreground.isError).toBe(false)
  })
})

/** Foreground harness over the stand-in executor and registry: the bash tool can follow and look up its commands. */
async function setupObserved() {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(BashEnvPlugin)
  await ctx.plugin(StandInJobs)
  await ctx.plugin(ObservingExecutor)
  await ctx.plugin(ToolBash)
  return { ctx, jobs: ctx.jobs as unknown as StandInJobs, executor: ctx.shell as ObservingExecutor }
}

describe('foreground commands as jobs', () => {
  it('registers the running command as a foreground job the viewer can follow', async () => {
    const { ctx, jobs } = await setupObserved()
    const agent = registerFakeAgent(ctx, 'sess-foreground')
    const result = await ctx.tools.execute({
      signal: testToolSignal,
      callId: CallId('fg-registered'),
      name: 'bash',
      arguments: { command: 'echo hi', description: 'foreground', workdir: '/tmp/foreground' },
      agent,
    })

    expect(result.isError).toBe(false)
    expect(text(result)).toBe('ok\n')
    expect(jobs.starts).toHaveLength(1)
    expect(jobs.starts[0]).toMatchObject({
      kind: 'bash',
      label: 'echo hi',
      foreground: true,
      toolCall: { callId: 'fg-registered' },
      cwd: '/tmp/foreground',
    })
    expect(jobs.starts[0]?.owner).toBe(agent)
    expect(result.value).toMatchObject({ kind: 'foreground', stopped: false })
    expect(result.meta).toBeNull()
  })

  it('omits the owner and cwd a call without an agent or workdir does not have', async () => {
    const { ctx, jobs, executor } = await setupObserved()
    const result = await ctx.tools.execute({
      signal: testToolSignal,
      callId: CallId('fg-anonymous'),
      name: 'bash',
      arguments: { command: 'echo hi', description: 'anonymous' },
    })

    expect(result.isError).toBe(false)
    expect(executor.requests[0]?.workdir).toBeUndefined()
    expect(jobs.starts[0]).not.toHaveProperty('owner')
    expect(jobs.starts[0]).not.toHaveProperty('cwd')
    expect(jobs.starts[0]?.toolCall).toEqual({ callId: 'fg-anonymous' })
  })

  it('hands the registered job the hooks of the published process', async () => {
    const { ctx, jobs, executor } = await setupObserved()
    const process = observedProcess('so far\n')
    executor.process = () => process
    await call(ctx, 'bash', { command: 'echo hi', description: 'hooks' })

    const [hooks] = jobs.hooks
    expect(hooks?.readOutput?.()).toBe('so far\n')
    hooks?.cancel('stopped by the user')
    expect(process.status).toBe('killed')
  })

  it('renders a human stop as an ordinary result carrying the stop marker and no signal marker', async () => {
    const { ctx, jobs, executor } = await setupObserved()
    executor.handler = () => {
      jobs.cancel('bash-1')
      jobs.settle('bash-1', 'killed')
      return runResult('partial', { exitCode: null, signal: 'SIGTERM' })
    }
    const result = await call(ctx, 'bash', { command: 'sleep 60', description: 'stopped while running' })

    expect(result.isError).toBe(false)
    expect(text(result)).toBe('partial\n[stopped by the user]')
    expect(result.value).toMatchObject({ kind: 'foreground', stopped: true, aborted: false, signal: 'SIGTERM' })
    expect(result.meta).toEqual({ stopped: true })
  })

  it('detects a stop that is still in progress when the run resolves', async () => {
    const { ctx, jobs, executor } = await setupObserved()
    executor.handler = () => {
      jobs.cancel('bash-1')
      jobs.settle('bash-1', 'stopping')
      return runResult('', { exitCode: null, signal: 'SIGTERM' })
    }
    const result = await call(ctx, 'bash', { command: 'sleep 60', description: 'stopping' })

    expect(text(result)).toBe('(no output)\n[stopped by the user]')
    expect(result.meta).toEqual({ stopped: true })
  })

  it('leaves a model kill, a timeout, and a clean exit unmarked', async () => {
    const killed = { exitCode: null, signal: 'SIGTERM' as const }
    const cases: Array<[string, (jobs: StandInJobs) => void, Partial<ShellRunResult>, string]> = [
      ['a model job_kill claimed the report', (jobs) => {
        jobs.cancel('bash-1')
        jobs.settle('bash-1', 'killed', true)
      }, killed, 'partial\n[killed by signal: SIGTERM]'],
      ['an executor timeout killed the command', (jobs) => {
        jobs.settle('bash-1', 'killed')
      }, { ...killed, timedOut: true }, '(no output)\n[timed out after 1000ms]\n[killed by signal: SIGTERM]'],
      ['the command exited on its own', (jobs) => {
        jobs.settle('bash-1', 'completed')
      }, { exitCode: 0, signal: null }, 'partial'],
    ]
    for (const [what, arrange, overrides, expected] of cases) {
      const { ctx, jobs, executor } = await setupObserved()
      executor.handler = (spec) => {
        arrange(jobs)
        return runResult(expected.startsWith('(no output)') ? '' : 'partial', { ...overrides, timeoutMs: spec.timeoutMs })
      }
      const result = await call(ctx, 'bash', { command: 'sleep 60', description: what })
      expect(result.isError, what).toBe(false)
      expect(text(result), what).toBe(expected)
      expect(result.value, what).toMatchObject({ stopped: false })
      expect(result.meta, what).toBeNull()
    }
  })

  it('contains a refused registration with one warning and the command runs unregistered', async () => {
    const { ctx, jobs, executor } = await setupObserved()
    jobs.refuse = true
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    executor.handler = () => runResult('still ran\n', { exitCode: null, signal: 'SIGTERM' })

    const result = await call(ctx, 'bash', { command: 'echo hi', description: 'refused' })

    expect(result.isError).toBe(false)
    expect(text(result)).toBe('still ran\n[killed by signal: SIGTERM]')
    expect(result.value).toMatchObject({ kind: 'foreground', stopped: false })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no job controller serves this agent'))
  })

  it('contains a failing stop lookup with one warning and reads the command as not stopped', async () => {
    const { ctx, jobs, executor } = await setupObserved()
    jobs.lookupFailure = new Error('unknown job bash-1')
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    executor.handler = () => runResult('partial', { exitCode: null, signal: 'SIGTERM' })

    const result = await call(ctx, 'bash', { command: 'sleep 60', description: 'lookup fails' })

    expect(result.isError).toBe(false)
    expect(text(result)).toBe('partial\n[killed by signal: SIGTERM]')
    expect(result.value).toMatchObject({ stopped: false })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('tool-bash: reading the foreground job record failed: Error: unknown job bash-1')
  })

  it('passes no observer and nothing to look up without a job registry', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(BashEnvPlugin)
    await ctx.plugin(ObservingExecutor)
    await ctx.plugin(ToolBash)

    const result = await call(ctx, 'bash', { command: 'echo hi', description: 'no registry' })

    expect(result.isError).toBe(false)
    expect((ctx.shell as ObservingExecutor).requests[0]?.onProcess).toBeUndefined()
    expect(result.value).toMatchObject({ kind: 'foreground', stopped: false })
    expect(result.meta).toBeNull()
  })

  it('carries every spill path of a stream beside its first path in the canonical result', async () => {
    const { ctx, executor } = await setupObserved()
    executor.handler = () => runResult('tail', {
      stdout: { text: 'tail', truncated: true, spillPath: '/spill/out.1.log', spillPaths: ['/spill/out.1.log', '/spill/out.2.log'] },
      stderr: { text: '', truncated: false },
    })
    const result = await call(ctx, 'bash', { command: 'noisy', description: 'truncated' })

    expect(result.value).toMatchObject({
      kind: 'foreground',
      stdout: { text: 'tail', truncated: true, spillPath: '/spill/out.1.log', spillPaths: ['/spill/out.1.log', '/spill/out.2.log'] },
      stderr: { text: '', truncated: false },
    })
    expect((result.value as { stderr: object }).stderr).not.toHaveProperty('spillPaths')
    expect(text(result)).toBe('tail\n[output truncated; full output: /spill/out.1.log, /spill/out.2.log]')
  })
})

describe('sandbox escalation through the generic task producer', () => {
  const escalate = {
    command: 'true',
    description: 'test escalation',
    sandbox_permissions: 'workspace-write',
    justification: 'the command needs workspace writes',
  }

  it('fails load when a confining executor has no shared sandbox-policy resolver', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(RecordingSandboxExecutor)
    await ctx.plugin(BashEnvPlugin)
    await expect(ctx.plugin(ToolBash)).rejects.toThrow('tool-bash: the mounted bash executor confines but ctx.sandboxPolicy is missing')
  })

  it('advertises the sandbox fields and validates their pairing', async () => {
    const { ctx } = await setupSandboxed()
    const schema = ctx.tools.schemas().find(item => item.name === 'bash')!
    const properties = schema.parameters.properties as Record<string, { enum?: string[]; description?: string }>
    expect(properties['sandbox_permissions']?.enum).toEqual(['workspace-write', 'danger-full-access'])
    expect(properties['sandbox_permissions']?.description).toContain('Omit for ordinary calls')
    expect(properties['justification']?.description).toContain('never send an empty string')
    expect(schema.description).toContain('approval prompt')
    expect(schema.description).toContain('For ordinary calls, omit both escalation fields')
    expect(schema.description).toContain('omit `workdir` for the session workspace, `run_in_background` for foreground calls')
    expect((await ctx.systemPrompt.assemble()).sections.find(s => s.name === 'tool:bash')?.text)
      .toContain('On ordinary calls, omit both sandbox_permissions and justification')

    for (const args of [
      { command: 'true', description: 'd', sandbox_permissions: 'workspace-write' },
      { command: 'true', description: 'd', sandbox_permissions: 'danger-full-access', justification: ' ' },
    ]) {
      expect((await call(ctx, 'bash', args)).isError).toBe(true)
    }
    // An orphan justification drives nothing and is ignored.
    expect((await call(ctx, 'bash', { command: 'true', description: 'd', justification: 'why' })).isError).toBe(false)
  })

  it('rejects a forced background call before asking for an escalation', async () => {
    const { ctx, bash } = await setupSandboxed(true, { enableRunInBackground: false })
    const prompted = vi.fn()
    ctx.on('approval/request', () => { prompted(); return Promise.resolve<ApprovalOutcome>('allowed-once') })
    const result = await call(ctx, 'bash', { ...escalate, run_in_background: true }, sandboxAgent())
    expect(text(result)).toContain('invalid arguments: run_in_background is disabled for this deployment (enableRunInBackground: false)')
    expect(result).toMatchObject({ error: { info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } } })
    expect(prompted).not.toHaveBeenCalled()
    expect(bash.modes).toEqual([])
  })

  it('rejects injected escalation without a sandbox and an unknown mode without prompting; a weaker request runs at the effective mode', async () => {
    const plain = await setup()
    const { command, description, sandbox_permissions, justification } = escalate
    for (const args of [escalate, { command, description, sandbox_permissions }, { command, description, justification }]) {
      const unavailable = await call(plain, 'bash', args)
      expect(text(unavailable)).toContain('invalid arguments: sandbox_permissions and justification are not available in this composition')
      expect(unavailable).toMatchObject({ error: { info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } } })
    }

    const { ctx, bash } = await setupSandboxed(true)
    const prompted = vi.fn()
    ctx.on('approval/request', () => { prompted(); return Promise.resolve<ApprovalOutcome>('allowed-once') })
    const weaker = await call(ctx, 'bash', { ...escalate, sandbox_permissions: 'workspace-write' }, sandboxAgent('danger-full-access'))
    expect(weaker.isError, text(weaker)).toBe(false)
    expect(bash.modes).toEqual(['danger-full-access'])
    expect(prompted).not.toHaveBeenCalled()

    const malformed = sandboxAgent()
    ;(malformed.session.events as unknown as Array<{ type: string; data: { mode: string } }>).push({
      type: 'sandbox/mode',
      data: { mode: 'unknown-mode' },
    })
    expect(text(await call(ctx, 'bash', escalate, malformed))).toContain('unsupported sandbox escalation from "unknown-mode"')
  })

  it.each([undefined, '', ' \t\n'])('runs without escalation for justification %j', async (justification) => {
    const { ctx, bash } = await setupSandboxed(true)
    const prompted = vi.fn()
    ctx.on('approval/request', () => { prompted(); return Promise.resolve<ApprovalOutcome>('allowed-once') })
    const result = await call(ctx, 'bash', {
      command: 'true', description: 'ordinary', ...justification === undefined ? {} : { justification },
    }, sandboxAgent('workspace-write'))
    expect(result.isError, text(result)).toBe(false)
    expect(bash.modes).toEqual(['workspace-write'])
    expect(prompted).not.toHaveBeenCalled()
  })

  it.each(['', ' \t\n'])('rejects an explicit mode with blank justification %j before execution', async (justification) => {
    const { ctx, bash } = await setupSandboxed(true)
    const prompted = vi.fn()
    ctx.on('approval/request', () => { prompted(); return Promise.resolve<ApprovalOutcome>('allowed-once') })
    const result = await call(ctx, 'bash', { ...escalate, justification }, sandboxAgent())
    expect(text(result)).toContain('invalid justification: expected a non-empty sentence')
    expect(result.isError).toBe(true)
    expect(bash.modes).toEqual([])
    expect(prompted).not.toHaveBeenCalled()
  })

  it('runs a redundant same-mode request with an empty reason under the standing policy', async () => {
    const { ctx, bash } = await setupSandboxed(true)
    const prompted = vi.fn()
    ctx.on('approval/request', () => { prompted(); return Promise.resolve<ApprovalOutcome>('allowed-once') })
    const agent = sandboxAgent('danger-full-access')
    const result = await call(ctx, 'bash', {
      command: 'date', description: 'read the system clock',
      sandbox_permissions: 'danger-full-access', justification: '',
    }, agent)
    expect(result.isError).toBe(false)
    expect(bash.modes).toEqual(['danger-full-access'])
    expect(prompted).not.toHaveBeenCalled()
    const withoutReason = await call(ctx, 'bash', {
      command: 'date', description: 'read the system clock', sandbox_permissions: 'danger-full-access',
    }, agent)
    expect(withoutReason.isError).toBe(false)
    expect(bash.modes).toEqual(['danger-full-access', 'danger-full-access'])
    expect(prompted).not.toHaveBeenCalled()
  })

  it('fails closed when approval cannot be routed', async () => {
    const withoutService = await setupSandboxed()
    expect(text(await call(withoutService.ctx, 'bash', escalate, sandboxAgent()))).toContain('no approval service')

    const withService = await setupSandboxed(true)
    expect(text(await call(withService.ctx, 'bash', escalate))).toContain('no agent to route')
    expect(text(await call(withService.ctx, 'bash', escalate, sandboxAgent()))).toContain('was blocked by the system')
  })

  it.each([
    ['rejected', 'user rejected'],
    ['cancelled', 'was cancelled'],
  ] as const)('maps an approval %s to its distinct failure', async (outcome, message) => {
    const { ctx, bash } = await setupSandboxed(true)
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>(outcome))
    const result = await call(ctx, 'bash', escalate, sandboxAgent())
    expect(text(result)).toContain(message)
    expect(bash.modes).toEqual([])
  })

  it('runs a granted foreground or background call under the approved mode', async () => {
    const { ctx, bash } = await setupSandboxed(true)
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))
    const agent = sandboxAgent(undefined, ctx)
    ctx.agents.register(agent)
    const foreground = await ctx.tools.execute({
      callId: CallId('sandbox-signal'),
      name: 'bash',
      arguments: escalate,
      agent,
      signal: new AbortController().signal,
    })
    expect(foreground.isError).toBe(false)
    const background = await call(ctx, 'bash', { ...escalate, run_in_background: true }, agent)
    expect(text(background)).toBe('started background job bash-1')
    expect(bash.modes).toEqual(['workspace-write', 'workspace-write'])
  })

  it('does not publish detached work when cancellation follows the escalation grant', async () => {
    const { ctx, bash } = await setupSandboxed(true)
    const controller = new AbortController()
    const agent = sandboxAgent(undefined, ctx, (type) => {
      if (type === 'approval/decided') controller.abort()
    })
    ctx.agents.register(agent)
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))
    const start = vi.spyOn(bash, 'start')

    const result = await ctx.tools.execute({
      callId: CallId('cancelled-escalation-background'),
      name: 'bash',
      arguments: { ...escalate, run_in_background: true },
      agent,
      signal: controller.signal,
    })

    expect(result.error).toEqual({
      message: 'tool call aborted',
      info: { name: 'AbortError', code: TOOL_ABORTED },
    })
    expect(text(result)).toBe('Error: tool call aborted')
    expect(start).not.toHaveBeenCalled()
  })

  it('uses the session override for ordinary calls and evaluates widening against it', async () => {
    const { ctx, bash } = await setupSandboxed(true)
    const agent = sandboxAgent('workspace-write')
    await call(ctx, 'bash', { command: 'true', description: 'ordinary' }, agent)
    ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))
    await call(ctx, 'bash', { ...escalate, sandbox_permissions: 'danger-full-access' }, agent)
    expect(bash.modes).toEqual(['workspace-write', 'danger-full-access'])
  })

  it('omits sandbox facts the executor did not acquire from the canonical result', async () => {
    const { ctx } = await setupSandboxed()
    const result = await call(ctx, 'bash', {
      command: 'without optional sandbox facts',
      description: 'exercise optional sandbox facts',
    })

    if (result.isError) throw new Error('expected foreground bash success')
    expect(result.value).toMatchObject({
      kind: 'foreground',
      sandbox: { mode: 'read-only', denied: false },
    })
    expect((result.value as { sandbox: object }).sandbox).not.toHaveProperty('enforcement')
    expect((result.value as { sandbox: object }).sandbox).not.toHaveProperty('runnerFailed')
  })

  it('resolves a nested call under its enclosing execution\'s approved mode without asking again', async () => {
    const { ctx, bash } = await setupSandboxed(true)
    const prompted = vi.fn()
    ctx.on('approval/request', () => { prompted(); return Promise.resolve<ApprovalOutcome>('allowed-once') })
    const agent = sandboxAgent('read-only', ctx)
    const parent = Symbol('run_code') as ToolExecutionToken
    const release = ctx.sandboxPolicy.registerExecutionMode(parent, 'danger-full-access')
    // The session stands at read-only; the enclosing grant outranks it, and a nested request for that same mode is redundant.
    const nested = await ctx.tools.execute({
      signal: testToolSignal, callId: CallId('nested'), name: 'bash',
      arguments: { ...escalate, sandbox_permissions: 'danger-full-access' }, agent, parent,
    })
    expect(nested.isError, text(nested)).toBe(false)
    expect(bash.modes).toEqual(['danger-full-access'])
    expect(prompted).not.toHaveBeenCalled()
    release()
    const released = await ctx.tools.execute({
      signal: testToolSignal, callId: CallId('released'), name: 'bash',
      arguments: { command: 'true', description: 'after release' }, agent, parent,
    })
    expect(released.isError, text(released)).toBe(false)
    expect(bash.modes).toEqual(['danger-full-access', 'read-only'])
  })

  it('keeps the exhaustiveness backstop for a rogue approval implementation', async () => {
    const { ctx } = await setupSandboxed(true)
    ctx.approval.request = () => Promise.resolve('rogue' as ApprovalOutcome)
    const result = await call(ctx, 'bash', escalate, sandboxAgent())
    expect(text(result)).toContain('unreachable variant in EscalationOutcome')
  })
})

describe('renderProcessRead', () => {
  const base: ShellProcessRead = { delta: 'out\n', lossy: false }

  it('returns the delta verbatim for a lossless read', () => {
    expect(renderProcessRead(base)).toBe('out\n')
    expect(renderProcessRead({ delta: '', lossy: false })).toBe('')
  })

  it('appends the loss notice with the available spill paths', () => {
    expect(renderProcessRead({ ...base, lossy: true, stdoutSpillPath: '/spill/out.log' }))
      .toBe('out\n[some output was dropped from memory; full output: /spill/out.log]')
    expect(renderProcessRead({ ...base, lossy: true, stdoutSpillPath: '/spill/out.log', stderrSpillPath: '/spill/err.log' }))
      .toBe('out\n[some output was dropped from memory; full output: /spill/out.log, /spill/err.log]')
  })

  it('reports (unavailable) when a lossy read has no safe spill path', () => {
    expect(renderProcessRead({ ...base, lossy: true }))
      .toBe('out\n[some output was dropped from memory; full output: (unavailable)]')
  })

  it('an empty lossy delta is the notice alone', () => {
    expect(renderProcessRead({ delta: '', lossy: true, stderrSpillPath: '/spill/err.log' }))
      .toBe('[some output was dropped from memory; full output: /spill/err.log]')
  })

  it('lists every spill file of both streams in byte order', () => {
    expect(renderProcessRead({
      ...base,
      lossy: true,
      stdoutSpillPaths: ['/spill/out.1.log', '/spill/out.2.log'],
      stderrSpillPaths: ['/spill/err.1.log'],
    })).toBe('out\n[some output was dropped from memory; full output: /spill/out.1.log, /spill/out.2.log, /spill/err.1.log]')
  })

  it('falls back to the first-path fields when a stream lists no files', () => {
    expect(renderProcessRead({
      ...base,
      lossy: true,
      stdoutSpillPaths: [],
      stdoutSpillPath: '/spill/out.log',
      stderrSpillPaths: ['/spill/err.1.log', '/spill/err.2.log'],
    })).toBe('out\n[some output was dropped from memory; full output: /spill/out.log, /spill/err.1.log, /spill/err.2.log]')
  })

  it('inserts the separating newline only when the delta lacks one', () => {
    expect(renderProcessRead({ delta: 'tail', lossy: true }))
      .toBe('tail\n[some output was dropped from memory; full output: (unavailable)]')
    expect(renderProcessRead({ delta: 'tail\n', lossy: true }))
      .toBe('tail\n[some output was dropped from memory; full output: (unavailable)]')
  })

  it('appends settled sandbox denial and runner-failure facts', () => {
    expect(renderProcessRead(base, { mode: 'read-only', denied: true }, ['workspace-write']))
      .toContain('[sandbox: escalation available')
    expect(renderProcessRead({ delta: 'tail', lossy: false }, { mode: 'read-only', denied: true }))
      .toBe('tail\n[sandbox: file access denied under read-only mode]')
    const runner = renderProcessRead(
      { delta: '', lossy: false },
      { mode: 'workspace-write', denied: true, runnerFailed: true },
      ['danger-full-access'],
    )
    expect(runner).toContain('sandbox runner itself failed under workspace-write mode')
    expect(runner).not.toContain('file access denied')
  })

  it('reports which settled sandbox facts carry a notice', () => {
    expect(hasSandboxNotice(undefined)).toBe(false)
    expect(hasSandboxNotice({ mode: 'read-only', denied: false })).toBe(false)
    expect(hasSandboxNotice({ mode: 'read-only', denied: true })).toBe(true)
    expect(hasSandboxNotice({ mode: 'read-only', denied: false, runnerFailed: true })).toBe(true)
  })
})

describe('processOutcome', () => {
  function settled(over: Partial<ShellProcess>): ShellProcess {
    return {
      status: 'completed',
      exitCode: 0,
      signal: null,
      done: Promise.resolve(),
      readOutput: () => ({ delta: '', lossy: false }),
      kill: () => false,
      ...over,
    }
  }

  it('maps a signal-killed process to killed with the signal detail', () => {
    expect(processOutcome(settled({ status: 'killed', signal: 'SIGTERM' })))
      .toEqual({ status: 'killed', detail: 'signal: SIGTERM' })
  })

  it('maps a killed process without a recorded signal (kill raced exit / spawn failure)', () => {
    expect(processOutcome(settled({ status: 'killed', exitCode: null })))
      .toEqual({ status: 'killed', detail: 'killed before exit' })
  })

  it('maps a completed process to its exit code', () => {
    expect(processOutcome(settled({ exitCode: 3 })))
      .toEqual({ status: 'completed', detail: 'exit code: 3' })
  })

  it('defensively reads a null exit code as 0 (handle shapes from other executors)', () => {
    expect(processOutcome(settled({ exitCode: null })))
      .toEqual({ status: 'completed', detail: 'exit code: 0' })
  })
})

describe('session-cwd routing (per-session workdir)', () => {
  // An agent whose session header carries a cwd (what session/new records).
  const agentInCwd = (cwd: string) =>
    ({ inject: () => undefined, session: { header: { version: 0, id: 'c', createdAt: 0, cwd } } }) as unknown as Agent

  it('defaults bash to the agent\'s session cwd (not the server launch dir)', async () => {
    const ctx = await setup()
    const result = await call(ctx, 'bash', { command: 'pwd', description: 'pwd' }, agentInCwd('/tmp'))
    expect(text(result).trim()).toMatch(/\/tmp$/)
  })

  it('an explicit absolute workdir overrides the session cwd', async () => {
    const ctx = await setup()
    const result = await call(ctx, 'bash', { command: 'pwd', description: 'pwd', workdir: '/tmp' }, agentInCwd('/'))
    expect(text(result).trim()).toMatch(/\/tmp$/)
  })

  it('a relative workdir is resolved against the session cwd', async () => {
    const ctx = await setup()
    // session cwd /usr + relative 'bin' → /usr/bin
    const result = await call(ctx, 'bash', { command: 'pwd', description: 'pwd', workdir: 'bin' }, agentInCwd('/usr'))
    expect(text(result).trim()).toMatch(/\/usr\/bin$/)
  })

  it('two sessions with different cwds each run bash in their own dir', async () => {
    const ctx = await setup()
    const inUsr = await call(ctx, 'bash', { command: 'pwd', description: 'pwd' }, agentInCwd('/usr'))
    const inTmp = await call(ctx, 'bash', { command: 'pwd', description: 'pwd' }, agentInCwd('/tmp'))
    expect(text(inUsr).trim()).toMatch(/\/usr$/)
    expect(text(inTmp).trim()).toMatch(/\/tmp$/)
  })

  it('falls back to the executor default when the agent has no session cwd', async () => {
    const ctx = await setup()
    // No exec.agent at all → executor uses its config/process.cwd() default.
    const result = await ctx.tools.execute({ signal: testToolSignal, callId: CallId('cwd-noagent'), name: 'bash', arguments: { command: 'pwd', description: 'pwd' } })
    expect(result.isError).toBe(false)
    expect(text(result).trim().length).toBeGreaterThan(0)
  })
})

describe('renderResult breach and unit formats', () => {
  const empty = { exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 1000, stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false } }

  it('renders a breach without peak or limit and small byte units', () => {
    const text = renderResult(empty, [], { killed: 'memory-limit' })
    expect(text).toContain('[killed by memory-limit]')
  })

  it('renders a breach with peak but no limit', () => {
    const text = renderResult(empty, [], { killed: 'session-quota', peakBytes: 512 })
    expect(text).toContain('[killed by session-quota (peak 512B)]')
  })
})

describe('renderResult', () => {
  const base = {
    exitCode: 0 as number | null,
    signal: null as NodeJS.Signals | null,
    timedOut: false,
    aborted: false,
    timeoutMs: 1000,
    stdout: { text: '', truncated: false },
    stderr: { text: '', truncated: false },
  }

  it('renders stderr-only output without a stdout prefix', () => {
    expect(renderResult({ ...base, stderr: { text: 'err\n', truncated: false } }))
      .toBe('[stderr]\nerr\n')
  })

  it('adds a separator when stdout does not end with a newline', () => {
    expect(renderResult({
      ...base,
      stdout: { text: 'out', truncated: false },
      stderr: { text: 'err', truncated: false },
    })).toBe('out\n[stderr]\nerr')
  })

  it('appends exit-code markers after a newline for unterminated output', () => {
    expect(renderResult({ ...base, exitCode: 7, stdout: { text: 'x', truncated: false } }))
      .toBe('x\n[exit code: 7]')
  })

  it('renders signal kills without the timeout marker when not timed out', () => {
    expect(renderResult({ ...base, exitCode: null, signal: 'SIGKILL' }))
      .toBe('(no output)\n[killed by signal: SIGKILL]')
  })

  it('reports a timeout that exited 0 (trapped signal) without a kill marker', () => {
    expect(renderResult({ ...base, exitCode: 0, signal: null, timedOut: true }))
      .toBe('(no output)\n[timed out after 1000ms]')
  })

  it('orders the timeout marker before a kill marker', () => {
    expect(renderResult({ ...base, exitCode: null, signal: 'SIGTERM', timedOut: true }))
      .toBe('(no output)\n[timed out after 1000ms]\n[killed by signal: SIGTERM]')
  })

  it('notes truncation with a fallback when the spill path is missing', () => {
    expect(renderResult({ ...base, stdout: { text: 'tail', truncated: true } }))
      .toBe('tail\n[output truncated; full output: (unavailable)]')
  })

  it('lists every spill file of a truncated stream, falling back to its first path', () => {
    expect(renderResult({
      ...base,
      stdout: { text: 'out', truncated: true, spillPath: '/spill/out.1.log', spillPaths: ['/spill/out.1.log', '/spill/out.2.log'] },
      stderr: { text: 'err', truncated: true, spillPaths: [], spillPath: '/spill/err.log' },
    })).toBe('out\n[output truncated; full output: /spill/out.1.log, /spill/out.2.log]\n[stderr]\nerr\n[output truncated; full output: /spill/err.log]')
  })

  it('marks a human stop in place of the signal or exit marker, as the last marker', () => {
    expect(renderResult({ ...base, exitCode: null, signal: 'SIGTERM', stopped: true }))
      .toBe('(no output)\n[stopped by the user]')
    expect(renderResult({ ...base, exitCode: null, signal: 'SIGTERM', timedOut: true, stopped: true }))
      .toBe('(no output)\n[timed out after 1000ms]\n[stopped by the user]')
    expect(renderResult({ ...base, exitCode: 1, stopped: true, sandbox: { mode: 'read-only', denied: true } }))
      .toBe('(no output)\n[sandbox: file access denied under read-only mode]\n[stopped by the user]')
  })

  it('reports sandbox denials before exit status and hints only when escalation is advertised', () => {
    const result: ShellRunResult = {
      exitCode: 1,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs: 1000,
      stdout: { text: '', truncated: false },
      stderr: { text: 'denied', truncated: false },
      sandbox: { mode: 'read-only', denied: true },
    }
    expect(renderResult(result)).toMatch(/denied under read-only mode\]\n\[exit code: 1\]$/)
    expect(renderResult(result, ['workspace-write'])).toContain('[sandbox: escalation available')
    expect(renderResult({ ...result, sandbox: { mode: 'read-only', denied: false } }, ['workspace-write']))
      .not.toContain('[sandbox:')
  })
})

describe('tool-owned UI presentation (presentCall / presentResult)', () => {
  it('bash presentCall: a foreground run is a terminal card (command title, description, workdir → cwd absolute or relative)', async () => {
    const ctx = await setup()
    // No explicit workdir → a terminal card with no cwd (the UI bridge fills the
    // session cwd it owns; the pure presenter can't see it).
    expect(ctx.tools.get('bash')?.presentCall?.({ command: 'ls -la src', description: 'List files in src' }))
      .toEqual({ card: 'terminal', title: 'ls -la src', description: 'List files in src' })
    // An ABSOLUTE workdir is surfaced verbatim as the terminal cwd header.
    expect(ctx.tools.get('bash')?.presentCall?.({ command: 'pwd', description: 'Print dir', workdir: '/tmp/x' }))
      .toEqual({ card: 'terminal', title: 'pwd', description: 'Print dir', cwd: '/tmp/x' })
    // A RELATIVE workdir is passed through AS-IS (the bridge resolves it against
    // the session cwd, matching where execution runs) — not dropped.
    expect(ctx.tools.get('bash')?.presentCall?.({ command: 'pwd', description: 'Print dir', workdir: 'sub' }))
      .toEqual({ card: 'terminal', title: 'pwd', description: 'Print dir', cwd: 'sub' })
  })

  it('bash presentResult: a terminal result carries RAW output (newlines intact) + parsed exit code', async () => {
    const ctx = await setup()
    const present = ctx.tools.get('bash')!.presentResult!(
      { command: 'printf "hi\\n\\n"', description: 'echo' },
      // A clean run renders no exit marker at all, so the body is the raw bytes.
      { content: [{ type: 'text', text: 'hi\n\n' }], isError: false },
    )
    // A terminal result keeps the RAW bytes (newlines intact) a terminal renderer
    // needs; the bridge derives the fenced fallback.
    expect(present).toEqual({ card: 'terminal', output: 'hi\n\n', exitCode: 0 })
  })

  it('bash presentResult: a non-zero exit and a signal kill parse into exitCode / signal', async () => {
    const ctx = await setup()
    const args = { command: 'x', description: 'x' }
    const nonzero = ctx.tools.get('bash')!.presentResult!(args, { content: [{ type: 'text', text: 'oops\n[exit code: 3]' }], isError: false })
    expect(nonzero).toEqual({ card: 'terminal', output: 'oops', exitCode: 3 })
    const killed = ctx.tools.get('bash')!.presentResult!(args, { content: [{ type: 'text', text: 'gone\n[killed by signal: SIGKILL]' }], isError: false })
    expect(killed).toEqual({ card: 'terminal', output: 'gone', signal: 'SIGKILL' })
  })

  it('bash presentResult: markers a pill CANNOT show (timeout, sandbox denial) stay in the terminal output', async () => {
    const ctx = await setup()
    const args = { command: 'x', description: 'x' }
    const timedOut = ctx.tools.get('bash')!.presentResult!(
      args,
      { content: [{ type: 'text', text: 'slow\n[timed out after 100ms]\n[exit code: 143]' }], isError: false },
    )
    expect(timedOut).toEqual({ card: 'terminal', output: 'slow\n[timed out after 100ms]', exitCode: 143 })
  })

  it('bash presentResult exit parse is the inverse of renderResult markers (round-trip)', async () => {
    const ctx = await setup()
    const present = ctx.tools.get('bash')!
    // For each renderResult outcome, the rendered text fed back through
    // presentResult recovers the matching structured exit — the parse and the
    // marker emission co-evolve in one file, so this pins the pair.
    const base = {
      aborted: false,
      timeoutMs: 1000,
      stdout: { text: 'out', truncated: false },
      stderr: { text: '', truncated: false },
    }
    const cases = [
      { result: { ...base, exitCode: 0, signal: null, timedOut: false }, expect: { exitCode: 0 } },
      { result: { ...base, exitCode: 7, signal: null, timedOut: false }, expect: { exitCode: 7 } },
      { result: { ...base, exitCode: null, signal: 'SIGTERM' as const, timedOut: false }, expect: { signal: 'SIGTERM' } },
      // A trapped-timeout run that exits 0 has no signal/exit marker → reads as exit 0 (it did exit 0).
      { result: { ...base, exitCode: 0, signal: null, timedOut: true }, expect: { exitCode: 0 } },
    ]
    for (const c of cases) {
      const rendered = renderResult(c.result)
      const out = present.presentResult!({ command: 'x', description: 'x' }, { content: [{ type: 'text', text: rendered }], isError: false })
      // Drop card + output; the remaining fields are the parsed exit.
      const { card: _c, output, ...exit } = out as { card: string; output?: string; exitCode?: number; signal?: string }
      expect(exit).toEqual(c.expect)
      // Whatever the parse consumed is gone from the body, so a card with an exit
      // pill never shows the same status twice.
      expect(output).not.toMatch(/\[exit code: \d+\]|\[killed by signal: /)
    }
  })

  it('bash presentResult: a clean exit-0 whose output ENDS in marker-like text is NOT read as a failure', async () => {
    const ctx = await setup()
    const args = { command: 'printf "[exit code: 5]"', description: 'print' }
    // A successful command may print marker-like text. A clean result appends no marker or
    // newline; parsing requires the leading newline emitted for real markers, so this stays exit 0.
    const out = ctx.tools.get('bash')!.presentResult!(args, { content: [{ type: 'text', text: '[exit code: 5]' }], isError: false })
    expect(out).toEqual({ card: 'terminal', output: '[exit code: 5]', exitCode: 0 })
    // Unparsed marker-like text is real output, so it is NOT stripped from the body.
    // Same for a fake signal marker with no leading newline.
    const sig = ctx.tools.get('bash')!.presentResult!(args, { content: [{ type: 'text', text: '[killed by signal: SIGKILL]' }], isError: false })
    expect(sig).toEqual({ card: 'terminal', output: '[killed by signal: SIGKILL]', exitCode: 0 })
  })

  it('bash presentCall/presentResult: a run_in_background call is a generic card and its ack carries no exit pill', async () => {
    const ctx = await setup()
    // The background start returns a task-id ack, not a streamed run — a generic
    // execute card with the command as rawInput and the description as content.
    const call = ctx.tools.get('bash')!.presentCall!({ command: 'sleep 100', description: 'wait', run_in_background: true })
    expect(call).toEqual({ card: 'generic', title: 'sleep 100', kind: 'execute', rawInput: 'sleep 100', content: [{ type: 'text', text: 'wait' }] })
    // The ack result is a generic fenced-text card — no terminal output / exit pill.
    const result = ctx.tools.get('bash')!.presentResult!(
      { command: 'sleep 100', description: 'wait', run_in_background: true },
      { content: [{ type: 'text', text: 'started background job bash-1' }], isError: false },
    )
    expect(result).toEqual({ card: 'generic', content: [{ type: 'text', text: '```console\nstarted background job bash-1\n```' }] })
  })

  it('bash presentResult: an isError result is a generic card (no real process exit to report)', async () => {
    const ctx = await setup()
    // A spawn failure / abort has no process exit — the body is an error message,
    // not renderResult output, so a generic fenced card, no terminal output/exit.
    const out = ctx.tools.get('bash')!.presentResult!(
      { command: 'x', description: 'x' },
      { content: [{ type: 'text', text: 'tool call aborted' }], isError: true },
    )
    expect(out).toEqual({ card: 'generic', content: [{ type: 'text', text: '```console\ntool call aborted\n```' }] })
  })

  it('bash presentResult: leaves a non-text (unexpected) result untouched → undefined (UI keeps raw content)', async () => {
    const ctx = await setup()
    const present = ctx.tools.get('bash')!.presentResult!(
      { command: 'x', description: 'x' },
      { content: [{ type: 'reasoning', text: 'unexpected' }], isError: false },
    )
    expect(present).toBeUndefined()
  })

  it('bash presentResult: a result that is not exactly one block → undefined (no single text to fence)', async () => {
    const ctx = await setup()
    const args = { command: 'x', description: 'x' }
    // Empty content (no block) and multi-block content both fall through.
    expect(ctx.tools.get('bash')!.presentResult!(args, { content: [], isError: false })).toBeUndefined()
    expect(ctx.tools.get('bash')!.presentResult!(args, {
      content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }],
      isError: false,
    })).toBeUndefined()
  })

  it('presentCall validates softly: malformed args (missing required description) return undefined, never throw', async () => {
    const ctx = await setup()
    // `defineTool` soft-validates replayed logged args before presentation. Invalid shapes return
    // undefined for generic UI rendering rather than throwing; `presentCall` accepts `unknown`.
    expect(ctx.tools.get('bash')?.presentCall?.({ command: 'ls' })).toBeUndefined()
  })
})

describe('the model-facing bash tool builds its request from named args only (no {...args} forward)', () => {
  const recordingDshHome = join(spillDir, 'dsh-home')

  /**
   * Records every {@link ShellExecRequest} the consumer hands to `resolve()`, so a
   * test can assert what the model-facing tool DID and DID NOT forward. The `bash`
   * tool does not expose trusted-plugin fields (`stdoutMaxBytes`, `stdin`, or
   * `env`) as parameters, so it must build its request from named args only and
   * never spread unknown tool-call keys into it. This guard's job is to catch a
   * future refactor that blindly forwards `...args` — which would silently thread
   * model input into the post-scrub `env` merge or per-run capture budget — NOT
   * to defend a trust boundary
   * (the credential scrub in dsh-bash-local is the security control; see the
   * bash-stdin-env Agent Note). Foreground `run()` returns a canned result; `start()`
   * hands back an already-settled fake handle so the task registration completes.
   */
  class RecordingBashExecutor extends ShellExecutor {
    readonly requests: ShellExecRequest[] = []
    resolve(request: ShellExecRequest): ShellExecSpec {
      this.requests.push(request)
      return {
        command: request.command,
        workdir: request.workdir ?? process.cwd(),
        timeoutMs: request.timeoutMs ?? 0,
        stdoutMaxBytes: request.stdoutMaxBytes ?? 64_000,
        ...request.signal ? { signal: request.signal } : {},
        ...request.stdin !== undefined ? { stdin: request.stdin } : {},
        ...request.env !== undefined ? { env: request.env } : {},
        ...request.dshEnv !== undefined ? { dshEnv: request.dshEnv } : {},
        sandboxPolicy: request.sandboxPolicy,
      }
    }
    run(): Promise<ShellRunResult> {
      return Promise.resolve({
        exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 0,
        stdout: { text: 'ok', truncated: false }, stderr: { text: '', truncated: false },
      })
    }
    start(): ShellProcess {
      return {
        status: 'completed',
        exitCode: 0,
        signal: null,
        done: Promise.resolve(),
        readOutput: () => ({ delta: '', lossy: false }),
        kill: () => false,
      }
    }
  }

  async function setupRecording(withJsonl = false) {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    if (withJsonl) {
      await ctx.plugin(SessionStore)
      await ctx.plugin(JsonlSessionPersistence, { root: join(spillDir, 'jsonl') })
    }
    await ctx.plugin(LocalJobRegistry)
    await ctx.plugin(ToolTasks)
    await ctx.plugin(BashEnvPlugin, { dshHome: recordingDshHome })
    await ctx.plugin(RecordingBashExecutor)
    await ctx.plugin(ToolBash)
    return { ctx, bash: ctx.shell as RecordingBashExecutor }
  }

  it('describes the managed harness environment namespace to the model', async () => {
    const { ctx } = await setupRecording()
    const description = ctx.tools.get('bash')?.description ?? ''
    expect(description).toContain('$DSH_*')
    expect(description).not.toContain('DSH_SESSION_JSONL')
  })

  it('injects the session id and JSONL target path into a foreground request', async () => {
    const { ctx, bash } = await setupRecording(true)
    const agent = registerFakeAgent(ctx, 'request-fg', () => undefined)
    const path = ctx.sessionPersistence.locate(agent.session.header)?.path

    await ctx.tools.execute({
      signal: testToolSignal,
      callId: CallId('session-env-fg'),
      name: 'bash',
      arguments: { command: 'true', description: 'run command' },
      agent,
    })

    expect(bash.requests[0]?.dshEnv).toEqual({
      DSH_HOME: recordingDshHome,
      DSH_SESSION_ID: 'request-fg',
      DSH_SESSION_JSONL: path,
      DSH_SHELL: '1',
    })
  })

  it('injects the same trusted variables into a background request without forwarding model env', async () => {
    const { ctx, bash } = await setupRecording(true)
    const agent = registerFakeAgent(ctx, 'request-bg', () => undefined)
    const path = ctx.sessionPersistence.locate(agent.session.header)?.path

    await ctx.tools.execute({
      signal: testToolSignal,
      callId: CallId('session-env-bg'),
      name: 'bash',
      arguments: {
        command: 'sleep 1',
        description: 'run command',
        run_in_background: true,
        env: { DSH_SESSION_ID: 'spoofed', DSH_SESSION_JSONL: '/tmp/spoofed' },
      },
      agent,
    })

    expect(bash.requests[0]?.env).toBeUndefined()
    expect(bash.requests[0]?.dshEnv).toEqual({
      DSH_HOME: recordingDshHome,
      DSH_SESSION_ID: 'request-bg',
      DSH_SESSION_JSONL: path,
      DSH_SHELL: '1',
    })
  })

  it('injects built-ins and the stable session id when no JSONL locator is available', async () => {
    const { ctx, bash } = await setupRecording()
    const agent = registerFakeAgent(ctx, 'request-id-only', () => undefined)
    const ambient = process.env.DSH_SESSION_ID

    await ctx.tools.execute({
      signal: testToolSignal,
      callId: CallId('session-env-id-only'),
      name: 'bash',
      arguments: { command: 'true', description: 'run command' },
      agent,
    })

    expect(bash.requests[0]?.dshEnv).toEqual({
      DSH_HOME: recordingDshHome,
      DSH_SESSION_ID: 'request-id-only',
      DSH_SHELL: '1',
    })
    expect(process.env.DSH_SESSION_ID).toBe(ambient)
  })

  it('keeps parent and child agent session environments isolated', async () => {
    const { ctx, bash } = await setupRecording(true)
    const parent = registerFakeAgent(ctx, 'request-parent', () => undefined)
    const child = registerFakeAgent(ctx, 'request-child', () => undefined)

    for (const [callId, agent] of [['parent', parent], ['child', child]] as const) {
      await ctx.tools.execute({
        signal: testToolSignal,
        callId: CallId(`session-env-${callId}`),
        name: 'bash',
        arguments: { command: 'true', description: 'run command' },
        agent,
      })
    }

    expect(bash.requests.map(request => request.dshEnv)).toEqual([
      {
        DSH_HOME: recordingDshHome,
        DSH_SESSION_ID: 'request-parent',
        DSH_SESSION_JSONL: ctx.sessionPersistence.locate(parent.session.header)?.path,
        DSH_SHELL: '1',
      },
      {
        DSH_HOME: recordingDshHome,
        DSH_SESSION_ID: 'request-child',
        DSH_SESSION_JSONL: ctx.sessionPersistence.locate(child.session.header)?.path,
        DSH_SHELL: '1',
      },
    ])
    expect(bash.requests[0]?.dshEnv?.DSH_SESSION_JSONL).not.toBe(bash.requests[1]?.dshEnv?.DSH_SESSION_JSONL)
  })

  it('does not forward trusted-only fields even when the model includes them as extra arguments', async () => {
    const { ctx, bash } = await setupRecording()
    // Unknown `env` and `stdin` keys are ignored by the schema and named request construction.
    // This preserves the request shape; it is not a security boundary because shell syntax can
    // already set environment variables or feed stdin.
    await ctx.tools.execute({
      signal: testToolSignal,
      callId: CallId('no-forward-1'),
      name: 'bash',
      arguments: {
        command: 'echo hi',
        description: 'echo',
        env: { SNEAKY_API_KEY: 'leak' },
        stdin: 'malicious payload',
        stdoutMaxBytes: 999_999,
      },
    })
    expect(bash.requests).toHaveLength(1)
    const request = bash.requests[0]!
    expect(request.command).toBe('echo hi')
    expect('env' in request).toBe(false)
    expect('stdin' in request).toBe(false)
    expect('stdoutMaxBytes' in request).toBe(false)
  })

  it('a background bash call likewise carries no trusted-only fields', async () => {
    const { ctx, bash } = await setupRecording()
    const result = await ctx.tools.execute({
      signal: testToolSignal,
      callId: CallId('no-forward-2'),
      name: 'bash',
      arguments: {
        command: 'sleep 1',
        description: 'sleep',
        run_in_background: true,
        env: { TOKEN: 'leak' },
        stdin: 'x',
        stdoutMaxBytes: 999_999,
      },
    })
    // The call really went down the background path (the recorder sees the real
    // request the consumer built, so the absent env/stdin below is a real
    // negative, not a recorder that drops everything).
    // The model schema declares none of env, stdin, or stdoutMaxBytes, so the result notes them.
    expect(text(result)).toBe('started background job bash-1Ignored unknown arguments: "env", "stdin", "stdoutMaxBytes"')
    expect(bash.requests).toHaveLength(1)
    const request = bash.requests[0]!
    expect(request.command).toBe('sleep 1')
    expect('env' in request).toBe(false)
    expect('stdin' in request).toBe(false)
    expect('stdoutMaxBytes' in request).toBe(false)
  })
})

describe('governor collaboration (correlation, limits, breach meta)', () => {
  /** Mount a structural fake governor service under the 'governor' name. */
  function mountFakeGovernor(
    ctx: Context,
    limits: { maxMemoryBytes?: number } | undefined,
    breach: import('../src/render.ts').GovernorBreachInfo | undefined,
  ) {
    class FakeGovernor extends Service {
      constructor(c: Context) { super(c, 'governor') }
      limitsFor(): { maxMemoryBytes?: number } | undefined { return limits }
      breachFor(): import('../src/render.ts').GovernorBreachInfo | undefined { return breach }
    }
    return ctx.plugin(FakeGovernor)
  }

  /** Real-subprocess harness with an argv capture and the metering events wired. */
  async function setupGovernorHarness(
    limits: { maxMemoryBytes?: number } | undefined,
    breach: import('../src/render.ts').GovernorBreachInfo | undefined,
  ) {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LocalSubprocessRuntime)
    const captured: string[][] = []
    ;(ctx.subprocess as LocalSubprocessRuntime).internals = {
      spillDir,
      prlimitAvailable: true,
      spawn: (program, args, options) => {
        captured.push([program, ...(args as string[])])
        return realSpawn(program, args, options)
      },
    }
    await ctx.plugin(BashEnvPlugin)
    await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000, graceMs: 200 })
    const governorFiber = await mountFakeGovernor(ctx, limits, breach)
    await ctx.plugin(ToolBash)
    const spawned: { sessionId: string; commandId: string; kind: string }[] = []
    ctx.on('subprocess/spawned', ({ correlation }) => {
      spawned.push({ sessionId: correlation.sessionId, commandId: correlation.commandId, kind: correlation.kind })
    })
    return { ctx, captured, spawned, fibers: [governorFiber] }
  }

  it('stamps the correlation, applies governor limits, and merges breach meta', async () => {
    const { ctx, captured, spawned, fibers } = await setupGovernorHarness(
      { maxMemoryBytes: 4_000_000_000 },
      { killed: 'memory-limit', peakBytes: 4_100_000_000, limitBytes: 4_000_000_000 },
    )
    const agent = registerFakeAgent(ctx, 'gov-session-1')
    const result = await ctx.tools.execute({
      signal: testToolSignal,
      callId: CallId('gov-call-1'),
      name: 'bash',
      arguments: { command: 'echo hi', description: 'governor probe' },
      agent,
    })
    expect(spawned).toHaveLength(1)
    expect(spawned[0]).toEqual({ sessionId: 'gov-session-1', commandId: 'gov-call-1', kind: 'shell' })
    // The prlimit prefix is a Linux-only enforcement arm; elsewhere the metered
    // spawn still runs, just without the address-space bound.
    if (process.platform === 'linux') {
      expect(captured[0]?.slice(0, 3)).toEqual(['prlimit', '--as=4000000000', '--'])
    }
    expect(text(result)).toContain('[killed by memory-limit (peak 3.8GiB > limit 3.7GiB)]')
    for (const fiber of fibers) await fiber.dispose()
  })

  it('stays unmetered without an agent even when a governor is mounted', async () => {
    const { ctx, captured, spawned, fibers } = await setupGovernorHarness({ maxMemoryBytes: 1_000_000_000 }, undefined)
    const result = await ctx.tools.execute({
      signal: testToolSignal,
      callId: CallId('gov-call-2'),
      name: 'bash',
      arguments: { command: 'echo hi', description: 'no agent' },
    })
    expect(spawned).toHaveLength(0)
    // The executor resolves the platform login shell (zsh on macOS), so assert
    // the command text rather than the binary name.
    expect(captured[0]?.at(-1)).toBe('echo hi')
    expect(text(result)).not.toContain('killed by')
    for (const fiber of fibers) await fiber.dispose()
  })
})
