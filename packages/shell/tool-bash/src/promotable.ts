/**
 * Foreground execution whose explicit timeout promotes instead of killing:
 * the tool races its own deadline against the live process, which is a
 * foreground job from the start so a viewer can follow or stop it. Expiry
 * promotes that record into the background job the model collects, so the
 * command keeps running under the id it already had and settles through the
 * ordinary completion notice.
 *
 * @module @deepseek-ai/dsh-tool-bash/promotable
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JobId, JobRegistry } from '@deepseek-ai/dsh-jobs'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { ShellExecRequest, ShellExecSpec, ShellProcess, ShellExecutor } from '@deepseek-ai/dsh-shell'
import { isHumanStop, processHooks, tolerate } from './background.ts'

/** The result union the bash tool returns for a promotable foreground call. */
export type PromotableResult =
  | { kind: 'timeout-background'; jobId: string; timeoutMs: number }
  | {
    kind: 'foreground'
    exitCode: number | null
    signal: NodeJS.Signals | null
    timedOut: false
    aborted: boolean
    timeoutMs: number
    /** True when a human stopped the command while it ran. */
    stopped: boolean
    stdout: { text: string; truncated: boolean }
    stderr: { text: string; truncated: false }
    governor?: { killed: string; peakBytes?: number; limitBytes?: number }
  }

/** Inputs for one promotable foreground run. */
export interface PromotableInputs {
  readonly shell: ShellExecutor
  readonly request: ShellExecRequest
  readonly signal: AbortSignal
  readonly jobs: JobRegistry
  readonly command: string
  readonly agent: Agent | undefined
  /** The tool call that runs the command, recorded on its foreground job. */
  readonly toolCall: { callId: string }
  readonly escalationModes: readonly SandboxMode[]
  /** Receives one diagnostic line when the job record cannot be read for the stop lookup. */
  readonly warn: (message: string) => void
  readonly abortedError: () => Error
  /** Governor breach stamped on an in-budget completion, when a governor is mounted. */
  readonly breach: { killed: string; peakBytes?: number; limitBytes?: number } | undefined
}

/**
 * Run one explicitly timed-out command with promotion semantics: race the
 * process against the resolved timeout; expiry promotes the command's
 * foreground record and returns its id, an in-budget completion renders the
 * ordinary foreground result (stderr rides the process read's marked
 * section), and a caller abort kills the process and rethrows the abort. A
 * registry that refuses the foreground record leaves the run unregistered:
 * expiry then adopts the live process as a new job, exactly as it would
 * without a foreground record.
 * @param inputs - shell, request, signals, jobs, and rendering inputs.
 * @returns the timeout-background receipt or the foreground result.
 */
export async function runPromotableForeground(inputs: PromotableInputs): Promise<PromotableResult> {
  const { shell, request, signal, jobs, command, agent, toolCall, escalationModes, warn, abortedError, breach } = inputs
  // The executor signal carries only the caller's abort; the timeout race is ours.
  const controller = new AbortController()
  const onAbort = (): void => { controller.abort() }
  if (signal.aborted) controller.abort()
  else signal.addEventListener('abort', onAbort, { once: true })
  try {
    const spec: ShellExecSpec = shell.resolve({ ...request, signal: controller.signal })
    const process: ShellProcess = await shell.start(spec)
    if (controller.signal.aborted) {
      process.kill()
      throw abortedError()
    }
    const hooks = processHooks(process, escalationModes)
    const owner = agent !== undefined ? { owner: agent } : {}
    // The record exists from the start, so the id a viewer follows is the id
    // the model later collects.
    let jobId: JobId | undefined
    try {
      jobId = jobs.start({
        kind: 'bash',
        label: command,
        ...owner,
        foreground: true,
        toolCall,
        ...request.workdir !== undefined ? { cwd: request.workdir } : {},
        run: () => hooks,
      })
    } catch {
      // The registry refused the record, so no controller serves the owner or
      // the job limit is reached: the run stays unregistered, and a refusal at
      // expiry below reports it the same way an unregistered run would.
      jobId = undefined
    }
    const done = process.done.then(() => 'done' as const)
    const expiry = new Promise<'expired'>((resolve) => {
      setTimeout(() => { resolve('expired') }, spec.timeoutMs)
    })
    const winner = await Promise.race([done, expiry])
    const callerAborted = (): boolean => controller.signal.aborted
    if (winner === 'expired' && !callerAborted()) {
      // Lost the race to our own deadline: the command outlives the call as a
      // background job, under the id it was registered with.
      if (jobId === undefined) {
        jobId = jobs.start({ kind: 'bash', label: command, ...owner, run: () => hooks })
      } else {
        jobs.promote(jobId, agent)
      }
      return { kind: 'timeout-background', jobId, timeoutMs: spec.timeoutMs }
    }
    await process.done
    if (callerAborted()) throw abortedError()
    const read = process.readOutput()
    const registered = jobId
    return {
      kind: 'foreground',
      exitCode: process.exitCode,
      signal: process.signal,
      timedOut: false,
      aborted: false,
      timeoutMs: spec.timeoutMs,
      // A human stop is reported in the result; the record itself never fails it.
      stopped: registered !== undefined
        && tolerate(warn, 'reading the foreground job record', false, () => isHumanStop(hooks, jobs.get(registered, agent))),
      stdout: { text: read.delta, truncated: read.lossy },
      stderr: { text: '', truncated: false },
      ...breach !== undefined ? { governor: breach } : {},
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}
