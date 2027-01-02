import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry, { emitAgentEvent } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { bindScopeParent, createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { JobId } from '@deepseek-ai/dsh-jobs'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import type {
  JobDoneListener, JobExtraction, JobHooks, JobOutcome, JobRead, JobSnapshot, JobStart,
} from '@deepseek-ai/dsh-jobs'
import * as ToolTasks from '@deepseek-ai/dsh-tool-jobs'
import { statusLine } from '@deepseek-ai/dsh-tool-jobs'

const testToolSignal = new AbortController().signal

const agentRegistryDisposers = new WeakMap<Agent, () => void>()
const agentScopeFibers = new WeakMap<Agent, { dispose: () => Promise<void> }>()

async function setup(config: ToolTasks.Config = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const agentsFiber = await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalJobRegistry)
  const toolsFiber = await ctx.plugin(ToolTasks, config)
  return { ctx, agentsFiber, toolsFiber }
}

/** One job snapshot with the fields a scripted read, listing, or settlement needs. */
function snapshot(overrides: Partial<JobSnapshot> = {}): JobSnapshot {
  return {
    id: JobId('bash-1'),
    kind: 'bash',
    label: 'sleep 60',
    status: 'running',
    startedAt: Date.now(),
    reported: false,
    ...overrides,
  }
}

/**
 * A stand-in registry for the contract members tool-jobs consumes: scripted
 * reads, listings, and extractions, plus completion listeners a test settles
 * by hand.
 */
class StandInJobs extends Service {
  reads: JobRead[] = []
  waits: number[] = []
  listed: JobSnapshot[] = []
  extraction: JobExtraction = { path: '/run/dsh-job-output-1.txt', bytes: 12, lines: 2 }
  extractionFailure: Error | undefined
  afterExtraction: JobSnapshot | undefined
  private readonly doneListeners: JobDoneListener[] = []

  constructor(ctx: Context) {
    super(ctx, 'jobs')
  }

  list(): JobSnapshot[] {
    return this.listed
  }

  get(id: JobId): JobSnapshot {
    const found = this.listed.find(job => job.id === id) ?? this.afterExtraction
    if (found === undefined || found.id !== id) throw new Error(`unknown job ${id}`)
    return found
  }

  read(id: JobId): JobRead {
    const read = this.reads.shift()
    if (read === undefined) throw new Error(`no scripted read for ${id}`)
    return read
  }

  wait(_id: JobId, timeoutMs: number): Promise<JobSnapshot> {
    this.waits.push(timeoutMs)
    return Promise.resolve(this.listed[0] ?? snapshot())
  }

  kill(): 'requested' {
    throw new Error('unused')
  }

  onJobDone(listener: JobDoneListener): () => void {
    this.doneListeners.push(listener)
    return () => {}
  }

  onJobsChanged(): () => void {
    return () => {}
  }

  attachController(): () => void {
    return () => {}
  }

  extractOutput(): Promise<JobExtraction> {
    return this.extractionFailure === undefined
      ? Promise.resolve(this.extraction)
      : Promise.reject(this.extractionFailure)
  }

  /** Deliver one settlement to the completion listeners, as the registry does. */
  settle(settled: JobSnapshot, owner?: Agent): void {
    for (const listener of this.doneListeners) listener(settled, owner)
  }
}

/** A harness over the stand-in registry, for behavior the real registry only scripts through its contract. */
async function setupStandIn(config: ToolTasks.Config = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(StandInJobs)
  await ctx.plugin(ToolTasks, config)
  return { ctx, jobs: ctx.jobs as unknown as StandInJobs }
}

/** The delivery surface a completion notice may reach on a fake owner. */
interface FakeDelivery {
  inject?: (...args: unknown[]) => void
  followup?: (...args: unknown[]) => void
  /** Defaults to `running`, the lane that never wakes, so notice-content tests pin one lane. */
  status?: 'idle' | 'running'
}

/**
 * A fake agent with the shared agent/session identity, registered in
 * `ctx.agents` with a dedicated lifecycle scope.
 */
function fakeAgent(ctx: Context, sessionId: string, delivery: FakeDelivery = {}): Agent {
  const scopeFiber = ctx.plugin(() => {})
  const id = SessionId(sessionId)
  const agent = {
    id,
    ctx: scopeFiber.ctx,
    inject: delivery.inject ?? (() => {}),
    followup: delivery.followup ?? (() => {}),
    status: delivery.status ?? 'running',
    session: { id, header: { version: 0, id, createdAt: 0 } },
  } as unknown as Agent
  agentRegistryDisposers.set(agent, ctx.agents.register(agent))
  agentScopeFibers.set(agent, scopeFiber)
  return agent
}

function detachAgent(agent: Agent): void {
  const dispose = agentRegistryDisposers.get(agent)
  if (dispose === undefined) throw new Error(`missing registry disposer for agent "${agent.id}"`)
  dispose()
}

/** Dispose the agent's own lifecycle scope, which is what drains its owned jobs. */
async function disposeAgentScope(agent: Agent): Promise<void> {
  const fiber = agentScopeFibers.get(agent)
  if (fiber === undefined) throw new Error(`missing scope fiber for agent "${agent.id}"`)
  await fiber.dispose()
}

/** A controllable producer start-spec (settle `done` on demand, record cancels). */
function producer(overrides: Partial<Omit<JobStart, 'run'> & JobHooks> = {}) {
  let settle!: (outcome: JobOutcome) => void
  const cancels: (string | undefined)[] = []
  const { kind = 'bash', label = 'sleep 60', owner, outputLimitBytes, ...hookOverrides } = overrides
  const hooks: JobHooks = {
    cancel(reason) { cancels.push(reason) },
    done: new Promise<JobOutcome>((res) => { settle = res }),
    ...hookOverrides,
  }
  const spec: JobStart = {
    kind,
    label,
    ...owner !== undefined ? { owner } : {},
    ...outputLimitBytes !== undefined ? { outputLimitBytes } : {},
    run: () => hooks,
  }
  return { spec, settle, cancels }
}

