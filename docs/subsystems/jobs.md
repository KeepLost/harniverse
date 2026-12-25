# Background Task Runtime

English | [中文](jobs.zh.md)

Types shared by long-running producers, `ctx.jobs`, and job controls. The [runtime Agent Note](../../.agents/notes/implemented/architecture/2026-06-20-generic-long-running-tool-runtime.md) owns the design; this page records the exact fields and variants from [`packages/jobs/jobs/src/types.ts`](../../packages/jobs/jobs/src/types.ts).

## Ids and status

`JobId` is a [branded id](core.md#branded-ids) generated as `<kind>-N`. Access control relies on owner authorization, not id secrecy. `JobKind` derives from a merge-extensible map; the registry treats kinds as opaque id namespaces.

```ts type-equiv
/**
 * Producer-defined job kinds. Plugins extend this map by declaration merging;
 * the registry treats every value as an opaque id namespace.
 */
interface JobKindMap {
  bash: 'bash'
  subagent: 'subagent'
}
```

`JobStatus` is `'running' | 'stopping' | 'completed' | 'killed' | 'failed'`; producer-specific facts belong in `JobSnapshot.detail`.

## Producer contract

`JobStart` declares identity and a starter. The runtime finishes preflight before calling `run()` and commits without a later failable step. Producers own execution resources; the runtime owns identity, access, and lifecycle state.

```ts type-equiv
/**
 * Producer declaration passed to {@link JobRegistry.start}. The runtime
 * preflights access and cleanup before invoking {@link run}; the producer owns
 * execution resources while the runtime owns identity and lifecycle state.
 */
interface JobStart {
  /** Producer kind — also the id prefix (`bash`, `subagent`, …). */
  kind: JobKind
  /** One-line model-facing label (the command; the delegation description). */
  label: string
  /**
   * Optional UTF-8 byte cap for each complete model-facing completion notice or
   * output read, including controller status metadata.
   */
  outputLimitBytes?: number
  /**
   * Owning live agent. Access is fenced by its session id, and agent disposal
   * cancels and awaits the job. The instance must be the one currently
   * registered under its agent id. Omitting the owner creates an unowned job,
   * open to any caller until service disposal.
   */
  owner?: Agent
  /**
   * Start the work after preflight and synchronously return its hooks. Called
   * once; a throw leaves nothing registered, and the producer must clean up any
   * partially started resources.
   */
  run(): JobHooks
  /**
   * True for the record of a FOREGROUND command: a viewer follows it while
   * the tool call runs. It never counts against the active-job cap, is never
   * announced while it stays foreground, stays out of `job_list`, and is
   * retained after settlement so its complete output stays readable.
   * {@link JobRegistry.promote} turns it into an ordinary background job.
   */
  foreground?: true
  /** The tool call that started the job, so a viewer can link its card to it. */
  toolCall?: { callId: string }
  /** Working directory the job runs in. */
  cwd?: string
}
```

`JobHooks.done` resolves after the producer releases its resources, not merely when work finishes. Optional `readOutput` distinguishes consuming stream jobs from final-output-only jobs. Optional `tapOutput` is a second, non-consuming cursor: the registry feeds its retained ring from it, so a viewer's `follow` never takes output away from the model's `read` cursor. Optional `outputStreams` exposes the complete output for paged reads and extraction.

```ts type-equiv
/** Hooks through which the runtime controls and observes producer work. */
interface JobHooks {
  /**
   * Request termination. Must be synchronous, idempotent, and eventually settle
   * {@link done}; throws propagate. The optional reason is forwarded verbatim.
   */
  cancel(reason?: string): void
  /**
   * Resolves after the producer releases its resources, not merely when work
   * finishes. Must not reject; the runtime converts a rejection to `failed`.
   * If teardown cancellation throws, the runtime may force-fail only the
   * registry record without claiming that the work stopped.
   */
  done: Promise<JobOutcome>
  /**
   * Consume output produced since the previous call. The producer formats
   * truncation and spill notices. Absence marks a final-output-only job; each
   * job has one consuming cursor.
   */
  readOutput?(): string
  /**
   * Non-consuming pump: output produced since this pump's own previous call,
   * never touching the {@link readOutput} cursor. The registry feeds its
   * retained ring from it, so a viewer following the job never takes output
   * away from the model. Absent on a producer without a second cursor; a
   * producer whose handle publishes asynchronously returns `undefined` until
   * it has one — or for good when the handle never offers one — and the
   * registry then falls back to the consuming {@link readOutput}.
   */
  tapOutput?(): string | undefined
  /**
   * The complete-output streams for paged reads and extraction. Undefined
   * while the producer exposes none (a final-output-only job).
   */
  outputStreams?(): JobOutputStreams | undefined
}
```

```ts type-equiv
/** Terminal result supplied by a producer through {@link JobHooks.done}. */
interface JobOutcome {
  /** How the job ended: finished (`completed`), cancelled (`killed`), or broke (`failed`). */
  status: 'completed' | 'killed' | 'failed'
  /** Kind-specific detail rendered into status lines ('exit code: 3', 'max-tokens'). */
  detail?: string
  /** Final output for jobs without `readOutput`; stream jobs leave it unset. */
  output?: string
  /** Process exit code, when the producer's work ended by exiting. */
  exitCode?: number | null
  /** Signal name that ended the producer's work, when one did. */
  signal?: string | null
}
```

## Complete output

A producer that collects its complete output exposes it through `JobHooks.outputStreams`. The retained ring that `follow` reads is bounded and non-consuming; the streams are the whole record, so a viewer pages them from the start and the model can extract them to a file that outlives the ring.

```ts type-equiv
/** One decoded page of a job's complete output stream. */
interface JobOutputPage {
  /** The page's text; empty at or past the end of the stream. */
  text: string
  /** Whole-stream byte offset just past the page. */
  nextOffsetBytes: number
  /** Byte length of the complete stream at read time. */
  totalBytes: number
}
```

```ts type-equiv
/** Page-wise access to one complete output stream of a job. */
interface JobOutputStream {
  /** Byte length of the complete stream so far. */
  totalBytes(): number
  /**
   * Read one decoded page.
   * @param offsetBytes - whole-stream offset to start from.
   * @param maxBytes - page byte budget.
   * @returns the page, or null when the offset is no longer recoverable.
   */
  readPage(offsetBytes: number, maxBytes: number): Promise<JobOutputPage | null>
}
```

```ts type-equiv
/** A job's complete-output streams; a stream is present only when the producer collected it. */
interface JobOutputStreams {
  stdout?: JobOutputStream
  stderr?: JobOutputStream
}
```

```ts type-equiv
/** One page request against a job's complete output. */
interface JobOutputPageRequest {
  /** Which stream to page. */
  stream: 'stdout' | 'stderr'
  /** Whole-stream byte offset to start from. */
  offsetBytes: number
  /** Page byte budget. */
  maxBytes: number
}
```

```ts type-equiv
/** The text file an extraction wrote. */
interface JobExtraction {
  /** Absolute path of the extracted text file. */
  path: string
  /** Byte length of the file. */
  bytes: number
  /** Number of lines in the file. */
  lines: number
}
```

## Consumer views

Snapshots are fresh read-only projections. `ownerSession` carries the shared `SessionId` used for authorization; completion listeners separately receive the exact owner object used for lifecycle cleanup. `reported` suppresses a completion notice after another reporter has delivered or committed to deliver the terminal state, including the teardown cancel that drains an owner or the service.

```ts type-equiv
/**
 * A read-only projection of one job, safe to hand to listeners and tools —
 * a fresh object per call, never live registry state.
 */
interface JobSnapshot {
  /** The registry-issued id (`<kind>-N`). */
  id: JobId
  /** The producer kind the job was registered with. */
  kind: JobKind
  /** The producer-supplied one-line label. */
  label: string
  /** Producer-owned cap for complete model-facing notices and output reads. */
  outputLimitBytes?: number
  /**
   * Owner session id used for authorization and correlation; absent for
   * unowned jobs. Completion listeners receive the exact {@link Agent}
   * separately through {@link JobDoneListener}.
   */
  ownerSession?: SessionId
  /** Current lifecycle state. */
  status: JobStatus
  /** Kind-specific status detail, present once the producer supplied one (usually terminal). */
  detail?: string
  /** Epoch ms when the job was registered. */
  startedAt: number
  /** Epoch ms when the job settled; absent while `running`/`stopping`. */
  finishedAt?: number
  /**
   * True when a kill, read, wait, or teardown cancel has reported or committed
   * to report the terminal state. Completion reporters suppress redundant
   * notices when set. Teardown claims it because the owner or service being
   * destroyed leaves no reader: a reporter that opens a turn on notice would
   * otherwise spend a model request per teardown layer.
   */
  reported: boolean
  /** True while the job is a foreground command's record (see {@link JobStart.foreground}). */
  foreground?: true
  /** The tool call that started the job. */
  toolCall?: { callId: string }
  /** Working directory the job runs in. */
  cwd?: string
  /** Process exit code recorded at settlement, when the producer's work ended by exiting. */
  exitCode?: number | null
  /** Signal name recorded at settlement, when one ended the producer's work. */
  signal?: string | null
}
```

```ts type-equiv
/** Output and post-read state returned by {@link JobRegistry.read}. */
interface JobRead {
  /**
   * Stream kinds: the consuming delta since the previous read. Final-output
   * kinds: empty while live, the terminal {@link JobOutcome.output} (or
   * empty) once settled — idempotent, never consumed.
   */
  text: string
  /** The job's state at read time. */
  snapshot: JobSnapshot
  /** Output the job has produced so far, in ring units, including what the ring no longer retains; absent for a final-output-only job. */
  emittedChars?: number
}
```

## Service behavior

The abstract [`JobRegistry`](../../packages/jobs/jobs/src/index.ts) Service Definition specifies atomic `start`, caller-scoped `get` and `list`, `read`, non-consuming `follow`, `kill`, bounded `wait`, failure-isolated `onJobDone` and `onJobsChanged` listeners, and when `attachController` becomes available. Three operations serve the complete output and the foreground lifecycle: `promote` turns a foreground record into an ordinary background job under the same id, `readOutputPage` reads one page of a complete output stream without touching any read cursor, and `extractOutput` writes the complete output through terminal-replay normalization to one private text file in the run temp directory. [`LocalJobRegistry`](../../packages/jobs/jobs-local/src/index.ts) is the process-local Service Provider. Authorization compares owner sessions; owner cleanup and admission use the exact registered `Agent` instance. The local provider's positive-safe-integer `maxConcurrentJobsPerOwner` config defaults to `10` and counts `running` plus `stopping` records per exact owner, with one shared bucket for unowned jobs; terminal producer settlement releases capacity. See [`dsh-jobs`](../../packages/jobs/jobs/README.md) for the Service Definition contract, [`dsh-jobs-local`](../../packages/jobs/jobs-local/README.md) for the registry lifecycle and admission policy, and [`dsh-tool-jobs`](../../packages/jobs/tool-jobs/README.md) for the model-facing Consumer.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxjobs--jobregistry-abstract-seam"></a>

### `ctx.jobs` — `JobRegistry` (abstract seam)

Abstract background job registry. Subclass, implement the abstract methods, and load the subclass as a plugin — it registers as `ctx.jobs` (one implementation per context; loading a second throws, which is cordis' standard duplicate-service behavior).

Implementations must honor these semantics:

- Registrations outlive producer and controller fibers. Owner and service disposal cancel live work and await compliant producers; a throwing teardown cancel force-fails only the record. Teardown cancellation also marks the record reported, because a record its owner is being destroyed for has no reader left.
- Owned-job access is fenced by the owner's session id. Ids are predictable, so authorization — not secrecy — is the boundary.
- Settlement is first-wins: one terminal record, released waiters, and one round of contained listener notification, even against a late producer outcome. Completion is announced last, after the record is committed and every other observer of the settlement has seen it, because a reporter may open a model turn synchronously.
- Output has one consuming cursor per producer. A producer with a JobHooks.tapOutput pump feeds the retained ring from that tap, so read serves the model at its own ring cursor and a viewer's follow never takes output away from it; a producer without a tap is never pumped for a viewer, and its ring holds only what the model has read. Ring offsets are string units, whatever their wire names say.
- A JobStart.foreground start is exempt from any active-job cap, is not announced while it stays foreground, and is retained after settlement under a bounded per-owner cap; promote restores the ordinary semantics under the same id.
- start refuses work while no attached job controller serves the spec's owner, so a producer cannot start work that owner cannot collect or stop. One registry serves every composition in the process, so this question — and completion-listener delivery — is owner-relative rather than process-wide: registrations made from an unscoped context serve every owner, and registrations made under an agent composition's scope serve exactly the agents composed under it.

```ts cordis-catalog
/**
 * Preflight access, validation, owner cleanup, and implementation-owned
 * admission before starting and atomically registering work. Any preflight
 * rejection leaves no job id or execution resource. A throwing starter
 * leaves nothing registered; after it returns, registration cannot fail.
 * Settlement records the outcome, notifies listeners, and releases waiters.
 * @param spec - job identity, owner, and synchronous starter.
 * @returns the registry-issued `<kind>-N` id.
 */
abstract start(spec: JobStart): JobId

/**
 * List caller-owned and unowned jobs in registration order without exposing
 * another session's labels.
 * @param caller - reading agent; a non-agent caller sees only unowned jobs.
 * @returns fresh snapshots.
 */
abstract list(caller?: Agent): JobSnapshot[]

/**
 * Return a non-consuming snapshot without changing its read cursor or notice
 * state. Throws for an unknown or foreign job.
 * @param id - job to look up.
 * @param caller - reading agent checked against the owner.
 * @returns a fresh snapshot.
 */
abstract get(id: JobId, caller?: Agent): JobSnapshot

/**
 * Read the next stream delta, or the idempotent final output after settlement.
 * A producer with a {@link JobHooks.tapOutput} pump serves the delta from
 * the retained ring at the model's own cursor, so a viewer's
 * {@link follow} never takes output away from the model. When that cursor
 * slid before the ring's retained window, the delta is the retained text
 * followed on its own line by the notice `[some output was dropped from
 * memory; the complete output can be extracted to a file with job_output
 * (extract: true)]`, unless the text already carries a producer's loss
 * notice. A terminal read marks the job reported. Throws for an unknown or
 * foreign job.
 * @param id - job to read.
 * @param caller - reading agent checked against the owner.
 * @returns output text, the post-read snapshot, and for a stream job the output produced so far.
 */
abstract read(id: JobId, caller?: Agent): JobRead

/**
 * Non-consumingly read one job's retained output ring. A tap producer's
 * ring is pumped first; a producer without a tap is never pumped here, so
 * the ring holds only what the model has read. Never marks the job
 * reported and never disturbs the model's consuming {@link read} cursor;
 * ideal for a human live viewer. Throws for an unknown or foreign job.
 * @param id - job to follow.
 * @param offsetBytes - ring offset to read from (default 0, the start).
 * @param caller - following agent checked against the owner.
 * @returns the ring window, the next offset, and the snapshot.
 */
abstract follow(id: JobId, offsetBytes?: number, caller?: Agent): JobFollow

/**
 * Request cancellation, then mark the job stopping and reported unless the
 * caller passes `{ reported: false }` (a human stop: the ordinary
 * completion notice still flows). A producer throw propagates without
 * changing job state. Throws for an unknown or foreign job.
 * @param id - job to cancel.
 * @param caller - killing agent checked against the owner.
 * @param options - optional reason and report-claim override.
 * @returns `requested` for live work, otherwise `already-finished`.
 */
abstract kill(id: JobId, caller?: Agent, options?: JobKillOptions): 'requested' | 'already-finished'

/**
 * Wait for settlement or timeout without cancelling the job. Caller abort
 * rejects only while the job is live; after settlement the terminal
 * snapshot wins so a notice suppressed for this waiter is still delivered.
 * Throws for invalid, unknown, or foreign input.
 * @param id - job to wait for.
 * @param timeoutMs - positive finite wait bound in milliseconds.
 * @param caller - waiting agent checked against the owner.
 * @param signal - optional cancellation of the wait itself.
 * @returns snapshot at settlement or timeout.
 */
abstract wait(id: JobId, timeoutMs: number, caller?: Agent, signal?: AbortSignal): Promise<JobSnapshot>

/**
 * Register an effect-scoped completion listener. It receives the settlements
 * of the owners its registering context's scope covers; each listener is
 * contained; returned promises are observed but not awaited. No listener runs
 * after service disposal.
 * @param listener - receives each terminal snapshot and its exact owner.
 * @returns disposer that unregisters the listener.
 */
abstract onJobDone(listener: JobDoneListener): () => void

/**
 * Register an effect-scoped observer of visible-set changes. It fires after
 * every commit that changes what {@link list} returns for that owner —
 * registration, every stopping transition (including the one teardown
 * performs before it awaits a slow producer), settlement, promotion, the
 * retention removal of a settled foreground record, owner-disposal
 * removal, and the emptying that service disposal commits — so an observer
 * re-reads rather than accumulating deltas.
 *
 * Delivery is owner-relative on the same terms as {@link onJobDone}: an
 * observer registered from an unscoped context — a host composition's own
 * carrier — sees every owner, while one registered under an agent
 * composition's scope sees exactly the agents composed under it.
 *
 * This is not a superset of {@link onJobDone}: that one delivers the terminal
 * record under first-wins semantics a job controller couples to notice
 * delivery, while this one carries no delivery meaning and marks nothing
 * reported. Listeners are contained and never awaited.
 * @param listener - receives the owner whose visible set changed, or
 *   `undefined` when an unowned job changed and every caller's set did.
 * @returns disposer that unregisters the listener.
 */
abstract onJobsChanged(listener: JobsChangedListener): () => void

/**
 * Attach an effect-scoped controller that can read and stop jobs. It serves the
 * owners its registering context's scope covers, and {@link start} refuses an
 * owner no attached controller serves.
 * @param name - diagnostic label; duplicate names remain independent.
 * @returns disposer that detaches this controller.
 */
abstract attachController(name: string): () => void

/**
 * Turn a foreground job into an ordinary background job under the same id:
 * from then on it counts against the active-job cap, announces its
 * completion when it settles, and is no longer subject to foreground
 * retention. Idempotent. Throws for an unknown or foreign job.
 * @param id - the foreground job to promote.
 * @param caller - requesting agent checked against the owner.
 */
abstract promote(id: JobId, caller?: Agent): void

/**
 * Read one page of a job's COMPLETE output stream — what the producer
 * spilled plus what it still holds — without touching any read cursor or
 * notice state. Throws for an unknown or foreign job, a job without paged
 * output, an invalid request, or an offset that is no longer recoverable.
 * @param id - job to page.
 * @param caller - reading agent checked against the owner.
 * @param request - stream, offset, and byte budget.
 * @returns the decoded page.
 */
abstract readOutputPage(id: JobId, caller: Agent | undefined, request: JobOutputPageRequest): Promise<JobOutputPage>

/**
 * Write the job's COMPLETE output so far — stdout, then stderr behind a
 * `[stderr]` line when it holds bytes — through terminal-replay
 * normalization (a carriage-return redraw keeps only its final frame, ANSI
 * escape sequences are dropped, backspaces are resolved) to one private
 * text file in the run temp directory. Leaves every read cursor untouched,
 * so it works on a running job and may repeat. Throws for an unknown or
 * foreign job, a job without paged stdout, or a failed write.
 * @param id - job to extract.
 * @param caller - requesting agent checked against the owner.
 * @param signal - aborts the extraction and removes the partial file.
 * @returns the written file's path, byte length, and line count.
 */
abstract extractOutput(id: JobId, caller: Agent | undefined, signal?: AbortSignal): Promise<JobExtraction>
```

Types: [Agent](core.md)

Source: [`packages/jobs/jobs/src/index.ts:80`](../../packages/jobs/jobs/src/index.ts)
<!-- END GENERATED cordis-surface -->
