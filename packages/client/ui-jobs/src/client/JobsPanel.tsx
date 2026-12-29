/**
 * The `jobs` slot occupant: the pinned background-task panel. The frame owns
 * the column and passes its occupancy as owner props — `closed` while
 * unpinned, `column` or `overlay` sized by `width`, and `page` as the phone's
 * full-frame surface. The occupant publishes `mode !== 'closed'` into the
 * pinned fact the header entry reads, and shows the grouped `jobs.surface`
 * factory the popover shows; the column is not a transient surface, so its
 * occurrence hands no dismiss verb.
 */
import { useEffect, type CSSProperties } from 'react'
import type { InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the `jobs` slot declaration into the tree.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { JobsInjected } from './contract.ts'
import { JobsTitleBar } from './JobsTitleBar.tsx'
import { NS } from './locales.ts'
import css from './Jobs.module.css'

/** Full props for the pinned background-task panel. */
export type JobsPanelProps =
  PropsRuntime<'jobs'>
  & PropsRenderFactories
  & InjectFace<JobsInjected>
  & PropsLocale<typeof NS>

/**
 * Render the pinned panel for its occupancy mode. The frame owns the page's
 * dialog semantics (focus, Escape, the modal role); the panel only lays out.
 * @param props - the frame's mode and width, the shared verbs, the factory render share, and the translator.
 * @returns nothing while closed; otherwise the title bar over the grouped body.
 */
export function JobsPanel({
  mode,
  width,
  togglePinned,
  setPinned,
  renderFactorySlot,
  t,
}: JobsPanelProps) {
  const pinned = mode !== 'closed'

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
      {renderFactorySlot('jobs.surface', {})}
    </section>
  )
}
