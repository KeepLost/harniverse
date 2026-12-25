/**
 * Types shared by job producers, the registry, and controllers. The
 * service implementation lives in `./index.ts`.
 * @module @deepseek-ai/dsh-jobs/types
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { JobId } from './brand.ts'

export { JobId } from './brand.ts'

/**
 * Task lifecycle: `running`, optionally `stopping`, then exactly one terminal
 * status. Producer-specific facts belong in {@link JobSnapshot.detail}.
 */
export type JobStatus = 'running' | 'stopping' | 'completed' | 'killed' | 'failed'

/**
 * Producer-defined job kinds. Plugins extend this map by declaration merging;
 * the registry treats every value as an opaque id namespace.
 */
export interface JobKindMap {
  bash: 'bash'
  subagent: 'subagent'
}

/** The merge-extensible union of registered producer kind names. */
export type JobKind = JobKindMap[keyof JobKindMap]

/** Terminal result supplied by a producer through {@link JobHooks.done}. */
export interface JobOutcome {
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

/**
 * Producer declaration passed to {@link JobRegistry.start}. The runtime
 * preflights access and cleanup before invoking {@link run}; the producer owns
 * execution resources while the runtime owns identity and lifecycle state.
 */
export interface JobStart {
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

/** Hooks through which the runtime controls and observes producer work. */
export interface JobHooks {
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

/** One decoded page of a job's complete output stream. */
export interface JobOutputPage {
  /** The page's text; empty at or past the end of the stream. */
  text: string
  /** Whole-stream byte offset just past the page. */
  nextOffsetBytes: number
  /** Byte length of the complete stream at read time. */
  totalBytes: number
}

/** Page-wise access to one complete output stream of a job. */
export interface JobOutputStream {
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

/** A job's complete-output streams; a stream is present only when the producer collected it. */
export interface JobOutputStreams {
  stdout?: JobOutputStream
  stderr?: JobOutputStream
}

/** One page request against a job's complete output. */
export interface JobOutputPageRequest {
  /** Which stream to page. */
  stream: 'stdout' | 'stderr'
  /** Whole-stream byte offset to start from. */
  offsetBytes: number
  /** Page byte budget. */
  maxBytes: number
}

/** The text file an extraction wrote. */
export interface JobExtraction {
  /** Absolute path of the extracted text file. */
  path: string
  /** Byte length of the file. */
  bytes: number
  /** Number of lines in the file. */
  lines: number
}

/**
 * A read-only projection of one job, safe to hand to listeners and tools —
 * a fresh object per call, never live registry state.
 */
export interface JobSnapshot {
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

/** Non-consuming window into one job's retained output ring. */
export interface JobFollow {
  /** Ring bytes from the requested offset (or the ring's start, whichever is later). */
  text: string
  /** Offset to pass next time; advances even when the ring truncated early bytes. */
  nextOffsetBytes: number
  /** True when the requested offset fell before the ring's retained start. */
  truncated: boolean
  /** Total bytes the producer has emitted into the ring so far. */
  totalBytes: number
  /** The job's state at read time. */
  snapshot: JobSnapshot
}

/** Options on one kill request. */
export interface JobKillOptions {
  /** Logged reason forwarded to the producer. */
  reason?: string
  /**
   * Whether the killer claims the terminal report (default `true`, the
   * model's `job_kill` semantics: no completion notice follows). A human
   * stop passes `false` — it has no model-visible channel, so the
   * settlement flows through the ordinary completion notice.
   */
  reported?: boolean
}

/** Output and post-read state returned by {@link JobRegistry.read}. */
export interface JobRead {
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

/**
 * Completion callback with the exact owner supplied at start, or `undefined`
 * for an unowned job. Returned promises are observed but not awaited.
 */
export type JobDoneListener = (
  snapshot: JobSnapshot,
  owner: Agent | undefined,
) => void | PromiseLike<void>

/**
 * Observation callback for a change to what one owner's {@link JobRegistry.list}
 * would return. It is owner-granular rather than job-granular because the
 * change may be a removal, which no per-job record can express, and because
 * its consumers re-read the whole visible set anyway.
 *
 * An `undefined` owner means an unowned job changed, so every caller's visible
 * set changed with it.
 */
export type JobsChangedListener = (owner: Agent | undefined) => void