let callCounter = 0
function call(ctx: Context, name: string, args: unknown, agent?: Agent) {
  return ctx.tools.execute({ signal: testToolSignal, callId: CallId(`call-${++callCounter}`), name, arguments: args, ...agent ? { agent } : {} })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

const tick = () => new Promise<void>(r => setTimeout(r, 0))

/** The informative text of an empty read of a live stream job; the registry decides whether it reports an emitted size. */
const informativeEmptyRead = new RegExp([
  '^no new output since your last read',
  '( \\(\\d+s elapsed, [\\d.]+ [KMG]B so far\\))?',
  '; pass wait: true to block for more\\.\\n\\[status: running\\]$',
].join(''), 'u')

/** Start and settle `count` owned jobs one at a time, letting each notice land. */
async function settleTasks(ctx: Context, owner: Agent, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    const p = producer({ owner })
    ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
  }
}

describe('tool-jobs setup', () => {
  it('attaches the job controller on load and detaches it with the fiber', async () => {
    const { ctx, toolsFiber } = await setup()
    expect(() => ctx.jobs.start(producer().spec)).not.toThrow()
    await toolsFiber.dispose()
    expect(() => ctx.jobs.start(producer().spec)).toThrow('no job controller serves this agent')
  })

  it('rejects a config whose default wait exceeds the cap', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(LocalJobRegistry)
    await expect(ctx.plugin(ToolTasks, { waitTimeoutMs: 100, maxWaitTimeoutMs: 50 }))
      .rejects.toThrow('waitTimeoutMs (100) exceeds maxWaitTimeoutMs (50)')
  })

  it('defaults delivery to wakeup and rejects an unknown lane', () => {
    expect(ToolTasks.Config({}).completionDelivery).toBe('wakeup')
    expect(ToolTasks.Config({}).maxConsecutiveWakes).toBeUndefined()
    expect(() => ToolTasks.Config({ completionDelivery: 'loud' as never })).toThrow()
    expect(() => ToolTasks.Config({ maxConsecutiveWakes: 0 })).toThrow()
  })

  it('rejects a wake budget that cannot bound anything', async () => {
    // Reports the load outcome as text: a resolved fiber is not safely printable.
    const loadWith = async (maxConsecutiveWakes: number): Promise<string> => {
      const ctx = new Context()
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(LocalJobRegistry)
      try {
        await ctx.plugin(ToolTasks, { maxConsecutiveWakes })
        return 'loaded'
      } catch (error: unknown) {
        return String(error)
      }
    }

    // The field exists to bound runaway waking; a fractional budget counts
    // nothing and an infinite one removes the bound it was configured for.
    expect(await loadWith(2.5)).toContain('maxConsecutiveWakes')
    expect(await loadWith(1)).toBe('loaded')
  })

  it('renders status lines with and without producer detail', () => {
    const base = { id: 'bash-1', kind: 'bash', label: 'x', startedAt: 0, reported: false } as unknown as JobSnapshot
    expect(statusLine({ ...base, status: 'running' })).toBe('[status: running]')
    expect(statusLine({ ...base, status: 'completed', detail: 'exit code: 0' })).toBe('[status: completed, exit code: 0]')
  })

  it('applies the built-in wait bounds when apply() receives a bare config', async () => {
    // Bypasses the schemastery defaults on purpose: apply() must stand on its
    // own `??` fallbacks when embedded programmatically without the schema.
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(LocalJobRegistry)
    ToolTasks.apply(ctx, {})
    expect(ctx.tools.get('job_output')).toBeDefined()
    expect(() => ctx.jobs.start(producer().spec)).not.toThrow()
  })
})

describe('job references across registry lifetimes', () => {
  it('rejects stale and foreign reads and stops before touching the current job', async () => {
    const { ctx: previous } = await setup()
    const old = producer({ owner: fakeAgent(previous, 'alpha') })
    const saved = previous.jobs.start(old.spec)
    old.settle({ status: 'completed' })
    await previous.fiber.dispose()

    const { ctx } = await setup()
    const owner = fakeAgent(ctx, 'alpha')
    const other = fakeAgent(ctx, 'beta')
    const chunks = ['current marker', '']
    const current = producer({ owner, tapOutput: () => chunks.shift() ?? '' })
    const id = ctx.jobs.start(current.spec)
    try {
      for (const [caller, job_id, error] of [
        [owner, saved, 'unknown job'],
        [owner, 'bash-1', 'unknown job'],
        [other, id, 'belongs to another session'],
      ] as const) {
        for (const name of ['job_output', 'job_kill']) {
          const result = await call(ctx, name, { job_id }, caller)
          expect.soft(result.isError).toBe(true)
          expect.soft(text(result)).toContain(error)
          expect.soft(result).not.toHaveProperty('value')
        }
      }
      expect.soft(current.cancels).toEqual([])
      expect.soft(chunks).toEqual(['current marker', ''])
      expect.soft(ctx.jobs.get(id, owner)).toMatchObject({ status: 'running', reported: false })
      expect(text(await call(ctx, 'job_list', {}, other))).toBe('(no background jobs)')
      const listed = await call(ctx, 'job_list', {}, owner)
      if (listed.isError) throw new Error(text(listed))
      const [found] = listed.value as unknown as ToolTasks.PublicJobSnapshot[]
      expect(found).toMatchObject({ id, status: 'running' })
      const args = { job_id: found!.id }
      expect(text(await call(ctx, 'job_output', args, owner))).toBe('current marker\n[status: running]')
      expect(text(await call(ctx, 'job_output', args, owner))).toMatch(informativeEmptyRead)
      expect(text(await call(ctx, 'job_kill', args, owner))).toBe(`requested cancellation of job ${id}`)
      expect(current.cancels).toEqual([undefined])
    } finally {
      current.settle({ status: 'killed' })
      await ctx.fiber.dispose()
    }
  })
})

