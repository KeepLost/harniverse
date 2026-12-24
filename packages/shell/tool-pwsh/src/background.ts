/**
 * Generic-task adaptation for background pwsh process handles — the shell-agnostic
 * twin of `dsh-tool-bash`'s background adaptation.
 *
 * @module @deepseek-ai/dsh-tool-pwsh/background
 */

/* jscpd:ignore-start -- deliberate twin of dsh-tool-bash/background.ts (Agent Note). */

import type { JobHooks, JobOutcome } from '@deepseek-ai/dsh-jobs'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { ShellProcess, ShellProcessRead } from '@deepseek-ai/dsh-shell'
import { hasSandboxNotice, renderPwshProcessRead } from './render.ts'

/**
 * Adapt one live process into the hooks `ctx.jobs` controls it through.
 * `cancel` kills the process; `done` reports the mapped outcome with the exit
 * code and signal; both output cursors — the model's consuming
 * {@link JobHooks.readOutput} and, for a handle that offers one, the
 * non-consuming {@link JobHooks.tapOutput} — render through
 * {@link renderPwshProcessRead}. The sandbox denial or runner-failure notice
 * reaches each cursor at most once: sandbox facts are stamped at settlement,
 * so every later read would repeat it. A handle that exposes complete-output
 * streams forwards them through {@link JobHooks.outputStreams}.
 * @param process - the live process handle.
 * @param escalationModes - escalation targets advertised by this composition.
 * @returns the hooks for the `ctx.jobs` registration.
 */
export function processHooks(process: ShellProcess, escalationModes: readonly SandboxMode[] = []): JobHooks {
  const sandboxNoticeSeen = { read: false, tap: false }
  const render = (read: ShellProcessRead, cursor: 'read' | 'tap'): string => {
    if (sandboxNoticeSeen[cursor]) return renderPwshProcessRead(read)
    const text = renderPwshProcessRead(read, process.sandbox, escalationModes)
    sandboxNoticeSeen[cursor] = hasSandboxNotice(process.sandbox)
    return text
  }
  const tap = process.tapOutput?.bind(process)
  const outputStreams = process.outputStreams?.bind(process)
  return {
    cancel: () => { process.kill() },
    done: process.done.then(() => ({ ...processOutcome(process), exitCode: process.exitCode, signal: process.signal })),
    readOutput: () => render(process.readOutput(), 'read'),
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
  // infrastructure-failure outcome, then map spawn failures and
  // sandbox.runnerFailed to task `failed`. The current contract aliases a spawn
  // failure with a signal-less kill and a runner failure with an ordinary
  // wrapper exit; real nonzero command exits must remain `completed`.
  if (proc.status === 'killed') {
    return { status: 'killed', detail: proc.signal !== null ? `signal: ${proc.signal}` : 'killed before exit' }
  }
  return { status: 'completed', detail: `exit code: ${proc.exitCode ?? 0}` }
}
/* jscpd:ignore-end */
