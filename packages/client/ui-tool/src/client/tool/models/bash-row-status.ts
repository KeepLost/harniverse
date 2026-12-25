/**
 * Pure derivation of the bash row's run status from what the row knows: the
 * call's lifecycle, the job record the session mirror holds, and the result
 * view. One function answers what the row's leading chrome, its right-hand
 * status area, and its terminal card draw, so a row and its card never
 * disagree about whether the command runs or how it ended.
 * @module
 */
import type { JobView } from '@deepseek-ai/dsh-client-runtime/client'
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ToolRowState } from './tool-call-model.ts'

/**
 * Whether the registry still holds a job open, so its duration keeps ticking.
 * @param job - the registry record.
 * @returns true while the job runs or is stopping.
 */
export function isLiveJob(job: JobView): boolean {
  return job.status === 'running' || job.status === 'stopping'
}

/** Everything the status derivation needs about one command's run. */
export interface BashRunFacts {
  /** The call has not settled. */
  callRunning: boolean
  /** The settled result names the background job the command continues as. */
  background: boolean
  /** The registry record of the job this call follows; absent when the mirror holds none. */
  job: JobView | undefined
  /** Exit code off the settled result view. */
  exitCode: number | undefined
  /** Terminating signal off the settled result view. */
  signal: string | undefined
  /** The settled result reports a human stop. */
  stopped: boolean
  /** The call settled as a tool error rather than as a command result. */
  errored: boolean
  /** Epoch ms the command started; absent when the window dropped it. */
  startedAt: number | undefined
  /** Epoch ms the command ended; absent while it runs. */
  finishedAt: number | undefined
  /** The clock sample the elapsed timer reads. */
  now: number
}

/** How the row and its card state one command's run. */
export interface BashRunStatus {
  /** The command still runs: in the foreground, or as the job a settled call named. */
  running: boolean
  /** Row state attribute and leading-chrome state. */
  state: ToolRowState
  /** The status dot of the status area. */
  dot: StateDotState
  /** Visible status word beside the dot; absent while running and for a clean settle. */
  text: string | undefined
  /** Elapsed time while running, the total once settled; absent when the start is unknown. */
  duration: string | undefined
  /** Exit status the card's pill draws: none while running, for a stop, or when unknown. */
  exitCode: number | undefined
  /** Terminating signal the card's pill draws, under the same rule as the exit code. */
  signal: string | undefined
}

/**
 * The span the status area shows: the elapsed time while the command runs,
 * the total once it settled; absent when the start is unknown.
 * @param facts - what the row knows about the run.
 * @param running - whether the command still runs.
 * @returns the span in milliseconds, or undefined.
 */
function elapsedOf(facts: BashRunFacts, running: boolean): number | undefined {
  if (facts.startedAt === undefined) return undefined
  if (running) return facts.now - facts.startedAt
  return (facts.finishedAt ?? facts.startedAt) - facts.startedAt
}

/**
 * A span of time in seconds, or in minutes and seconds once it reaches a
 * minute; a clock that moved backwards never shows a negative figure.
 * @param elapsedMs - the span in milliseconds.
 * @param t - the conversation locale seat (the duration formats).
 * @returns the formatted span.
 */
function formatDuration(elapsedMs: number, t: TranslateNS<'conversation'>): string {
  const total = Math.max(0, Math.floor(elapsedMs / 1_000))
  const seconds = total % 60
  const minutes = Math.floor(total / 60)
  return minutes > 0 ? t('duration.minutes', { minutes, seconds }) : t('duration.seconds', { seconds })
}

/**
 * The status word of a failed command: its exit code when the run ended by
 * exiting, else the signal that ended it, else which side failed.
 * @param exitCode - the exit status the status judged.
 * @param signal - the terminating signal the status judged.
 * @param errored - the call itself failed rather than the command.
 * @param t - the conversation locale seat.
 * @param tTool - the Tool locale seat.
 * @returns the visible status word.
 */
function failureWord(
  exitCode: number | undefined,
  signal: string | undefined,
  errored: boolean,
  t: TranslateNS<'conversation'>,
  tTool: TranslateNS<'tool'>,
): string {
  if (exitCode !== undefined && exitCode !== 0) return t('terminal.exitCode', { code: exitCode })
  if (signal !== undefined) return t('terminal.signal', { signal })
  return errored ? t('bash.failed') : tTool('bash.jobFailed')
}

/**
 * Derive the run status of one command.
 *
 * A command runs while its call is unsettled or the background job it
 * continues as is live. A settled foreground command answers to its result
 * view; a settled result that names a job hands that decision to the registry
 * record, once it settles. A human stop outranks the exit status the kill
 * itself recorded, so a stopped command's card carries neither the exit code
 * nor the signal.
 * @param facts - what the row knows about the run.
 * @param t - the conversation locale seat (status words and durations).
 * @param tTool - the Tool locale seat (the failed-job status word).
 * @returns the status the row and its card draw.
 */
export function bashRunStatus(facts: BashRunFacts, t: TranslateNS<'conversation'>, tTool: TranslateNS<'tool'>): BashRunStatus {
  // Only a result that names the job lets the registry record speak.
  const continued = facts.background && facts.job !== undefined ? facts.job : undefined
  // A record keeps the command running only as that continued job: a settled
  // foreground call is settled whatever its retained record still says.
  const running = facts.callRunning || (continued !== undefined && isLiveJob(continued))
  const elapsedMs = elapsedOf(facts, running)
  const duration = elapsedMs === undefined ? undefined : formatDuration(elapsedMs, t)
  if (running) {
    return { running: true, state: 'running', dot: 'ongoing', text: undefined, duration, exitCode: undefined, signal: undefined }
  }
  if (facts.stopped || continued?.status === 'killed') {
    return { running: false, state: 'stopped', dot: 'warning', text: t('bash.stopped'), duration, exitCode: undefined, signal: undefined }
  }
  const exitCode = continued === undefined ? facts.exitCode : continued.exitCode ?? undefined
  const signal = continued === undefined ? facts.signal : continued.signal ?? undefined
  if (facts.errored || continued?.status === 'failed' || (exitCode !== undefined && exitCode !== 0) || signal !== undefined) {
    return {
      running: false,
      state: 'error',
      dot: 'error',
      text: failureWord(exitCode, signal, facts.errored, t, tTool),
      duration,
      exitCode,
      signal,
    }
  }
  return { running: false, state: 'ok', dot: 'done', text: undefined, duration, exitCode, signal }
}
