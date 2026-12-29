/**
 * The built-in 后台作业 group of the background-task surface: the flat task
 * list under its heading. Bash, PowerShell, PTY, and workflow jobs all list
 * here as rows of one list, live rows first, exactly as the surface showed
 * them before it was grouped.
 */
import type { JobView } from '@deepseek-ai/dsh-client-runtime/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { JobsGroupInjected } from './contract.ts'
import { JobList } from './JobList.tsx'
import { NS } from './locales.ts'

/** Stable empty list so a session with no jobs keeps one array identity. */
const NO_JOBS: readonly JobView[] = []

/** Full props for the background-job group. */
export type JobsGroupProps =
  PropsRuntime<'jobs.group'>
  & InjectFace<JobsGroupInjected>
  & PropsLocale<typeof NS>

/**
 * Render the background-job group for the current session.
 * @param props - the slot's chrome and owner share, the session's job mirror, the shared verbs, and the translator.
 * @returns the heading over the task list.
 */
export function JobsGroup({
  groupClass,
  headingClass,
  sessionId,
  useSessions,
  api,
  setJobExpanded,
  clearReveal,
  useRevealRequest,
  t,
}: JobsGroupProps) {
  const jobs = useSessions(state => state.jobsBySession[sessionId]) ?? NO_JOBS
  const reveal = useRevealRequest(request => request)

  return (
    <section className={groupClass} data-group="jobs">
      <h3 className={headingClass}>{t('group.jobs')}</h3>
      <JobList
        jobs={jobs}
        api={api}
        sessionId={sessionId}
        setJobExpanded={setJobExpanded}
        clearReveal={clearReveal}
        revealJobId={reveal?.jobId}
        t={t}
      />
    </section>
  )
}
