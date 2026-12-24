/**
 * Four-column shell frame, registered into the built-in 'root' slot (the web
 * shell renders only 'root'). Owns the grid tracks (sidebar | center | jobs |
 * details), the drag handles (pointer capture + rAF throttle), the concession
 * chain (columns.ts), and the child-slot render decisions: the sidebar slot
 * renders HERE with live parameters from the concession solve, and the
 * session-aware occupants render in fixed column positions; strict entries
 * gate themselves on current-session availability while session-maybe
 * entries retain identity. A pinned background-jobs panel docks as the
 * column between the center column and the right region; without a track it
 * overlays the conversation column or, narrower, covers the frame as a modal
 * page. The `shell.backdrop` layer renders as the frame's first child, only
 * while a contributor occupies that slot. Pure component: everything arrives
 * through the framework shares — zero cordis or framework imports, zero
 * self-made hooks.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { IconPanelLeftOutline16, isBehindModal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots'
import {
  clampWidth, computeFrameColumns, DETAILS_DRAWER_BREAKPOINT, DETAILS_MAX, DETAILS_MIN,
  JOBS_MAX, JOBS_MIN, SIDEBAR_COLLAPSED, SIDEBAR_DEFAULT, SIDEBAR_MAX,
  SIDEBAR_MIN, viewportForm, WORKBENCH_CENTER_MIN, WORKBENCH_DRAWER_BREAKPOINT, WORKBENCH_MAX, WORKBENCH_MIN,
} from './columns.ts'
import {
  PROVISIONAL_RIGHT_ACCOUNT_PREFIX, rightPreferenceFor, UNGROUPED_RIGHT_ACCOUNT, workbenchWidthFor,
  type createLayoutStore,
} from './stores.ts'
import css from './AppFrame.module.css'

/** Reactive facts the apply world supplies to the frame through the reserved `hooks` compartment. */
export type AppFrameInjected = {
  hooks: {
    /** True while at least one entry occupies `shell.backdrop`. */
    backdropOccupied: HostObservable<boolean>
  }
}

/** Full composed props: runtime share + child-slot render share + store share + inject face + locale. */
export type AppFrameProps =
  & PropsRuntime<'root'>
  & PropsRenderSlots<'sidebar' | 'conversation' | 'center.view' | 'details' | 'workbench' | 'jobs' | 'shell.overlay' | 'shell.backdrop'>
  & PropsStore<ReturnType<typeof createLayoutStore>>
  & InjectFace<AppFrameInjected>
  & PropsLocale<'layout'>

const FOCUSABLE_SELECTOR = 'iframe, button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Conversation width the jobs overlay always leaves visible to its left. */
const JOBS_OVERLAY_REVEAL = 48

function visibleFocusableDescendants(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((element) => {
    let current: HTMLElement | null = element
    while (current !== null) {
      if (current.hidden || current.hasAttribute('inert') || current.getAttribute('aria-hidden') === 'true') return false
      const style = window.getComputedStyle(current)
      if (style.display === 'none' || style.visibility === 'hidden') return false
      if (current === root) break
      current = current.parentElement
    }
    return true
  })
}

function canRestoreFocus(element: HTMLElement): boolean {
  if (!element.isConnected || !element.matches(FOCUSABLE_SELECTOR)) return false
  let current: HTMLElement | null = element
  while (current !== null) {
    if (current.hidden || current.hasAttribute('inert') || current.getAttribute('aria-hidden') === 'true') return false
    const style = window.getComputedStyle(current)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    current = current.parentElement
  }
  return true
}

function FrameRegion(props: { children?: ReactNode; className: string | undefined; blocked: boolean; overlay?: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => { ref.current?.toggleAttribute('inert', props.blocked) }, [props.blocked])
  return (
    <div ref={ref} className={props.className} data-shell-overlay={props.overlay || undefined} aria-hidden={props.blocked || undefined}>
      {props.children}
    </div>
  )
}

