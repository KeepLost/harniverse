/**
 * Process-local provider for the background-job capability seam
 * (`ctx.jobs`). It keeps every record in memory and hands out fresh
 * snapshots, never live state.
 *
 * Registrations outlive producer and controller fibers. Agent or service
 * disposal cancels live work and awaits compliant producers; a throwing
 * teardown cancel force-fails only the record and reports a possible orphan.
 * @module @deepseek-ai/dsh-jobs-local
 */

import { randomBytes } from 'node:crypto'
import { open, rm } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { resolveRunTempDir } from '@deepseek-ai/dsh-home-paths'
import { AnonymousEntries, ScopedLayers, scopeOf } from '@deepseek-ai/dsh-scope'
import type { ScopeLayer } from '@deepseek-ai/dsh-scope'
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import type { SessionActivity } from '@deepseek-ai/dsh-workspace'
import { JobRegistry, JobId } from '@deepseek-ai/dsh-jobs'
import type { JobHooks } from '@deepseek-ai/dsh-jobs'

declare module '@deepseek-ai/dsh-workspace' {
  interface SessionActivityKindMap {
    /** The job registry's family: background jobs owned by the session's agent. */
    job: 'job'
  }
}
import type {
  JobDoneListener, JobExtraction, JobFollow, JobId as _JobId, JobKillOptions, JobKind, JobOutcome, JobOutputPage,
  JobOutputPageRequest, JobOutputStream, JobOutputStreams, JobRead, JobSnapshot, JobStart, JobStatus,
  JobsChangedListener,
} from '@deepseek-ai/dsh-jobs'
import { TerminalReplayNormalizer } from './normalize.ts'

/** Timeout code that distinguishes a bounded wait from caller cancellation. */
export const TASK_WAIT_TIMEOUT = 'TASK_WAIT_TIMEOUT'

/**
 * Per-kind id counters keyed by the owning session, for the whole process. A
 * job id names one job for good: when this registry is re-created, or the
 * agent re-created on resume, the session's sequence continues instead of reissuing
 * `bash-1`, so a reference held from the earlier registry never reaches a
 * job that owner started since. Unowned work counts per registry; a stale id
 * can at most alias unowned work, which every caller may already read. Ids
 * restart only with the process; see the package README for that boundary.
 */
const issued = new Map<string, Map<string, number>>()

function nextCount(owner: { readonly id: string }, kind: string, floor: number): number {
  let counts = issued.get(owner.id)
  if (counts === undefined) {
    counts = new Map()
    issued.set(owner.id, counts)
  }
  // Above both the owner's earlier ids and this registry's own sequence, so
  // no two live records of one registry ever share an id.
  const count = Math.max(counts.get(kind) ?? 0, floor) + 1
  counts.set(kind, count)
  return count
}

/** Default maximum number of active jobs in one exact-owner bucket. */
const DEFAULT_MAX_CONCURRENT_TASKS_PER_OWNER = 10

/** Default byte capacity of one job's non-consuming follow ring. */
export const DEFAULT_FOLLOW_RING_BYTES = 256 * 1024

/** Most tap chunks one read or follow pumps, so a tap that never runs dry cannot spin. */
const TAP_PUMP_CHUNKS = 128

/** Largest page a paged read or an extraction requests from a producer stream. */
const MAX_OUTPUT_PAGE_BYTES = 256 * 1024

/** Most settled foreground records one exact owner retains. */
const MAX_SETTLED_FOREGROUND_PER_OWNER = 50

/** Opening words shared by the registry's loss notice and a producer's own one. */
const OUTPUT_LOSS_NOTICE_PREFIX = '[some output was dropped from memory'

/** Line the registry appends when a model read lost output to the ring's capacity. */
const RING_LOSS_NOTICE = `${OUTPUT_LOSS_NOTICE_PREFIX}; the complete output can be extracted to a file with job_output (extract: true)]`

/** File name prefix of an extraction in the run temp directory. */
const EXTRACTION_FILE_PREFIX = 'dsh-job-output-'

/**
 * A bounded, non-consuming window over one job's output. The registry feeds
 * it from a producer's `tapOutput` pump — from the model's reads only when
 * the producer has no tap — and retains the most recent {@link capacity}
 * units, so the model and any number of followers read at their own offsets.
 * Offsets count JS string units, not UTF-8 bytes, and stay meaningful across
 * drops.
 */
class OutputRing {
  private chunks: string[] = []
  private chunkBytes = 0
  /** Bytes dropped from the front to stay within capacity. */
  private droppedBytes = 0

  constructor(private readonly capacity: number) {}