describe('job_output', () => {
  it('reads a consuming delta with a trailing status line', async () => {
    const { ctx } = await setup()
    const chunks = ['line one\n', '']
    ctx.jobs.start(producer({ readOutput: () => chunks.shift() ?? '' }).spec)

    // A body already ending in a newline gets no doubled separator.
    const first = await call(ctx, 'job_output', { job_id: 'bash-1' })
    if (first.isError) throw new Error('expected job_output success')
    const firstValue = first.value as { text: string; job: Record<string, unknown> }
    expect(firstValue).toMatchObject({
      text: 'line one\n',
      job: { id: 'bash-1', kind: 'bash', label: 'sleep 60', status: 'running' },
    })
    expect(firstValue.job).not.toHaveProperty('ownerSession')
    expect(firstValue.job).not.toHaveProperty('reported')
    expect(text(first)).toBe('line one\n[status: running]')
    // An empty read says the job is still working and names the blocking call.
    expect(text(await call(ctx, 'job_output', { job_id: 'bash-1' }))).toMatch(informativeEmptyRead)
  })

  it('returns the final output of a settled final-output job', async () => {
    const { ctx } = await setup()
    const p = producer({ kind: 'subagent', label: 'research' })
    ctx.jobs.start(p.spec)
    expect(text(await call(ctx, 'job_output', { job_id: 'subagent-1' })))
      .toBe('no new output since your last read; pass wait: true to block for more.\n[status: running]')

    p.settle({ status: 'completed', detail: 'completed', output: 'the answer' })
    await tick()
    expect(text(await call(ctx, 'job_output', { job_id: 'subagent-1' }))).toBe('the answer\n[status: completed, completed]')
  })

  it('applies a producer limit to the complete body and status result', async () => {
    const { ctx } = await setup()
    ctx.jobs.start(producer({
      outputLimitBytes: 48,
      readOutput: () => '界'.repeat(100),
    }).spec)

    const output = text(await call(ctx, 'job_output', { job_id: 'bash-1' }))
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(48)
    expect(output).toContain('[status: running]')
  })

  it('bounds the informative empty read under a producer limit, status line last', async () => {
    const { ctx } = await setup()
    const chunks = ['', 'line\n']
    ctx.jobs.start(producer({
      outputLimitBytes: 64,
      readOutput: () => chunks.shift() ?? '',
    }).spec)

    const empty = text(await call(ctx, 'job_output', { job_id: 'bash-1' }))
    expect(Buffer.byteLength(empty)).toBeLessThanOrEqual(64)
    expect(empty).toMatch(/block for more\.\n\[output truncated\]\n\[status: running\]$/u)
    expect(text(await call(ctx, 'job_output', { job_id: 'bash-1' })))
      .toBe('line\n[status: running]')
  })

  it('reuses a producer truncation marker under a limit instead of adding a second one', async () => {
    const { ctx } = await setup()
    ctx.jobs.start(producer({
      outputLimitBytes: 64,
      readOutput: () => `${'x'.repeat(60)}[output truncated]`,
    }).spec)

    const output = text(await call(ctx, 'job_output', { job_id: 'bash-1' }))
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(64)
    expect(output).toBe(`${'x'.repeat(28)}[output truncated]\n[status: running]`)
  })

  it('bounds post-policy output without restoring the canonical status rendering', async () => {
    const { ctx } = await setup()
    ctx.jobs.start(producer({
      outputLimitBytes: 64,
      readOutput: () => 'canonical output',
    }).spec)
    ctx.on('tools/post-execute', (exec, _result, next) => {
      if (exec.name !== 'job_output') return next()
      return Promise.resolve({ kind: 'accept', content: [{ type: 'text', text: 'p'.repeat(1_000) }] })
    })

    const result = await call(ctx, 'job_output', { job_id: 'bash-1' })
    expect(Buffer.byteLength(text(result))).toBeLessThanOrEqual(64)
    expect(text(result)).toContain('[result truncated]')
    expect(text(result)).not.toContain('[status: running]')
  })

  it('applies a producer limit to a normalized read failure', async () => {
    const { ctx } = await setup()
    ctx.jobs.start(producer({
      outputLimitBytes: 64,
      readOutput: () => { throw new Error('read failed: '.repeat(100)) },
    }).spec)

    const result = await call(ctx, 'job_output', { job_id: 'bash-1' })
    expect(result.isError).toBe(true)
    expect(Buffer.byteLength(text(result))).toBeLessThanOrEqual(64)
    expect(text(result)).toContain('[result truncated]')
  })

  it('bounds pre-, around-, and post-execute policy outcomes and failures', async () => {
    const { ctx } = await setup()
    for (let index = 0; index < 5; index += 1) {
      ctx.jobs.start(producer({ outputLimitBytes: 64 }).spec)
    }
    ctx.on('tools/pre-execute', async (exec, next) => {
      const jobId = (exec.arguments as { job_id?: unknown }).job_id
      if (jobId === 'bash-1') return { kind: 'deny', reason: 'd'.repeat(1_000) }
      if (jobId === 'bash-3') throw new Error(`pre failed: ${'p'.repeat(1_000)}`)
      return next()
    })
    ctx.on('tools/execute', async (exec, next) => {
      const jobId = (exec.arguments as { job_id?: unknown }).job_id
      if (jobId === 'bash-2') {
        return {
          content: [],
          isError: false,
          value: {
            text: 'a'.repeat(1_000),
            job: {
              id: 'bash-2', kind: 'bash', label: 'sleep 60', status: 'running', startedAt: 0,
            },
          },
        }
      }
      if (jobId === 'bash-4') throw new Error(`around failed: ${'e'.repeat(1_000)}`)
      return next()
    })
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      const jobId = (exec.arguments as { job_id?: unknown }).job_id
      if (jobId === 'bash-5') throw new Error(`post failed: ${'o'.repeat(1_000)}`)
      return next()
    })

    const denied = await call(ctx, 'job_output', { job_id: 'bash-1' })
    expect(denied.isError).toBe(true)
    expect(Buffer.byteLength(text(denied))).toBeLessThanOrEqual(64)
    expect(text(denied)).toContain('[result truncated]')

    const shortCircuited = await call(ctx, 'job_output', { job_id: 'bash-2' })
    expect(shortCircuited.isError).toBe(false)
    expect(Buffer.byteLength(text(shortCircuited))).toBeLessThanOrEqual(64)
    expect(text(shortCircuited)).toContain('[output truncated]')

    const failures = [
      await call(ctx, 'job_output', { job_id: 'bash-3' }),
      await call(ctx, 'job_output', { job_id: 'bash-4' }),
      await call(ctx, 'job_output', { job_id: 'bash-5' }),
    ]
    for (const failure of failures) {
      expect(failure.isError).toBe(true)
      expect(Buffer.byteLength(text(failure))).toBeLessThanOrEqual(64)
      expect(text(failure)).toContain('[result truncated]')
    }
  })

  it('wait: true blocks until settlement and reports the terminal state', async () => {
    const { ctx } = await setup()
    const p = producer({ kind: 'subagent', label: 'research' })
    ctx.jobs.start(p.spec)

    const pending = call(ctx, 'job_output', { job_id: 'subagent-1', wait: true })
    p.settle({ status: 'completed', output: 'done deal' })
    expect(text(await pending)).toBe('done deal\n[status: completed]')
  })

  it('wait: true times out against the configured cap and leaves the job alive', async () => {
    const { ctx } = await setup({ waitTimeoutMs: 10, maxWaitTimeoutMs: 20 })
    ctx.jobs.start(producer().spec)

    // A model-supplied timeout far above the cap is clamped: this returns
    // promptly (≤ the 20ms cap), not after ten minutes, and says so.
    const result = await call(ctx, 'job_output', { job_id: 'bash-1', wait: true, timeout_ms: 600_000 })
    expect(text(result)).toBe('no new output within 20ms.\n[status: running]')
  })

  it('rejects an empty or unknown job id as an errored result', async () => {
    const { ctx } = await setup()
    expect((await call(ctx, 'job_output', { job_id: '' })).isError).toBe(true)
    const unknown = await call(ctx, 'job_output', { job_id: 'bash-99' })
    expect(unknown.isError).toBe(true)
    expect(text(unknown)).toContain('unknown job bash-99')
  })
})

