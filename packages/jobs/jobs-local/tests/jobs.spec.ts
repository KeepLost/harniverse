import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import AgentRegistry, { Inbox } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { bindScopeParent, createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import { JobId } from '@deepseek-ai/dsh-jobs'
import type {
  JobHooks, JobKind, JobOutcome, JobOutputStream, JobSnapshot, JobStart,
} from '@deepseek-ai/dsh-jobs'
import LocalJobRegistry, { type Config as JobsConfig } from '@deepseek-ai/dsh-jobs-local'

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap {
    workflow: 'workflow'
  }
}

const agentScopeDisposers = new WeakMap<Agent, () => Promise<void>>()

function stubAgent(ctx: Context, rawId: string, presetScope?: ScopeKey): Agent {
  const id = SessionId(rawId)
  const scopeFiber = ctx.plugin(() => {})
  // `presetScope` reproduces what `agentPresets.compose` does: the agent gets
  // its own key parented to the standing mount's, so the registry's chain walk
  // reaches that preset's layer.
  let agentCtx = scopeFiber.ctx
  if (presetScope !== undefined) {
    const key = {}
    bindScopeParent(key, presetScope)
    agentCtx = createScope(scopeFiber.ctx, key).ctx
  }
  const session = Session.create(id)
  const agent = {
    id,
    options: {},
    session,
    inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'idle' as const,
    ctx: agentCtx,
    send: () => {},
    followup: () => {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject: () => {},
    cancel() {},
    runMaintenance: <T>(job: (signal: AbortSignal) => Promise<T>) => job(new AbortController().signal),
    whenIdle() { return Promise.resolve() },
  }
  agentScopeDisposers.set(agent, async () => { await scopeFiber.dispose() })
  return agent
}

async function disposeAgentScope(agent: Agent): Promise<void> {
  const dispose = agentScopeDisposers.get(agent)
  if (dispose === undefined) throw new Error(`missing test scope for agent "${agent.id}"`)
  await dispose()
}

/** A controllable producer start-spec: settle its `done` on demand, record cancels. */
function producer(overrides: Partial<Omit<JobStart, 'run'> & JobHooks> = {}) {
  let settle!: (outcome: JobOutcome) => void
  let reject!: (error: unknown) => void
  const cancels: (string | undefined)[] = []
  const {
    kind = 'bash', label = 'sleep 60', owner, outputLimitBytes, foreground, toolCall, cwd, ...hookOverrides
  } = overrides
  const hooks: JobHooks = {
    cancel(reason) { cancels.push(reason) },
    done: new Promise<JobOutcome>((res, rej) => { settle = res; reject = rej }),
    ...hookOverrides,
  }
  const spec: JobStart = {
    kind,
    label,
    ...owner !== undefined ? { owner } : {},
    ...outputLimitBytes !== undefined ? { outputLimitBytes } : {},
    ...foreground !== undefined ? { foreground } : {},
    ...toolCall !== undefined ? { toolCall } : {},
    ...cwd !== undefined ? { cwd } : {},
    run: () => hooks,
  }
  return { spec, settle, reject, cancels }
}

/** A non-consuming tap over a queue: each pump drains what was pushed since. */
function tapSource(): { queue: string[]; tapOutput: () => string } {
  const queue: string[] = []
  return { queue, tapOutput: () => queue.shift() ?? '' }
}

/** A producer whose cancel settles it as killed, so teardown completes. */
function cooperative({ kind = 'bash', label = 'sleep 60', ...overrides }: Partial<Omit<JobStart, 'run'>> = {}) {
  let settle!: (outcome: JobOutcome) => void
  const cancels: (string | undefined)[] = []
  const spec: JobStart = {
    kind,
    label,
    ...overrides,
    run: () => ({
      cancel(reason) { cancels.push(reason); settle({ status: 'killed' }) },
      done: new Promise<JobOutcome>((resolve) => { settle = resolve }),
    }),
  }
  return { spec, cancels }
}

/** An in-memory complete-output stream over one ASCII text, read as byte-offset pages. */
function paged(text: string, readPage?: JobOutputStream['readPage']): { stream: JobOutputStream; reads: [number, number][] } {
  const reads: [number, number][] = []
  const stream: JobOutputStream = {
    totalBytes: () => text.length,
    readPage(offsetBytes, maxBytes) {
      if (readPage !== undefined) return readPage(offsetBytes, maxBytes)
      reads.push([offsetBytes, maxBytes])
      const end = Math.min(text.length, offsetBytes + maxBytes)
      return Promise.resolve({ text: text.slice(offsetBytes, end), nextOffsetBytes: end, totalBytes: text.length })
    },
  }
  return { stream, reads }
}

async function harness(config: JobsConfig = {}) {
  const ctx = new Context()
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalJobRegistry, config)
  ctx.jobs.attachController('test-controller')
  return ctx
}

/**
 * Attach a job controller the way `tool-jobs` does: from a plugin whose own
 * `inject` resolves `ctx.jobs`, so the service method binds to the REGISTERING
 * context and the controller files into that context's scope layer. Reading the
 * service off a bare scoped context instead throws `cannot get property "jobs"
 * without inject`, which is the same rule the shipped plugin obeys.
 * @param ctx - the context whose scope should own the controller.
 */
async function attachControllerIn(ctx: Context): Promise<void> {
  await ctx.plugin({
    inject: ['jobs'],
    apply(pluginCtx: Context) { pluginCtx.jobs.attachController('tool-jobs') },
  })
}

/** Let the settlement continuation (a `done.then`) run. */
const tick = () => new Promise<void>(r => setTimeout(r, 0))

/** Inspect the internal resolver registry to pin bounded retention while a job stays live. */
function waitResolverCount(ctx: Context, id: JobId): number {
  const service = ctx.jobs as unknown as { store: Map<JobId, { waitResolvers: Set<() => void> }> }
  const job = service.store.get(id)
  if (job === undefined) throw new Error(`missing test job ${id}`)
  return job.waitResolvers.size
}

describe('LocalJobRegistry.start', () => {
  it('preserves the SessionId brand on public owner snapshots', () => {
    expectTypeOf<JobSnapshot['ownerSession']>().toEqualTypeOf<SessionId | undefined>()
  })

  it('refuses to register while no job controller serves the owner', async () => {
    const ctx = new Context()
    await ctx.plugin(LocalJobRegistry)
    expect(() => ctx.jobs.start(producer().spec))
      .toThrow('background jobs unavailable: no job controller serves this agent (load @deepseek-ai/dsh-tool-jobs in its composition)')
  })

  it('refuses an owner whose own composition attaches no controller', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LocalJobRegistry)
    // Two standing preset mounts over one registry; only the first loads the
    // job controls. The second must not inherit the first's open gate.
    const withControls = createScope(ctx, {})
    const withoutControls = createScope(ctx, {})
    await attachControllerIn(withControls.ctx)

    const served = stubAgent(ctx, 'served', scopeOf(withControls.ctx))
    const unserved = stubAgent(ctx, 'unserved', scopeOf(withoutControls.ctx))
    ctx.agents.register(served)
    ctx.agents.register(unserved)

    expect(() => ctx.jobs.start(producer({ owner: served }).spec)).not.toThrow()
    expect(() => ctx.jobs.start(producer({ owner: unserved }).spec))
      .toThrow('no job controller serves this agent')
    // An unowned producer has no chain to walk, so only a global controller serves it.
    expect(() => ctx.jobs.start(producer().spec))
      .toThrow('no job controller serves this agent')
  })

  it('lets a controller attached without a scope serve every owner', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LocalJobRegistry)
    // The host-plane composition's own controls: no scope, so the global layer
    // holds them and every owner's read includes it.
    await attachControllerIn(ctx)
    const scoped = stubAgent(ctx, 'scoped', scopeOf(createScope(ctx, {}).ctx))
    ctx.agents.register(scoped)

    expect(() => ctx.jobs.start(producer({ owner: scoped }).spec)).not.toThrow()
    expect(() => ctx.jobs.start(producer().spec)).not.toThrow()
  })

  it('rejects an empty kind, empty label, and invalid output limit', async () => {
    const ctx = await harness()
    expect(() => ctx.jobs.start(producer({ kind: '' as JobKind }).spec)).toThrow('invalid job kind')
    expect(() => ctx.jobs.start(producer({ label: '' }).spec)).toThrow('invalid job label')
    expect(() => ctx.jobs.start(producer({ outputLimitBytes: 0 }).spec)).toThrow('outputLimitBytes')
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid maxConcurrentJobsPerOwner config: %s',
    async (maxConcurrentJobsPerOwner) => {
      const ctx = new Context()
      await expect(ctx.plugin(LocalJobRegistry, { maxConcurrentJobsPerOwner }))
        .rejects.toThrow()
    },
  )

  it('accepts the largest safe integer limit', async () => {
    const ctx = await harness({ maxConcurrentJobsPerOwner: Number.MAX_SAFE_INTEGER })
    expect(ctx.jobs).toBeInstanceOf(LocalJobRegistry)
  })

  it('defaults each owner bucket to ten active jobs', async () => {
    const ctx = await harness()
    const live = Array.from({ length: 10 }, () => producer())
    for (const job of live) ctx.jobs.start(job.spec)

    const blocked = producer()
    const run = vi.fn(() => blocked.spec.run())
    expect(() => ctx.jobs.start({ ...blocked.spec, run }))
      .toThrow('background job limit reached for this owner (limit: 10)')
    expect(run).not.toHaveBeenCalled()
    for (const job of live) job.settle({ status: 'completed' })
  })

  it('rejects before producer start and id allocation, then admits immediately after settlement', async () => {
    const ctx = await harness({ maxConcurrentJobsPerOwner: 1 })
    const first = producer()
    expect(ctx.jobs.start(first.spec)).toBe('bash-1')

    const blocked = producer()
    const run = vi.fn(() => blocked.spec.run())
    expect(() => ctx.jobs.start({ ...blocked.spec, run }))
      .toThrow('use job_kill to stop an unneeded job, wait for it to finish, then retry')
    expect(run).not.toHaveBeenCalled()

    first.settle({ status: 'completed' })
    await tick()
    expect(ctx.jobs.start(blocked.spec)).toBe('bash-2')
  })

  it('keeps a stopping job in the bucket until producer settlement', async () => {
    const ctx = await harness({ maxConcurrentJobsPerOwner: 1 })
    const first = producer()
    const id = ctx.jobs.start(first.spec)
    expect(ctx.jobs.kill(id)).toBe('requested')

    const replacement = producer()
    expect(() => ctx.jobs.start(replacement.spec)).toThrow('(limit: 1)')

    first.settle({ status: 'killed' })
    await tick()
    expect(ctx.jobs.start(replacement.spec)).toBe('bash-2')
  })

  it.each(['completed', 'killed', 'failed'] as const)(
    'releases the bucket after a %s terminal outcome',
    async (status) => {
      const ctx = await harness({ maxConcurrentJobsPerOwner: 1 })
      const first = producer()
      ctx.jobs.start(first.spec)
      first.settle({ status })
      await tick()
      expect(() => ctx.jobs.start(producer().spec)).not.toThrow()
    },
  )

  it('isolates exact owners, replacement objects with the same session id, and the unowned bucket', async () => {
    const ctx = await harness({ maxConcurrentJobsPerOwner: 1 })
    const oldOwner = stubAgent(ctx, 'shared-session')
    const detachOld = ctx.agents.register(oldOwner)
    const oldTask = producer({ owner: oldOwner })
    ctx.jobs.start(oldTask.spec)

    const otherOwner = stubAgent(ctx, 'other-session')
    ctx.agents.register(otherOwner)
    expect(() => ctx.jobs.start(producer({ owner: otherOwner }).spec)).not.toThrow()

    detachOld()
    const replacement = stubAgent(ctx, 'shared-session')
    ctx.agents.register(replacement)
    expect(() => ctx.jobs.start(producer({ owner: replacement }).spec)).not.toThrow()

    ctx.jobs.start(producer().spec)
    expect(() => ctx.jobs.start(producer().spec)).toThrow('(limit: 1)')
    expect(() => ctx.jobs.start(producer({ owner: oldOwner }).spec))
      .toThrow('is not the registered agent instance')

    oldTask.settle({ status: 'completed' })
    await tick()
    await disposeAgentScope(oldOwner)
  })

  it('issues kind-prefixed ids from per-kind counters', async () => {
    const ctx = await harness()
    expect(ctx.jobs.start(producer().spec)).toBe('bash-1')
    expect(ctx.jobs.start(producer().spec)).toBe('bash-2')
    expect(ctx.jobs.start(producer({ kind: 'subagent' }).spec)).toBe('subagent-1')
    expect(ctx.jobs.start(producer({ kind: 'workflow' }).spec)).toBe('workflow-1')
  })
})

