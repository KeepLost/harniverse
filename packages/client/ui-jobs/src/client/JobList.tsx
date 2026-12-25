/**
 * The background-task list the popover and the pinned panel share: one row per
 * listed job, live rows first. A row leads with its status marker and the
 * command, carries the elapsed time while live or the outcome and duration
 * once settled, and toggles its output on click. A live row also offers the
 * two-press stop. The clock ticks only while a listed row is live.
 */
import { useEffect, useMemo, useState } from 'react'
import type { IApiClient, SessionId } from '@deepseek-ai/dsh-client-connection/client'
import type { JobView } from '@deepseek-ai/dsh-client-runtime/client'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  durationOf, isLive, listedJobs, ordered, settledOutcome,
  type JobId, type JobTranslate, type Outcome,
} from './jobs-model.ts'
import { JobOutputPane } from './JobOutputPane.tsx'
import css from './Jobs.module.css'

/** Clock tick of a live row's elapsed time, in milliseconds. */
const TICK_MS = 1_000

/** How long the stop control stays in its confirm posture, in milliseconds. */
const STOP_CONFIRM_MS = 2_500

/** Props of the list: one session's mirror, the wire face, and the verbs shared with the other entries. */
export interface JobListProps {
  /** The session's records as the mirror holds them; a foreground record never lists. */
  readonly jobs: readonly JobView[]
  /** Wire face carrying the follow, stop, and output verbs. */
  readonly api: Pick<IApiClient, 'jobs'>
  /** Session whose live Agent authorizes the wire reads. */
  readonly sessionId: SessionId
  /** Record whether one job's output is expanded in this list. */
  readonly setJobExpanded: (jobId: JobId, expanded: boolean) => void
  /** Withdraw the reveal request this list took. */
  readonly clearReveal: () => void
  /** The job the waiting reveal request names. */
  readonly revealJobId: JobId | undefined
  /** Namespace translator. */
  readonly t: JobTranslate
}

/** Props of one row: the wire view, the clock sample, and the verbs' shares. */
interface JobRowProps {
  readonly job: JobView
  readonly now: number
  readonly api: Pick<IApiClient, 'jobs'>
  readonly sessionId: SessionId
  readonly setJobExpanded: (jobId: JobId, expanded: boolean) => void
  /** Whether the waiting reveal request names this row. */
  readonly revealed: boolean
  readonly t: JobTranslate
}

/** The row's status marker: the shared dot for every state it draws, a grey one for a stop. */
function Marker({ outcome }: { readonly outcome: Outcome | undefined }) {
  if (outcome === undefined) {
    return (
      <span className={css.marker} data-marker="live">
        <StateDot state="ongoing" />
      </span>
    )
  }
  if (outcome.tone === 'stopped') {
    return (
      <span className={css.marker} data-marker="stopped">
        <span className={css.stoppedDot} />
      </span>
    )
  }
  return (
    <span className={css.marker} data-marker={outcome.tone}>
      <StateDot state={outcome.tone === 'success' ? 'done' : 'error'} />
    </span>
  )
}

/**
 * One job row: status marker, command, elapsed time or outcome and duration,
 * the expand toggle, and — while the job is live — the two-step stop. The
 * stop's first press only arms a confirmation that reverts on its own
 * timeout; the second press sends the human kill, which leaves the owner's
 * completion notice intact. An expanded output pane survives settlement.
 * @param props - the wire view, the clock sample, and the row's shares.
 * @returns the list item with its optional output pane.
 */
