/**
 * Generic-task adaptation for bash process handles.
 *
 * @module @deepseek-ai/dsh-tool-bash/background
 */

import type { JobHooks, JobOutcome, JobSnapshot } from '@deepseek-ai/dsh-jobs'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { ShellProcess, ShellProcessRead } from '@deepseek-ai/dsh-shell'
import { hasSandboxNotice, renderProcessRead } from './render.ts'

/** The `ctx.jobs` hooks of one live process, plus whether the registry asked them to stop. */
export interface ProcessHooks extends JobHooks {
  /** True once {@link JobHooks.cancel} ran. */
  stopRequested(): boolean
}

/**
 * Adapt one live process into the hooks `ctx.jobs` controls it through.
 * `cancel` kills the process; `done` reports the mapped outcome with the exit
 * code and signal; both output cursors — the model's consuming
 * {@link JobHooks.readOutput} and, for a handle that offers one, the
 * non-consuming {@link JobHooks.tapOutput} — render through
 * {@link renderProcessRead}. The sandbox denial or runner-failure notice
 * reaches each cursor at most once: sandbox facts are stamped at settlement,
 * so every later read would repeat it. A handle that exposes complete-output
 * streams forwards them through {@link JobHooks.outputStreams}.
 * @param process - the live process handle.
 * @param escalationModes - escalation targets advertised by this composition.
 * @returns the hooks for the `ctx.jobs` registration.
 */
export function processHooks(process: ShellProcess, escalationModes: readonly SandboxMode[] = []): ProcessHooks {
  let stopRequested = false
  const sandboxNoticeSeen = { read: false, tap: false }
  const render = (read: ShellProcessRead, cursor: 'read' | 'tap'): string => {
    if (sandboxNoticeSeen[cursor]) return renderProcessRead(read)
    const text = renderProcessRead(read, process.sandbox, escalationModes)
    sandboxNoticeSeen[cursor] = hasSandboxNotice(process.sandbox)
    return text
  }
  const tap = process.tapOutput?.bind(process)
  const outputStreams = process.outputStreams?.bind(process)
  return {
    cancel: () => {
      stopRequested = true
      process.kill()
    },
    done: process.done.then(() => ({ ...processOutcome(process), exitCode: process.exitCode, signal: process.signal })),
    readOutput: () => render(process.readOutput(), 'read'),
    stopRequested: () => stopRequested,
    ...tap !== undefined ? { tapOutput: () => render(tap(), 'tap') } : {},
    ...outputStreams !== undefined ? { outputStreams: () => outputStreams() } : {},
  }
}

/**
 * Keep job cancellation active while a remote shell is preparing its process.
 * The returned hooks forward to the ones {@link hooksFor} builds for the
 * published process. Every read is empty, and no tap or complete-output
 * stream is exposed, until the process publishes; from then on the tap and
 * the streams are exactly the ones that handle offers.
 * @param start - resolves the process handle, honouring the abort signal when preparation is cancelled.
 * @param hooksFor - builds the hooks of the published process, once.
 * @returns the `ctx.jobs` hooks wired to the preparation and the process lifetime.
 */
export function processJob(
  start: (signal: AbortSignal) => ShellProcess | Promise<ShellProcess>,
  hooksFor: (process: ShellProcess) => JobHooks,
): JobHooks {
  const controller = new AbortController()
  let process: ShellProcess | undefined
  let hooks: JobHooks | undefined
  const done: Promise<JobOutcome> = (async () => {
    try {
      const pending = start(controller.signal)
      const published: ShellProcess = isPromiseLike(pending) ? await pending : pending
      process = published
      const built = hooksFor(published)
      hooks = built
      if (controller.signal.aborted) published.kill()
      await published.done
      return await built.done
    } catch (error) {
      return { status: controller.signal.aborted ? 'killed' : 'failed', detail: error instanceof Error ? error.message : String(error) }
    }
  })()
  // An executor may hand the process over asynchronously: the tap reports
  // no cursor and the streams report none until it publishes, and the
  // registry reads both again on every use.
  return {
    cancel: (reason) => { controller.abort(reason); process?.kill() },
    done,
    readOutput: () => hooks?.readOutput?.() ?? '',
    tapOutput: () => hooks?.tapOutput?.(),
    outputStreams: () => hooks?.outputStreams?.(),
  }
}

/** Whether a start result is still pending rather than a process handle. */
function isPromiseLike(value: ShellProcess | Promise<ShellProcess>): value is Promise<ShellProcess> {
  return typeof (value as PromiseLike<ShellProcess> | undefined)?.then === 'function'
}

/**
 * Map a settled background process onto the generic task-outcome vocabulary:
 * `killed` stays `killed` (detail: the signal when one is known), everything
 * else is `completed` with the exit code as detail. A nonzero command exit is
 * reported, not failed, exactly like the foreground rendering.
 * @param proc - the settled process handle.
 * @returns the outcome for the `ctx.jobs` registration.
 */
export function processOutcome(proc: ShellProcess): { status: 'completed' | 'killed'; detail: string } {
  // TODO(background-infrastructure-outcome): widen ShellProcess with an explicit
  // infrastructure-failure outcome, then map it to task `failed`. Restricted
  // runner failures expose sandbox.runnerFailed, but unconfined spawn failures
  // still alias a signal-less kill; real nonzero command exits must remain
  // `completed`.
  if (proc.status === 'killed') {
    return { status: 'killed', detail: proc.signal !== null ? `signal: ${proc.signal}` : 'killed before exit' }
  }
  return { status: 'completed', detail: `exit code: ${proc.exitCode ?? 0}` }
}

/**
 * Whether a human stopped a registered foreground command. The registry asks
 * a job's hooks to cancel on every stop, and only a human stop leaves the
 * terminal report unclaimed, so a process that died on its own — an executor
 * timeout, a self-signal — is not a stop.
 * @param hooks - the hooks registered for the command.
 * @param snapshot - the registered record, read after the run resolved.
 * @returns true while the record is stopping, or settled killed with its report unclaimed.
 */
export function isHumanStop(hooks: ProcessHooks, snapshot: JobSnapshot): boolean {
  if (!hooks.stopRequested()) return false
  return snapshot.status === 'stopping' || (snapshot.status === 'killed' && !snapshot.reported)
}

/**
 * Run one job-registry interaction on behalf of a command that must not fail
 * because of it.
 * @param warn - receives one diagnostic line naming the failed interaction.
 * @param action - the interaction, named in that line.
 * @param fallback - the value a failed interaction yields.
 * @param run - the interaction.
 * @returns the interaction's value, or {@link fallback} when it throws.
 */
export function tolerate<T>(warn: (message: string) => void, action: string, fallback: T, run: () => T): T {
  try {
    return run()
  } catch (error: unknown) {
    // Registration refusal, lookup failure: the command's result must not
    // depend on its job record, so the interaction degrades to `fallback`.
    warn(`tool-bash: ${action} failed: ${String(error)}`)
    return fallback
  }
}
