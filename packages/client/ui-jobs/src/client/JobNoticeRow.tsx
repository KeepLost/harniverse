/**
 * The transcript row of one tool-jobs completion notice: titled by how the job
 * ended, with the outcome and duration on the right and the command on a
 * second line beside a copy control. `查看输出` reveals the job in the popover
 * or the pinned panel. A job the mirror no longer holds ended with the service
 * restart, which the row says instead of stating an outcome it cannot know.
 */
import { useState } from 'react'
import { useCopyFeedback } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the keyed Chat node slot declaration into the tree.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { JobNoticeInjected } from './contract.ts'
import { firstLine, formatDuration, noticeTitle, settledOutcome } from './jobs-model.ts'
import { NS } from './locales.ts'
import css from './JobNoticeRow.module.css'

/** Full props of the keyed `job-notice` Chat renderer. */
export type JobNoticeRowProps =
  PropsRuntime<'conversation.chat.node', 'job-notice'>
  & InjectFace<JobNoticeInjected>
  & PropsLocale<typeof NS>

/**
 * Render one completion notice.
 * @param props - the notice node, the session's job mirror, the reveal verb, and the translator.
 * @returns the notice row: the restart note, or the titled row with its command line.
 */
export function JobNoticeRow({ node, sessionId, useSessions, revealJob, t }: JobNoticeRowProps) {
  const jobId = node.data.jobId
  const job = useSessions(state => state.jobsBySession[sessionId]?.find(candidate => candidate.id === jobId))
  const [expanded, setExpanded] = useState(false)
  const copy = useCopyFeedback(job?.label ?? '')

  if (job === undefined) {
    return (
      <div className={css.root} data-job-notice="">
        <span className={css.title}>{t('notice.title.ended', { jobId })}</span>
        <span className={css.note}>{t('notice.restarted')}</span>
      </div>
    )
  }

  const outcome = settledOutcome(job, t)
  const duration = formatDuration((job.finishedAt ?? job.startedAt) - job.startedAt, t)
  const command = expanded ? job.label : firstLine(job.label)
  return (
    <div className={css.root} data-job-notice="" data-status={job.status}>
      <div className={css.head}>
        <span className={css.title}>{noticeTitle(job.status, jobId, t)}</span>
        {outcome !== undefined && (
          <span className={css.facts} data-facts="">
            {outcome.label !== undefined && (
              <span className={css.outcome} data-tone={outcome.tone}>{outcome.label}</span>
            )}
            <span>{duration}</span>
          </span>
        )}
      </div>
      <div className={css.commandLine}>
        <code
          className={expanded ? `${css.command} ${css.commandExpanded}` : css.command}
          data-expanded={expanded || undefined}
        >
          {command}
        </code>
        {job.label.includes('\n') && (
          <button
            type="button"
            className={css.control}
            aria-expanded={expanded}
            onClick={() => { setExpanded(current => !current) }}
          >
            {expanded ? t('notice.collapseCommand') : t('notice.expandCommand')}
          </button>
        )}
        <button type="button" className={css.control} onClick={copy.onCopy}>
          {copy.copied ? t('output.commandCopied') : t('output.copyCommand')}
        </button>
        <button type="button" className={css.control} onClick={() => { revealJob(job.id) }}>
          {t('notice.viewOutput')}
        </button>
      </div>
    </div>
  )
}
