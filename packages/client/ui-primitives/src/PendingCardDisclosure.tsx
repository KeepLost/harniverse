// PendingCardDisclosure: the one collapse/expand shell every pending-interaction
// card in the composer seat renders through (question, approval, plan review).
// Collapse is view-local and temporary: the card stays mounted behind `hidden`
// — drafts, selections and the question index included — and nothing is
// emitted; the seat shrinks to a one-line notice carrying the expand entry.
// The shell owns the state, so it ends with the request (each card keys its
// flow per request); the card owns its own collapse control so the toggle sits
// in the card's chrome, bound through the render argument. Focus follows the
// toggle: it moves to the expand entry on collapse and back to the control
// that collapsed the card on expand.

import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import css from './PendingCardDisclosure.module.css'

/** What the shell hands the card: the disclosure state, the id of the card region both controls own, and the toggle. */
export interface PendingCardDisclosureState {
  /** True while the card is hidden behind the notice. */
  readonly collapsed: boolean
  /** `aria-controls` value for the card's own collapse control. */
  readonly controlsId: string
  /** Collapse an expanded card, or expand a collapsed one. */
  readonly toggle: () => void
}

export interface PendingCardDisclosureProps {
  /** One-line notice naming what is collapsed; rendered only while collapsed. */
  summary: string
  /** Text and accessible name of the notice's expand entry. */
  expandLabel: string
  /** The card, rendered for either state; its own header binds the toggle. */
  children: (state: PendingCardDisclosureState) => ReactNode
}

/**
 * Render a pending-interaction card that collapses in place to a one-line notice.
 * @param props - The notice copy and the card's render function.
 * @returns The card inside the disclosure shell.
 */
export function PendingCardDisclosure({ summary, expandLabel, children }: PendingCardDisclosureProps) {
  const [collapsed, setCollapsed] = useState(false)
  const controlsId = useId()
  const expandRef = useRef<HTMLButtonElement>(null)
  /** The control that collapsed the card; focus returns to it on expand. */
  const collapseTrigger = useRef<HTMLElement | null>(null)
  const toggle = (): void => {
    if (!collapsed) collapseTrigger.current = document.activeElement as HTMLElement | null
    setCollapsed(current => !current)
  }
  useEffect(() => {
    const target = collapsed ? expandRef.current : collapseTrigger.current
    if (target !== null) target.focus()
  }, [collapsed])
  return (
    <div className={css.root}>
      <div id={controlsId} hidden={collapsed}>
        {children({ collapsed, controlsId, toggle })}
      </div>
      {collapsed && (
        <div className={css.notice} data-pending-notice="">
          <span className={css.summary}>{summary}</span>
          <button
            ref={expandRef}
            type="button"
            className={css.expand}
            aria-expanded={false}
            aria-controls={controlsId}
            data-pending-toggle=""
            onClick={toggle}
          >
            {expandLabel}
          </button>
        </div>
      )}
    </div>
  )
}
