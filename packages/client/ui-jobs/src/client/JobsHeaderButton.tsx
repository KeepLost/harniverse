/**
 * The session-header entry of the background tasks: an always-present
 * command-prompt button with a ring that turns while any listed task is live,
 * the popover it toggles while the panel is unpinned, and the completion
 * toast it hosts. The pinned fact arrives through the inject `hooks`
 * compartment from the panel occupant; the toast fires once per task that
 * settles while its output is not expanded in a shown surface.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { JobView } from '@deepseek-ai/dsh-client-runtime/client'
import {
  IconCommandPrompt16, Toast, isBehindModal, useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the session-header utilities slot declaration into the tree.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { JobsInjected } from './contract.ts'
import { JobList } from './JobList.tsx'
import { JobsTitleBar } from './JobsTitleBar.tsx'
import {
  isLive, listedJobs, settledOutcome, toastText, type Outcome,
} from './jobs-model.ts'
import { NS } from './locales.ts'
import css from './Jobs.module.css'

/** Stable empty list so a session with no jobs keeps one array identity. */
const NO_JOBS: readonly JobView[] = []

/** One settled job waiting for its completion banner. */
interface Settled {
  readonly job: JobView
  readonly outcome: Outcome
}

/** Full props for the session-header background-task entry. */
export type JobsHeaderButtonProps =
  PropsRuntime<'conversation.session.header.utilities'>
  & InjectFace<JobsInjected>
  & PropsLocale<typeof NS>

/**
 * Render the header entry: the icon button, its popover, and the toast.
 * @param props - runtime slot currency, the shared verbs and reactive facts, and the translator.
 * @returns the trigger, the popover while open, and the current toast.
 */
export function JobsHeaderButton({
  sessionId,
  useSessions,
  api,
  togglePinned,
  setJobExpanded,
  revealJob,
  clearReveal,
  useJobsPinned,
  useExpandedJobs,
  useRevealRequest,
  t,
}: JobsHeaderButtonProps) {
  const jobs = useSessions(state => state.jobsBySession[sessionId]) ?? NO_JOBS
  const listed = useMemo(() => listedJobs(jobs), [jobs])
  const pinned = useJobsPinned(value => value)
  const expanded = useExpandedJobs(ids => ids)
  const reveal = useRevealRequest(request => request)
  const [open, setOpen] = useState(false)
  const [settled, setSettled] = useState<readonly Settled[]>([])
  const rootRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const close = useCallback(() => { setOpen(false) }, [])

  useDismissOnOutsidePointer(rootRef, open, close)

  // A settle is observed once: only a job seen live may toast, and never twice.
  const memory = useMemo(() => ({ live: new Set<string>(), toasted: new Set<string>() }), [sessionId])
  useEffect(() => {
    const liveNow = new Set<string>()
    const settledNow: Settled[] = []
    for (const job of listed) {
      const outcome = settledOutcome(job, t)
      if (outcome === undefined) {
        liveNow.add(job.id)
        continue
      }
      if (!memory.live.has(job.id) || memory.toasted.has(job.id)) continue
      memory.toasted.add(job.id)
      // Output the reader is already looking at needs no announcement.
      if (!expanded.includes(job.id)) settledNow.push({ job, outcome })
    }
    memory.live = liveNow
    if (settledNow.length > 0) setSettled(current => [...current, ...settledNow])
  }, [listed, expanded, memory, t])

  // Pinning docks the panel; the popover yields to it in the same commit, and
  // focus that was inside returns to the trigger.
  useLayoutEffect(() => {
    if (!pinned || !open) return
    /* v8 ignore next -- the popover is mounted whenever `open` is true, so its ref and the trigger's are attached before this runs. */
    if (popoverRef.current?.contains(document.activeElement) ?? false) triggerRef.current?.focus()
    setOpen(false)
  }, [pinned, open])

  // A reveal request reaches a shown surface: while unpinned that is the popover.
  useEffect(() => {
    if (reveal !== null && !pinned) setOpen(true)
  }, [reveal, pinned])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape' || !open) return
    // A modal opened from a row (the output viewer) owns its own Escape.
    if (isBehindModal(event.currentTarget)) return
    event.preventDefault()
    setOpen(false)
    triggerRef.current?.focus()
  }

  const toast = settled[0]

  return (
    <div ref={rootRef} className={css.root} onKeyDown={onKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        aria-label={t('entry.label')}
        aria-pressed={pinned}
        aria-expanded={open}
        title={pinned ? t('entry.pinned') : t('entry.label')}
        onClick={() => {
          if (pinned) {
            togglePinned()
            return
          }
          setOpen(current => !current)
        }}
      >
        <span className={css.icon}>
          {listed.some(isLive) && <span className={css.ring} data-ring="" aria-hidden="true" />}
          <IconCommandPrompt16 />
        </span>
      </button>
      {open && (
        <div ref={popoverRef} className={css.popover} role="dialog" aria-label={t('title')}>
          <JobsTitleBar pinned={pinned} onToggle={togglePinned} t={t} />
          <JobList
            jobs={jobs}
            api={api}
            sessionId={sessionId}
            setJobExpanded={setJobExpanded}
            clearReveal={clearReveal}
            revealJobId={reveal?.jobId}
            t={t}
          />
        </div>
      )}
      {toast !== undefined && (
        <Toast
          key={toast.job.id}
          text={toastText(toast.job.label, toast.outcome, t)}
          actions={[{
            label: t('toast.view'),
            prefix: t('toast.viewPrefix'),
            onClick: () => { revealJob(toast.job.id) },
          }]}
          onDone={() => { setSettled(current => current.slice(1)) }}
        />
      )}
    </div>
  )
}