/**
 * One column that can cover the frame as a modal drawer: the right region,
 * and the pinned jobs panel as a page. While `drawer` the column is a
 * labelled `aria-modal` dialog — focus moves in on entry and is restored on
 * exit, Tab stays inside, and Escape calls `onDismiss`. `drawerFlag` names the
 * attribute the column carries while covering, which keys its covering CSS.
 * Width 0 keeps a column's subtree mounted (never unmount on close).
 */
function DrawerColumn(props: {
  className: string | undefined
  drawerFlag?: string
  drawer: boolean
  blocked: boolean
  label: string
  onDismiss: () => void
  children?: ReactNode
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const restoreFocus = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => { ref.current?.toggleAttribute('inert', props.blocked) }, [props.blocked])
  useEffect(() => {
    if (!props.drawer) return
    const panel = ref.current
    /* v8 ignore next -- the column div is attached whenever this mounted component's effect runs. */
    if (panel === null) return
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    restoreFocus.current = active !== null && !panel.contains(active) ? active : null
    const focusable = visibleFocusableDescendants(panel)
    if (active === null || !focusable.includes(active)) {
      const first = focusable[0]
      ;(first ?? panel).focus()
    }
    const onDocumentKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // A modal opened from inside the drawer (a viewer, a dialog) sits above
      // it and owns this Escape; the drawer keeps the next one.
      if (isBehindModal(panel)) return
      event.preventDefault()
      props.onDismiss()
    }
    document.addEventListener('keydown', onDocumentKeyDown)
    return () => {
      document.removeEventListener('keydown', onDocumentKeyDown)
      const target = restoreFocus.current
      restoreFocus.current = null
      if (target !== null && canRestoreFocus(target)) target.focus()
      else if (document.activeElement instanceof HTMLElement && panel.contains(document.activeElement)) {
        visibleFocusableDescendants(document.body).find(element => !panel.contains(element))?.focus()
      }
    }
  }, [props.drawer, props.onDismiss])
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!props.drawer) return
    if (event.key !== 'Tab') return
    const focusable = visibleFocusableDescendants(event.currentTarget)
    if (focusable.length === 0) {
      event.preventDefault()
      event.currentTarget.focus()
      return
    }
    const first = focusable[0]
    const last = focusable.at(-1)
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last?.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first?.focus()
    }
  }
  return (
    <div
      ref={ref}
      className={props.className}
      {...(props.drawerFlag === undefined ? {} : { [props.drawerFlag]: props.drawer || undefined })}
      role={props.drawer ? 'dialog' : undefined}
      aria-modal={props.drawer || undefined}
      aria-label={props.drawer ? props.label : undefined}
      aria-hidden={props.blocked || undefined}
      tabIndex={props.drawer ? -1 : undefined}
      onKeyDown={onKeyDown}
    >{props.children}</div>
  )
}

/**
 * One of the frame's fixed grid columns. Every column renders
 * unconditionally with the frame, so a missing one is a frame defect rather
 * than a state to tolerate.
 * @param frame - the frame element.
 * @param className - the column's module class.
 * @returns the column element.
 */
function frameColumn(frame: HTMLElement, className: string | undefined): HTMLElement {
  const column = frame.querySelector<HTMLElement>(`.${className}`)
  /* v8 ignore next -- the sidebar, jobs, and details columns render unconditionally with the frame. */
  if (column === null) throw new Error(`AppFrame: missing column .${className}`)
  return column
}

/**
 * One drag handle: pointer capture, rAF-throttled dx reports against the drag-start origin.
 * `side` keys the hover-reveal CSS to the owning column and the arrow-key
 * orientation: the sidebar's right edge widens toward the left, every other
 * column's left edge widens the same way.
 */