describe('LocalJobRegistry reads and settlement', () => {
  it('stream kinds read a consuming delta; terminal reads mark reported', async () => {
    const ctx = await harness()
    const chunks = ['first', '', 'rest']
    const p = producer({ readOutput: () => chunks.shift() ?? '' })
    const id = ctx.jobs.start(p.spec)

    expect(ctx.jobs.read(id)).toMatchObject({ text: 'first', snapshot: { status: 'running', reported: false } })
    expect(ctx.jobs.read(id).text).toBe('')

    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    const read = ctx.jobs.read(id)
    expect(read.text).toBe('rest')
    expect(read.snapshot).toMatchObject({ status: 'completed', detail: 'exit code: 0', reported: true })
    expect(read.snapshot.finishedAt).toBeTypeOf('number')
  })

  it('projects a producer-owned model output limit into reads and snapshots', async () => {
    const ctx = await harness()
    const p = producer({ outputLimitBytes: 64, readOutput: () => 'delta' })
    const id = ctx.jobs.start(p.spec)
    expect(ctx.jobs.read(id)).toMatchObject({
      text: 'delta', snapshot: { outputLimitBytes: 64 },
    })
    expect(ctx.jobs.get(id)).toMatchObject({ outputLimitBytes: 64 })
  })

  it('final-output kinds read empty while live, the outcome output idempotently once settled', async () => {
    const ctx = await harness()
    const p = producer({ kind: 'subagent', label: 'research job' })
    const id = ctx.jobs.start(p.spec)

    expect(ctx.jobs.read(id)).toMatchObject({ text: '', snapshot: { status: 'running' } })

    p.settle({ status: 'completed', output: 'final answer' })
    await tick()
    expect(ctx.jobs.read(id).text).toBe('final answer')
    expect(ctx.jobs.read(id).text).toBe('final answer') // idempotent, not consumed
  })

  it('reports emittedChars for stream reads and omits it for final-output-only jobs', async () => {
    const ctx = await harness()
    const streamed = producer({ readOutput: () => 'ab' })
    const streamedId = ctx.jobs.start(streamed.spec)
    expect(ctx.jobs.read(streamedId)).toMatchObject({ text: 'ab', emittedChars: 2 })
    expect(ctx.jobs.read(streamedId).emittedChars).toBe(4)

    const final = producer({ kind: 'subagent' })
    const finalId = ctx.jobs.start(final.spec)
    expect('emittedChars' in ctx.jobs.read(finalId)).toBe(false)
    final.settle({ status: 'completed' })
    streamed.settle({ status: 'completed' })
  })

  it('a settled job without output reads as empty text', async () => {
    const ctx = await harness()
    const p = producer({ kind: 'subagent' })
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'failed', detail: 'max-tokens' })
    await tick()
    expect(ctx.jobs.read(id)).toMatchObject({ text: '', snapshot: { status: 'failed', detail: 'max-tokens' } })
  })

  it('throws for unknown job ids', async () => {
    const ctx = await harness()
    expect(() => ctx.jobs.read(JobId('bash-99'))).toThrow('unknown job bash-99')
  })

  it('notifies onJobDone once per job with containment across listeners', async () => {
    const ctx = await harness()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const seen: JobSnapshot[] = []
    ctx.jobs.onJobDone(() => { throw new Error('listener boom') })
    ctx.jobs.onJobDone(snapshot => void seen.push(snapshot))

    const p = producer()
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()

    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ id, status: 'completed', reported: false })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('listener boom'))
  })

  it('contains a rejecting onJobDone listener without starving later listeners', async () => {
    const ctx = await harness()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const seen: JobId[] = []
    ctx.jobs.onJobDone(async () => { throw new Error('async listener boom') })
    ctx.jobs.onJobDone(snapshot => void seen.push(snapshot.id))

    const p = producer()
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()

    expect(seen).toEqual([id])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('onJobDone listener rejected'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('async listener boom'))
  })

  it("contains rejection from the producer's done promise as a failed outcome (producer contract violation)", async () => {
    const ctx = await harness()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const p = producer()
    const id = ctx.jobs.start(p.spec)
    p.reject(new Error('transport exploded'))
    await tick()

    expect(ctx.jobs.read(id).snapshot).toMatchObject({ status: 'failed', detail: 'Error: transport exploded' })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('producer contract violation'))
  })

  it('unregisters onJobDone listeners with the contributing fiber (HMR safety)', async () => {
    const ctx = await harness()
    const seen: string[] = []
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      inner.jobs.onJobDone(snapshot => void seen.push(snapshot.id))
    }, { inject: ['jobs'] }))
    await fiber.dispose()
    // The returned disposer detaches too (the non-fiber path).
    const detach = ctx.jobs.onJobDone(snapshot => void seen.push(snapshot.id))
    detach()

    const p = producer()
    ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
    expect(seen).toEqual([])
  })
})