  /** Append one chunk, dropping front bytes (whole chunks first, then a split head) once capacity is exceeded. */
  append(text: string): void {
    if (text.length === 0) return
    this.chunks.push(text)
    this.chunkBytes += text.length
    while (this.chunkBytes > this.capacity) {
      const head = this.chunks[0]
      /* v8 ignore next 1 -- chunkBytes over capacity implies a retained chunk exists, so the head is never undefined here. */
      if (head === undefined) break
      const excess = this.chunkBytes - this.capacity
      if (head.length > excess) {
        this.chunks[0] = head.slice(excess)
        this.chunkBytes -= excess
        this.droppedBytes += excess
        break
      }
      this.chunks.shift()
      this.chunkBytes -= head.length
      this.droppedBytes += head.length
    }
  }

  /** Bytes retained plus bytes dropped — the offset a next append reaches. */
  get totalBytes(): number {
    return this.droppedBytes + this.chunkBytes
  }

  /** Read from an absolute offset; clamps to the retained window. */
  slice(offsetBytes: number): { text: string; nextOffsetBytes: number; truncated: boolean } {
    const start = Math.max(0, offsetBytes)
    const truncated = start < this.droppedBytes
    const skip = truncated ? 0 : start - this.droppedBytes
    let text = ''
    let seen = 0
    for (const chunk of this.chunks) {
      const takeFrom = Math.max(0, skip - seen)
      if (takeFrom < chunk.length) text += chunk.slice(takeFrom)
      seen += chunk.length
      if (seen >= skip && text.length > 0 && seen - chunk.length >= skip) {
        // keep concatenating the rest
      }
    }
    return { text, nextOffsetBytes: this.totalBytes, truncated }
  }
}

/** Configuration for the process-local job registry. */
export interface Config {
  /**
   * Maximum `running` plus `stopping` jobs per exact owner or in the shared unowned bucket;
   * omission defaults to 10.
   */
  maxConcurrentJobsPerOwner?: number
  /**
   * Byte capacity of one job's non-consuming follow ring; omission defaults
   * to 256 KiB. The bound keeps a runaway producer from accumulating output
   * beyond one retained window per job.
   */
  followRingBytes?: number
}

/** The registry's mutable per-job record (never handed out — see {@link LocalJobRegistry.snapshot}). */
interface TrackedTask {
  id: JobId
  kind: JobKind
  label: string
  outputLimitBytes: number | undefined
  /** Exact lifecycle owner; session-id authorization is derived from it. */
  owner: Agent | undefined
  /** True while the job is a foreground command's record: cap-exempt, unannounced, trimmed by its own cap. */
  foreground: boolean
  toolCall: { callId: string } | undefined
  cwd: string | undefined
  cancel: (reason?: string) => void
  /**
   * The producer's hooks. The output members are read at every use rather
   * than bound at registration, because a producer whose process starts
   * asynchronously exposes its tap and streams only once it published them.
   */
  hooks: JobHooks
  /** Retained window of the job's output, in string units. */
  ring: OutputRing
  /** The model's own read offset into {@link ring}, advanced only by its reads. */
  modelCursor: number
  status: JobStatus
  detail: string | undefined
  output: string | undefined
  startedAt: number
  finishedAt: number | undefined
  reported: boolean
  /** Process exit code recorded at settlement, when the producer's work ended by exiting. */
  exitCode: number | null | undefined
  /** Signal name recorded at settlement, when one ended the producer's work. */
  signal: string | null | undefined
  /** Resolves once the terminal snapshot is recorded and listeners notified. */
  settled: Promise<void>
  /** Resolver for {@link settled}, called by the first effective settlement. */
  markSettled: () => void
  /** Live waits; settlement with a waiter marks the job reported. */
  waiters: number
  /** Removable resolvers for live waits; timeout/abort unregister before the job settles. */
  waitResolvers: Set<() => void>
}

/** True for the three terminal {@link JobStatus} values. */
function isTerminal(status: JobStatus): boolean {
  return status === 'completed' || status === 'killed' || status === 'failed'
}

/**
 * Append the registry's loss notice to a model read whose cursor slid before
 * the ring's retained window. A window that already carries a producer's own
 * loss notice is not told twice.
 */
function withRingLossNotice(window: string): string {
  if (window.includes(OUTPUT_LOSS_NOTICE_PREFIX)) return window
  return `${window}${window.endsWith('\n') ? '' : '\n'}${RING_LOSS_NOTICE}`
}

/**
 * The paged stream `stream` of one job's complete output.
 * @param id - the job, named by the failure.
 * @param streams - the producer's complete-output streams, when it exposes any.
 * @param stream - the stream to page.
 * @returns the stream.
 * @throws when the job exposes no such stream.
 */
function pagedStream(id: JobId, streams: JobOutputStreams | undefined, stream: 'stdout' | 'stderr'): JobOutputStream {
  const found = streams?.[stream]
  if (found === undefined) throw new Error(`job ${id} exposes no paged ${stream} output`)
  return found
}

/** UTF-8 byte length and newline count of one extracted file. */
interface WrittenTally {
  bytes: number
  lines: number
}