describe('job_list', () => {
  it('lists caller-visible jobs and renders the empty case', async () => {
    const { ctx } = await setup()
    expect(text(await call(ctx, 'job_list', {}))).toBe('(no background jobs)')

    const alice = fakeAgent(ctx, 'sess-alice')
    ctx.jobs.start(producer({ owner: alice, label: 'pnpm test' }).spec)
    ctx.jobs.start(producer({ kind: 'subagent', label: 'open research' }).spec)
    const p = producer({ owner: alice, label: 'build' })
    ctx.jobs.start(p.spec)
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()

    const listed = await call(ctx, 'job_list', {}, alice)
    if (listed.isError) throw new Error('expected job_list success')
    const listedValue = listed.value as Array<Record<string, unknown>>
    expect(listedValue).toHaveLength(3)
    expect(listedValue[0]).toMatchObject({ id: 'bash-1', kind: 'bash', label: 'pnpm test', status: 'running' })
    expect(listedValue[2]).toMatchObject({ id: 'bash-2', kind: 'bash', label: 'build', status: 'completed', detail: 'exit code: 0' })
    for (const job of listedValue) {
      expect(job).not.toHaveProperty('ownerSession')
      expect(job).not.toHaveProperty('reported')
    }
    expect(text(listed)).toBe([
      'bash-1 [bash] running — pnpm test',
      'subagent-1 [subagent] running — open research',
      'bash-2 [bash] completed — build',
    ].join('\n'))
    // A different caller sees only the unowned job.
    const bob = fakeAgent(ctx, 'sess-bob')
    expect(text(await call(ctx, 'job_list', {}, bob))).toBe('subagent-1 [subagent] running — open research')
  })
})

describe('job_kill', () => {
  it('requests cancellation with the forwarded reason', async () => {
    const { ctx } = await setup()
    const p = producer()
    ctx.jobs.start(p.spec)

    const result = await call(ctx, 'job_kill', { job_id: 'bash-1', reason: 'superseded' })
    if (result.isError) throw new Error('expected job_kill success')
    const killValue = result.value as { outcome: string; job: Record<string, unknown> }
    expect(killValue).toMatchObject({
      outcome: 'cancellation-requested',
      job: { id: 'bash-1', kind: 'bash', label: 'sleep 60', status: 'stopping' },
    })
    expect(killValue.job).not.toHaveProperty('ownerSession')
    expect(killValue.job).not.toHaveProperty('reported')
    expect(text(result)).toBe('requested cancellation of job bash-1')
    expect(p.cancels).toEqual(['superseded'])
  })

  it('applies the producer output limit to a cancellation acknowledgement', async () => {
    const { ctx } = await setup()
    const p = producer({ outputLimitBytes: 8 })
    ctx.jobs.start(p.spec)

    const result = await call(ctx, 'job_kill', { job_id: 'bash-1' })
    expect(Buffer.byteLength(text(result))).toBeLessThanOrEqual(8)
    expect(p.cancels).toEqual([undefined])
  })

  it('applies the producer output limit to a normalized cancellation failure', async () => {
    const { ctx } = await setup()
    ctx.jobs.start(producer({
      outputLimitBytes: 64,
      cancel: () => { throw new Error('cancel failed: '.repeat(100)) },
    }).spec)

    const result = await call(ctx, 'job_kill', { job_id: 'bash-1' })
    expect(result.isError).toBe(true)
    expect(Buffer.byteLength(text(result))).toBeLessThanOrEqual(64)
    expect(text(result)).toContain('[result truncated]')
    expect(ctx.jobs.get(JobId('bash-1'))).toMatchObject({ status: 'running', reported: false })
  })

  it('bounds single-text post policy while preserving structured policy results', async () => {
    const { ctx } = await setup()
    ctx.on('tools/post-execute', (exec, _result, next) => {
      if (exec.name !== 'job_kill') return next()
      const reason = (exec.arguments as { reason?: unknown }).reason
      if (reason === 'replace') {
        return Promise.resolve({ kind: 'accept', content: [{ type: 'text', text: 'r'.repeat(1_000) }] })
      }
      if (reason === 'block') {
        return Promise.resolve({ kind: 'block', feedback: [{ type: 'text', text: 'b'.repeat(1_000) }] })
      }
      if (reason === 'multi') {
        return Promise.resolve({
          kind: 'block',
          feedback: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }],
        })
      }
      if (reason === 'reasoning') {
        return Promise.resolve({ kind: 'block', feedback: [{ type: 'reasoning', text: 'policy detail' }] })
      }
      return next()
    })
    for (let index = 0; index < 4; index += 1) {
      ctx.jobs.start(producer({ outputLimitBytes: 64 }).spec)
    }

    const replaced = await call(ctx, 'job_kill', { job_id: 'bash-1', reason: 'replace' })
    expect(replaced.isError).toBe(false)
    expect(Buffer.byteLength(text(replaced))).toBeLessThanOrEqual(64)
    expect(text(replaced)).toContain('[result truncated]')

    const blocked = await call(ctx, 'job_kill', { job_id: 'bash-2', reason: 'block' })
    expect(blocked.isError).toBe(true)
    expect(Buffer.byteLength(text(blocked))).toBeLessThanOrEqual(64)
    expect(text(blocked)).toContain('[result truncated]')

    const multi = await call(ctx, 'job_kill', { job_id: 'bash-3', reason: 'multi' })
    expect(multi.content).toEqual([{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }])

    const reasoning = await call(ctx, 'job_kill', { job_id: 'bash-4', reason: 'reasoning' })
    expect(reasoning.content).toEqual([{ type: 'reasoning', text: 'policy detail' }])
  })

  it('reports an already-finished job without consuming its pending delta', async () => {
    const { ctx } = await setup()
    let delta = 'unread tail'
    const p = producer({ readOutput: () => { const d = delta; delta = ''; return d } })
    ctx.jobs.start(p.spec)
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()

    const killed = await call(ctx, 'job_kill', { job_id: 'bash-1' })
    if (killed.isError) throw new Error('expected job_kill success')
    expect(killed.value).toMatchObject({
      outcome: 'already-finished',
      job: { id: 'bash-1', kind: 'bash', label: 'sleep 60', status: 'completed', detail: 'exit code: 0' },
    })
    expect(text(killed)).toBe('job bash-1 had already finished [status: completed, exit code: 0]')
    // The kill described the job via a non-consuming snapshot: the delta is intact.
    expect(text(await call(ctx, 'job_output', { job_id: 'bash-1' }))).toBe('unread tail\n[status: completed, exit code: 0]')
  })

  it('rejects an empty job id as an errored result', async () => {
    const { ctx } = await setup()
    expect((await call(ctx, 'job_kill', { job_id: '' })).isError).toBe(true)
  })
})