describe('LocalJobRegistry.follow', () => {
  it('reads the ring non-consumingly at independent offsets', async () => {
    const ctx = await harness()
    const tap = tapSource()
    const p = producer({ tapOutput: tap.tapOutput })
    const id = ctx.jobs.start(p.spec)
    tap.queue.push('hello ')
    expect(ctx.jobs.follow(id)).toMatchObject({ text: 'hello ', nextOffsetBytes: 6, truncated: false, totalBytes: 6 })
    tap.queue.push('world')
    // A second follower from zero sees both chunks; the first offset is untouched.
    expect(ctx.jobs.follow(id, 0)).toMatchObject({ text: 'hello world', truncated: false, totalBytes: 11 })
    expect(ctx.jobs.follow(id, 6)).toMatchObject({ text: 'world', truncated: false })
    expect(ctx.jobs.follow(id, 11)).toMatchObject({ text: '', truncated: false })
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    await ctx.fiber.dispose()
  })

  it('keeps the consuming model read independent of followers', async () => {
    const ctx = await harness()
    const tap = tapSource()
    const p = producer({ tapOutput: tap.tapOutput })
    const id = ctx.jobs.start(p.spec)

    // A viewer polls after every chunk the producer emits.
    let seen = ''
    for (let index = 0; index < 10; index += 1) {
      tap.queue.push(`chunk-${index};`)
      seen += `chunk-${index};`
      expect(ctx.jobs.follow(id).text).toBe(seen)
    }
    // The viewer drained nothing from the model: its next read returns every unread byte.
    expect(ctx.jobs.read(id)).toMatchObject({ text: seen, emittedChars: 80 })

    // Polling between two model reads leaves each read its own incremental delta.
    tap.queue.push('alpha', 'beta')
    expect(ctx.jobs.follow(id, 80).text).toBe('alphabeta')
    expect(ctx.jobs.read(id).text).toBe('alphabeta')
    tap.queue.push('gamma')
    expect(ctx.jobs.follow(id, 89).text).toBe('gamma')
    expect(ctx.jobs.read(id).text).toBe('gamma')
    expect(ctx.jobs.read(id).text).toBe('')
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    await ctx.fiber.dispose()
  })

  it('adopts a tap that a producer exposes after registration', async () => {
    const ctx = await harness()
    const p = producer()
    const hooks = p.spec.run()
    const id = ctx.jobs.start(p.spec)

    // Until the producer has a second cursor (its process is still being
    // prepared), a viewer sees nothing.
    expect(ctx.jobs.follow(id).text).toBe('')
    let pending = 'published later;'
    hooks.tapOutput = () => {
      const text = pending
      pending = ''
      return text
    }
    expect(ctx.jobs.follow(id).text).toBe('published later;')
    // From then on the model reads from the ring like for any tap producer.
    expect(ctx.jobs.read(id).text).toBe('published later;')
    expect(ctx.jobs.read(id).text).toBe('')
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    await ctx.fiber.dispose()
  })

  it('leaves the consuming cursor to the model while a tap offers no cursor yet', async () => {
    const ctx = await harness()
    let buffer = ''
    const readOutput = vi.fn(() => { const delta = buffer; buffer = ''; return delta })
    const tapOutput = vi.fn((): string | undefined => undefined)
    const p = producer({ tapOutput, readOutput })
    const id = ctx.jobs.start(p.spec)
    buffer = 'consuming'
    // No cursor from the tap: a viewer pumps nothing and sees nothing.
    expect(ctx.jobs.follow(id).text).toBe('')
    expect(tapOutput).toHaveBeenCalledTimes(1)
    // The model's read falls back to the producer's consuming cursor.
    expect(ctx.jobs.read(id)).toMatchObject({ text: 'consuming', emittedChars: 9 })
    expect(readOutput).toHaveBeenCalledTimes(1)
    expect(ctx.jobs.follow(id).text).toBe('consuming')
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    await ctx.fiber.dispose()
  })

  it('stops one pump at the first undefined tap answer and keeps what it took', async () => {
    const ctx = await harness()
    const answers: (string | undefined)[] = ['ab', undefined, 'cd']
    const p = producer({ tapOutput: () => answers.shift() })
    const id = ctx.jobs.start(p.spec)
    expect(ctx.jobs.follow(id)).toMatchObject({ text: 'ab', totalBytes: 2, nextOffsetBytes: 2 })
    // The next pump resumes where the tap left off.
    expect(ctx.jobs.follow(id, 2)).toMatchObject({ text: 'cd', totalBytes: 4, nextOffsetBytes: 4 })
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    await ctx.fiber.dispose()
  })

  it('never pumps a consuming producer: the ring receives only what the model reads', async () => {
    const ctx = await harness()
    let buffer = ''
    const readOutput = vi.fn(() => { const delta = buffer; buffer = ''; return delta })
    const p = producer({ readOutput })
    const id = ctx.jobs.start(p.spec)
    buffer = 'model-only'
    expect(ctx.jobs.follow(id)).toMatchObject({ text: '', totalBytes: 0 })
    expect(readOutput).not.toHaveBeenCalled()
    expect(ctx.jobs.read(id)).toMatchObject({ text: 'model-only', emittedChars: 10 })
    expect(ctx.jobs.follow(id)).toMatchObject({ text: 'model-only', totalBytes: 10 })
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    await ctx.fiber.dispose()
  })

  it('bounds the ring and flags truncation beyond the retained window', async () => {
    const ctx = await harness({ followRingBytes: 10 })
    const tap = tapSource()
    const p = producer({ tapOutput: tap.tapOutput })
    const id = ctx.jobs.start(p.spec)
    tap.queue.push('0123456789ABCDEF')
    const first = ctx.jobs.follow(id)
    expect(first).toMatchObject({ text: '6789ABCDEF', truncated: true, totalBytes: 16, nextOffsetBytes: 16 })
    // Offsets inside the retained window read cleanly; before it, clamped.
    expect(ctx.jobs.follow(id, 6).text).toBe('6789ABCDEF')
    expect(ctx.jobs.follow(id, 0)).toMatchObject({ text: '6789ABCDEF', truncated: true })
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    await ctx.fiber.dispose()
  })

  it('drops whole leading chunks before splitting the new head', async () => {
    const ctx = await harness({ followRingBytes: 10 })
    const tap = tapSource()
    const p = producer({ tapOutput: tap.tapOutput })
    const id = ctx.jobs.start(p.spec)
    tap.queue.push('aaaa')
    expect(ctx.jobs.follow(id).text).toBe('aaaa')
    // Dropping the 4-byte 'aaaa' chunk whole still leaves 2 bytes over the
    // cap, so the 12-byte head splits: only its last 10 bytes stay retained.
    tap.queue.push('bbbbbbbbcccc')
    const second = ctx.jobs.follow(id, 4)
    expect(second).toMatchObject({ text: 'bbbbbbcccc', truncated: true, totalBytes: 16, nextOffsetBytes: 16 })
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    await ctx.fiber.dispose()
  })

  it('drains every pending tap chunk in one pump', async () => {
    const ctx = await harness()
    const tap = tapSource()
    const p = producer({ tapOutput: tap.tapOutput })
    const id = ctx.jobs.start(p.spec)
    tap.queue.push('one', 'two')
    expect(ctx.jobs.follow(id)).toMatchObject({ text: 'onetwo', totalBytes: 6, nextOffsetBytes: 6 })
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    await ctx.fiber.dispose()
  })

  it('bounds one pump to 128 tap chunks, so a constant tap cannot spin', async () => {
    const ctx = await harness()
    const p = producer({ tapOutput: () => 'ab' })
    const id = ctx.jobs.start(p.spec)
    expect(ctx.jobs.follow(id)).toMatchObject({ text: 'ab'.repeat(128), totalBytes: 256, nextOffsetBytes: 256 })
    expect(ctx.jobs.follow(id, 256)).toMatchObject({ text: 'ab'.repeat(128), totalBytes: 512 })
    expect(ctx.jobs.read(id)).toMatchObject({ text: 'ab'.repeat(384), emittedChars: 768 })
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    await ctx.fiber.dispose()
  })

  it('refuses an incoherent offset and an unknown job', async () => {
    const ctx = await harness()
    const p = producer()
    const id = ctx.jobs.start(p.spec)
    expect(() => ctx.jobs.follow(id, -1)).toThrow('invalid follow offset')
    expect(() => ctx.jobs.follow(id, 1.5)).toThrow('invalid follow offset')
    expect(() => ctx.jobs.follow(JobId('nope-1'))).toThrow()
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    await ctx.fiber.dispose()
  })

  it('serves final-output kinds an empty live ring', async () => {
    const ctx = await harness()
    const p = producer({ kind: 'subagent' })
    const id = ctx.jobs.start(p.spec)
    expect(ctx.jobs.follow(id)).toMatchObject({ text: '', totalBytes: 0 })
    p.settle({ status: 'completed', output: 'done' })
    await tick()
    await ctx.fiber.dispose()
  })
})

const LOSS_NOTICE = '[some output was dropped from memory; the complete output can be extracted to a file with job_output (extract: true)]'

describe('LocalJobRegistry tap reads', () => {
  it("serves the model's read at its own cursor and reports the ring total", async () => {
    const ctx = await harness()
    const tap = tapSource()
    const p = producer({ tapOutput: tap.tapOutput })
    const id = ctx.jobs.start(p.spec)
    tap.queue.push('al', 'pha')
    // A viewer's poll pumps every pending chunk into the ring first.
    expect(ctx.jobs.follow(id).text).toBe('alpha')
    expect(ctx.jobs.read(id)).toMatchObject({ text: 'alpha', emittedChars: 5 })
    expect(ctx.jobs.read(id)).toMatchObject({ text: '', emittedChars: 5 })
    tap.queue.push('beta')
    expect(ctx.jobs.read(id)).toMatchObject({ text: 'beta', emittedChars: 9 })

    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    tap.queue.push('tail')
    const terminal = ctx.jobs.read(id)
    expect(terminal).toMatchObject({ text: 'tail', emittedChars: 13 })
    expect(terminal.snapshot).toMatchObject({ status: 'completed', reported: true })
  })

  it('adds the loss notice on its own line when the cursor slid before the retained window', async () => {
    const ctx = await harness({ followRingBytes: 5 })
    const tap = tapSource()
    const p = producer({ tapOutput: tap.tapOutput })
    const id = ctx.jobs.start(p.spec)
    tap.queue.push('aaaaa', 'bbbbb')
    expect(ctx.jobs.read(id)).toMatchObject({ text: `bbbbb\n${LOSS_NOTICE}`, emittedChars: 10 })
    // The notice is part of that one delta: the next read is empty.
    expect(ctx.jobs.read(id).text).toBe('')
    p.settle({ status: 'completed', detail: 'exit code: 0' })
  })

  it('adds no blank line before the notice when the window ends with a newline', async () => {
    const ctx = await harness({ followRingBytes: 5 })
    const tap = tapSource()
    const p = producer({ tapOutput: tap.tapOutput })
    const id = ctx.jobs.start(p.spec)
    // 5 + 3 units in a 5-unit ring drop the first 3: 'aabb\n' is retained.
    tap.queue.push('aaaaa', 'bb\n')
    expect(ctx.jobs.read(id).text).toBe(`aabb\n${LOSS_NOTICE}`)
    p.settle({ status: 'completed', detail: 'exit code: 0' })
  })

  it('does not repeat a producer loss notice already in the window', async () => {
    const ctx = await harness({ followRingBytes: 60 })
    const tap = tapSource()
    const p = producer({ tapOutput: tap.tapOutput })
    const id = ctx.jobs.start(p.spec)
    const producerNotice = '[some output was dropped from memory by the producer]\n'
    tap.queue.push('x'.repeat(40), producerNotice)
    // The 60-unit ring dropped the first 34 units, so 6 x's remain ahead of the notice.
    expect(ctx.jobs.read(id).text).toBe('x'.repeat(60 - producerNotice.length).concat(producerNotice))
    p.settle({ status: 'completed', detail: 'exit code: 0' })
  })

  it('adds no notice while the cursor stays inside the retained window', async () => {
    const ctx = await harness({ followRingBytes: 5 })
    const tap = tapSource()
    const p = producer({ tapOutput: tap.tapOutput })
    const id = ctx.jobs.start(p.spec)
    tap.queue.push('aaaaa')
    expect(ctx.jobs.read(id).text).toBe('aaaaa')
    // The ring dropped everything before 'bbbbb', but the model had read it all.
    tap.queue.push('bbbbb')
    expect(ctx.jobs.read(id)).toMatchObject({ text: 'bbbbb', emittedChars: 10 })
    expect(ctx.jobs.follow(id)).toMatchObject({ text: 'bbbbb', truncated: true })
    p.settle({ status: 'completed', detail: 'exit code: 0' })
  })
})

