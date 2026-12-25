/**
 * Pure presentation model shared by the background-task surfaces: which jobs
 * a list shows and in what order, how each settled job reads, and the copy
 * handed to the terminal card and the paged viewer.
 */
import type { JobView } from '@deepseek-ai/dsh-client-runtime/client'
import type { PagedTextViewerLabels, TerminalBlockLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { NS } from './locales.ts'

/** Translator of this plugin's `job` namespace. */
export type JobTranslate = TranslateNS<typeof NS>

/** Registry-issued job identity. */
export type JobId = JobView['id']

/** Closed-union exhaustiveness fence for the wire status set. */
/* v8 ignore next 3 -- closed-union backstop; only reached if a status is forged */
function assertNever(value: never): never {
  throw new Error(`unhandled job status: ${JSON.stringify(value)}`)
}

/**
 * Whether the registry still holds a job open, so that its duration ticks.
 * @param job - the record to read.
 * @returns true while the job is running or stopping.
 */
export function isLive(job: JobView): boolean {
  return job.status === 'running' || job.status === 'stopping'
}

/**
 * The jobs the background-task surfaces show. A foreground command's record
 * is followed by the transcript card of the tool call that started it, so it
 * never lists, spins the header ring, or raises a toast.
 * @param jobs - one session's records as the mirror holds them.
 * @returns the records that are background tasks.
 */
export function listedJobs(jobs: readonly JobView[]): readonly JobView[] {
  return jobs.filter(job => job.foreground !== true)
}

/**
 * Live rows first in start order, then settled rows newest-first. Two jobs
 * that settled in the same millisecond fall back to start order, so the sort
 * never depends on the host's map iteration.
 * @param jobs - the records to order.
 * @returns a new array in display order.
 */
export function ordered(jobs: readonly JobView[]): JobView[] {
  return [...jobs].sort((left, right) => {
    const liveLeft = isLive(left)
    if (liveLeft !== isLive(right)) return liveLeft ? -1 : 1
    if (liveLeft) return left.startedAt - right.startedAt
    const finished = (right.finishedAt ?? right.startedAt) - (left.finishedAt ?? left.startedAt)
    return finished !== 0 ? finished : left.startedAt - right.startedAt
  })
}

/** How a settled job reads for a human. */
export interface Outcome {
  /** A clean exit, a non-zero exit or a failure, or a stop on request. */
  readonly tone: 'success' | 'failure' | 'stopped'
  /** The outcome word; a clean exit carries none, because its duration alone says it finished. */
  readonly label?: string
}

/**
 * How a job ended, or undefined while the registry still holds it open.
 * @param job - the record to read.
 * @param t - namespace translator.
 * @returns the outcome of a settled job.
 */
export function settledOutcome(job: JobView, t: JobTranslate): Outcome | undefined {
  switch (job.status) {
    case 'running':
    case 'stopping':
      return undefined
    case 'completed':
      return typeof job.exitCode === 'number' && job.exitCode !== 0
        ? { tone: 'failure', label: t('row.exitCode', { code: job.exitCode }) }
        : { tone: 'success' }
    case 'killed':
      return { tone: 'stopped', label: t('status.killed') }
    case 'failed':
      return { tone: 'failure', label: t('status.failed') }
    /* v8 ignore next -- closed wire status union */
    default:
      return assertNever(job.status)
  }
}

/**
 * Elapsed time in at most two adjacent units. Hours is the widest unit: a
 * background task that outlives an hour is already exceptional.
 * @param elapsedMs - elapsed milliseconds; a negative sample reads as zero.
 * @param t - namespace translator.
 * @returns the localized duration.
 */
export function formatDuration(elapsedMs: number, t: JobTranslate): string {
  const total = Math.max(0, Math.floor(elapsedMs / 1_000))
  const seconds = total % 60
  const minutes = Math.floor(total / 60) % 60
  const hours = Math.floor(total / 3_600)
  if (hours > 0) return t('duration.hours', { hours, minutes })
  if (minutes > 0) return t('duration.minutes', { minutes, seconds })
  return t('duration.seconds', { seconds })
}

/**
 * The duration of one job against a clock sample: elapsed while the job is
 * live, frozen at its finish once it settles.
 * @param job - the record to read.
 * @param now - the current clock sample in epoch milliseconds.
 * @param t - namespace translator.
 * @returns the localized duration.
 */
export function durationOf(job: JobView, now: number, t: JobTranslate): string {
  const end = isLive(job) ? now : (job.finishedAt ?? job.startedAt)
  return formatDuration(end - job.startedAt, t)
}

/**
 * The first line of a command, as the toast and the collapsed notice row read it.
 * @param text - the whole command.
 * @returns everything before the first line break.
 */
export function firstLine(text: string): string {
  const cut = text.indexOf('\n')
  return cut === -1 ? text : text.slice(0, cut)
}

/**
 * The completion banner of one settled job.
 * @param command - the job's whole command; the banner has room for its first line only.
 * @param outcome - how the job ended.
 * @param t - namespace translator.
 * @returns the banner text.
 */
export function toastText(command: string, outcome: Outcome, t: JobTranslate): string {
  return t('toast.text', { command: firstLine(command), outcome: outcome.label ?? t('status.completed') })
}

/** Transcript notice title per wire status; a job the mirror still holds open has no outcome to state. */
const NOTICE_TITLES: Record<
  JobView['status'],
  'notice.title.ended' | 'notice.title.completed' | 'notice.title.killed' | 'notice.title.failed'
> = {
  running: 'notice.title.ended',
  stopping: 'notice.title.ended',
  completed: 'notice.title.completed',
  killed: 'notice.title.killed',
  failed: 'notice.title.failed',
}

/**
 * Title of the transcript notice for one job.
 * @param status - the job's status in the mirror.
 * @param jobId - the job the notice reports.
 * @param t - namespace translator.
 * @returns the localized title.
 */
export function noticeTitle(status: JobView['status'], jobId: string, t: JobTranslate): string {
  return t(NOTICE_TITLES[status], { jobId })
}

/**
 * Display copy of one job's terminal card. A stopped job reads 已停止 where a
 * clean settle or a failure would, so the card never calls a stop a success.
 * @param job - the record the card draws.
 * @param t - namespace translator.
 * @returns the labels of every control the card can show.
 */
export function terminalLabels(job: JobView, t: JobTranslate): TerminalBlockLabels {
  const stopped = job.status === 'killed'
  return {
    signal: signal => t('terminal.signal', { signal }),
    exitCode: code => t('row.exitCode', { code }),
    running: t('status.running'),
    failed: stopped ? t('status.killed') : t('status.failed'),
    done: stopped ? t('status.killed') : t('status.completed'),
    copy: t('output.copy'),
    copied: t('output.copied'),
    noOutput: t('output.empty'),
    collapseAria: t('terminal.collapseAria'),
    collapse: t('terminal.collapse'),
    expandAria: hidden => t('terminal.expandAria', { hidden }),
    expand: hidden => t('terminal.expand', { hidden }),
    copyCommand: t('output.copyCommand'),
    commandCopied: t('output.commandCopied'),
    wrap: t('output.wrap'),
    unwrap: t('output.unwrap'),
    searchAria: t('output.searchAria'),
    searchPlaceholder: t('output.searchPlaceholder'),
    searchCount: matched => t('output.searchCount', { matched }),
    searchEmpty: t('output.searchEmpty'),
  }
}

/**
 * Display copy of the paged viewer over one job's complete output.
 * @param t - namespace translator.
 * @returns the viewer's labels.
 */
export function viewerLabels(t: JobTranslate): PagedTextViewerLabels {
  return {
    close: t('viewer.close'),
    copy: t('viewer.copy'),
    copied: t('viewer.copied'),
    wrap: t('viewer.wrap'),
    unwrap: t('viewer.unwrap'),
    loadMore: t('viewer.loadMore'),
    loading: t('viewer.loading'),
    error: message => t('viewer.error', { message }),
  }
}