describe('tool-owned UI presentation (presentCall)', () => {
  it('renders generic cards for all three control tools', async () => {
    const { ctx } = await setup()
    expect(ctx.tools.get('job_output')?.presentCall?.({ job_id: 'bash-1' }))
      .toEqual({ card: 'generic', title: 'Read output from background job bash-1', kind: 'read', rawInput: 'bash-1' })
    expect(ctx.tools.get('job_list')?.presentCall?.({}))
      .toEqual({ card: 'generic', title: 'List background jobs', kind: 'read' })
    expect(ctx.tools.get('job_kill')?.presentCall?.({ job_id: 'subagent-2' }))
      .toEqual({ card: 'generic', title: 'Kill background job subagent-2', kind: 'execute', rawInput: 'subagent-2' })
  })

  it('declares job_list concurrency-safe while job_output stays exclusive', async () => {
    const { ctx } = await setup()
    expect(ctx.tools.executionMode({ signal: testToolSignal, callId: CallId('job-list-safe'), name: 'job_list', arguments: {} }))
      .toEqual({ kind: 'parallel' })
    expect(ctx.tools.executionMode({ signal: testToolSignal, callId: CallId('job-output-exclusive'), name: 'job_output', arguments: { job_id: 'j1' } }))
      .toEqual({ kind: 'exclusive' })
  })
})

describe('completion notices across scoped mounts', () => {
  /**
   * Two agent presets mounting `tool-jobs` over ONE host registry: each mount
   * registers its own `onJobDone` listener on the shared service, and
   * `settle()` broadcasts one snapshot to every listener with no scope filter.
   * Only the mount whose scope the owner belongs to may deliver the notice.
   */
  it('delivers one notice from the owning scope when two mounts share the registry', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LocalJobRegistry)

    const standingA = createScope(ctx, {})
    const standingB = createScope(ctx, {})
    await standingA.ctx.plugin(ToolTasks)
    await standingB.ctx.plugin(ToolTasks)

    // The agent joins preset A exactly as `agentPresets.compose` binds it.
    const agentKey = {}
    const agentScope = createScope(ctx, agentKey)
    bindScopeParent(agentKey, scopeOf(standingA.ctx) as object)

    const inject = vi.fn()
    const owner = {
      id: SessionId('sess-scoped'),
      ctx: agentScope.ctx,
      inject,
      session: { id: SessionId('sess-scoped'), header: { version: 0, id: SessionId('sess-scoped'), createdAt: 0 } },
    } as unknown as Agent
    const dispose = ctx.agents.register(owner)

    try {
      // No waiter: `settle()` leaves `reported` false, which is the only path
      // that reaches the notice listeners at all.
      const p = producer({ owner, label: 'pnpm test' })
      ctx.jobs.start(p.spec)
      p.settle({ status: 'completed', detail: 'exit code: 0' })
      await tick()

      expect(inject).toHaveBeenCalledTimes(1)
    } finally {
      dispose()
    }
  })
})