describe('LocalJobRegistry foreground jobs', () => {
  const foreground = { foreground: true as const, toolCall: { callId: 'call-1' }, cwd: '/work' }

  it('never counts or refuses a foreground record at the active-job cap', async () => {
    const ctx = await harness({ maxConcurrentJobsPerOwner: 1 })
    const first = producer(foreground)
    expect(ctx.jobs.start(first.spec)).toBe('bash-1')
    // A foreground record holds no capacity against an ordinary job.
    const ordinary = producer()
    expect(ctx.jobs.start(ordinary.spec)).toBe('bash-2')
    // A full bucket still admits foreground records.
    const second = producer(foreground)
    expect(ctx.jobs.start(second.spec)).toBe('bash-3')
    expect(() => ctx.jobs.start(producer().spec)).toThrow('(limit: 1)')
    ordinary.settle({ status: 'completed' })
    first.settle({ status: 'completed' })
    second.settle({ status: 'completed' })
  })

  it('counts a promoted foreground record toward the cap', async () => {
    const ctx = await harness({ maxConcurrentJobsPerOwner: 1 })
    const promoted = producer(foreground)
    const id = ctx.jobs.start(promoted.spec)
    ctx.jobs.promote(id)
    expect(() => ctx.jobs.start(producer().spec)).toThrow('(limit: 1)')
    // Foreground records remain exempt while the promoted one holds the slot.
    const exempt = producer(foreground)
    expect(ctx.jobs.start(exempt.spec)).toBe('bash-2')
    promoted.settle({ status: 'completed' })
    exempt.settle({ status: 'completed' })
  })

  it('never announces a foreground settlement while observers and waiters still see it', async () => {
    const ctx = await harness()
    const done: JobId[] = []
    const changes: (string | undefined)[] = []
    ctx.jobs.onJobDone(snapshot => void done.push(snapshot.id))
    ctx.jobs.onJobsChanged(owner => void changes.push(owner?.id))
    const p = producer(foreground)
    const id = ctx.jobs.start(p.spec)
    changes.length = 0

    const wait = ctx.jobs.wait(id, 5_000)
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    expect(done).toEqual([])
    expect(changes).toEqual([undefined])
    expect(await wait).toMatchObject({ id, status: 'completed', reported: true })
    // Retained after settlement so its complete output stays readable.
    expect(ctx.jobs.list()).toMatchObject([{ id, status: 'completed', foreground: true }])
  })

  it('carries the foreground flag, tool call, working directory, exit code, and signal in snapshots', async () => {
    const ctx = await harness()
    const exited = producer({ ...foreground, toolCall: { callId: 'call-7' }, cwd: '/repo' })
    const exitedId = ctx.jobs.start(exited.spec)
    expect(ctx.jobs.get(exitedId)).toMatchObject({ foreground: true, toolCall: { callId: 'call-7' }, cwd: '/repo' })
    expect(ctx.jobs.get(exitedId)).not.toHaveProperty('exitCode')
    expect(ctx.jobs.get(exitedId)).not.toHaveProperty('signal')
    exited.settle({ status: 'completed', detail: 'exit code: 0', exitCode: 0, signal: null })
    await tick()
    expect(ctx.jobs.get(exitedId)).toMatchObject({ foreground: true, toolCall: { callId: 'call-7' }, cwd: '/repo', exitCode: 0, signal: null })

    const signaled = producer({ foreground: true })
    const signaledId = ctx.jobs.start(signaled.spec)
    signaled.settle({ status: 'killed', detail: 'signal: SIGTERM', exitCode: null, signal: 'SIGTERM' })
    const plain = producer({ foreground: true })
    const plainId = ctx.jobs.start(plain.spec)
    plain.settle({ status: 'failed', detail: 'max-tokens' })
    await tick()
    expect(ctx.jobs.get(signaledId)).toMatchObject({ exitCode: null, signal: 'SIGTERM' })
    expect(ctx.jobs.get(plainId)).not.toHaveProperty('exitCode')
    expect(ctx.jobs.get(plainId)).not.toHaveProperty('signal')
    // A snapshot never aliases registry state: each tool call is a fresh copy.
    expect(ctx.jobs.get(exitedId).toolCall).not.toBe(ctx.jobs.get(exitedId).toolCall)
  })

  it('keeps at most 50 settled foreground records per owner, dropping the oldest by finishedAt', async () => {
    const ctx = await harness()
    let now = 1_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)

    for (let index = 0; index < 50; index += 1) {
      now = 1_000 + index
      const settled = producer({ foreground: true })
      ctx.jobs.start(settled.spec)
      now = 2_000 + index
      settled.settle({ status: 'completed' })
      await tick()
    }
    expect(ctx.jobs.list()).toHaveLength(50)

    // Each observer notification reports the visible-set size at that commit.
    const sizes: number[] = []
    ctx.jobs.onJobsChanged(() => void sizes.push(ctx.jobs.list().length))
    // This record started first but settled last: finishedAt decides, not startedAt.
    now = 0
    const latest = producer({ foreground: true })
    const latestId = ctx.jobs.start(latest.spec)
    now = 9_999
    latest.settle({ status: 'completed' })
    await tick()
    clock.mockRestore()

    const ids = ctx.jobs.list().map(job => job.id)
    expect(ids).toHaveLength(50)
    expect(ids).not.toContain('bash-1')
    expect(ids[0]).toBe('bash-2')
    expect(ids).toContain(latestId)
    // Registration, then one notification covering both the settlement and the removal.
    expect(sizes).toEqual([51, 50])
  })

  it('breaks a finishedAt tie by startedAt', async () => {
    const ctx = await harness()
    let now = 0
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)

    for (let index = 0; index < 49; index += 1) {
      now = 1_000 + index
      const filler = producer({ foreground: true })
      ctx.jobs.start(filler.spec)
      now = 3_000 + index
      filler.settle({ status: 'completed' })
      await tick()
    }
    now = 20
    const laterStart = producer({ foreground: true })
    const laterStartId = ctx.jobs.start(laterStart.spec)
    now = 500
    laterStart.settle({ status: 'completed' })
    await tick()
    now = 10
    const earlierStart = producer({ foreground: true })
    const earlierStartId = ctx.jobs.start(earlierStart.spec)
    now = 500
    earlierStart.settle({ status: 'completed' })
    await tick()
    clock.mockRestore()

    // Both settled at 500; the one that started earlier is the older record.
    const ids = ctx.jobs.list().map(job => job.id)
    expect(ids).toHaveLength(50)
    expect(ids).toContain(laterStartId)
    expect(ids).not.toContain(earlierStartId)
  })

  it('trims per exact owner and never a live or non-foreground record', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'fg-owner')
    ctx.agents.register(owner)
    const bystander = stubAgent(ctx, 'bystander')
    ctx.agents.register(bystander)
    const live = cooperative({ ...foreground, owner })
    const liveId = ctx.jobs.start(live.spec)
    const ordinary = cooperative({ owner })
    const ordinaryId = ctx.jobs.start(ordinary.spec)
    const unowned = producer({ foreground: true })
    const unownedId = ctx.jobs.start(unowned.spec)
    unowned.settle({ status: 'completed' })
    const foreign = producer({ foreground: true, owner: bystander })
    const foreignId = ctx.jobs.start(foreign.spec)
    foreign.settle({ status: 'completed' })
    await tick()

    for (let index = 0; index < 51; index += 1) {
      const settled = producer({ foreground: true, owner })
      ctx.jobs.start(settled.spec)
      settled.settle({ status: 'completed' })
      await tick()
    }

    // A listing shows caller-owned plus unowned jobs: 50 retained, the live
    // foreground record, the ordinary job, and the unowned one.
    const owned = ctx.jobs.list(owner)
    expect(owned.filter(job => job.ownerSession === owner.id).map(job => job.id)).toHaveLength(52)
    expect(owned.map(job => job.id)).toContain(liveId)
    expect(owned.map(job => job.id)).toContain(ordinaryId)
    expect(ctx.jobs.list(bystander).map(job => job.id)).toEqual([unownedId, foreignId])
    expect(ctx.jobs.list().map(job => job.id)).toEqual([unownedId])
    await disposeAgentScope(owner)
    await disposeAgentScope(bystander)
  })

  it('cancels and drops a live foreground record when its owner disposes', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'fg-owner')
    ctx.agents.register(owner)
    const live = cooperative({ ...foreground, owner })
    ctx.jobs.start(live.spec)
    const settled = producer({ foreground: true, owner })
    ctx.jobs.start(settled.spec)
    settled.settle({ status: 'completed' })
    await tick()

    await disposeAgentScope(owner)
    expect(live.cancels).toEqual(['owner disposed'])
    expect(ctx.jobs.list(owner).map(job => job.id)).toEqual([])
  })

  it('cancels a live foreground record when the service disposes', async () => {
    const ctx = await harness()
    const done: JobId[] = []
    ctx.jobs.onJobDone(snapshot => void done.push(snapshot.id))
    const live = cooperative(foreground)
    ctx.jobs.start(live.spec)
    const settled = producer(foreground)
    ctx.jobs.start(settled.spec)
    settled.settle({ status: 'completed' })
    await tick()

    await ctx.fiber.dispose()
    expect(live.cancels).toEqual(['jobs service disposed'])
    expect(done).toEqual([])
    expect(ctx.get('jobs')).toBeUndefined()
  })
})

describe('LocalJobRegistry.promote', () => {
  it('clears the foreground flag under the same id, notifies observers, and lets the settlement announce', async () => {
    const ctx = await harness()
    const done: JobSnapshot[] = []
    const changes: (string | undefined)[] = []
    ctx.jobs.onJobDone(snapshot => void done.push(snapshot))
    ctx.jobs.onJobsChanged(owner => void changes.push(owner?.id))
    const p = producer({ foreground: true, toolCall: { callId: 'call-9' }, cwd: '/repo' })
    const id = ctx.jobs.start(p.spec)
    changes.length = 0

    ctx.jobs.promote(id)
    expect(ctx.jobs.get(id)).toMatchObject({ id, status: 'running', toolCall: { callId: 'call-9' }, cwd: '/repo' })
    expect(ctx.jobs.get(id)).not.toHaveProperty('foreground')
    expect(changes).toEqual([undefined])

    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()
    expect(done).toMatchObject([{ id, status: 'completed' }])
    expect(done[0]).not.toHaveProperty('foreground')
  })

  it('is idempotent: a second call changes nothing and notifies nobody', async () => {
    const ctx = await harness()
    const changes: (string | undefined)[] = []
    ctx.jobs.onJobsChanged(owner => void changes.push(owner?.id))
    const p = producer({ foreground: true })
    const id = ctx.jobs.start(p.spec)
    changes.length = 0

    ctx.jobs.promote(id)
    ctx.jobs.promote(id)
    expect(changes).toEqual([undefined])

    // An ordinary job is not promotable either: nothing to clear.
    const ordinary = producer()
    const ordinaryId = ctx.jobs.start(ordinary.spec)
    changes.length = 0
    ctx.jobs.promote(ordinaryId)
    expect(changes).toEqual([])
    p.settle({ status: 'completed' })
    ordinary.settle({ status: 'completed' })
  })

  it('promotes a settled foreground record without replaying a completion notice', async () => {
    const ctx = await harness()
    const done: JobId[] = []
    ctx.jobs.onJobDone(snapshot => void done.push(snapshot.id))
    const p = producer({ foreground: true })
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()

    ctx.jobs.promote(id)
    expect(ctx.jobs.get(id)).toMatchObject({ id, status: 'completed' })
    expect(ctx.jobs.get(id)).not.toHaveProperty('foreground')
    expect(done).toEqual([])
  })

  it('throws for an unknown or foreign job', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'promote-owner')
    ctx.agents.register(owner)
    const stranger = stubAgent(ctx, 'stranger')
    const id = ctx.jobs.start(cooperative({ foreground: true, owner }).spec)
    expect(() => { ctx.jobs.promote(id, stranger) }).toThrow(`job ${id} belongs to another session`)
    expect(() => { ctx.jobs.promote(id) }).toThrow('belongs to another session')
    expect(ctx.jobs.get(id, owner).foreground).toBe(true)
    expect(() => { ctx.jobs.promote(JobId('bash-99')) }).toThrow('unknown job bash-99')
    await disposeAgentScope(owner)
  })

  it('keeps a promoted record out of the foreground retention cap', async () => {
    const ctx = await harness()
    const promoted = producer({ foreground: true })
    const promotedId = ctx.jobs.start(promoted.spec)
    ctx.jobs.promote(promotedId)
    promoted.settle({ status: 'completed' })
    await tick()

    for (let index = 0; index < 51; index += 1) {
      const settled = producer({ foreground: true })
      ctx.jobs.start(settled.spec)
      settled.settle({ status: 'completed' })
      await tick()
    }
    const ids = ctx.jobs.list().map(job => job.id)
    expect(ids).toHaveLength(51)
    expect(ids).toContain(promotedId)
  })
})