function DragHandle(props: {
  side: 'sidebar' | 'details' | 'jobs'
  left: number
  value: number
  min: number
  max: number
  onSet: (value: number) => void
  onStart: () => void
  onDrag: (dx: number) => void
  onEnd: () => void
  onReset?: () => void
  label: string
}) {
  const [dragging, setDragging] = useState(false)
  const origin = useRef(0)
  const latest = useRef(0)
  const frame = useRef<number | null>(null)
  const callbacks = useRef({ onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd })
  callbacks.current = { onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd }

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    origin.current = e.clientX
    latest.current = e.clientX
    callbacks.current.onStart()
    setDragging(true)
  }, [])
  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
    latest.current = e.clientX
    frame.current ??= requestAnimationFrame(() => {
      frame.current = null
      callbacks.current.onDrag(latest.current - origin.current)
    })
  }, [])
  const onPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
    e.currentTarget.releasePointerCapture(e.pointerId)
    if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null }
    callbacks.current.onDrag(latest.current - origin.current)
    setDragging(false)
    callbacks.current.onEnd()
  }, [])
  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    let next: number
    if (e.key === 'ArrowLeft') next = props.value + (props.side === 'sidebar' ? -10 : 10)
    else if (e.key === 'ArrowRight') next = props.value + (props.side === 'sidebar' ? 10 : -10)
    else if (e.key === 'Home') next = props.min
    else if (e.key === 'End') next = props.max
    else return
    e.preventDefault()
    props.onSet(Math.min(props.max, Math.max(props.min, next)))
  }, [props.max, props.min, props.onSet, props.side, props.value])

  return (
    <div
      className={css.handle}
      style={{ left: props.left }}
      data-side={props.side}
      data-dragging={dragging || undefined}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={props.label}
      aria-valuemin={props.min}
      aria-valuemax={props.max}
      aria-valuenow={props.value}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onKeyDown={onKeyDown}
      onDoubleClick={props.onReset}
    />
  )
}

