/**
 * The background-job Service Definition (`ctx.jobs`). It owns the contract for
 * job ids, session-scoped access, lifecycle state, completion listeners, and
 * owner cleanup while producers retain their execution resources. The
 * process-local registry lives in `@deepseek-ai/dsh-jobs-local`.
 * @module @deepseek-ai/dsh-jobs
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {
  JobDoneListener, JobExtraction, JobFollow, JobId, JobKillOptions, JobOutputPage, JobOutputPageRequest, JobRead,
  JobSnapshot, JobStart, JobsChangedListener,
} from './types.ts'

export { JobId } from './types.ts'
export type {
  JobDoneListener,
  JobExtraction,
  JobHooks,
  JobKind,
  JobKindMap,
  JobOutcome,
  JobFollow,
  JobKillOptions,
  JobOutputPage,
  JobOutputPageRequest,
  JobOutputStream,
  JobOutputStreams,
  JobRead,
  JobSnapshot,
  JobStart,
  JobStatus,
  JobsChangedListener,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    jobs: JobRegistry
  }
}

/**
 * Abstract background job registry. Subclass, implement the abstract methods,
 * and load the subclass as a plugin — it registers as `ctx.jobs` (one
 * implementation per context; loading a second throws, which is cordis'
 * standard duplicate-service behavior).
 *
 * Implementations must honor these semantics:
 * - Registrations outlive producer and controller fibers. Owner and
 *   service disposal cancel live work and await compliant producers; a
 *   throwing teardown cancel force-fails only the record. Teardown
 *   cancellation also marks the record reported, because a record its owner
 *   is being destroyed for has no reader left.
 * - Owned-job access is fenced by the owner's session id. Ids are
 *   predictable, so authorization — not secrecy — is the boundary.
 * - Settlement is first-wins: one terminal record, released waiters, and one
 *   round of contained listener notification, even against a late producer
 *   outcome. Completion is announced last, after the record is committed and
 *   every other observer of the settlement has seen it, because a reporter
 *   may open a model turn synchronously.
 * - Output has one consuming cursor per producer. A producer with a
 *   {@link JobHooks.tapOutput} pump feeds the retained ring from that tap, so
 *   {@link read} serves the model at its own ring cursor and a viewer's
 *   {@link follow} never takes output away from it; a producer without a tap
 *   is never pumped for a viewer, and its ring holds only what the model has
 *   read. Ring offsets are string units, whatever their wire names say.
 * - A {@link JobStart.foreground} start is exempt from any active-job cap, is
 *   not announced while it stays foreground, and is retained after settlement
 *   under a bounded per-owner cap; {@link promote} restores the ordinary
 *   semantics under the same id.
 * - {@link start} refuses work while no attached job controller serves the
 *   spec's owner, so a producer cannot start work that owner cannot collect
 *   or stop. One registry serves every composition in the process, so this
 *   question — and completion-listener delivery — is owner-relative rather
 *   than process-wide: registrations made from an unscoped context serve
 *   every owner, and registrations made under an agent composition's scope
 *   serve exactly the agents composed under it.
 */
export abstract class JobRegistry extends Service {
  constructor(ctx: Context) {
    // `abstract` erases at runtime, so a composition row naming this package
    // would register a ctx.jobs with no method implementations and fail far
    // from the misconfiguration. Fail loud at load instead.
    if (new.target === JobRegistry) {
      throw new Error('@deepseek-ai/dsh-jobs is the abstract job registry seam; load an implementation such as @deepseek-ai/dsh-jobs-local instead')
    }
    super(ctx, 'jobs')
  }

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
}

export default JobRegistry