describe('completion notice delivery', () => {
  it('opens a turn on an idle owner when a job settles', async () => {
    const { ctx } = await setup()
    const inject = vi.fn()
    const followup = vi.fn()
    const owner = fakeAgent(ctx, 'sess-1', { inject, followup, status: 'idle' })
    const p = producer({ owner, label: 'pnpm test' })
    ctx.jobs.start(p.spec)

    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    expect(followup).toHaveBeenCalledTimes(1)
    expect(inject).not.toHaveBeenCalled()
  })

  it('never wakes an idle owner under quiet delivery', async () => {
    const { ctx } = await setup({ completionDelivery: 'quiet' })
    const inject = vi.fn()
    const followup = vi.fn()
    const owner = fakeAgent(ctx, 'sess-1', { inject, followup, status: 'idle' })
    const p = producer({ owner })
    ctx.jobs.start(p.spec)

    p.settle({ status: 'completed' })
    await tick()
    expect(inject).toHaveBeenCalledTimes(1)
    expect(followup).not.toHaveBeenCalled()
  })

  it('wakes for every completion by default — no cap without an explicit budget', async () => {
    const { ctx } = await setup()
    const inject = vi.fn()
    const followup = vi.fn()
    const owner = fakeAgent(ctx, 'sess-1', { inject, followup, status: 'idle' })

    await settleTasks(ctx, owner, 5)
    expect(followup).toHaveBeenCalledTimes(5)
    expect(inject).not.toHaveBeenCalled()
  })

  it('degrades to injection once the consecutive wake budget is spent', async () => {
    const { ctx } = await setup({ maxConsecutiveWakes: 2 })
    const inject = vi.fn()
    const followup = vi.fn()
    const owner = fakeAgent(ctx, 'sess-1', { inject, followup, status: 'idle' })

    await settleTasks(ctx, owner, 3)
    // A woken turn that starts another job is the self-exciting case: the
    // budget stops the chain, and the notice still reaches the inbox.
    expect(followup).toHaveBeenCalledTimes(2)
    expect(inject).toHaveBeenCalledTimes(1)
  })

  it('restores the wake budget when the owner claims a user message', async () => {
    const { ctx } = await setup({ maxConsecutiveWakes: 1 })
    const inject = vi.fn()
    const followup = vi.fn()
    const owner = fakeAgent(ctx, 'sess-1', { inject, followup, status: 'idle' })

    await settleTasks(ctx, owner, 2)
    expect(followup).toHaveBeenCalledTimes(1)

    emitAgentEvent(ctx, owner, 'agent/inbox/claimed', {
      message: createUserMessage({ content: [{ type: 'text', text: 'carry on' }], source: { kind: 'user' } }),
      turn: 1,
    })
    await settleTasks(ctx, owner, 1)
    expect(followup).toHaveBeenCalledTimes(2)
  })

  it('neither wakes nor injects into an owner its own teardown is draining', async () => {
    const { ctx } = await setup()
    const inject = vi.fn()
    const followup = vi.fn()
    const owner = fakeAgent(ctx, 'sess-1', { inject, followup, status: 'idle' })
    let settle!: (outcome: JobOutcome) => void
    ctx.jobs.start({
      kind: 'bash',
      label: 'sleep 60',
      owner,
      run: () => ({
        cancel() { settle({ status: 'killed' }) },
        done: new Promise<JobOutcome>((res) => { settle = res }),
      }),
    })

    // Disposal cancels and settles the owned job. Waking here would spend a
    // model request on an agent the host is destroying, once per tree layer.
    await disposeAgentScope(owner)
    await tick()
    expect(followup).not.toHaveBeenCalled()
    expect(inject).not.toHaveBeenCalled()
  })

  it('neither wakes nor injects when the teardown cancel itself threw', async () => {
    const { ctx } = await setup()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const inject = vi.fn()
    const followup = vi.fn()
    const owner = fakeAgent(ctx, 'sess-1', { inject, followup, status: 'idle' })
    ctx.jobs.start({
      kind: 'bash',
      label: 'broken producer',
      owner,
      run: () => ({
        cancel() { throw new Error('cancel boom') },
        done: new Promise<JobOutcome>(() => {}),
      }),
    })

    // The registry force-fails the record instead of deadlocking. That path
    // settles the job too, so it must claim the report as the ordinary
    // teardown cancel does — otherwise a throwing producer is all it takes to
    // spend a model request on an owner being destroyed.
    await disposeAgentScope(owner)
    await tick()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('work may be orphaned'))
    expect(followup).not.toHaveBeenCalled()
    expect(inject).not.toHaveBeenCalled()
  })

  it('keeps the budget spent when the owner only claims plugin notices', async () => {
    const { ctx } = await setup({ maxConsecutiveWakes: 1 })
    const followup = vi.fn()
    const owner = fakeAgent(ctx, 'sess-1', { followup, status: 'idle' })

    await settleTasks(ctx, owner, 1)
    emitAgentEvent(ctx, owner, 'agent/inbox/claimed', {
      message: createUserMessage({
        content: [{ type: 'text', text: 'background job bash-1 finished' }],
        source: { kind: 'plugin', plugin: 'tool-jobs', form: 'notice', summary: 'bash' },
      }),
      turn: 1,
    })
    await settleTasks(ctx, owner, 1)
    expect(followup).toHaveBeenCalledTimes(1)
  })
})

describe('completion notices', () => {
  it('injects a notice into the owning agent when an unreported job settles', async () => {
    const { ctx } = await setup()
    const inject = vi.fn()
    const owner = fakeAgent(ctx, 'sess-notice', { inject })
    const p = producer({ owner, label: 'pnpm test' })
    ctx.jobs.start(p.spec)

    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    expect(inject).toHaveBeenCalledTimes(1)
    expect(inject).toHaveBeenCalledWith({
      id: expect.any(String) as unknown,
      role: 'user',
      // The notice names the job and how it ended; the output is read with job_output.
      content: [{ type: 'text', text: 'background job bash-1 finished [status: completed, exit code: 0].' }],
      source: {
        kind: 'plugin',
        plugin: 'tool-jobs',
        form: 'notice',
        summary: 'bash pnpm test [status: completed, exit code: 0]',
        subject: { kind: 'job', id: 'bash-1' },
      },
    })
  })

  it('drops the producer detail of a bounded notice before its id and status', async () => {
    const { ctx } = await setup()
    const inject = vi.fn()
    const owner = fakeAgent(ctx, 'sess-bounded', { inject })
    const p = producer({
      owner,
      label: 'x'.repeat(1_000),
      outputLimitBytes: 64,
    })
    ctx.jobs.start(p.spec)
    p.settle({ status: 'completed', detail: 'd'.repeat(1_000) })
    await tick()

    // The label never enters the notice; the collapsed row still carries it, bounded.
    expect(inject).toHaveBeenNthCalledWith(1, {
      id: expect.any(String) as unknown,
      role: 'user',
      content: [{ type: 'text', text: 'background job bash-1 finished [status: completed].' }],
      source: {
        kind: 'plugin',
        plugin: 'tool-jobs',
        form: 'notice',
        summary: `bash ${'x'.repeat(114)}…`,
        subject: { kind: 'job', id: 'bash-1' },
      },
    })
  })

  it('suppresses the notice for a job the model already killed', async () => {
    const { ctx } = await setup()
    const inject = vi.fn()
    const owner = fakeAgent(ctx, 'sess-killed', { inject })
    const p = producer({ owner })
    ctx.jobs.start(p.spec)

    await call(ctx, 'job_kill', { job_id: 'bash-1' }, owner)
    p.settle({ status: 'killed' })
    await tick()
    expect(inject).not.toHaveBeenCalled()
  })

  it('suppresses the notice when a wait returned the terminal state', async () => {
    const { ctx } = await setup()
    const inject = vi.fn()
    const owner = fakeAgent(ctx, 'sess-1', { inject })
    const p = producer({ owner, kind: 'subagent' })
    ctx.jobs.start(p.spec)

    const pending = call(ctx, 'job_output', { job_id: 'subagent-1', wait: true }, owner)
    p.settle({ status: 'completed', output: 'answer' })
    expect(text(await pending)).toContain('answer')
    expect(inject).not.toHaveBeenCalled()
  })

  it('drops the notice for unowned jobs without throwing', async () => {
    const { ctx } = await setup()
    // Unowned: settles with nobody to notify — nothing throws.
    const unowned = producer()
    ctx.jobs.start(unowned.spec)
    unowned.settle({ status: 'completed' })
    await tick()
  })

  it('does not route an old owner completion notice to a same-session replacement', async () => {
    const { ctx } = await setup()
    // Delivery into a tearing-down owner is a plain inject: the loop has no
    // terminal state, so the notice lands in the old owner's (detached)
    // session instead of throwing or re-routing.
    const oldInject = vi.fn()
    const oldOwner = fakeAgent(ctx, 'shared', { inject: oldInject })
    const p = producer({ owner: oldOwner })
    ctx.jobs.start(p.spec)

    detachAgent(oldOwner)
    const replacementInject = vi.fn()
    fakeAgent(ctx, 'shared', { inject: replacementInject })
    p.settle({ status: 'completed' })
    await tick()

    expect(oldInject).toHaveBeenCalledTimes(1)
    expect(replacementInject).not.toHaveBeenCalled()
  })

  it('surfaces an inject failure through listener containment (a real bug must be visible)', async () => {
    const { ctx } = await setup()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const owner = fakeAgent(ctx, 'sess-1', { inject: () => { throw new Error('unexpected inject bug') } })
    const p = producer({ owner })
    ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
    // The throw escapes the notice listener and is contained (logged) by the
    // registry's per-listener containment — visible, not swallowed.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unexpected inject bug'))
  })

  it('keeps using the exact owner after the agent registry is gone', async () => {
    const { ctx, agentsFiber } = await setup()
    const inject = vi.fn()
    const owner = fakeAgent(ctx, 'sess-1', { inject })

    // Settlement must not depend on a later registry lookup: the exact owner
    // supplied at start remains the destination while its own scope is live.
    const p1 = producer({ owner })
    ctx.jobs.start(p1.spec)
    const p2 = producer({ owner })
    ctx.jobs.start(p2.spec)

    await agentsFiber.dispose()
    p1.settle({ status: 'completed' })
    p2.settle({ status: 'failed' })
    await tick()
    expect(inject).toHaveBeenCalledTimes(2)
  })
})