describe('LocalJobRegistry.readOutputPage', () => {
  const page = { stream: 'stdout', offsetBytes: 0, maxBytes: 16 } as const

  it('returns the page a producer stream decodes, with the budget clamped to 256 KiB', async () => {
    const ctx = await harness()
    const out = paged('hello\nworld\n')
    const id = ctx.jobs.start(producer({ outputStreams: () => ({ stdout: out.stream }) }).spec)
    expect(await ctx.jobs.readOutputPage(id, undefined, { stream: 'stdout', offsetBytes: 6, maxBytes: 5 }))
      .toEqual({ text: 'world', nextOffsetBytes: 11, totalBytes: 12 })
    expect(await ctx.jobs.readOutputPage(id, undefined, { stream: 'stdout', offsetBytes: 12, maxBytes: 5 }))
      .toEqual({ text: '', nextOffsetBytes: 12, totalBytes: 12 })
    await ctx.jobs.readOutputPage(id, undefined, { stream: 'stdout', offsetBytes: 0, maxBytes: Number.MAX_SAFE_INTEGER })
    expect(out.reads).toEqual([[6, 5], [12, 5], [0, 256 * 1024]])
  })

  it('validates the stream, the offset, and the page size before touching the producer', async () => {
    const ctx = await harness()
    const out = paged('hello\n')
    const id = ctx.jobs.start(producer({ outputStreams: () => ({ stdout: out.stream }) }).spec)
    await expect(ctx.jobs.readOutputPage(id, undefined, { ...page, stream: 'stdin' as never }))
      .rejects.toThrow('invalid output stream: expected \'stdout\' or \'stderr\', got "stdin"')
    for (const offsetBytes of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(ctx.jobs.readOutputPage(id, undefined, { ...page, offsetBytes }))
        .rejects.toThrow(`invalid output offset: expected a non-negative safe integer, got ${JSON.stringify(offsetBytes)}`)
    }
    for (const maxBytes of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(ctx.jobs.readOutputPage(id, undefined, { ...page, maxBytes }))
        .rejects.toThrow(`invalid output page size: expected a positive safe integer, got ${JSON.stringify(maxBytes)}`)
    }
    expect(out.reads).toEqual([])
  })

  it('names the job and stream when no paged stream exists', async () => {
    const ctx = await harness()
    const final = producer({ kind: 'subagent' })
    const finalId = ctx.jobs.start(final.spec)
    const stdoutOnly = producer({ outputStreams: () => ({ stdout: paged('out\n').stream }) })
    const stdoutOnlyId = ctx.jobs.start(stdoutOnly.spec)
    const none = producer({ outputStreams: () => undefined })
    const noneId = ctx.jobs.start(none.spec)
    await expect(ctx.jobs.readOutputPage(finalId, undefined, page))
      .rejects.toThrow(`job ${finalId} exposes no paged stdout output`)
    await expect(ctx.jobs.readOutputPage(stdoutOnlyId, undefined, { ...page, stream: 'stderr' }))
      .rejects.toThrow(`job ${stdoutOnlyId} exposes no paged stderr output`)
    await expect(ctx.jobs.readOutputPage(noneId, undefined, page))
      .rejects.toThrow(`job ${noneId} exposes no paged stdout output`)
    final.settle({ status: 'completed' })
  })

  it('rejects a page the producer can no longer recover', async () => {
    const ctx = await harness()
    const lost = paged('', async () => null)
    const id = ctx.jobs.start(producer({ outputStreams: () => ({ stdout: lost.stream }) }).spec)
    await expect(ctx.jobs.readOutputPage(id, undefined, { ...page, offsetBytes: 4 }))
      .rejects.toThrow('output before byte 4 of job bash-1 is no longer available')
  })

  it('is fenced to the owning session and leaves every cursor untouched', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'page-owner')
    ctx.agents.register(owner)
    const stranger = stubAgent(ctx, 'stranger')
    const tap = tapSource()
    const p = producer({ owner, tapOutput: tap.tapOutput, outputStreams: () => ({ stdout: paged('out\n').stream }) })
    const id = ctx.jobs.start(p.spec)
    tap.queue.push('unread')

    expect(await ctx.jobs.readOutputPage(id, owner, page)).toEqual({ text: 'out\n', nextOffsetBytes: 4, totalBytes: 4 })
    // A paged read consumes nothing: the model's delta and the report bit are untouched.
    expect(ctx.jobs.get(id, owner).reported).toBe(false)
    expect(ctx.jobs.read(id, owner).text).toBe('unread')
    await expect(ctx.jobs.readOutputPage(id, stranger, page)).rejects.toThrow(`job ${id} belongs to another session`)
    await expect(ctx.jobs.readOutputPage(id, undefined, page)).rejects.toThrow('belongs to another session')
    await expect(ctx.jobs.readOutputPage(JobId('bash-99'), undefined, page)).rejects.toThrow('unknown job bash-99')
    p.settle({ status: 'completed' })
    await tick()
    await disposeAgentScope(owner)
  })
})

describe('LocalJobRegistry.extractOutput', () => {
  it('requires paged stdout', async () => {
    const ctx = await harness()
    const final = producer({ kind: 'subagent' })
    const finalId = ctx.jobs.start(final.spec)
    const stderrOnly = producer({ outputStreams: () => ({ stderr: paged('err\n').stream }) })
    const stderrOnlyId = ctx.jobs.start(stderrOnly.spec)
    const none = producer({ outputStreams: () => undefined })
    const noneId = ctx.jobs.start(none.spec)
    await expect(ctx.jobs.extractOutput(finalId, undefined)).rejects.toThrow(`job ${finalId} exposes no paged stdout output`)
    await expect(ctx.jobs.extractOutput(stderrOnlyId, undefined)).rejects.toThrow(`job ${stderrOnlyId} exposes no paged stdout output`)
    await expect(ctx.jobs.extractOutput(noneId, undefined)).rejects.toThrow(`job ${noneId} exposes no paged stdout output`)
    await expect(ctx.jobs.extractOutput(JobId('bash-99'), undefined)).rejects.toThrow('unknown job bash-99')
    final.settle({ status: 'completed' })
  })

  it('is fenced to the owning session', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'extract-owner')
    ctx.agents.register(owner)
    const stranger = stubAgent(ctx, 'stranger')
    const id = ctx.jobs.start(producer({ owner, outputStreams: () => ({ stdout: paged('out\n').stream }) }).spec)
    await expect(ctx.jobs.extractOutput(id, stranger)).rejects.toThrow(`job ${id} belongs to another session`)
    await expect(ctx.jobs.extractOutput(id, undefined)).rejects.toThrow('belongs to another session')
  })
})

describe('LocalJobRegistry.kill', () => {
  it('splits model kills (report claimed) from human kills (notice flows)', async () => {
    const ctx = await harness()
    const p = producer()
    const id = ctx.jobs.start(p.spec)

    // A human stop does not claim the terminal report.
    expect(ctx.jobs.kill(id, undefined, { reason: 'user pressed stop', reported: false })).toBe('requested')
    expect(ctx.jobs.get(id)).toMatchObject({ status: 'stopping', reported: false })
    p.settle({ status: 'killed', detail: 'signal: SIGTERM' })
    await tick()
    // The completion settlement owns the report now; the notice path still sees it unclaimed.
    expect(ctx.jobs.get(id)).toMatchObject({ status: 'killed', reported: false })

    // A model kill on a second job claims the report immediately.
    const second = producer()
    const id2 = ctx.jobs.start(second.spec)
    expect(ctx.jobs.kill(id2, undefined, { reason: 'no longer needed' })).toBe('requested')
    expect(ctx.jobs.get(id2)).toMatchObject({ status: 'stopping', reported: true })
    second.settle({ status: 'killed', detail: 'signal: SIGTERM' })
    await tick()

    // A human kill of an already-settled job leaves the report unclaimed,
    // and an owned job's kill walks that owner's listener scope.
    expect(ctx.jobs.kill(id, undefined, { reported: false })).toBe('already-finished')
    expect(ctx.jobs.get(id)).toMatchObject({ status: 'killed', reported: false })
    // The owner's notice walks that owner's scoped listener layer, not the global one.
    const standing = createScope(ctx, {})
    const ownedDone: JobSnapshot[] = []
    await standing.ctx.plugin({
      inject: ['jobs'],
      apply(pluginCtx: Context) {
        pluginCtx.jobs.onJobDone((snapshot) => { ownedDone.push(snapshot) })
      },
    })
    const owner = stubAgent(ctx, 'kill-owner', scopeOf(standing.ctx))
    const disposeOwner = ctx.agents.register(owner)
    const third = producer({ owner })
    const id3 = ctx.jobs.start(third.spec)
    expect(ctx.jobs.kill(id3, owner)).toBe('requested')
    third.settle({ status: 'killed', detail: 'signal: SIGTERM' })
    await tick()
    expect(ownedDone.map(snapshot => snapshot.id)).toEqual(['bash-3'])
    disposeOwner()
    await ctx.fiber.dispose()
  })
  it('cancels a live job with the forwarded reason and suppresses the notice', async () => {
    const ctx = await harness()
    const seen: JobSnapshot[] = []
    ctx.jobs.onJobDone(snapshot => void seen.push(snapshot))
    const p = producer()
    const id = ctx.jobs.start(p.spec)

    expect(ctx.jobs.kill(id, undefined, { reason: 'no longer needed' })).toBe('requested')
    expect(p.cancels).toEqual(['no longer needed'])
    expect(ctx.jobs.list()[0]).toMatchObject({ status: 'stopping', reported: true })

    p.settle({ status: 'killed' })
    await tick()
    // The listener still fires (telemetry may care), but carries reported: true
    // so the notice path suppresses its redundant "finished".
    expect(seen[0]).toMatchObject({ id, status: 'killed', reported: true })
  })

  it('reports an already-finished job instead of failing', async () => {
    const ctx = await harness()
    const p = producer()
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
    expect(ctx.jobs.kill(id)).toBe('already-finished')
  })

  it('propagates a throwing producer cancel and leaves the job untouched', async () => {
    const ctx = await harness()
    const seen: JobSnapshot[] = []
    ctx.jobs.onJobDone(snapshot => void seen.push(snapshot))
    let broken = true
    let settle!: (outcome: JobOutcome) => void
    const id = ctx.jobs.start({
      kind: 'bash',
      label: 'flaky cancel',
      run: () => ({
        cancel() { if (broken) throw new Error('cancel boom') },
        done: new Promise<JobOutcome>((res) => { settle = res }),
      }),
    })
    expect(() => ctx.jobs.kill(id)).toThrow('cancel boom')
    // The failed kill mutated NOTHING: still running, notice not suppressed,
    // and a later (successful) kill still works.
    expect(ctx.jobs.get(id)).toMatchObject({ status: 'running', reported: false })
    settle({ status: 'completed' })
    await tick()
    expect(seen[0]).toMatchObject({ id, reported: false }) // notice would still fire

    broken = false
    expect(ctx.jobs.kill(id)).toBe('already-finished')
  })
})