function JobRow({ job, now, api, sessionId, setJobExpanded, revealed, t }: JobRowProps) {
  const outcome = settledOutcome(job, t)
  const live = outcome === undefined
  const duration = durationOf(job, now, t)
  const [expanded, setExpanded] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [stopError, setStopError] = useState<string | undefined>(undefined)

  // The header's toast decision reads the expanded set; a row joins it while
  // expanded and leaves it when it collapses or unmounts.
  useEffect(() => {
    if (!expanded) return
    setJobExpanded(job.id, true)
    return () => { setJobExpanded(job.id, false) }
  }, [expanded, job.id, setJobExpanded])

  useEffect(() => {
    if (revealed) setExpanded(true)
  }, [revealed])

  useEffect(() => {
    if (!confirming) return
    const timer = setTimeout(() => { setConfirming(false) }, STOP_CONFIRM_MS)
    return () => { clearTimeout(timer) }
  }, [confirming])

  const stopLabel = confirming ? t('row.stopConfirm') : t('row.stop')

  const onStop = (): void => {
    if (!confirming) {
      setConfirming(true)
      setStopError(undefined)
      return
    }
    setConfirming(false)
    void api.jobs.kill({ sessionId, jobId: job.id }).then((response) => {
      const result = response.result
      if (result.ok) return
      setStopError(result.error.message)
    }, (error: unknown) => {
      setStopError(error instanceof Error ? error.message : String(error))
    })
  }

  return (
    <li className={css.row} data-status={job.status}>
      <div className={css.rowHeader}>
        <button
          type="button"
          className={css.rowToggle}
          aria-expanded={expanded}
          title={expanded ? t('row.collapse') : t('row.expand')}
          onClick={() => { setExpanded(current => !current) }}
        >
          <Marker outcome={outcome} />
          <span className={css.command}>{job.label}</span>
          <span className={css.facts} data-facts="">
            {live
              ? <span title={t('duration.title.live', { duration })}>{duration}</span>
              : (
                <>
                  {outcome.label !== undefined && (
                    <span className={css.outcome} data-tone={outcome.tone}>{outcome.label}</span>
                  )}
                  <span title={t('duration.title.done', { duration })}>{duration}</span>
                </>
              )}
          </span>
        </button>
        {live && (job.status === 'stopping'
          ? <span className={css.stopping}>{t('status.stopping')}</span>
          : (
            <button
              type="button"
              className={css.stopButton}
              data-confirming={confirming || undefined}
              aria-label={stopLabel}
              onClick={onStop}
            >
              {stopLabel}
            </button>
          ))}
      </div>
      {stopError !== undefined && (
        <p className={css.stopError} role="alert">{t('row.stopFailed', { message: stopError })}</p>
      )}
      {expanded && <JobOutputPane job={job} api={api} sessionId={sessionId} t={t} />}
    </li>
  )
}

/**
 * Render the background-task list.
 * @param props - the session's job mirror, the wire face, and the shared verbs.
 * @returns the empty state, or the ordered rows.
 */
export function JobList({ jobs, api, sessionId, setJobExpanded, clearReveal, revealJobId, t }: JobListProps) {
  const rows = useMemo(() => ordered(listedJobs(jobs)), [jobs])
  const [now, setNow] = useState(() => Date.now())

  // The clock samples at once and then ticks once per second, and only while
  // something shown actually moves.
  useEffect(() => {
    if (!rows.some(isLive)) return
    setNow(Date.now())
    const timer = setInterval(() => { setNow(Date.now()) }, TICK_MS)
    return () => { clearInterval(timer) }
  }, [rows])

  // The list takes the request rather than the row that expanded: a job the
  // mirror no longer holds would otherwise leave it waiting forever.
  useEffect(() => {
    if (revealJobId !== undefined) clearReveal()
  }, [revealJobId, clearReveal])

  if (rows.length === 0) return <p className={css.empty}>{t('list.empty')}</p>

  return (
    <ul className={css.list} aria-label={t('list.aria')}>
      {rows.map(row => (
        <JobRow
          key={row.id}
          job={row}
          now={now}
          api={api}
          sessionId={sessionId}
          setJobExpanded={setJobExpanded}
          revealed={revealJobId === row.id}
          t={t}
        />
      ))}
    </ul>
  )
}