describe('bounded completion notices', () => {
  /** A job id as long as a PTY send's, whose length drives the smaller rungs. */
  const longId: Partial<JobSnapshot> = { id: JobId('pty-send-100') }

  /** The notice one settlement with an oversized producer detail delivers under `outputLimitBytes`. */
  async function boundedNotice(outputLimitBytes: number, overrides: Partial<JobSnapshot> = {}): Promise<string> {
    const { ctx, jobs } = await setupStandIn()
    const inject = vi.fn()
    const owner = fakeAgent(ctx, 'sess-1', { inject })
    jobs.settle(snapshot({ status: 'completed', detail: 'd'.repeat(1_000), outputLimitBytes, ...overrides }), owner)
    expect(inject).toHaveBeenCalledTimes(1)
    const message = inject.mock.calls[0]?.[0] as { content: Array<{ text: string }> }
    return message.content[0]?.text ?? ''
  }

  it('keeps the id and status and marks the detail it dropped', async () => {
    expect(await boundedNotice(80)).toBe('background job bash-1 finished [status: completed].\n[notice truncated]')
  })

  it('drops the marker before the id and status at the 64-byte PTY minimum', async () => {
    const notice = await boundedNotice(64, longId)
    expect(notice).toBe('background job pty-send-100 finished [status: completed].')
    expect(Buffer.byteLength(notice)).toBeLessThanOrEqual(64)
  })

  it('keeps a complete id once the status no longer fits, exactly at its own length', async () => {
    expect(await boundedNotice(37, longId)).toBe('background job pty-send-100 finished.')
    expect(await boundedNotice(36, longId)).toBe('background job pty-send-100 finished')
  })

  it('retains the head of the notice under a budget too small for its id', async () => {
    expect(await boundedNotice(8, longId)).toBe('backgrou')
  })
})

describe('job_output extract', () => {
  const path = '/run/dsh-job-output-1.txt'
  const receipt = `complete output extracted to ${path} (2 lines, 12 bytes).`

  it('writes the complete output to a file and reports its path, line count, and size', async () => {
    const { ctx, jobs } = await setupStandIn()
    jobs.afterExtraction = snapshot()

    const result = await call(ctx, 'job_output', { job_id: 'bash-1', extract: true })

    expect(result.isError).toBe(false)
    expect(text(result)).toBe(`${receipt}\n[status: running]`)
    expect(result.value).toMatchObject({
      text: receipt,
      job: { id: 'bash-1', status: 'running' },
      extraction: { path, lines: 2, bytes: 12 },
    })
    expect(result.meta).toEqual({ kind: 'extract', jobId: 'bash-1', path, bytes: 12, lines: 2, status: 'running' })
    // Extraction reads the complete streams: it neither waits nor moves the read cursor.
    expect(jobs.waits).toEqual([])
    expect(jobs.reads).toEqual([])
  })

  it('ignores wait and timeout_ms', async () => {
    const { ctx, jobs } = await setupStandIn()
    jobs.afterExtraction = snapshot()
    const result = await call(ctx, 'job_output', { job_id: 'bash-1', extract: true, wait: true, timeout_ms: 5 })
    expect(text(result)).toBe(`${receipt}\n[status: running]`)
    expect(jobs.waits).toEqual([])
  })

  it('reports the settled state and its detail after the extraction', async () => {
    const { ctx, jobs } = await setupStandIn()
    jobs.afterExtraction = snapshot({ status: 'completed', detail: 'exit code: 0', reported: false })
    const result = await call(ctx, 'job_output', { job_id: 'bash-1', extract: true })
    expect(text(result)).toBe(`${receipt}\n[status: completed, exit code: 0]`)
    expect(result.meta).toEqual({
      kind: 'extract', jobId: 'bash-1', path, bytes: 12, lines: 2, status: 'completed', detail: 'exit code: 0',
    })
  })

  it('reports a failed extraction as an errored result', async () => {
    const { ctx, jobs } = await setupStandIn()
    jobs.extractionFailure = new Error('job bash-1 exposes no paged stdout output')
    const result = await call(ctx, 'job_output', { job_id: 'bash-1', extract: true })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('job bash-1 exposes no paged stdout output')
  })

  it('rejects an empty job id before touching the job', async () => {
    const { ctx, jobs } = await setupStandIn()
    jobs.extractionFailure = new Error('must not be reached')
    expect((await call(ctx, 'job_output', { job_id: '', extract: true })).isError).toBe(true)
  })
})