/**
 * Write one job's complete output to an already open file through
 * terminal-replay normalization: successive pages of stdout, then — when
 * stderr holds any bytes — a `[stderr]` line and the pages of stderr.
 * @param handle - the open target file.
 * @param id - the job, named by the failure for an unrecoverable page.
 * @param stdout - the job's complete stdout stream.
 * @param stderr - the job's complete stderr stream, when it exposes one.
 * @param signal - aborts between pages; an aborted extraction rejects with the abort reason.
 * @returns the bytes and newlines written.
 * @throws when a page is no longer recoverable or a write fails.
 */
async function writeOutput(
  handle: FileHandle,
  id: JobId,
  stdout: JobOutputStream,
  stderr: JobOutputStream | undefined,
  signal: AbortSignal | undefined,
): Promise<WrittenTally> {
  const tally = { bytes: 0, lines: 0, last: '' }
  const emit = async (text: string): Promise<void> => {
    if (text.length === 0) return
    const data = Buffer.from(text, 'utf8')
    let written = 0
    // A single write may be short; the remainder is retried rather than lost.
    while (written < data.length) {
      const result = await handle.write(data, written, data.length - written)
      written += result.bytesWritten
    }
    tally.bytes += data.length
    tally.lines += text.split('\n').length - 1
    tally.last = text.charAt(text.length - 1)
  }
  const copy = async (stream: JobOutputStream): Promise<void> => {
    const normalizer = new TerminalReplayNormalizer()
    let offsetBytes = 0
    for (;;) {
      const page = await stream.readPage(offsetBytes, MAX_OUTPUT_PAGE_BYTES)
      signal?.throwIfAborted()
      if (page === null) throw new Error(`output before byte ${offsetBytes} of job ${id} is no longer available`)
      if (page.text.length === 0) break
      await emit(normalizer.push(page.text))
      if (page.nextOffsetBytes >= page.totalBytes) break
      offsetBytes = page.nextOffsetBytes
    }
    await emit(normalizer.finish())
  }
  await copy(stdout)
  if (stderr !== undefined && stderr.totalBytes() > 0) {
    await emit(`${tally.bytes > 0 && tally.last !== '\n' ? '\n' : ''}[stderr]\n`)
    await copy(stderr)
  }
  return { bytes: tally.bytes, lines: tally.lines }
}

/**
 * One scope's contributions: the job controllers attached from it and the
 * completion listeners registered there. Both tables are anonymous because a
 * contribution is identified by its own disposer, never by a name a second
 * registrant could shadow.
 */
class JobLayer implements ScopeLayer {
  readonly controllers = new AnonymousEntries<symbol>()
  readonly listeners = new AnonymousEntries<JobDoneListener>()
  readonly changed = new AnonymousEntries<JobsChangedListener>()

  isEmpty(): boolean {
    return this.controllers.isEmpty() && this.listeners.isEmpty() && this.changed.isEmpty()
  }
}

/**
 * The in-memory `jobs` registry. See the Service Definition contract in
 * `@deepseek-ai/dsh-jobs` for the ownership, isolation, and lifecycle
 * semantics this implementation honors.
 */
export class LocalJobRegistry extends JobRegistry {
  static Config: z<Config> = z.object({
    maxConcurrentJobsPerOwner: z.number()
      .step(1)
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(DEFAULT_MAX_CONCURRENT_TASKS_PER_OWNER),
    followRingBytes: z.number()
      .step(1)
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .default(DEFAULT_FOLLOW_RING_BYTES),
  })

  /** Schemastery-defaulted active-job limit. */
  private readonly maxConcurrentJobsPerOwner: number
  /** Schemastery-defaulted follow-ring capacity in bytes. */
  private readonly followRingBytes: number
  private store = new Map<JobId, TrackedTask>()
  /** The highest id this registry issued per kind, owned or not, so its own records never share an id. */
  private counters = new Map<string, number>()
  /**
   * Surfaces and listeners layered by the scope that registered them, in the
   * tools-registry shape: a contribution files into its registering context's
   * scope, and a read unions the global layer with the reader's scope chain.
   *
   * The registry is one process-wide instance serving every composition, so a
   * flat table would answer a per-owner question process-wide: one preset's
   * job controls would hold `start()` open for an agent whose own composition
   * loads none, and one settlement would reach every preset's notice listener.
   * Layers make both reads owner-relative. Nothing derives a cache from a
   * layer, so change notification is a no-op.
   */
  private readonly layers = new ScopedLayers<JobLayer>(() => new JobLayer(), () => {})
  private listenersClosed = false
  /** Owner agents with attached scope cleanup, mapped to the exact disposer. */
  private ownerCleanups = new Map<Agent, () => Promise<void> | void>()
  /** Service context used by detached settlement continuations and teardown. */
  private readonly selfCtx: Context
  /** Run temp directory that extractions write into, resolved on the first extraction. */
  private runTempDir: string | undefined