describe('LocalJobRegistry.wait', () => {
  it('resolves with the terminal snapshot when the job settles, marked reported', async () => {
    const ctx = await harness()
    const seen: JobSnapshot[] = []
    ctx.jobs.onJobDone(snapshot => void seen.push(snapshot))
    const p = producer()
    const id = ctx.jobs.start(p.spec)

    const wait = ctx.jobs.wait(id, 5_000)
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    expect(await wait).toMatchObject({ status: 'completed', reported: true })
    // A waiting reader claims delivery before completion listeners inspect the snapshot.
    expect(seen[0]).toMatchObject({ id, reported: true })
  })

  it('returns the live snapshot on timeout without marking reported', async () => {
    const ctx = await harness()
    const id = ctx.jobs.start(producer().spec)
    expect(await ctx.jobs.wait(id, 5)).toMatchObject({ status: 'running', reported: false })
  })

  it('unregisters timed-out and aborted wait resolvers while the job remains live', async () => {
    const ctx = await harness()
    const id = ctx.jobs.start(producer().spec)

    for (let index = 0; index < 3; index += 1) {
      const wait = ctx.jobs.wait(id, 5)
      expect(waitResolverCount(ctx, id)).toBe(1)
      await expect(wait).resolves.toMatchObject({ status: 'running' })
      expect(waitResolverCount(ctx, id)).toBe(0)
    }

    const controller = new AbortController()
    const wait = ctx.jobs.wait(id, 5_000, undefined, controller.signal)
    expect(waitResolverCount(ctx, id)).toBe(1)
    controller.abort()
    await expect(wait).rejects.toThrow('wait aborted')
    expect(waitResolverCount(ctx, id)).toBe(0)
    expect(ctx.jobs.get(id).status).toBe('running')
  })

  it('returns immediately for an already-finished job', async () => {
    const ctx = await harness()
    const p = producer()
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
    expect(await ctx.jobs.wait(id, 5_000)).toMatchObject({ status: 'completed', reported: true })
  })

  it('rejects a non-positive or non-finite timeout', async () => {
    const ctx = await harness()
    const id = ctx.jobs.start(producer().spec)
    await expect(ctx.jobs.wait(id, 0)).rejects.toThrow('invalid wait timeout')
    await expect(ctx.jobs.wait(id, Number.NaN)).rejects.toThrow('invalid wait timeout')
  })

  it('an aborted signal rejects the wait only — the job stays alive', async () => {
    const ctx = await harness()
    const id = ctx.jobs.start(producer().spec)

    const controller = new AbortController()
    const wait = ctx.jobs.wait(id, 5_000, undefined, controller.signal)
    controller.abort()
    await expect(wait).rejects.toThrow('wait aborted')
    expect(ctx.jobs.list()[0]).toMatchObject({ status: 'running' })

    const preAborted = new AbortController()
    preAborted.abort()
    await expect(ctx.jobs.wait(id, 5_000, undefined, preAborted.signal)).rejects.toThrow('wait aborted')
  })

  it('an abort racing settlement in the same tick does not swallow the notice', async () => {
    const ctx = await harness()
    const seen: JobSnapshot[] = []
    ctx.jobs.onJobDone(snapshot => void seen.push(snapshot))
    const p = producer()
    const id = ctx.jobs.start(p.spec)

    const controller = new AbortController()
    const wait = ctx.jobs.wait(id, 5_000, undefined, controller.signal)
    // Settlement is queued first, so abort must remove the waiter synchronously;
    // otherwise settlement suppresses the notice for a reader that receives nothing.
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    controller.abort()
    await expect(wait).rejects.toThrow('wait aborted')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ id, status: 'completed', reported: false })
  })

  it('an abort landing after settlement still delivers the terminal snapshot it owes', async () => {
    const ctx = await harness()
    const controller = new AbortController()
    const seen: JobSnapshot[] = []
    // The listener aborts after settlement released this waiter but before its
    // resolve microtask runs. Releasing waiters ahead of the announcement is
    // what makes that abort harmless; this is the guard on that ordering.
    ctx.jobs.onJobDone((snapshot) => {
      seen.push(snapshot)
      controller.abort()
    })
    const p = producer()
    const id = ctx.jobs.start(p.spec)

    const wait = ctx.jobs.wait(id, 5_000, undefined, controller.signal)
    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await expect(wait).resolves.toMatchObject({ status: 'completed', reported: true })
    expect(seen[0]).toMatchObject({ id, reported: true }) // suppression stays honest: the wait delivered
  })
})

describe('LocalJobRegistry owner isolation', () => {
  it('fences read/kill/wait to the owning session and keeps unowned jobs open', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'owner')
    ctx.agents.register(owner)
    const other = stubAgent(ctx, 'other')

    const owned = ctx.jobs.start(producer({ owner }).spec)
    const open = ctx.jobs.start(producer().spec)

    // The owner and the unowned job are reachable.
    expect(ctx.jobs.read(owned, owner).snapshot.id).toBe(owned)
    expect(ctx.jobs.read(open, other).snapshot.id).toBe(open)

    // A different session and a no-agent caller are rejected.
    expect(() => ctx.jobs.read(owned, other)).toThrow(`job ${owned} belongs to another session`)
    expect(() => ctx.jobs.kill(owned, other)).toThrow('belongs to another session')
    await expect(ctx.jobs.wait(owned, 10, other)).rejects.toThrow('belongs to another session')
    expect(() => ctx.jobs.read(owned)).toThrow('belongs to another session')
  })

  it('list() shows only caller-owned plus unowned jobs', async () => {
    const ctx = await harness()
    const alice = stubAgent(ctx, 'alice')
    const bob = stubAgent(ctx, 'bob')
    ctx.agents.register(alice)
    ctx.agents.register(bob)

    const aliceTask = ctx.jobs.start(producer({ owner: alice }).spec)
    const bobTask = ctx.jobs.start(producer({ owner: bob }).spec)
    const openTask = ctx.jobs.start(producer({ kind: 'subagent' }).spec)

    expect(ctx.jobs.list(alice).map(t => t.id)).toEqual([aliceTask, openTask])
    expect(ctx.jobs.list(bob).map(t => t.id)).toEqual([bobTask, openTask])
    expect(ctx.jobs.list().map(t => t.id)).toEqual([openTask])
  })

  it('rejects an owned registration when no agent registry is mounted', async () => {
    const ctx = new Context()
    await ctx.plugin(LocalJobRegistry)
    ctx.jobs.attachController('test-controller')
    expect(() => ctx.jobs.start(producer({ owner: stubAgent(ctx, 'a') }).spec))
      .toThrow('background job ownership requires the agent registry')
    // The failed registration mutated nothing: no stored job, counter untouched.
    expect(ctx.jobs.list()).toEqual([])
    expect(ctx.jobs.start(producer().spec)).toBe('bash-1')
  })

  it('a failed owner-cleanup attach leaves the registry unchanged and does not poison the owner', async () => {
    const ctx = await harness()
    const ghost = stubAgent(ctx, 'ghost') // never registered in ctx.agents

    // Exact-instance validation precedes registry mutation and cleanup attachment.
    expect(() => ctx.jobs.start(producer({ owner: ghost }).spec))
      .toThrow('is not the registered agent instance')
    expect(ctx.jobs.list(ghost)).toEqual([])

    // A later valid registration must still attach cleanup for the same object.
    ctx.agents.register(ghost)
    const cancels: (string | undefined)[] = []
    let settle!: (outcome: JobOutcome) => void
    const id = ctx.jobs.start({
      kind: 'bash',
      label: 'after retry',
      owner: ghost,
      run: () => ({
        cancel(reason) { cancels.push(reason); settle({ status: 'killed' }) },
        done: new Promise<JobOutcome>((res) => { settle = res }),
      }),
    })
    expect(id).toBe('bash-1') // the failed attempt burned no counter
    await disposeAgentScope(ghost)
    expect(cancels).toEqual(['owner disposed'])
    expect(ctx.jobs.list(ghost)).toEqual([])
  })

  it('rejects a stale owner instance after another agent reuses its id', async () => {
    const ctx = await harness()
    const staleOwner = stubAgent(ctx, 'owner')
    const unregisterStale = ctx.agents.register(staleOwner)
    unregisterStale()

    const currentOwner = stubAgent(ctx, 'owner')
    ctx.agents.register(currentOwner)
    const current = producer({ owner: currentOwner })
    ctx.jobs.start(current.spec) // Attach the current owner's cleanup first.

    const stale = producer({ owner: staleOwner })
    const staleRun = vi.fn(() => stale.spec.run())
    expect(() => ctx.jobs.start({ ...stale.spec, run: staleRun }))
      .toThrow('is not the registered agent instance')
    expect(staleRun).not.toHaveBeenCalled()
    // Access is keyed by the unified session id, so a reconnect carrying the
    // same identity can observe the current job even though stale ownership
    // registration is rejected by exact-instance validation.
    expect(ctx.jobs.list(staleOwner)).toHaveLength(1)
    expect(ctx.jobs.list(currentOwner)).toHaveLength(1)

    current.settle({ status: 'completed' })
    await tick()
    await disposeAgentScope(currentOwner)
  })
})