describe('job_output empty reads', () => {
  const quiet = 'no new output since your last read'

  it('says how long the job has run and how much it emitted', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(10_000)
      const { ctx, jobs } = await setupStandIn()
      jobs.reads = [{ text: '', snapshot: snapshot({ startedAt: 7_500 }), emittedChars: 3482 }]
      const body = `${quiet} (2s elapsed, 3.4 KB so far); pass wait: true to block for more.`

      const result = await call(ctx, 'job_output', { job_id: 'bash-1' })

      expect(text(result)).toBe(`${body}\n[status: running]`)
      expect(result.value).toMatchObject({ text: body, job: { status: 'running' } })
      expect(result.value).not.toHaveProperty('extraction')
      expect(result.meta).toEqual({ kind: 'read', jobId: 'bash-1', text: body, status: 'running' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves the progress out when the registry reports no emitted size', async () => {
    const { ctx, jobs } = await setupStandIn()
    jobs.reads = [{ text: '', snapshot: snapshot() }]
    expect(text(await call(ctx, 'job_output', { job_id: 'bash-1' })))
      .toBe(`${quiet}; pass wait: true to block for more.\n[status: running]`)
  })

  it.each([
    [0, '0 KB'],
    [1023, '0 KB'],
    [1024, '1.0 KB'],
    [3482, '3.4 KB'],
    [1_258_291, '1.2 MB'],
    [1_073_741_824, '1.0 GB'],
  ] as const)('reports %i emitted characters as %s', async (emittedChars, formatted) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(4_000)
      const { ctx, jobs } = await setupStandIn()
      jobs.reads = [{ text: '', snapshot: snapshot({ startedAt: 3_000 }), emittedChars }]
      expect(text(await call(ctx, 'job_output', { job_id: 'bash-1' })))
        .toBe(`${quiet} (1s elapsed, ${formatted} so far); pass wait: true to block for more.\n[status: running]`)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports the clamped budget of a blocking read that timed out', async () => {
    const { ctx, jobs } = await setupStandIn({ waitTimeoutMs: 10, maxWaitTimeoutMs: 20 })
    jobs.listed = [snapshot()]
    jobs.reads = [{ text: '', snapshot: snapshot() }]
    const result = await call(ctx, 'job_output', { job_id: 'bash-1', wait: true, timeout_ms: 600_000 })
    expect(jobs.waits).toEqual([20])
    expect(text(result)).toBe('no new output within 20ms.\n[status: running]')
  })

  it('reports the default budget of a blocking read that omitted timeout_ms', async () => {
    const { ctx, jobs } = await setupStandIn()
    jobs.listed = [snapshot()]
    jobs.reads = [{ text: '', snapshot: snapshot() }]
    const result = await call(ctx, 'job_output', { job_id: 'bash-1', wait: true })
    expect(jobs.waits).toEqual([30_000])
    expect(text(result)).toBe('no new output within 30000ms.\n[status: running]')
  })

  it('says there is nothing unread once the job settled', async () => {
    const { ctx, jobs } = await setupStandIn()
    jobs.reads = [{ text: '', snapshot: snapshot({ status: 'completed', detail: 'exit code: 0', reported: true }) }]
    const result = await call(ctx, 'job_output', { job_id: 'bash-1' })
    expect(text(result)).toBe('no unread output.\n[status: completed, exit code: 0]')
    expect(result.meta).toEqual({ kind: 'read', jobId: 'bash-1', text: 'no unread output.', status: 'completed', detail: 'exit code: 0' })
  })

  it('projects a delta read with its text, status, and detail', async () => {
    const { ctx, jobs } = await setupStandIn()
    jobs.reads = [{ text: 'line one\n', snapshot: snapshot({ status: 'completed', detail: 'exit code: 0' }) }]
    const result = await call(ctx, 'job_output', { job_id: 'bash-1' })
    expect(text(result)).toBe('line one\n[status: completed, exit code: 0]')
    expect(result.meta).toEqual({
      kind: 'read', jobId: 'bash-1', text: 'line one\n', status: 'completed', detail: 'exit code: 0',
    })
  })
})

describe('job_list and foreground records', () => {
  it('omits the records of foreground commands', async () => {
    const { ctx, jobs } = await setupStandIn()
    jobs.listed = [
      snapshot({ label: 'pnpm test' }),
      snapshot({ id: JobId('bash-2'), label: 'echo hi', status: 'completed', foreground: true }),
    ]
    const result = await call(ctx, 'job_list', {})
    expect((result.value as Array<{ id: string }>).map(job => job.id)).toEqual(['bash-1'])
    expect(text(result)).toBe('bash-1 [bash] running — pnpm test')
  })
})

describe('background-job guidance', () => {
  it('says what a completion notice names and how complete output is read', async () => {
    const { ctx } = await setupStandIn()
    const section = (await ctx.systemPrompt.assemble()).sections.find(s => s.name === 'tool:jobs')?.text ?? ''
    expect(section).toContain('the notice names only the job id and its status — read the output with job_output')
    expect(section).toContain('set extract: true')
    expect(section).toContain('writes the complete output to a file you read in pages')
    expect(section).toContain('never pass a subagent Session id to job_output, job_list, or job_kill')
    expect(section).not.toContain('You are notified in-session when a job finishes — do not busy-poll')
    // The README quotes this model-visible text verbatim.
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
    expect(readme).toContain(`\`\`\`markdown\n${section}\n\`\`\``)
  })

  it('describes extract verbatim in the job_output schema', async () => {
    const { ctx } = await setupStandIn()
    const properties = ctx.tools.schemas().find(s => s.name === 'job_output')!.parameters.properties as Record<string, unknown>
    expect(properties.extract).toEqual({
      type: 'boolean',
      description: 'Write the job\'s complete output so far (stdout, then stderr) to a text file and return its path instead of a delta. '
        + 'Progress-bar redraws collapse to their final line. The file is an ordinary text file you read in pages; '
        + 'the job\'s read cursor is untouched, so this works on a running job and can be repeated.',
    })
  })
})
