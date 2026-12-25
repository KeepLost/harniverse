/**
 * The `jobs` slot occupant: the pinned background-task panel. The frame owns
 * the column and passes its occupancy as owner props — `closed` while
 * unpinned, `column` or `overlay` sized by `width`, and `page` as the phone's
 * full-frame surface. The occupant publishes `mode !== 'closed'` into the
 * pinned fact the header entry reads.
 */
import { useEffect, type CSSProperties } from 'react'
import type { JobView } from '@deepseek-ai/dsh-client-runtime/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the `jobs` slot declaration into the tree.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { JobsInjected } from './contract.ts'
import { JobList } from './JobList.tsx'
import { JobsTitleBar } from './JobsTitleBar.tsx'
import { NS } from './locales.ts'
import css from './Jobs.module.css'

/** Stable empty list so a session with no jobs keeps one array identity. */
const NO_JOBS: readonly JobView[] = []

/** Full props for the pinned background-task panel. */
export type JobsPanelProps =
  PropsRuntime<'jobs'>
  & InjectFace<JobsInjected>
  & PropsLocale<typeof NS>

/**
 * Render the pinned panel for its occupancy mode. The frame owns the page's
 * dialog semantics (focus, Escape, the modal role); the panel only lays out.
 * @param props - the frame's mode and width, the session's job mirror, the shared verbs, and the translator.
 * @returns nothing while closed; otherwise the title bar over the list.
 */
export function JobsPanel({
  mode,
  width,
  sessionId,
  useSessions,
  api,
  togglePinned,
  setPinned,
  setJobExpanded,
  clearReveal,
  useRevealRequest,
  t,
}: JobsPanelProps) {
  const pinned = mode !== 'closed'
  const jobs = useSessions(state => state.jobsBySession[sessionId]) ?? NO_JOBS
  const reveal = useRevealRequest(request => request)

  useEffect(() => {
    setPinned(pinned)
  }, [pinned, setPinned])

  if (!pinned) return null

  return (
    <section
      className={css.panel}
      data-mode={mode}
      style={{ '--dsh-jobs-width': `${String(width)}px` } as CSSProperties}
      aria-label={t('title')}
    >
      <JobsTitleBar pinned onToggle={togglePinned} t={t} />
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