describe('LocalJobRegistry owner cleanup', () => {
  it('drains the owner: cancels live jobs, awaits settlement, drops snapshots', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'owner')
    ctx.agents.register(owner)

    // The producer settles only when cancelled — models a child that stops on request.
    let settle!: (outcome: JobOutcome) => void
    const cancels: (string | undefined)[] = []
    ctx.jobs.start({
      kind: 'subagent',
      label: 'long research',
      owner,
      run: () => ({
        cancel(reason) { cancels.push(reason); settle({ status: 'killed' }) },
        done: new Promise<JobOutcome>((res) => { settle = res }),
      }),
    })
    const terminal = producer({ owner })
    ctx.jobs.start(terminal.spec)
    terminal.settle({ status: 'completed' })
    await tick()

    await disposeAgentScope(owner)
    expect(cancels).toEqual(['owner disposed'])
    // Snapshots dropped: nothing of the owner's remains, listing is empty.
    expect(ctx.jobs.list(owner)).toEqual([])
  })

  it('publishes the settled visible set before announcing completion', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'owner')
    ctx.agents.register(owner)
    const p = producer({ owner })
    ctx.jobs.start(p.spec)
    // Registered after start so only the settlement's notifications are ordered.
    const order: string[] = []
    ctx.jobs.onJobsChanged(() => void order.push('changed'))
    ctx.jobs.onJobDone(() => void order.push('done'))

    p.settle({ status: 'completed' })
    await tick()

    // A completion reporter may open a turn synchronously. Announcing before
    // the visible set is published would let a client render that turn while
    // its job row still reads `running`.
    expect(order).toEqual(['changed', 'done'])
  })

  it('reports a teardown-cancelled record so completion reporters stay quiet', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'owner')
    ctx.agents.register(owner)
    const seen: JobSnapshot[] = []
    ctx.jobs.onJobDone(snapshot => void seen.push(snapshot))

    let settle!: (outcome: JobOutcome) => void
    ctx.jobs.start({
      kind: 'subagent',
      label: 'long research',
      owner,
      run: () => ({
        cancel() { settle({ status: 'killed' }) },
        done: new Promise<JobOutcome>((res) => { settle = res }),
      }),
    })

    // Observers still receive the terminal record; the report bit is what
    // keeps a notice reporter from addressing an owner being destroyed.
    await disposeAgentScope(owner)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.reported).toBe(true)
  })

  it('attaches one cleanup per owner and drains all owned jobs with the scope', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'owner')
    ctx.agents.register(owner)

    const first = producer({ owner })
    const second = producer({ owner })
    ctx.jobs.start(first.spec)
    ctx.jobs.start(second.spec)
    first.settle({ status: 'completed' })
    second.settle({ status: 'completed' })
    await tick()
    expect(owner.ctx.fiber.getEffects().filter(effect => effect.label === 'jobs.ownerCleanup()')).toHaveLength(1)
    await disposeAgentScope(owner)
    expect(ctx.jobs.list(owner)).toEqual([])
  })

  it('does not let an old scope cleanup cancel a same-id/session replacement job', async () => {
    const ctx = await harness()
    const oldOwner = stubAgent(ctx, 'owner')
    const detachOld = ctx.agents.register(oldOwner)
    const cancels: string[] = []

    function start(owner: Agent, label: string): JobId {
      let settle!: (outcome: JobOutcome) => void
      return ctx.jobs.start({
        kind: 'bash',
        label,
        owner,
        run: () => ({
          cancel() { cancels.push(label); settle({ status: 'killed' }) },
          done: new Promise<JobOutcome>((resolve) => { settle = resolve }),
        }),
      })
    }

    start(oldOwner, 'old job')
    detachOld()
    const replacement = stubAgent(ctx, 'owner')
    ctx.agents.register(replacement)
    const replacementId = start(replacement, 'replacement job')

    await disposeAgentScope(oldOwner)
    expect(cancels).toEqual(['old job'])
    expect(ctx.jobs.list(replacement).map(job => job.id)).toEqual([replacementId])

    await disposeAgentScope(replacement)
    expect(cancels).toEqual(['old job', 'replacement job'])
  })

  it('registers owner cleanup on the agent scope rather than the jobs fiber', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    const tasksFiber = await ctx.plugin(LocalJobRegistry)
    ctx.jobs.attachController('test-controller')
    const owner = stubAgent(ctx, 'owner')
    ctx.agents.register(owner)
    const ownerCleanupEffects = () => owner.ctx.fiber.getEffects()
      .filter(effect => effect.label === 'jobs.ownerCleanup()')

    const first = producer({ owner })
    ctx.jobs.start(first.spec)
    expect(ownerCleanupEffects()).toHaveLength(1)
    first.settle({ status: 'completed' })
    await tick()
    expect(tasksFiber.getEffects().some(effect => effect.label === 'jobs.ownerCleanup()')).toBe(false)
    await disposeAgentScope(owner)

    // Only the owner registration is released; the long-lived jobs service
    // and its own teardown effect remain active.
    expect(ownerCleanupEffects()).toHaveLength(0)
    expect(ctx.get('jobs')).toBeDefined()
    expect(tasksFiber.getEffects().some(effect => effect.label === 'jobs teardown')).toBe(true)

  })

  it('force-fails a throwing teardown cancel without awaiting producer done, first outcome wins', async () => {
    const ctx = await harness()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const owner = stubAgent(ctx, 'owner')
    ctx.agents.register(owner)
    const seen: JobSnapshot[] = []
    ctx.jobs.onJobDone(snapshot => void seen.push(snapshot))

    let settle!: (outcome: JobOutcome) => void
    ctx.jobs.start({
      kind: 'bash',
      label: 'broken producer',
      owner,
      run: () => ({
        cancel() { throw new Error('cancel boom') },
        done: new Promise<JobOutcome>((res) => { settle = res }),
      }),
    })

    const drain = disposeAgentScope(owner)
    let drained = false
    void drain.then(() => { drained = true })
    await tick()
    const drainedWithoutProducerDone = drained
    if (!drainedWithoutProducerDone) {
      // Release the producer if the assertion fails so the test can finish.
      settle({ status: 'completed' })
      await drain
    } else {
      // A late producer completion must not replace the failure or notify twice.
      settle({ status: 'completed' })
      await tick()
    }

    expect(drainedWithoutProducerDone).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('work may be orphaned'))
    expect(seen).toHaveLength(1)
    expect(seen[0]?.status).toBe('failed')
    expect(seen[0]?.detail).toContain('cancel threw during teardown')
    expect(ctx.jobs.list(owner)).toEqual([])
  })
})

describe('LocalJobRegistry disposal', () => {
  it('cancels live jobs, awaits settlement, and silences listeners', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    const fiber = await ctx.plugin(LocalJobRegistry)
    const controller = await ctx.plugin(Object.assign((inner: Context) => {
      inner.jobs.attachController('test-controller')
    }, { inject: ['jobs'] }))
    void controller

    const seen: string[] = []
    ctx.jobs.onJobDone(snapshot => void seen.push(snapshot.id))
    let settle!: (outcome: JobOutcome) => void
    const cancels: (string | undefined)[] = []
    ctx.jobs.start({
      kind: 'bash',
      label: 'sleep 600',
      run: () => ({
        cancel(reason) { cancels.push(reason); settle({ status: 'killed' }) },
        done: new Promise<JobOutcome>((res) => { settle = res }),
      }),
    })

    await fiber.dispose()
    expect(cancels).toEqual(['jobs service disposed'])
    // The teardown kill settles AFTER the listener registry closed: silent.
    expect(seen).toEqual([])
  })

  it('force-fails a throwing cancel so service disposal does not await producer done', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    const fiber = await ctx.plugin(LocalJobRegistry)
    ctx.jobs.attachController('test-controller')
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const seen: JobSnapshot[] = []
    ctx.jobs.onJobDone(snapshot => void seen.push(snapshot))

    let settle!: (outcome: JobOutcome) => void
    ctx.jobs.start({
      kind: 'bash',
      label: 'broken service job',
      run: () => ({
        cancel() { throw new Error('service cancel boom') },
        done: new Promise<JobOutcome>((resolve) => { settle = resolve }),
      }),
    })

    const disposal = fiber.dispose()
    let disposed = false
    void disposal.then(() => { disposed = true })
    await tick()
    const disposedWithoutProducerDone = disposed
    if (!disposedWithoutProducerDone) {
      // Release the producer if the assertion fails so the test can finish.
      settle({ status: 'completed' })
      await disposal
    } else {
      settle({ status: 'completed' })
      await tick()
    }

    expect(disposedWithoutProducerDone).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('work may be orphaned'))
    expect(seen).toEqual([])
  })

  it('detaches owner effects from still-live agent scopes when the service unloads', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    const tasksFiber = await ctx.plugin(LocalJobRegistry)
    ctx.jobs.attachController('test-controller')
    const owner = stubAgent(ctx, 'owner')
    ctx.agents.register(owner)
    let settle!: (outcome: JobOutcome) => void
    ctx.jobs.start({
      kind: 'bash',
      label: 'owned work',
      owner,
      run: () => ({
        cancel() { settle({ status: 'killed' }) },
        done: new Promise<JobOutcome>((resolve) => { settle = resolve }),
      }),
    })
    const ownerEffects = () => owner.ctx.fiber.getEffects()
      .filter(effect => effect.label === 'jobs.ownerCleanup()')
    expect(ownerEffects()).toHaveLength(1)

    await tasksFiber.dispose()

    expect(ownerEffects()).toHaveLength(0)
  })

  it('drops a scoped layer when its registrations dispose', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LocalJobRegistry)
    const standing = createScope(ctx, {})
    // One mount contributes both kinds into the same layer, as `tool-jobs`
    // does; unloading it must leave nothing serving the agents that joined it.
    const mount = await standing.ctx.plugin({
      inject: ['jobs'],
      apply(pluginCtx: Context) {
        pluginCtx.jobs.attachController('tool-jobs')
        pluginCtx.jobs.onJobDone(() => {})
      },
    })
    const owner = stubAgent(ctx, 'joined', scopeOf(standing.ctx))
    ctx.agents.register(owner)
    expect(() => ctx.jobs.start(producer({ owner }).spec)).not.toThrow()

    await mount.dispose()

    expect(() => ctx.jobs.start(producer({ owner }).spec))
      .toThrow('no job controller serves this agent')
  })

  it('detaching the last controller re-arms the register fence', async () => {
    const ctx = new Context()
    await ctx.plugin(LocalJobRegistry)
    const detachA1 = ctx.jobs.attachController('a')
    const detachA2 = ctx.jobs.attachController('a') // duplicate name counts independently
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      inner.jobs.attachController('b')
    }, { inject: ['jobs'] }))

    detachA1()
    detachA1() // second call of the same disposer is a no-op
    expect(() => ctx.jobs.start(producer().spec)).not.toThrow() // a ×1 + b remain
    detachA2()
    expect(() => ctx.jobs.start(producer().spec)).not.toThrow() // b remains
    await fiber.dispose() // detaches b with its fiber (HMR safety)
    expect(() => ctx.jobs.start(producer().spec)).toThrow('no job controller serves this agent')
  })
})