/** The four-column frame (see module doc). */
export function AppFrame({
  useStore,
  useSessions,
  useWorkspaces,
  useBackdropOccupied,
  SessionProvider,
  actions,
  renderSlot,
  t,
}: AppFrameProps) {
  const panels = useStore(s => s)
  // The renderSlot result for an empty list slot is an anchor element, not
  // null, so the wrapper below gates on the contributor count instead.
  const backdropOccupied = useBackdropOccupied(occupied => occupied)
  const centerView = panels.centerView
  const workbenchSection = panels.workbenchSection
  const currentSession = useSessions(s => s.current)
  // The selection gesture, not the resulting id: re-selecting the current
  // session must also exit a center view, and `current` does not change there.
  const selectionSeq = useSessions(s => s.selectionSeq)
  const detailsSession = useSessions((s) => {
    const current = s.current
    // Blank sessions keep the right region reachable: the workbench (and its
    // contributed sections) must serve a just-connected session too.
    return current !== undefined && s.byId[current] !== undefined ? current : undefined
  })
  const detailsCwd = useSessions(s => detailsSession === undefined ? undefined : s.byId[detailsSession]?.cwd)
  const rightAccount = useWorkspaces((state) => {
    if (detailsSession === undefined) return UNGROUPED_RIGHT_ACCOUNT
    if (!state.baselinesReady) return `${PROVISIONAL_RIGHT_ACCOUNT_PREFIX}${detailsSession}`
    return (state.items.find(workspace => workspace.sessionIds.includes(detailsSession))
      ?? state.items.find(workspace => workspace.path === detailsCwd))?.workspaceId as string | undefined
      ?? UNGROUPED_RIGHT_ACCOUNT
  })
  const retainedAccounts = useWorkspaces(state => state.baselinesReady
    ? [UNGROUPED_RIGHT_ACCOUNT, ...state.items.map(workspace => workspace.workspaceId as string)]
    : null)
  const frameRef = useRef<HTMLDivElement | null>(null)
  const [viewport, setViewport] = useState(() => window.innerWidth)
  // The soft keyboard compresses the visual viewport without resizing the
  // layout viewport, so the resize observer above never sees it; visualViewport
  // is the only signal (mobile WebKit/Blink). A ≥120px deficit means a keyboard
  // or system sheet occupies the screen — a smaller threshold would flicker on
  // browser-chrome drift. Published as data-short-viewport for feature CSS.
  const [shortViewport, setShortViewport] = useState(false)

  useEffect(() => {
    const vv = window.visualViewport
    // jsdom (the GUI test environment) leaves the property undefined.
    if (vv == null) return
    const update = (): void => { setShortViewport(window.innerHeight - vv.height >= 120) }
    update()
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    return () => {
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
    }
  }, [])

  useLayoutEffect(() => {
    actions.setActiveRightAccount(rightAccount)
  }, [actions, rightAccount])
  useEffect(() => {
    if (retainedAccounts !== null) actions.retainRightAccounts(retainedAccounts)
  }, [actions, retainedAccounts])

  // Selecting a session is the natural exit from a center view: the frame
  // clears the occupancy on every selection — a changed current session, but
  // also re-selecting the current one (selectionSeq), matching how the
  // conversation re-targets. Assigning undefined is idempotent, so the extra
  // fires on unrelated selections cost nothing.
  const firstRender = useRef(true)
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false
      return
    }
    actions.setCenterView(undefined)
  }, [actions, currentSession, selectionSeq])

  // Track the frame and its animated grid tracks: rAF-throttled observation
  // keeps the frame-wide overlay aligned with the actual used geometry, not
  // just the next target widths React has assigned to the grid.
  useEffect(() => {
    const el = frameRef.current
    /* v8 ignore next -- the ref is always attached by effect time: the frame div renders unconditionally. */
    if (el === null) return
    const sidebar = frameColumn(el, css.sidebarCol)
    const jobs = frameColumn(el, css.jobsCol)
    const details = frameColumn(el, css.detailsCol)
    let raf: number | null = null
    const observer = new ResizeObserver(() => {
      raf ??= requestAnimationFrame(() => {
        raf = null
        const width = el.getBoundingClientRect().width
        if (width > 0) setViewport(width)
        const frameBox = el.getBoundingClientRect()
        // The jobs column renders at its docked track, its overlay width, or
        // the frame's width as a page: the measured element covers all three.
        // A right drawer covers the frame, so its region reports no width.
        const sidebarWidth = sidebar.getBoundingClientRect().width
        const jobsWidth = jobs.getBoundingClientRect().width
        const rightWidth = el.hasAttribute('data-right-drawer') ? 0 : Math.max(0, frameBox.right - details.getBoundingClientRect().left)
        el.style.setProperty('--dsh-frame-sidebar-width', `${String(sidebarWidth)}px`)
        el.style.setProperty('--dsh-frame-jobs-width', `${String(jobsWidth)}px`)
        el.style.setProperty('--dsh-frame-right-width', `${String(rightWidth)}px`)
      })
    })
    observer.observe(el)
    observer.observe(sidebar)
    observer.observe(jobs)
    observer.observe(details)
    return () => {
      observer.disconnect()
      if (raf !== null) cancelAnimationFrame(raf)
    }
  }, [])

  // The frame's form factor is the client's ONE breakpoint scale, published as
  // data-viewport below so feature CSS selects on it instead of declaring its
  // own media query (columns.ts viewportForm).
  const form = viewportForm(viewport)
  // Narrow viewports auto-collapse the sidebar; the store mirror keeps
  // toggleSidebar's semantics right (narrow toggles flip the manual
  // re-expand override, stores.ts). Collapsed is decided here, so the
  // solver stays breakpoint-free: a narrow re-expand passes the preference
  // (or the default when the wide preference is closed) and the center
  // absorbs the squeeze.
  const narrow = form !== 'regular'
  useEffect(() => { actions.setNarrow(narrow) }, [actions, narrow])

  // Opening a center view is the natural exit from the phone sidebar drawer:
  // the view covers the column the drawer would otherwise keep floating over
  // (the drawer ranks above the center-view layer, below shell overlays).
  useEffect(() => {
    if (centerView !== undefined && form === 'phone' && panels.narrowExpanded) actions.toggleSidebar()
  }, [actions, centerView, form, panels.narrowExpanded])
  const sidebarCollapsed = narrow ? !panels.narrowExpanded : panels.sidebar === 0
  // A phone frame has no room for a second track: an expanded sidebar overlays
  // the center column instead of squeezing it to nothing, and even the
  // collapsed frame gives up the compact rail's track — the center column owns
  // the full width in both states, so its geometry never changes at all. The
  // portrait entry to the sidebar is the floating control below, not a rail.
  const sidebarDrawer = form === 'phone' && !sidebarCollapsed
  const sidebarHidden = form === 'phone' && !sidebarDrawer
  const sidebarPreference = sidebarCollapsed || sidebarDrawer
    ? 0
    : panels.sidebar === 0 ? SIDEBAR_DEFAULT : panels.sidebar
  const sidebarDrawerWidth = clampWidth(viewport - SIDEBAR_COLLAPSED, SIDEBAR_MIN, SIDEBAR_MAX)
  const right = rightPreferenceFor(panels, rightAccount)
  const rightOpen = detailsSession !== undefined && right.open
  // Pinning is the active account's jobs preference, and lasts only while a
  // Session is current. Unpinned, the jobs panel passes 0 and the solve is
  // exactly the three-column chain.
  const jobsPinned = detailsSession !== undefined && right.jobs.pinned
  const preferredJobsWidth = jobsPinned ? right.jobs.width : 0
  const rightLimits = right.mode === 'workbench'
    ? { centerMin: WORKBENCH_CENTER_MIN, rightMin: WORKBENCH_MIN, rightMax: WORKBENCH_MAX }
    : { centerMin: 640, rightMin: DETAILS_MIN, rightMax: DETAILS_MAX }
  const preferredRightWidth = rightOpen
    ? (right.mode === 'workbench' ? workbenchWidthFor(right) : right.widths.details)
    : 0
  const dockedCols = computeFrameColumns(viewport, sidebarPreference, preferredRightWidth, preferredJobsWidth, rightLimits)
  // A region the pinned jobs column squeezed out at a width that would
  // otherwise dock it hides instead of becoming the modal drawer: pinning a
  // column must not pop a drawer over the frame, and widening the window
  // brings the region back on its own. Below the breakpoint the drawer stays
  // the way to reach it, as without the jobs column.
  const jobsDocked = dockedCols.jobsPlacement === 'column'
  const rightDrawer = rightOpen && (
    viewport < (right.mode === 'workbench' ? WORKBENCH_DRAWER_BREAKPOINT : DETAILS_DRAWER_BREAKPOINT)
    || (dockedCols.details === 0 && !jobsDocked)
  )
  const rightHidden = rightOpen && !rightDrawer && dockedCols.details === 0
  // A right drawer covers the frame, so its preference must not also cost
  // the jobs column a track: re-solve as if the region were closed.
  const cols = rightDrawer
    ? computeFrameColumns(viewport, sidebarPreference, 0, preferredJobsWidth, rightLimits)
    : dockedCols
  // The workbench lays its body out by the width it renders at: the drawer
  // covers the whole frame, a docked column is its solved track.
  const workbenchWidth = rightDrawer ? viewport : cols.details
  // Phone form: the sidebar never holds a track (collapsed hides it outright,
  // expanded overlays), so the grid dedicates the frame to the center column.
  const sidebarTrack = form === 'phone' ? 0 : cols.sidebar
  // The jobs panel is docked while it holds a track; without one it overlays
  // the conversation column or, below JOBS_OVERLAY_BREAKPOINT, covers the
  // frame as a page. It renders at the docked track, at its preference over
  // the conversation column minus a reveal (never under JOBS_MIN), or at the
  // frame's width — and at 0 while closed.
  const jobsMode = cols.jobsPlacement === 'none' ? 'closed' : cols.jobsPlacement
  const jobsWidth = jobsMode === 'page' ? viewport
    : jobsMode === 'overlay'
      ? clampWidth(preferredJobsWidth, JOBS_MIN, Math.max(JOBS_MIN, cols.center - JOBS_OVERLAY_REVEAL))
      : cols.jobs
  const jobsTrack = jobsMode === 'column' ? cols.jobs : 0
  // The page is the frame's modal layer. An open right drawer outranks it
  // (that drawer already covered the docked column); under it the page is an
  // inert layer, not a second dialog.
  const jobsDrawer = jobsMode === 'page' && !rightDrawer
  const colsRef = useRef(cols)
  colsRef.current = cols

  // The drag base is the rendered width captured at drag start (grabbing a
  // concession-clamped panel must not jump back to the stored preference);
  // it stays frozen for the whole gesture so dx deltas do not compound.
  const sidebarBase = useRef(0)
  const detailsBase = useRef(0)
  const jobsBase = useRef(0)
  // Track-level transitions pause for the whole gesture: eased tracks would
  // detach the column edge from the pointer (AppFrame.module.css).
  const [dragging, setDragging] = useState(false)
  const onDragEnd = useCallback(() => { setDragging(false) }, [])
  const onSidebarStart = useCallback(() => { sidebarBase.current = colsRef.current.sidebar; setDragging(true) }, [])
  const onDetailsStart = useCallback(() => { detailsBase.current = colsRef.current.details; setDragging(true) }, [])
  const onJobsStart = useCallback(() => { jobsBase.current = colsRef.current.jobs; setDragging(true) }, [])
  // A docked right occupant's and the jobs column's needs cap the sidebar
  // drag: the pointer and keyboard paths stop at the widest sidebar that
  // still fits the center floor, the right minimum while the region is
  // docked, and the jobs track, so a drag never flips the frame into the
  // drawer form (a window narrower than the breakpoint still does). The
  // solver keeps a docked sidebar at or under this cap by construction, so
  // the drag only ever meets it from below.
  const rightVisible = rightOpen && !rightHidden
  const rightDocked = rightVisible && !rightDrawer
  const sidebarMax = rightDocked || jobsTrack > 0
    ? clampWidth(viewport - rightLimits.centerMin - (rightDocked ? rightLimits.rightMin : 0) - jobsTrack, SIDEBAR_MIN, SIDEBAR_MAX)
    : SIDEBAR_MAX
  const sidebarMaxRef = useRef(SIDEBAR_MAX)
  sidebarMaxRef.current = sidebarMax
  const onSidebarDrag = useCallback((dx: number) => {
    actions.setSidebar(Math.min(sidebarBase.current + dx, sidebarMaxRef.current))
  }, [actions])
  const onDetailsDrag = useCallback((dx: number) => {
    actions.setRightWidth(right.mode, detailsBase.current - dx)
  }, [actions, right.mode])
  const onDetailsReset = useCallback(() => {
    actions.resetRightWidth(right.mode)
  }, [actions, right.mode])
  // The jobs handle sits on the column's left edge: like the details one, a
  // leftward drag (negative dx) widens the column.
  const onJobsDrag = useCallback((dx: number) => {
    actions.setJobsWidth(jobsBase.current - dx)
  }, [actions])
  const onJobsReset = useCallback(() => {
    actions.resetJobsWidth()
  }, [actions])
  const closeRight = useCallback(() => {
    if (right.mode === 'workbench') actions.closeWorkbench()
    else actions.closeDetails()
  }, [actions, right.mode])

  // Escape closes the phone sidebar drawer, matching the right drawer's
  // dismissal. Capture-phase: with both drawers open, this handler runs and
  // stops the event before the right drawer's bubble-phase listener, so one
  // Escape peels one layer instead of closing both.
  useEffect(() => {
    if (!sidebarDrawer) return
    const onDocumentKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // The workbench tree's inline create input owns its own Escape; it
      // stops the native propagation, so this capture layer only sees it
      // when that input chose not to handle the key.
      if (event.target instanceof Element && event.target.closest('[data-workbench-create]') !== null) return
      event.preventDefault()
      event.stopPropagation()
      actions.toggleSidebar()
    }
    document.addEventListener('keydown', onDocumentKeyDown, { capture: true })
    return () => { document.removeEventListener('keydown', onDocumentKeyDown, { capture: true }) }
  }, [actions, sidebarDrawer])

  return (
    <div
      ref={frameRef}
      className={css.frame}
      style={{
        gridTemplateColumns: `${sidebarTrack}px minmax(0, 1fr) ${jobsTrack}px ${cols.details}px`,
        // Initial target widths, published for surfaces outside the columns
        // (the shell.overlay layer spans the whole frame and has no other way
        // to learn where a column's edge sits). The observer above refines
        // them to the animated used widths after layout.
        '--dsh-frame-sidebar-width': `${String(sidebarTrack)}px`,
        '--dsh-frame-jobs-width': `${String(jobsWidth)}px`,
        '--dsh-frame-right-width': `${String(cols.details)}px`,
        // Overlay width for the phone sidebar drawer; the CSS rule keyed on
        // data-sidebar-drawer reads it, so the column's presentation stays in
        // the sheet while the solved geometry stays here.
        '--dsh-frame-sidebar-drawer-width': `${String(sidebarDrawerWidth)}px`,
      } as React.CSSProperties}
      data-viewport={form}
      data-short-viewport={shortViewport || undefined}
      data-sidebar-drawer={sidebarDrawer || undefined}
      data-sidebar-collapsed={sidebarCollapsed || undefined}
      data-details-collapsed={cols.details === 0 || undefined}
      data-jobs-mode={jobsMode}
      data-right-mode={right.mode}
      data-right-drawer={rightDrawer || undefined}
      data-dragging={dragging || undefined}
      data-backdrop={backdropOccupied || undefined}
    >
      {/* Backdrop layer: first child so it paints behind every column; only
          mounted while a contributor occupies the slot, which leaves the
          frame DOM unchanged for a shell without one. */}
      {backdropOccupied && (
        <div className={css.backdrop} aria-hidden="true">
          {renderSlot('shell.backdrop', {})}
        </div>
      )}
      <FrameRegion className={css.sidebarCol} blocked={(rightDrawer || jobsDrawer || sidebarHidden) && !sidebarDrawer}>
        {/* Render-site slot call with live concession output: a closed
            sidebar keeps the mounted slot at the compact-rail width, and the
            component sees its rendered state as owner params decided here
            (collapsed follows the resolved rail, so a derived auto-collapse
            renders the rail UI too). An expanded phone sidebar reports its
            overlay width, which is what it actually renders at; a collapsed
            phone sidebar renders nothing visible (zero track, inert) — the
            floating entry below is its only affordance. */}
        {renderSlot('sidebar', {
          collapsed: sidebarCollapsed,
          width: sidebarDrawer ? sidebarDrawerWidth : sidebarTrack,
        })}
      </FrameRegion>
      {/* Portrait sidebar entry: the phone form's only collapsed affordance.
          Mounted whenever the frame is a phone (stable tab order), hidden by
          CSS while the drawer it opens covers it, and ranked below the center
          view layer so a full-column view replaces it instead of sharing the
          corner. The same glyph as the sidebar's own collapse toggle, so the
          pair reads as one control. */}
      {form === 'phone' && (
        <button
          type="button"
          className={css.sidebarEntry}
          aria-label={t('sidebar.open')}
          aria-expanded={sidebarDrawer}
          onClick={actions.toggleSidebar}
        >
          <IconPanelLeftOutline16 size={18} />
        </button>
      )}
      {/* Phone sidebar drawer dismiss target: the sliver of center column the
          overlay leaves visible. The sidebar's own toggle stays reachable
          inside the drawer, so this is a convenience, not the only exit. */}
      {sidebarDrawer && (
        <button
          type="button"
          className={css.sidebarScrim}
          aria-label={t('sidebar.dismiss')}
          onClick={actions.toggleSidebar}
        />
      )}
      <>
        {/* The column occupants stay at fixed tree positions from first paint
            — no loading gate: a bare status line reads worse than the shell's
            own pending rendering. The conversation is session-maybe; the
            strict details entry naturally renders empty while no session is
            current, and the jobs entry mounts only while one is. */}
        <FrameRegion className={css.centerCol} blocked={sidebarDrawer || jobsDrawer}>
          {/* The conversation keeps its mounted identity under a center view
              or the jobs page; inert removes it from the tab and a11y trees
              while covered. A jobs overlay covers it visually only. */}
          <FrameRegion className={css.centerConversation} blocked={rightDrawer || centerView !== undefined || jobsDrawer}>
            {renderSlot('conversation', {})}
          </FrameRegion>
          {centerView !== undefined && (
            <FrameRegion className={css.centerViewLayer} blocked={rightDrawer || jobsDrawer}>
              {renderSlot(
                'center.view',
                {
                  active: true,
                  ...(panels.centerViewRequest === undefined ? {} : { request: panels.centerViewRequest }),
                },
                { only: centerView },
              )}
            </FrameRegion>
          )}
        </FrameRegion>
        {/* The pinned background-jobs column, between the conversation and
            the right region: its track is 0 unless it is docked, and the
            sheet turns the same element into the overlay or the page. */}
        <DrawerColumn
          className={css.jobsCol}
          drawer={jobsDrawer}
          blocked={jobsMode === 'closed' || rightDrawer || sidebarDrawer}
          label={t('drawer.jobs')}
          onDismiss={actions.toggleJobsPinned}
        >
          {/* 'jobs' is strict-session: it renders inside the scope area, only
              while a Session is current — unpinned too, with the closed
              placement, so the occupant can publish its pinned fact. */}
          {detailsSession !== undefined && (
            <SessionProvider>{renderSlot('jobs', { mode: jobsMode, width: jobsWidth })}</SessionProvider>
          )}
        </DrawerColumn>
        <DrawerColumn
          className={css.detailsCol}
          drawerFlag="data-right-drawer"
          drawer={rightDrawer}
          blocked={!rightOpen || rightHidden || sidebarDrawer}
          label={t(right.mode === 'workbench' ? 'drawer.workbench' : 'drawer.details')}
          onDismiss={closeRight}
        >
          {right.mode === 'workbench'
            ? renderSlot('workbench', {
              open: rightVisible,
              width: workbenchWidth,
              drawer: rightDrawer,
              section: workbenchSection,
              select: (section: string, request?: string) => { actions.setWorkbenchSection(section, request) },
              request: panels.workbenchSectionRequest,
            })
            // 'details' is strict-session: it renders inside the scope area,
            // so an absent selection yields an empty drawer instead of a throw.
            : <SessionProvider>{renderSlot('details', {})}</SessionProvider>}
        </DrawerColumn>
      </>
      <FrameRegion className={css.overlayLayer} blocked={rightDrawer || sidebarDrawer || jobsDrawer} overlay>
        {renderSlot('shell.overlay', {
          rightMode: right.mode,
          rightOpen: rightVisible,
          rightDrawer,
        })}
      </FrameRegion>
      {/* The collapsed rail is fixed-width: no resize handle while closed. */}
      {!rightDrawer && !jobsDrawer && !sidebarCollapsed && !sidebarDrawer && <DragHandle side="sidebar" left={cols.sidebar} value={cols.sidebar} min={SIDEBAR_MIN} label={t('resize.sidebar')} onSet={actions.setSidebar} onStart={onSidebarStart} onDrag={onSidebarDrag} onEnd={onDragEnd} max={sidebarMax} />}
      {/* The jobs column keeps its left-edge handle only while it is docked
          and no drawer covers it; an overlay or a page has no edge to drag. */}
      {jobsMode === 'column' && !rightDrawer && !sidebarDrawer && <DragHandle side="jobs" left={viewport - cols.details - cols.jobs} value={cols.jobs} min={JOBS_MIN} max={JOBS_MAX} label={t('resize.jobs')} onSet={actions.setJobsWidth} onStart={onJobsStart} onDrag={onJobsDrag} onEnd={onDragEnd} onReset={onJobsReset} />}
      {cols.details > 0 && !rightDrawer && <DragHandle side="details" left={viewport - cols.details} value={cols.details} min={rightLimits.rightMin} max={rightLimits.rightMax} label={t('resize.right')} onSet={(value) => { actions.setRightWidth(right.mode, value) }} onStart={onDetailsStart} onDrag={onDetailsDrag} onEnd={onDragEnd} onReset={onDetailsReset} />}
    </div>
  )
}