  constructor(ctx: Context, config: Config) {
    super(ctx)
    // Schemastery validates and fills the default before constructing the service.
    this.maxConcurrentJobsPerOwner = (config as Required<Config>).maxConcurrentJobsPerOwner
    this.followRingBytes = (config as Required<Config>).followRingBytes
    this.selfCtx = ctx
    ctx.effect(() => () => this.disposeAll(), 'jobs teardown')
    // Archive admission, `job` family: the owner's running and stopping jobs
    // hold the session, and the stop kills them the way the UI's two-step
    // stop does — a human kill keeps the owner's completion notice.
    ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      const rest = await next()
      // A sibling-provided registry (the shipped composition loads this
      // service beside dsh-agent) is readable only through the global store;
      // the property proxy would demand an inject this service never owns.
      const agent = ctx.get('agents')?.get(sessionId)
      if (agent === undefined) return rest
      const active = this.list(agent).filter(job => job.status === 'running' || job.status === 'stopping')
      if (active.length === 0) return rest
      const own: SessionActivity = {
        kind: 'job',
        items: active.map(job => ({ id: job.id, label: job.label })),
      }
      return [own, ...rest]
    })
    ctx.on('workspace/session-stop', ({ sessionId }) => {
      const agent = ctx.get('agents')?.get(sessionId)
      if (agent === undefined) return
      for (const job of this.list(agent)) {
        if (job.status !== 'running' && job.status !== 'stopping') continue
        try {
          this.kill(job.id, agent, { reason: 'session archived', reported: false })
        } catch (error: unknown) {
          ctx.logger.warn(`jobs: killing "${job.id}" for an archived session failed: ${String(error)}`)
        }
      }
    })
  }

  start(spec: JobStart): JobId {
    if (!this.servesOwner(spec.owner)) {
      throw new Error('background jobs unavailable: no job controller serves this agent (load @deepseek-ai/dsh-tool-jobs in its composition)')
    }
    if (spec.kind.length === 0) throw new Error('invalid job kind: expected a non-empty string')
    if (spec.label.length === 0) throw new Error('invalid job label: expected a non-empty string')
    if (spec.outputLimitBytes !== undefined
      && (!Number.isSafeInteger(spec.outputLimitBytes) || spec.outputLimitBytes <= 0)) {
      throw new Error(`invalid outputLimitBytes: expected a positive safe integer, got ${JSON.stringify(spec.outputLimitBytes)}`)
    }
    if (spec.owner !== undefined) this.ensureOwnerCleanup(spec.owner)

    // A foreground record never occupies its owner's bucket.
    if (spec.foreground !== true && this.activeTaskCount(spec.owner) >= this.maxConcurrentJobsPerOwner) {
      throw new Error(
        `background job limit reached for this owner (limit: ${this.maxConcurrentJobsPerOwner}); use job_kill to stop an unneeded job, wait for it to finish, then retry`,
      )
    }

    const hooks = spec.run()
    // Unowned work is never referenced from a session, so it counts per registry.
    const floor = this.counters.get(spec.kind) ?? 0
    const count = spec.owner === undefined ? floor + 1 : nextCount(spec.owner, spec.kind, floor)
    this.counters.set(spec.kind, count)
    const id = JobId(`${spec.kind}-${count}`)

    let markSettled!: () => void
    const settled = new Promise<void>((resolve) => { markSettled = resolve })
    const job: TrackedTask = {
      id,
      kind: spec.kind,
      label: spec.label,
      outputLimitBytes: spec.outputLimitBytes,
      owner: spec.owner,
      foreground: spec.foreground === true,
      toolCall: spec.toolCall === undefined ? undefined : { callId: spec.toolCall.callId },
      cwd: spec.cwd,
      cancel: hooks.cancel.bind(hooks),
      hooks,
      ring: new OutputRing(this.followRingBytes),
      modelCursor: 0,
      status: 'running',
      detail: undefined,
      output: undefined,
      startedAt: Date.now(),
      finishedAt: undefined,
      reported: false,
      exitCode: undefined,
      signal: undefined,
      settled,
      markSettled,
      waiters: 0,
      waitResolvers: new Set(),
    }
    this.store.set(id, job)

    void hooks.done.then(
      (outcome) => { this.settle(job, outcome) },
      (error: unknown) => {
        // Contain a producer contract violation (`done` rejected) so cleanup and waiters cannot hang.
        this.selfCtx.logger.warn(`jobs: job ${job.id} producer done promise rejected (producer contract violation): ${String(error)}`)
        this.settle(job, { status: 'failed', detail: String(error) })
      },
    )
    // Registration is complete and cannot fail from here, so the visible set
    // has genuinely changed.
    this.notifyChanged(job.owner)
    return id
  }

  list(caller?: Agent): JobSnapshot[] {
    const session = caller?.id
    return [...this.store.values()]
      .filter(job => job.owner === undefined || job.owner.id === session)
      .map(job => this.snapshot(job))
  }

  get(id: JobId, caller?: Agent): JobSnapshot {
    const job = this.expect(id)
    this.assertAccess(job, caller)
    return this.snapshot(job)
  }

  read(id: JobId, caller?: Agent): JobRead {
    const job = this.expect(id)
    this.assertAccess(job, caller)
    let text: string
    let emittedChars: number | undefined
    const tap = job.hooks.tapOutput?.bind(job.hooks)
    if (tap !== undefined && this.pump(job, tap)) {
      // The tap producer's output reaches the model from the ring at its own
      // cursor, so a viewer's follow never takes a delta away from it.
      const window = job.ring.slice(job.modelCursor)
      job.modelCursor = window.nextOffsetBytes
      text = window.truncated ? withRingLossNotice(window.text) : window.text
      emittedChars = job.ring.totalBytes
    } else if (job.hooks.readOutput !== undefined) {
      text = job.hooks.readOutput()
      job.ring.append(text)
      emittedChars = job.ring.totalBytes
    } else {
      text = isTerminal(job.status) ? job.output ?? '' : ''
    }
    if (isTerminal(job.status)) job.reported = true
    return { text, snapshot: this.snapshot(job), ...emittedChars !== undefined ? { emittedChars } : {} }
  }

  follow(id: JobId, offsetBytes = 0, caller?: Agent): JobFollow {
    const job = this.expect(id)
    this.assertAccess(job, caller)
    if (!Number.isSafeInteger(offsetBytes) || offsetBytes < 0) {
      throw new Error(`invalid follow offset: expected a non-negative safe integer, got ${JSON.stringify(offsetBytes)}`)
    }
    const tap = job.hooks.tapOutput?.bind(job.hooks)
    if (tap !== undefined) this.pump(job, tap)
    const window = job.ring.slice(offsetBytes)
    return {
      text: window.text,
      nextOffsetBytes: window.nextOffsetBytes,
      truncated: window.truncated,
      totalBytes: job.ring.totalBytes,
      snapshot: this.snapshot(job),
    }
  }

  kill(id: JobId, caller?: Agent, options?: JobKillOptions): 'requested' | 'already-finished' {
    const job = this.expect(id)
    this.assertAccess(job, caller)
    const reason = options?.reason
    const claimsReport = options?.reported !== false
    if (isTerminal(job.status)) {
      if (claimsReport) job.reported = true
      return 'already-finished'
    }
    // Cancel first so a throw leaves both lifecycle and notice state unchanged.
    job.cancel(reason)
    job.status = 'stopping'
    if (claimsReport) job.reported = true
    this.notifyChanged(job.owner)
    return 'requested'
  }

  async wait(id: JobId, timeoutMs: number, caller?: Agent, signal?: AbortSignal): Promise<JobSnapshot> {
    const job = this.expect(id)
    this.assertAccess(job, caller)
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error(`invalid wait timeout: expected a positive number of milliseconds, got ${JSON.stringify(timeoutMs)}`)
    }
    if (!isTerminal(job.status)) {
      if (signal?.aborted) throw new Error('wait aborted')
      // Abort removes the waiter synchronously so same-tick settlement cannot
      // suppress a notice for a wait that will reject.
      job.waiters += 1
      let counted = true
      const uncount = (): void => {
        if (!counted) return
        counted = false
        job.waiters -= 1
      }
      try {
        // The scoped deadline distinguishes a successful wait timeout from
        // caller cancellation and clears its timer on every exit.
        using d = deadline(signal, timeoutMs, TASK_WAIT_TIMEOUT)
        await new Promise<void>((resolve, reject) => {
          const onSettled = (): void => {
            job.waitResolvers.delete(onSettled)
            d.signal.removeEventListener('abort', onAbort)
            resolve()
          }
          const onAbort = (): void => {
            job.waitResolvers.delete(onSettled)
            // A settled job cannot reach here: settlement releases every waiter
            // before it announces completion, and each released waiter detaches
            // this listener in the same synchronous span, so nothing that reacts
            // to a settlement can abort a wait the settlement already owed.
            if (timeoutOf(d.signal, TASK_WAIT_TIMEOUT) !== undefined) {
              resolve()
            } else {
              uncount()
              reject(new Error('wait aborted'))
            }
          }
          job.waitResolvers.add(onSettled)
          d.signal.addEventListener('abort', onAbort, { once: true })
        })
      } finally {
        uncount()
      }
    }
    if (isTerminal(job.status)) job.reported = true
    return this.snapshot(job)
  }

  onJobDone(listener: JobDoneListener): () => void {
    return this.layers.effect(
      this.ctx,
      layer => layer.listeners.append(listener),
      { label: 'jobs.onJobDone()' },
    )
  }

  onJobsChanged(listener: JobsChangedListener): () => void {
    return this.layers.effect(
      this.ctx,
      layer => layer.changed.append(listener),
      { label: 'jobs.onJobsChanged()' },
    )
  }

  attachController(name: string): () => void {
    // One token per call keeps duplicate labels independently disposable.
    const token = Symbol(name)
    return this.layers.effect(
      this.ctx,
      layer => layer.controllers.append(token),
      { label: 'jobs.attachController()' },
    )
  }

  promote(id: JobId, caller?: Agent): void {
    const job = this.expect(id)
    this.assertAccess(job, caller)
    // Idempotent: an ordinary record — promoted or never foreground — changes nothing.
    if (!job.foreground) return
    job.foreground = false
    this.notifyChanged(job.owner)
  }

  async readOutputPage(id: JobId, caller: Agent | undefined, request: JobOutputPageRequest): Promise<JobOutputPage> {
    const job = this.expect(id)
    this.assertAccess(job, caller)
    const { offsetBytes, maxBytes } = request
    // The request may arrive from the wire, so each field is checked as unknown input.
    const stream: unknown = request.stream
    if (stream !== 'stdout' && stream !== 'stderr') {
      throw new Error(`invalid output stream: expected 'stdout' or 'stderr', got ${JSON.stringify(stream)}`)
    }
    if (!Number.isSafeInteger(offsetBytes) || offsetBytes < 0) {
      throw new Error(`invalid output offset: expected a non-negative safe integer, got ${JSON.stringify(offsetBytes)}`)
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new Error(`invalid output page size: expected a positive safe integer, got ${JSON.stringify(maxBytes)}`)
    }
    const page = await pagedStream(job.id, job.hooks.outputStreams?.(), stream)
      .readPage(offsetBytes, Math.min(maxBytes, MAX_OUTPUT_PAGE_BYTES))
    if (page === null) throw new Error(`output before byte ${offsetBytes} of job ${id} is no longer available`)
    return page
  }

  async extractOutput(id: JobId, caller: Agent | undefined, signal?: AbortSignal): Promise<JobExtraction> {
    const job = this.expect(id)
    this.assertAccess(job, caller)
    const streams = job.hooks.outputStreams?.()
    const stdout = pagedStream(id, streams, 'stdout')
    signal?.throwIfAborted()
    this.runTempDir ??= resolveRunTempDir()
    const path = join(this.runTempDir, `${EXTRACTION_FILE_PREFIX}${randomBytes(8).toString('hex')}.txt`)
    const handle = await open(path, 'wx', 0o600)
    try {
      try {
        const written = await writeOutput(handle, id, stdout, streams?.stderr, signal)
        return { path, ...written }
      } finally {
        await handle.close()
      }
    } catch (error) {
      // An aborted, failed, or unrecoverable extraction leaves no partial file behind.
      await rm(path, { force: true })
      throw error
    }
  }

  /**
   * Whether an attached job controller can collect and stop work owned by
   * `owner`. The global layer holds every controller attached from an unscoped
   * context — a host composition's own controls — and therefore serves every
   * owner; a scoped controller serves exactly the agents composed under it.
   * @param owner - the job's owner, or undefined for unowned work.
   * @returns whether some reachable controller serves the owner.
   */
  private servesOwner(owner?: Agent): boolean {
    if (!this.layers.global.controllers.isEmpty()) return true
    return this.layers.chainLayers(owner === undefined ? undefined : scopeOf(owner.ctx))
      .some(layer => !layer.controllers.isEmpty())
  }

  /** Count authoritative active records, foreground ones excluded, for one exact owner or the shared unowned bucket. */
  private activeTaskCount(owner: Agent | undefined): number {
    let count = 0
    for (const job of this.store.values()) {
      if (!job.foreground && job.owner === owner && (job.status === 'running' || job.status === 'stopping')) count += 1
    }
    return count
  }

  /**
   * The completion listeners that own `owner`'s notices: the global layer's
   * first, then each scoped layer along the owner's chain. A listener outside
   * that chain belongs to another composition and must not deliver, or the
   * owner reads one notice per mounted preset.
   * @param owner - the settled job's owner, or undefined for unowned work.
   * @returns the listeners to notify, in registration order per layer.
   */
  private *listenersFor(owner?: Agent): IterableIterator<JobDoneListener> {
    yield* this.layers.global.listeners.values()
    const scope = owner === undefined ? undefined : scopeOf(owner.ctx)
    for (const layer of this.layers.chainLayers(scope)) yield* layer.listeners.values()
  }

  /** Look up a job or fail loud. */
  private expect(id: JobId): TrackedTask {
    const job = this.store.get(id)
    if (job === undefined) throw new Error(`unknown job ${id}`)
    return job
  }

  /**
   * The isolation fence: a job with an owner is reachable only by callers
   * whose session id matches (`!== undefined` semantics — an unowned job is
   * open, and a no-agent caller can never match an owned one).
   */
  private assertAccess(job: TrackedTask, caller?: Agent): void {
    if (job.owner !== undefined && job.owner.id !== caller?.id) {
      throw new Error(`job ${job.id} belongs to another session`)
    }
  }

  /**
   * Feed the retained ring from a producer's non-consuming tap until the tap
   * runs dry, without touching any consuming cursor. One pump is bounded so a
   * tap that never runs dry cannot spin; the next read or follow pumps again.
   * A producer without a tap is left alone: its ring receives only what the
   * model reads.
   * @returns whether the tap offered a cursor; false means the producer has
   *   none (yet, or at all) and nothing was pumped.
   */
  private pump(job: TrackedTask, tap: () => string | undefined): boolean {
    for (let pumped = 0; pumped < TAP_PUMP_CHUNKS; pumped += 1) {
      const delta = tap()
      if (delta === undefined) return pumped > 0
      if (delta.length === 0) return true
      job.ring.append(delta)
    }
    return true
  }

  /** Project a fresh read-only snapshot from the mutable record. */
  private snapshot(job: TrackedTask): JobSnapshot {
    const ownerSession = job.owner?.id
    return {
      id: job.id,
      kind: job.kind,
      label: job.label,
      ...job.outputLimitBytes !== undefined ? { outputLimitBytes: job.outputLimitBytes } : {},
      ...ownerSession !== undefined ? { ownerSession } : {},
      status: job.status,
      ...job.detail !== undefined ? { detail: job.detail } : {},
      startedAt: job.startedAt,
      ...job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {},
      reported: job.reported,
      ...job.foreground ? { foreground: true as const } : {},
      ...job.toolCall !== undefined ? { toolCall: { callId: job.toolCall.callId } } : {},
      ...job.cwd !== undefined ? { cwd: job.cwd } : {},
      ...job.exitCode !== undefined ? { exitCode: job.exitCode } : {},
      ...job.signal !== undefined ? { signal: job.signal } : {},
    }
  }

  /**
   * The change observers that own `owner`'s updates, resolved exactly like
   * {@link listenersFor}: the global layer — a host composition's own carrier,
   * which serves every owner — then each scoped layer along the owner's chain.
   * An observer outside that chain belongs to another composition and would
   * otherwise be told about agents it does not compose.
   * @param owner - the owner whose visible set moved, or undefined for unowned work.
   * @returns the observers to notify, in registration order per layer.
   */
  private *changedFor(owner?: Agent): IterableIterator<JobsChangedListener> {
    yield* this.layers.global.changed.values()
    const scope = owner === undefined ? undefined : scopeOf(owner.ctx)
    for (const layer of this.layers.chainLayers(scope)) yield* layer.changed.values()
  }

  /**
   * Announce that one owner's visible set changed. Each listener is contained
   * so an observer cannot break a lifecycle commit that already happened.
   */
  private notifyChanged(owner: Agent | undefined): void {
    for (const listener of this.changedFor(owner)) {
      try {
        listener(owner)
      } catch (error: unknown) {
        this.selfCtx.logger.warn(`jobs: onJobsChanged listener threw: ${String(error)}`)
      }
    }
  }

  /**
   * Keep at most {@link MAX_SETTLED_FOREGROUND_PER_OWNER} settled foreground
   * records for one exact owner, the shared unowned bucket counting as one
   * owner. The oldest by `finishedAt`, then `startedAt`, is removed first. A
   * live foreground record and any promoted or ordinary record never count.
   * The caller's own change notification publishes the removal.
   */
  private trimSettledForeground(owner: Agent | undefined): void {
    const settled = [...this.store.values()].filter(
      (job): job is TrackedTask & { finishedAt: number } =>
        job.foreground && job.owner === owner && job.finishedAt !== undefined,
    )
    const excess = settled.length - MAX_SETTLED_FOREGROUND_PER_OWNER
    if (excess <= 0) return
    settled.sort((left, right) => left.finishedAt - right.finishedAt || left.startedAt - right.startedAt)
    for (const job of settled.slice(0, excess)) this.store.delete(job.id)
  }

  /**
   * Record the first terminal outcome, release waiters, then announce
   * completion. First-wins preserves a teardown force-failure against late
   * producer settlement. Pending waits mark the job reported before listeners
   * run. Completion is announced last because a reporter may open a model turn
   * synchronously: every other observer of this settlement must already have
   * seen the committed record. A foreground record is never announced: its
   * settlement is observed, its retention cap is applied under the same
   * change notification, and no completion listener runs for it.
   */
  private settle(job: TrackedTask, outcome: JobOutcome): void {
    if (isTerminal(job.status)) return
    job.status = outcome.status
    job.detail = outcome.detail
    job.output = outcome.output
    job.exitCode = outcome.exitCode
    job.signal = outcome.signal
    job.finishedAt = Date.now()
    if (job.waiters > 0) job.reported = true
    const snapshot = this.snapshot(job)
    const waitResolvers = [...job.waitResolvers]
    job.waitResolvers.clear()
    for (const resolveWait of waitResolvers) resolveWait()
    job.markSettled()
    const foreground = job.foreground
    if (foreground) this.trimSettledForeground(job.owner)
    this.notifyChanged(job.owner)
    if (foreground || this.listenersClosed) return
    for (const listener of this.listenersFor(job.owner)) {
      try {
        const returned = listener(snapshot, job.owner)
        void Promise.resolve(returned).catch((error: unknown) => {
          this.selfCtx.logger.warn(`jobs: onJobDone listener rejected for ${job.id}: ${String(error)}`)
        })
      } catch (error: unknown) {
        this.selfCtx.logger.warn(`jobs: onJobDone listener threw for ${job.id}: ${String(error)}`)
      }
    }
  }

  /**
   * Attach one awaited cleanup through the exact owner's scope. This survives
   * producer reloads and joins agent quiescence; the retained disposer lets
   * service teardown detach the cross-fiber effect. Fails when the registry is
   * absent or the owner is not its currently registered instance.
   */
  private ensureOwnerCleanup(owner: Agent): void {
    const ownerId = owner.id
    const agents = this.selfCtx.get('agents')
    if (agents === undefined) {
      throw new Error('background job ownership requires the agent registry (load @deepseek-ai/dsh-agent)')
    }
    if (agents.get(ownerId) !== owner) {
      throw new Error(`agent "${ownerId}" is not the registered agent instance (background job owner must be live)`)
    }
    if (this.ownerCleanups.has(owner)) return
    // Record only after attach succeeds; a disposing scope rejects new effects.
    const detach = owner.ctx.effect(() => async () => {
      this.ownerCleanups.delete(owner)
      await this.disposeOwned(owner)
    }, 'jobs.ownerCleanup()')
    this.ownerCleanups.set(owner, detach)
  }

  /** Cancel, await terminal records, and drop every job owned by one exact agent lifecycle. */
  private async disposeOwned(owner: Agent): Promise<void> {
    const owned = [...this.store.values()].filter(job => job.owner === owner)
    this.cancelForTeardown(owned, 'owner disposed')
    await Promise.all(owned.map(job => job.settled))
    for (const job of owned) this.store.delete(job.id)
    // Removal is the one visible-set change no per-job record carries, so it
    // must be announced here or an observer keeps the dropped rows forever.
    if (owned.length > 0) this.notifyChanged(owner)
  }

  /**
   * Close listeners, cancel live jobs, await settlement, and detach owner
   * effects. Throwing cancels are force-failed to avoid teardown deadlock.
   */
  private async disposeAll(): Promise<void> {
    // The flag is the whole guard: each layer entry's undo belongs to the fiber
    // that registered it, so this service may not drop them on its own way out.
    this.listenersClosed = true
    const all = [...this.store.values()]
    this.cancelForTeardown(all, 'jobs service disposed')
    await Promise.all(all.map(job => job.settled))
    // Distinct owners whose records just disappeared. A change observer files
    // into the layer of the context that registered it, so a consumer mounted
    // outside this service — the api-proxy carrier registers from the mux
    // stream — is still reachable here. Without this it keeps the rows it last
    // received after a registry reload.
    const emptied = new Set(all.map(job => job.owner))
    this.store.clear()
    for (const owner of emptied) this.notifyChanged(owner)
    // Detach cross-fiber owner effects after the shared store is quiescent.
    const ownerCleanups = [...this.ownerCleanups.values()]
    this.ownerCleanups.clear()
    await Promise.all(ownerCleanups.map(cleanup => Promise.resolve(cleanup())))
  }

  /**
   * Cancel jobs during teardown with per-job containment. A throwing cancel
   * force-fails the record and reports a possible orphan; a cancel that returns
   * without settling remains indistinguishable from a slow stop and may stall.
   */
  private cancelForTeardown(jobs: TrackedTask[], reason: string): void {
    for (const job of jobs) {
      if (isTerminal(job.status)) continue
      // Teardown cancellation is a kill without a caller, so it claims the
      // terminal report the same way `kill()` does. Nothing will read a notice
      // for a job whose owner or service is being destroyed, and a waking
      // reporter would spend a model request per teardown layer. This is
      // decided before the producer runs: the force-failure below settles the
      // record too, so a throwing cancel must not be the one path that
      // announces an unreported completion into a disposing owner.
      job.reported = true
      try {
        job.cancel(reason)
        job.status = 'stopping'
        // Teardown reaches settlement only after the producer releases, which a
        // slow stop can defer; announcing the transition here is what keeps an
        // observer from showing `running` for that whole window.
        this.notifyChanged(job.owner)
      } catch (error: unknown) {
        const detail = `cancel threw during teardown; work may be orphaned: ${String(error)}`
        this.selfCtx.logger.warn(`jobs: cancel of ${job.id} threw during teardown; job record forced failed and work may be orphaned: ${String(error)}`)
        this.settle(job, { status: 'failed', detail })
      }
    }
  }
}

export default LocalJobRegistry