describe('LocalJobRegistry.onJobsChanged', () => {
  it('fires after registration, the stopping transition, and settlement', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'alice')
    ctx.agents.register(owner)
    const seen: (string | undefined)[] = []
    ctx.jobs.onJobsChanged(changed => void seen.push(changed?.id))

    const p = producer({ owner })
    const id = ctx.jobs.start(p.spec)
    // Registration is announced only once the record is readable.
    expect(seen).toEqual(['alice'])
    expect(ctx.jobs.list(owner)).toHaveLength(1)

    expect(ctx.jobs.kill(id, owner)).toBe('requested')
    expect(seen).toEqual(['alice', 'alice'])
    expect(ctx.jobs.get(id, owner).status).toBe('stopping')

    p.settle({ status: 'killed' })
    await tick()
    expect(seen).toEqual(['alice', 'alice', 'alice'])
    expect(ctx.jobs.get(id, owner).status).toBe('killed')
    await disposeAgentScope(owner)
  })

  it('reports an unowned change as undefined, since every caller can see it', async () => {
    const ctx = await harness()
    const seen: (string | undefined)[] = []
    ctx.jobs.onJobsChanged(changed => void seen.push(changed?.id))

    ctx.jobs.start(producer().spec)
    expect(seen).toEqual([undefined])
  })

  it('announces the owner-disposal removal, and stays silent when that owner had none', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'alice')
    const bystander = stubAgent(ctx, 'bob')
    ctx.agents.register(owner)
    ctx.agents.register(bystander)
    const p = producer({ owner })
    ctx.jobs.start(p.spec)

    const seen: (string | undefined)[] = []
    ctx.jobs.onJobsChanged(changed => void seen.push(changed?.id))
    p.settle({ status: 'completed' })
    await tick()
    expect(seen).toEqual(['alice'])

    // Disposing an owner with no records changes no visible set.
    await disposeAgentScope(bystander)
    expect(seen).toEqual(['alice'])

    await disposeAgentScope(owner)
    expect(seen).toEqual(['alice', 'alice'])
    expect(ctx.jobs.list(owner)).toEqual([])
  })

  it('contains a throwing listener so the lifecycle commit still stands', async () => {
    const ctx = await harness()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const seen: (string | undefined)[] = []
    ctx.jobs.onJobsChanged(() => { throw new Error('observer boom') })
    ctx.jobs.onJobsChanged(changed => void seen.push(changed?.id))

    const id = ctx.jobs.start(producer().spec)
    expect(id).toBe('bash-1')
    expect(seen).toEqual([undefined])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('onJobsChanged listener threw'))
  })

  it('unregisters through its disposer and with its fiber (HMR safety)', async () => {
    const ctx = await harness()
    const seen: number[] = []
    const detach = ctx.jobs.onJobsChanged(() => void seen.push(1))
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      inner.jobs.onJobsChanged(() => void seen.push(2))
    }, { inject: ['jobs'] }))

    ctx.jobs.start(producer().spec)
    expect(seen).toEqual([1, 2])

    detach()
    detach() // second call of the same disposer is a no-op
    ctx.jobs.start(producer().spec)
    expect(seen).toEqual([1, 2, 2])

    await fiber.dispose()
    ctx.jobs.start(producer().spec)
    expect(seen).toEqual([1, 2, 2])
  })
})

describe('LocalJobRegistry teardown change notifications', () => {
  it('announces the stopping transition during owner teardown, before settlement', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'alice')
    ctx.agents.register(owner)
    const p = producer({ owner })
    const id = ctx.jobs.start(p.spec)

    const statuses: (string | undefined)[] = []
    ctx.jobs.onJobsChanged((changed) => {
      statuses.push(changed === undefined ? undefined : ctx.jobs.list(changed)[0]?.status)
    })

    // A slow producer keeps teardown parked between cancel and settlement;
    // an observer must not be left showing `running` for that whole window.
    const disposal = disposeAgentScope(owner)
    await tick()
    expect(statuses).toEqual(['stopping'])

    p.settle({ status: 'killed' })
    await disposal
    // Settlement, then the removal that empties the visible set.
    expect(statuses).toEqual(['stopping', 'killed', undefined])
    expect(ctx.jobs.list(owner)).toEqual([])
    void id
  })

  it('announces the emptied set to a listener registered outside this service (reload safety)', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    const fiber = await ctx.plugin(LocalJobRegistry)
    ctx.jobs.attachController('test-controller')

    // The api-proxy carrier registers from its own stream context, not the
    // registry's fiber, so it is still listening when the registry unloads.
    const seen: (string | undefined)[] = []
    ctx.jobs.onJobsChanged(changed => void seen.push(changed?.id))
    let settle!: (outcome: JobOutcome) => void
    ctx.jobs.start({
      kind: 'bash',
      label: 'sleep 600',
      run: () => ({
        cancel() { settle({ status: 'killed' }) },
        done: new Promise<JobOutcome>((resolve) => { settle = resolve }),
      }),
    })
    seen.length = 0

    await fiber.dispose()
    // stopping (teardown cancel), settlement, then the final empty set.
    expect(seen).toEqual([undefined, undefined, undefined])
  })
})

/**
 * Boot the registry with an ancestor-provided agents registry, the shape the
 * workspace archive-admission listeners read: the stub keeps real Agent
 * objects (headers, scopes) without the full AgentRegistry plugin.
 */
async function admissionHarness() {
  const ctx = new Context()
  const registered = new Map<SessionId, Agent>()
  ctx.provide('agents', {
    get: (id: SessionId) => registered.get(id),
    list: () => [...registered.values()],
    register: (agent: Agent) => { registered.set(agent.id, agent) },
  } as never)
  await ctx.plugin(LocalJobRegistry)
  ctx.jobs.attachController('test-controller')
  return { ctx, register: (agent: Agent) => registered.set(agent.id, agent) }
}

describe('LocalJobRegistry archive admission', () => {
  it('reports the owning session\'s active jobs and nothing for strangers', async () => {
    const { ctx, register } = await admissionHarness()
    const owner = stubAgent(ctx, 'admission-owner')
    register(owner)
    const stranger = stubAgent(ctx, 'admission-stranger')
    register(stranger)
    const running = producer({ owner, label: 'long task' })
    const runningId = ctx.jobs.start(running.spec)
    const stopping = producer({ owner, label: 'winding down' })
    const stoppingId = ctx.jobs.start(stopping.spec)
    ctx.jobs.kill(stoppingId, owner)

    const own = await ctx.waterfall(
      'workspace/session-activity', { sessionId: owner.id }, () => Promise.resolve([]),
    )
    expect(own).toEqual([{
      kind: 'job',
      items: [{ id: runningId, label: 'long task' }, { id: stoppingId, label: 'winding down' }],
    }])
    // A registered stranger with no jobs and an unknown session both stay silent.
    expect(await ctx.waterfall(
      'workspace/session-activity', { sessionId: stranger.id }, () => Promise.resolve([]),
    )).toEqual([])
    expect(await ctx.waterfall(
      'workspace/session-activity', { sessionId: SessionId('admission-ghost') }, () => Promise.resolve([]),
    )).toEqual([])

    running.settle({ status: 'completed' })
    stopping.settle({ status: 'killed' })
  })

  it('kills the archived session\'s running jobs unreported and leaves finished ones', async () => {
    const { ctx, register } = await admissionHarness()
    const owner = stubAgent(ctx, 'stop-owner')
    register(owner)
    const running = producer({ owner, label: 'sleep 60' })
    const runningId = ctx.jobs.start(running.spec)
    const finished = producer({ owner, label: 'already done' })
    const finishedId = ctx.jobs.start(finished.spec)
    finished.settle({ status: 'completed' })
    await tick()

    // A stop for a session without an agent is a silent no-op.
    await ctx.parallel('workspace/session-stop', { sessionId: SessionId('stop-ghost') })
    await ctx.parallel('workspace/session-stop', { sessionId: owner.id })

    expect(ctx.jobs.get(runningId, owner)).toMatchObject({ status: 'stopping', reported: false })
    expect(running.cancels).toEqual(['session archived'])
    expect(ctx.jobs.get(finishedId, owner)).toMatchObject({ status: 'completed', reported: false })

    running.settle({ status: 'killed' })
  })

  it('contains one kill failure and still kills the sibling jobs', async () => {
    const { ctx, register } = await admissionHarness()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const owner = stubAgent(ctx, 'boom-owner')
    register(owner)
    const bomb = producer({ owner, label: 'refuses cancel', cancel: () => { throw new Error('cancel refused') } })
    const bombId = ctx.jobs.start(bomb.spec)
    const sibling = producer({ owner, label: 'sibling task' })
    const siblingId = ctx.jobs.start(sibling.spec)

    await ctx.parallel('workspace/session-stop', { sessionId: owner.id })

    // The bomb's cancel threw before its lifecycle moved; the sibling is still killed.
    expect(ctx.jobs.get(bombId, owner).status).toBe('running')
    expect(ctx.jobs.get(siblingId, owner)).toMatchObject({ status: 'stopping', reported: false })
    expect(sibling.cancels).toEqual(['session archived'])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('killing "bash-1" for an archived session failed'))

    bomb.settle({ status: 'completed' })
    sibling.settle({ status: 'killed' })
  })
})
