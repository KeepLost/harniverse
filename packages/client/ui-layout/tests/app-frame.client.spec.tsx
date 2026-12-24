// @vitest-environment jsdom
/**
 * AppFrame interaction spec under the four-share props form: real layout
 * store instance (createLayoutStore().create() — the test-sanctioned engine
 * path), a recording renderSlot stub, and a render-prop SessionProvider stub
 * (the real one is framework-wired to the renderer host; its own behavior is
 * web-react's spec territory). Drag sequences (pointer capture + rAF flush),
 * concession response to viewport change, and details staying mounted at
 * zero width are the preserved behavior assertions. The pinned background-jobs
 * column rides the same frame: its four placements, handle, and modal page.
 * jsdom has no layout engine, so the frame width comes from a mocked
 * getBoundingClientRect and resizes are driven through the ResizeObserver
 * stub.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { AppFrame } from '../src/client/AppFrame.tsx'
import type { AppFrameProps } from '../src/client/AppFrame.tsx'
import { SIDEBAR_COLLAPSED, SIDEBAR_MAX } from '@deepseek-ai/dsh-client-ui-layout/src/client/columns.ts'
import { zh } from '@deepseek-ai/dsh-client-ui-layout/src/client/locales.ts'
import { createLayoutStore, PROVISIONAL_RIGHT_ACCOUNT_PREFIX } from '@deepseek-ai/dsh-client-ui-layout/src/client/stores.ts'
import type {
  SessionId, SessionListState, WorkspaceId, WorkspaceListState, WorkspaceView,
} from '@deepseek-ai/dsh-client-runtime/client'

// Session selection controls for the SessionProvider and useSessions stubs.
const selectedSession = { current: 's-test' as SessionId | undefined }
const selectedSeq = { current: 0 }
const selectedSessionBlank = { current: false }
const selectedSessionCwd = { current: '/projects/test' }
const baselinesReady = { current: true }
const workspaceItems = { current: [] as WorkspaceView[] }
// Occupancy of the `shell.backdrop` slot, as the apply world's hooks source reports it.
const backdropOccupied = { current: false }
// Whether the fake jobs occupant shows a modal of its own (a viewer opened from a row).
const jobsModalOpen = { current: false }
const t: AppFrameProps['t'] = makeTranslate(zh, commonZh)

// Render-prop contract stub fed through the standard seat prop (the renderer
// injects the real one in production): session mode runs children(id), empty
// mode runs the empty branch — the frame must work against exactly this
// shape. Typed as the seat's own component type so the branded sessionId
// parameter stays contract-checked.
const SessionProviderStub: AppFrameProps['SessionProvider'] = ({ children, empty }) =>
  selectedSession.current === undefined ? <>{empty?.() ?? null}</> : <>{children}</>


/** Observer stub: captures the callback so tests can fire resizes manually. */
let fireResize: (() => void) | null = null
class ResizeObserverStub {
  #cb: ResizeObserverCallback
  constructor(cb: ResizeObserverCallback) { this.#cb = cb }
  observe(): void { fireResize = () => { this.#cb([], this) } }
  unobserve(): void {}
  disconnect(): void { fireResize = null }
}

let frameWidth = 1920

/** Test-local selector hook over a framework-neutral store instance. */
function hookOf<T>(inst: { subscribe: (fn: () => void) => () => void; getSnapshot: () => T }) {
  return function useSelector<S>(sel: (s: T) => S): S { return sel(useSyncExternalStore(inst.subscribe, inst.getSnapshot)) }
}

function mountFrame() {
  window.innerWidth = frameWidth // first-render viewport source before the observer fires
  const instance = createLayoutStore().create()
  const slotCalls: { key: string; props: unknown }[] = []
  const renderSlot = ((key: string, owner: object) => {
    slotCalls.push({ key, props: owner })
    if (key === 'sidebar') return <button type="button" data-testid="sidebar-content">Sidebar</button>
    if (key === 'conversation') return <div data-testid="center-content" />
    if (key === 'center.view') return <div data-testid="center-view-content" />
    if (key === 'details') return <div data-testid="details-content" />
    if (key === 'workbench') return <div data-testid="workbench-content"><button type="button">Workbench first</button><div style={{ display: 'none' }}><button type="button">Workbench hidden</button></div><button type="button">Workbench last</button></div>
    if (key === 'jobs') return <div data-testid="jobs-content"><button type="button">Jobs first</button><div style={{ display: 'none' }}><button type="button">Jobs hidden</button></div><button type="button">Jobs last</button>{jobsModalOpen.current && <Modal open onClose={() => { jobsModalOpen.current = false }} title="Viewer" closeLabel="Close"><button type="button">In the viewer</button></Modal>}</div>
    if (key === 'conversation.empty') return <div data-testid="empty-content" />
    if (key === 'shell.backdrop') return <div data-testid="backdrop-content" />
    return <div data-testid="other-content" />
  }) as AppFrameProps['renderSlot']
  const useSessions = ((sel: (s: SessionListState) => unknown) => {
    const current = selectedSession.current
    const sessionState = {
      ids: current === undefined ? [] : [current],
      byId: current === undefined
        ? {}
        : { [current]: { id: current, displayTitle: 'Test', cwd: selectedSessionCwd.current, running: false, blank: selectedSessionBlank.current, updatedAt: 1 } },
      current,
      phase: 'ready',
      selectionSeq: selectedSeq.current,
    } as SessionListState
    return sel(sessionState)
  }) as never
  const useWorkspaces = ((sel: (s: WorkspaceListState) => unknown) => sel({
    items: workspaceItems.current, archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
    baselinesReady: baselinesReady.current, recentWorkspaceId: undefined,
  })) as never
  const element = () => (
    <AppFrame
      useStore={hookOf(instance)}
      actions={instance.actions}
      renderSlot={renderSlot}
      useSessions={useSessions}
      useWorkspaces={useWorkspaces}
      useContextMenu={() => ({ getTriggerProps: () => ({}) })}
      useBackdropOccupied={selector => selector(backdropOccupied.current)}
      SessionProvider={SessionProviderStub}
      t={t}
    />
  )
  const utils = render(element())
  const frame = utils.container.firstElementChild as HTMLElement
  return { instance, frame, slotCalls, rerenderFrame: () => { utils.rerender(element()) }, ...utils }
}

/** The frame's inline grid template: sidebar | conversation (flexible) | jobs | details. */
const TEMPLATE = /^(\d+)px minmax\(0, 1fr\) (\d+)px (\d+)px$/

/** Fixed tracks of the frame template: [sidebar, jobs, details]. */
function tracks(frame: HTMLElement): number[] {
  const m = TEMPLATE.exec(frame.style.gridTemplateColumns)
  if (m === null) throw new Error(`unexpected template: ${frame.style.gridTemplateColumns}`)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

/** One element's box; a column's right edge is the frame's unless it starts at the left. */
function box(width: number, left = frameWidth - width): DOMRect {
  return { width, height: 1080, top: 0, left, right: left + width, bottom: 1080, x: left, y: 0, toJSON: () => ({}) }
}

/** An element's box, derived from the frame's inline template and jobs mode. */
function rectOf(element: Element): DOMRect {
  const className = typeof element.className === 'string' ? element.className : ''
  const frame = element.parentElement
  const template = frame?.style.gridTemplateColumns ?? ''
  if (className.includes('sidebarCol')) return box(280, 0)
  if (className.includes('detailsCol')) return box(Number(TEMPLATE.exec(template)?.[3] ?? 0))
  if (className.includes('jobsCol')) {
    // Docked: the solved track. A page: the frame. An overlay: its solved
    // width, which the frame publishes as the initial target.
    const mode = frame?.getAttribute('data-jobs-mode')
    return box(mode === 'page' ? frameWidth
      : mode === 'overlay'
        ? Number.parseFloat(frame?.style.getPropertyValue('--dsh-frame-jobs-width') ?? '')
        : Number(TEMPLATE.exec(template)?.[2] ?? 0))
  }
  return box(frameWidth, 0)
}

function drag(handle: Element, fromX: number, toX: number): void {
  const down = new PointerEvent('pointerdown', { pointerId: 1, clientX: fromX, bubbles: true })
  const move = new PointerEvent('pointermove', { pointerId: 1, clientX: toX, bubbles: true })
  const up = new PointerEvent('pointerup', { pointerId: 1, clientX: toX, bubbles: true })
  act(() => { handle.dispatchEvent(down) })
  act(() => { handle.dispatchEvent(move); vi.advanceTimersByTime(20) })
  act(() => { handle.dispatchEvent(up) })
}

beforeEach(() => {
  localStorage.clear()
  frameWidth = 1920
  selectedSession.current = 's-test' as SessionId
  selectedSessionBlank.current = false
  selectedSessionCwd.current = '/projects/test'
  baselinesReady.current = true
  workspaceItems.current = []
  backdropOccupied.current = false
  vi.useFakeTimers()
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => { cb(0) }, 16) as unknown as number)
  vi.stubGlobal('cancelAnimationFrame', (h: number) => { clearTimeout(h) })
  window.innerWidth = frameWidth
  Element.prototype.getBoundingClientRect = function (this: Element) { return rectOf(this) }
  // jsdom lacks pointer capture: emulate per-element so hasPointerCapture gates pass.
  const captured = new WeakSet<Element>()
  Element.prototype.setPointerCapture = function () { captured.add(this) }
  Element.prototype.releasePointerCapture = function () { captured.delete(this) }
  Element.prototype.hasPointerCapture = function () { return captured.has(this) }
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('AppFrame', () => {
  it('renders four tracks from store state: sidebar, conversation, jobs closed, details closed', () => {
    const { frame } = mountFrame()
    expect(tracks(frame)).toEqual([280, 0, 0])
    expect(frame.style.gridTemplateColumns).toBe('280px minmax(0, 1fr) 0px 0px')
  })

  it('renders the session pair with empty owner shares (sessionId is framework-standard)', () => {
    const { slotCalls, getByTestId } = mountFrame()
    expect(getByTestId('center-content')).toBeTruthy()
    expect(getByTestId('details-content')).toBeTruthy()
    const keys = slotCalls.map(c => c.key)
    expect(keys).toContain('conversation')
    expect(keys).toContain('details')
    expect(keys).not.toContain('conversation.empty')
    expect(slotCalls.find(c => c.key === 'conversation')!.props).toEqual({})
    expect(slotCalls.find(c => c.key === 'details')!.props).toEqual({})
  })

  it('keeps the conversation slot mounted while no session is current', () => {
    // No current session: the session-maybe conversation shell owns the New
    // Session view itself — the center column renders it unconditionally.
    selectedSession.current = undefined
    const { slotCalls, getByTestId } = mountFrame()
    expect(getByTestId('center-content')).toBeTruthy()
    expect(slotCalls.map(c => c.key)).toContain('conversation')
  })

  it('covers the mounted conversation with the named center view', () => {
    const { instance, slotCalls, getByTestId, queryByTestId, rerenderFrame } = mountFrame()
    expect(getByTestId('center-content')).toBeTruthy()
    expect(queryByTestId('center-view-content')).toBeNull()

    act(() => { instance.actions.setCenterView('schedules') })
    rerenderFrame()

    // The conversation keeps its mounted identity, removed from interaction.
    const conversationRegion = getByTestId('center-content').parentElement as HTMLElement
    expect(conversationRegion.hasAttribute('inert')).toBe(true)
    expect(conversationRegion.getAttribute('aria-hidden')).toBe('true')
    // The named view renders with its active owner share.
    expect(getByTestId('center-view-content')).toBeTruthy()
    const call = slotCalls.find(c => c.key === 'center.view')
    expect(call?.props).toEqual({ active: true })

    // An opener's request rides the same owner share.
    act(() => { instance.actions.setCenterView('schedules', 'https://example.test/') })
    rerenderFrame()
    expect(slotCalls.filter(c => c.key === 'center.view').at(-1)?.props)
      .toEqual({ active: true, request: 'https://example.test/' })

    // Clearing returns to the live conversation.
    act(() => { instance.actions.setCenterView(undefined) })
    rerenderFrame()
    expect(queryByTestId('center-view-content')).toBeNull()
    expect(getByTestId('center-content').parentElement?.hasAttribute('inert')).toBe(false)
  })

  it('clears the center view when the current session changes', () => {
    const { instance, rerenderFrame, queryByTestId } = mountFrame()
    act(() => { instance.actions.setCenterView('schedules') })
    rerenderFrame()
    expect(queryByTestId('center-view-content')).toBeTruthy()

    act(() => {
      selectedSession.current = 's-other' as SessionId
      rerenderFrame()
    })
    expect(queryByTestId('center-view-content')).toBeNull()
    expect(instance.getSnapshot().centerView).toBeUndefined()
  })

  it('clears the center view when the current session is re-selected', () => {
    // Sidebar re-click on the already-current session: `current` does not
    // change, so the exit rides the selection counter instead.
    const { instance, rerenderFrame, queryByTestId } = mountFrame()
    act(() => { instance.actions.setCenterView('schedules') })
    rerenderFrame()
    expect(queryByTestId('center-view-content')).toBeTruthy()

    act(() => {
      selectedSeq.current += 1
      rerenderFrame()
    })
    expect(queryByTestId('center-view-content')).toBeNull()
    expect(instance.getSnapshot().centerView).toBeUndefined()
  })

  it('renders both column occupants before baselines settle (no loading gate)', () => {
    // No loading gate: a bare loading status reads worse than the shell's own
    // pending rendering — both occupants mount from first paint.
    baselinesReady.current = false
    const { slotCalls } = mountFrame()
    expect(slotCalls.map(c => c.key)).toContain('conversation')
    expect(slotCalls.map(c => c.key)).toContain('details')
  })

  it('keeps an ungrouped right preference across Session switches', () => {
    const { frame, instance, rerenderFrame } = mountFrame()
    expect(tracks(frame)).toEqual([280, 0, 0])

    act(() => { instance.actions.openDetails() })
    expect(tracks(frame)).toEqual([280, 0, 360])

    selectedSession.current = 's-next' as SessionId
    act(() => { rerenderFrame() })
    expect(tracks(frame)).toEqual([280, 0, 360])

    selectedSession.current = 's-blank' as SessionId
    selectedSessionBlank.current = true
    act(() => { rerenderFrame() })
    // Blank sessions keep the right region: the workbench (and its sections)
    // serves a just-connected session too.
    expect(tracks(frame)).toEqual([280, 0, 360])
    expect(instance.getSnapshot().rightByAccount['']?.widths.details).toBe(360)

    selectedSession.current = 's-next' as SessionId
    selectedSessionBlank.current = false
    act(() => { rerenderFrame() })
    expect(tracks(frame)).toEqual([280, 0, 360])

    selectedSession.current = undefined
    act(() => { rerenderFrame() })
    expect(tracks(frame)).toEqual([280, 0, 0])
    selectedSession.current = 's-test' as SessionId
    act(() => { rerenderFrame() })
    expect(tracks(frame)).toEqual([280, 0, 360])
  })

  it('keeps details closed when the first Session materializes', () => {
    selectedSession.current = undefined
    const { frame, instance, rerenderFrame } = mountFrame()
    expect(tracks(frame)).toEqual([280, 0, 0])
    expect(instance.getSnapshot().rightByAccount).toEqual({})

    selectedSession.current = 's-first' as SessionId
    act(() => { rerenderFrame() })
    expect(tracks(frame)).toEqual([280, 0, 0])
  })

  it('sidebar slot receives live concession output as owner props', () => {
    const { slotCalls } = mountFrame()
    expect(slotCalls.find(c => c.key === 'sidebar')!.props).toEqual({ collapsed: false, width: 280 })
  })

  it('sidebar drag widens through rAF-batched pointer moves', () => {
    const { frame } = mountFrame()
    const handles = frame.querySelectorAll('[class*="handle"]')
    drag(handles[0]!, 280, 350)
    expect(tracks(frame)[0]).toBe(350)
  })

  it('details drag widens leftward (negative dx grows the panel)', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openDetails() })
    const handles = frame.querySelectorAll('[class*="handle"]')
    drag(handles[1]!, 1560, 1500)
    expect(tracks(frame)[2]).toBe(420)
  })

  it('resizes both columns with an accessible keyboard separator', () => {
    const { frame, instance } = mountFrame()
    const sidebar = frame.querySelectorAll('[role="separator"]')[0]!
    expect(sidebar.getAttribute('tabindex')).toBe('0')
    expect(sidebar.getAttribute('aria-valuemin')).toBe('264')
    fireEvent.keyDown(sidebar, { key: 'ArrowRight' })
    expect(tracks(frame)[0]).toBe(290)
    fireEvent.keyDown(sidebar, { key: 'ArrowLeft' })
    fireEvent.keyDown(sidebar, { key: 'Home' })
    expect(tracks(frame)[0]).toBe(264)
    fireEvent.keyDown(sidebar, { key: 'End' })
    expect(tracks(frame)[0]).toBe(420)
    fireEvent.keyDown(sidebar, { key: 'Escape' })

    act(() => { instance.actions.openDetails() })
    const details = frame.querySelectorAll('[role="separator"]')[1]!
    expect(details.getAttribute('aria-valuenow')).toBe('360')
    fireEvent.keyDown(details, { key: 'ArrowLeft' })
    expect(tracks(frame)[2]).toBe(370)
    fireEvent.keyDown(details, { key: 'ArrowRight' })
    expect(tracks(frame)[2]).toBe(360)
  })

  it('drag base is the rendered (concession-clamped) width, not the preference', () => {
    frameWidth = 1250 // step-2 squeeze: details renders 330 while preference is 360
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openDetails() })
    expect(tracks(frame)).toEqual([280, 0, 330])
    const handles = frame.querySelectorAll('[class*="handle"]')
    drag(handles[1]!, 920, 930) // shrink by 10 from the rendered width
    expect(instance.getSnapshot().rightByAccount['']?.widths.details).toBe(320)
  })

  it('details column stays mounted at zero width', () => {
    const { frame, getByTestId } = mountFrame()
    expect(tracks(frame)).toEqual([280, 0, 0])
    expect(getByTestId('details-content')).toBeTruthy()
    expect(getByTestId('details-content').parentElement?.hasAttribute('inert')).toBe(true)
    expect(getByTestId('details-content').parentElement?.getAttribute('aria-hidden')).toBe('true')
    expect(frame.hasAttribute('data-details-collapsed')).toBe(true)
  })

  it('closed sidebar keeps its compact rail with mounted slot content and collapsed owner props', () => {
    const { frame, instance, slotCalls, getByTestId } = mountFrame()
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)).toEqual([SIDEBAR_COLLAPSED, 0, 0])
    expect(getByTestId('sidebar-content')).toBeTruthy()
    expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(true)
    const lastSidebarCall = slotCalls.filter(c => c.key === 'sidebar').at(-1)!
    expect(lastSidebarCall.props).toEqual({ collapsed: true, width: SIDEBAR_COLLAPSED })
  })

  it('viewport shrink triggers the concession chain via ResizeObserver', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openDetails() })
    frameWidth = 1250
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(tracks(frame)).toEqual([280, 0, 330])
    expect(frame.style.getPropertyValue('--dsh-frame-sidebar-width')).toBe('280px')
    expect(frame.style.getPropertyValue('--dsh-frame-right-width')).toBe('330px')
    frameWidth = 1920
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(tracks(frame)).toEqual([280, 0, 360])
    expect(frame.style.getPropertyValue('--dsh-frame-right-width')).toBe('360px')
  })

  it('publishes data-short-viewport from visualViewport compression (soft keyboard)', () => {
    const vv = {
      height: window.innerHeight,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv })
    try {
      const { frame } = mountFrame()
      // Resting viewport: no flag; the listeners are the only update channel.
      expect(frame.hasAttribute('data-short-viewport')).toBe(false)
      expect(vv.addEventListener).toHaveBeenCalledWith('resize', expect.any(Function))
      expect(vv.addEventListener).toHaveBeenCalledWith('scroll', expect.any(Function))
      const resize = vv.addEventListener.mock.calls.find(([name]) => name === 'resize')![1] as () => void
      // A 300px deficit (keyboard occupying the lower screen) raises the flag;
      // the viewport settling back clears it.
      act(() => { vv.height = window.innerHeight - 300; resize() })
      expect(frame.hasAttribute('data-short-viewport')).toBe(true)
      act(() => { vv.height = window.innerHeight; resize() })
      expect(frame.hasAttribute('data-short-viewport')).toBe(false)
    } finally {
      delete (window as { visualViewport?: unknown }).visualViewport
    }
  })

  it('drag handles disappear for collapsed columns', () => {
    const { frame, instance } = mountFrame()
    expect(frame.querySelectorAll('[class*="handle"]')).toHaveLength(1)
    act(() => { instance.actions.openDetails() })
    expect(frame.querySelectorAll('[class*="handle"]')).toHaveLength(2)
    act(() => { instance.actions.closeDetails() })
    expect(frame.querySelectorAll('[class*="handle"]')).toHaveLength(1)
    act(() => { instance.actions.toggleSidebar() })
    expect(frame.querySelectorAll('[class*="handle"]')).toHaveLength(0)
  })

  it('switches the physical right region to the workbench with its own width', () => {
    const { frame, instance, slotCalls, getByTestId, queryByTestId } = mountFrame()
    act(() => { instance.actions.openWorkbench() })
    expect(tracks(frame)).toEqual([280, 0, 760])
    expect(frame.style.getPropertyValue('--dsh-frame-right-width')).toBe('760px')
    expect(getByTestId('workbench-content')).toBeTruthy()
    expect(queryByTestId('details-content')).toBeNull()
    expect(frame.getAttribute('data-right-mode')).toBe('workbench')
    expect(slotCalls.filter(call => call.key === 'workbench').at(-1)?.props).toEqual({
      open: true, width: 760, drawer: false, section: 'files', select: expect.any(Function) as (section: string) => void, request: undefined,
    })
    expect(slotCalls.filter(call => call.key === 'shell.overlay').at(-1)?.props).toEqual({
      rightMode: 'workbench',
      rightOpen: true,
      rightDrawer: false,
    })
    const column = getByTestId('workbench-content').parentElement
    act(() => { instance.actions.closeWorkbench() })
    expect(column?.hasAttribute('inert')).toBe(true)
    expect(column?.getAttribute('aria-hidden')).toBe('true')
  })

  it('squeezes the workbench toward its minimum on a laptop viewport instead of turning it into a drawer', () => {
    frameWidth = 1200
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openWorkbench() })
    expect(frame.hasAttribute('data-right-drawer')).toBe(false)
    // 1200 - 280 (sidebar) - 480 (center floor) = 440: the column concedes
    // from its 760 default while the center keeps its floor.
    expect(tracks(frame)).toEqual([280, 0, 440])
  })

  it('shows every section at one default until the operator drags, and keeps a dragged width for every section', () => {
    frameWidth = 1680
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openWorkbench() })
    expect(tracks(frame)).toEqual([280, 0, 760])
    act(() => { instance.actions.setWorkbenchSection('terminal') })
    expect(tracks(frame)).toEqual([280, 0, 760])
    act(() => { instance.actions.setWorkbenchSection('files') })
    expect(tracks(frame)).toEqual([280, 0, 760])
    // A drag is the operator's answer for the whole column.
    act(() => { instance.actions.setRightWidth('workbench', 600) })
    act(() => { instance.actions.setWorkbenchSection('terminal') })
    expect(tracks(frame)).toEqual([280, 0, 600])
    act(() => { instance.actions.setWorkbenchSection('files') })
    expect(tracks(frame)).toEqual([280, 0, 600])
    // The handle's reset returns to the default.
    const right = frame.querySelectorAll('[role="separator"]')[1]!
    fireEvent.doubleClick(right)
    expect(tracks(frame)).toEqual([280, 0, 760])
  })

  it('caps the sidebar drag at the widest width that still fits the docked right occupant', () => {
    // 1440 - 480 (workbench center floor) - 280 (workbench min) = 680 sits above SIDEBAR_MAX, so the contract ceiling holds.
    frameWidth = 1440
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openWorkbench() })
    const sidebar = frame.querySelectorAll('[role="separator"]')[0]!
    expect(sidebar.getAttribute('aria-valuemax')).toBe(String(SIDEBAR_MAX))
    const handles = frame.querySelectorAll('[class*="handle"]')
    drag(handles[0]!, 280, 450)
    // The drag stops at the cap: the workbench stays docked instead of flipping
    // into the drawer (1440 - 420 - 480 = 540).
    expect(tracks(frame)).toEqual([SIDEBAR_MAX, 0, 540])
    expect(frame.hasAttribute('data-right-drawer')).toBe(false)
    fireEvent.keyDown(sidebar, { key: 'End' })
    expect(tracks(frame)[0]).toBe(SIDEBAR_MAX)
    // Dragging back toward the contract range is free.
    drag(handles[0]!, SIDEBAR_MAX, SIDEBAR_MAX - 90)
    expect(tracks(frame)[0]).toBe(SIDEBAR_MAX - 90)
  })

  it('keeps the contract sidebar ceiling when the details panel is the docked occupant', () => {
    frameWidth = 1440 // 1440 - 640 - 300 = 500 sits above SIDEBAR_MAX
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openDetails() })
    const sidebar = frame.querySelectorAll('[role="separator"]')[0]!
    expect(sidebar.getAttribute('aria-valuemax')).toBe(String(SIDEBAR_MAX))
    fireEvent.keyDown(sidebar, { key: 'End' })
    expect(tracks(frame)[0]).toBe(SIDEBAR_MAX)
  })

  it('keeps provisional right-panel actions when a late Workspace baseline resolves', () => {
    baselinesReady.current = false
    const { frame, instance, rerenderFrame } = mountFrame()
    expect(instance.getSnapshot().activeRightAccount).toBe(`${PROVISIONAL_RIGHT_ACCOUNT_PREFIX}s-test`)
    act(() => { instance.actions.openWorkbench() })

    workspaceItems.current = [{
      workspaceId: 'workspace-a' as WorkspaceId,
      path: '/projects/test',
      title: 'Workspace A',
      sessionIds: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }]
    baselinesReady.current = true
    act(() => { rerenderFrame() })

    expect(instance.getSnapshot().activeRightAccount).toBe('workspace-a')
    expect(instance.getSnapshot().rightByAccount['workspace-a']).toMatchObject({ mode: 'workbench', open: true })
    expect(Object.keys(instance.getSnapshot().rightByAccount)
      .some(account => account.startsWith(PROVISIONAL_RIGHT_ACCOUNT_PREFIX))).toBe(false)
    expect(tracks(frame)).toEqual([280, 0, 760])
  })

  it('accounts a cwd-matched Session to its Workspace right-panel preference', () => {
    workspaceItems.current = [{
      workspaceId: 'workspace-a' as WorkspaceId,
      path: '/projects/test',
      title: 'Workspace A',
      sessionIds: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }]
    const { frame, instance } = mountFrame()

    act(() => { instance.actions.openWorkbench() })

    expect(tracks(frame)).toEqual([280, 0, 760])
    expect(instance.getSnapshot().activeRightAccount).toBe('workspace-a')
    expect(instance.getSnapshot().rightByAccount['workspace-a']).toMatchObject({ mode: 'workbench', open: true })
    expect(instance.getSnapshot().rightByAccount['']).toBeUndefined()
  })

  it('prefers explicit Session membership over an earlier cwd match for right-panel accounting', () => {
    workspaceItems.current = [
      {
        workspaceId: 'cwd-match' as WorkspaceId,
        path: '/projects/test',
        title: 'Cwd Match',
        sessionIds: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        workspaceId: 'member' as WorkspaceId,
        path: '/projects/member',
        title: 'Member',
        sessionIds: ['s-test' as SessionId],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]

    const { instance } = mountFrame()
    act(() => { instance.actions.openWorkbench() })

    expect(instance.getSnapshot().activeRightAccount).toBe('member')
    expect(instance.getSnapshot().rightByAccount.member).toMatchObject({ mode: 'workbench', open: true })
    expect(instance.getSnapshot().rightByAccount['cwd-match']).toBeUndefined()
  })

  it('renders the workbench as a full-frame drawer below its breakpoint without changing width', () => {
    frameWidth = 1030
    const { frame, instance, slotCalls, getByRole, getByTestId } = mountFrame()
    getByTestId('sidebar-content').focus()
    act(() => { instance.actions.openWorkbench() })
    expect(tracks(frame)).toEqual([280, 0, 0])
    expect(frame.style.getPropertyValue('--dsh-frame-right-width')).toBe('0px')
    expect(frame.hasAttribute('data-right-drawer')).toBe(true)
    expect(getByTestId('workbench-content').parentElement?.hasAttribute('data-right-drawer')).toBe(true)
    expect(instance.getSnapshot().rightByAccount['']?.widths.workbench).toBe(760)
    // The drawer covers the frame: its width is the frame's, and the column
    // reports open like a docked one.
    expect(slotCalls.filter(call => call.key === 'workbench').at(-1)?.props).toEqual({
      open: true, width: 1030, drawer: true, section: 'files', select: expect.any(Function) as (section: string) => void, request: undefined,
    })
    expect(slotCalls.filter(call => call.key === 'shell.overlay').at(-1)?.props).toEqual({
      rightMode: 'workbench',
      rightOpen: true,
      rightDrawer: true,
    })
    expect(frame.querySelectorAll('[class*="handle"]')).toHaveLength(0)
    const dialog = getByRole('dialog', { name: '工作区工作台' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(getByTestId('sidebar-content').parentElement?.hasAttribute('inert')).toBe(true)
    const first = getByRole('button', { name: 'Workbench first' })
    const last = getByRole('button', { name: 'Workbench last' })
    const hidden = getByRole('button', { name: 'Workbench hidden', hidden: true })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
    expect(document.activeElement).not.toBe(hidden)
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(dialog, { key: 'Tab' })
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(frame.hasAttribute('data-right-drawer')).toBe(false)
    expect(document.activeElement).toBe(getByTestId('sidebar-content'))
  })

  it('closes a drawer on Escape after its focused descendant loses focus', () => {
    frameWidth = 1030
    const { frame, instance, getByRole } = mountFrame()
    act(() => { instance.actions.openWorkbench() })
    getByRole('button', { name: 'Workbench first' }).blur()
    expect(document.activeElement).toBe(document.body)

    fireEvent.keyDown(document.body, { key: 'Escape' })

    expect(frame.hasAttribute('data-right-drawer')).toBe(false)
  })

  it('restores focus outside when a docked control becomes a closed drawer', () => {
    const { frame, instance, getByRole, getByTestId } = mountFrame()
    act(() => { instance.actions.openWorkbench() })
    getByRole('button', { name: 'Workbench first' }).focus()

    frameWidth = 1030
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    const dialog = getByRole('dialog', { name: '工作区工作台' })
    fireEvent.keyDown(dialog, { key: 'Escape' })

    expect(frame.hasAttribute('data-right-drawer')).toBe(false)
    expect(document.activeElement).toBe(getByTestId('sidebar-content'))
  })

  it('labels the session-details drawer independently', () => {
    frameWidth = 800
    const { frame, instance, getByRole } = mountFrame()
    act(() => { instance.actions.openDetails() })
    const dialog = getByRole('dialog', { name: '会话详情' })
    expect(document.activeElement).toBe(dialog)
    fireEvent.keyDown(dialog, { key: 'Tab' })
    expect(document.activeElement).toBe(dialog)
    fireEvent.keyDown(dialog, { key: 'Enter' })
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(frame.hasAttribute('data-right-drawer')).toBe(false)
  })
})

describe('AppFrame — narrow-viewport auto-collapse', () => {
  it('mounts collapsed below the breakpoint with no sidebar handle', () => {
    frameWidth = 980
    const { frame, slotCalls } = mountFrame()
    expect(tracks(frame)).toEqual([SIDEBAR_COLLAPSED, 0, 0])
    expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(true)
    expect(slotCalls.filter(c => c.key === 'sidebar').at(-1)!.props).toEqual({ collapsed: true, width: SIDEBAR_COLLAPSED })
    expect(frame.querySelectorAll('[class*="handle"]')).toHaveLength(0)
  })

  it('narrow toggle re-expands over the squeezed center and back', () => {
    frameWidth = 980
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)).toEqual([280, 0, 0])
    expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(false)
    expect(frame.querySelectorAll('[class*="handle"]')).toHaveLength(1)
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)).toEqual([SIDEBAR_COLLAPSED, 0, 0])
  })

  it('a wide-closed preference re-expands at the contract default while narrow', () => {
    frameWidth = 1920
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.toggleSidebar() }) // close while wide: preference 0
    frameWidth = 980
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)).toEqual([280, 0, 0])
    expect(instance.getSnapshot().sidebar).toBe(0) // preference untouched
  })

  it('shrinking across the breakpoint auto-collapses; re-widening restores the drag width', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.setSidebar(400) })
    frameWidth = 980
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(tracks(frame)).toEqual([SIDEBAR_COLLAPSED, 0, 0])
    frameWidth = 1920
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(tracks(frame)).toEqual([400, 0, 0])
  })
})

describe('AppFrame — phone form factor', () => {
  it('publishes the form factor as data-viewport at each width', () => {
    frameWidth = 390
    const { frame } = mountFrame()
    expect(frame.getAttribute('data-viewport')).toBe('phone')
    frameWidth = 800
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(frame.getAttribute('data-viewport')).toBe('compact')
    frameWidth = 1920
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(frame.getAttribute('data-viewport')).toBe('regular')
  })

  it('expands the sidebar as an overlay instead of squeezing the center', () => {
    frameWidth = 390
    const { frame, instance, slotCalls } = mountFrame()
    // Collapsed phone frame owns the full width: no rail track, no overlay,
    // no scrim — the floating entry is the only sidebar affordance.
    expect(tracks(frame)).toEqual([0, 0, 0])
    expect(frame.hasAttribute('data-sidebar-drawer')).toBe(false)

    act(() => { instance.actions.toggleSidebar() })

    // The grid track stays at zero — the center column keeps its geometry
    // while the drawer covers it.
    expect(tracks(frame)).toEqual([0, 0, 0])
    expect(frame.hasAttribute('data-sidebar-drawer')).toBe(true)
    expect(frame.style.getPropertyValue('--dsh-frame-sidebar-drawer-width')).toBe(`${String(390 - SIDEBAR_COLLAPSED)}px`)
    // The occupant is told the width it actually renders at.
    expect(slotCalls.filter(c => c.key === 'sidebar').at(-1)!.props)
      .toEqual({ collapsed: false, width: 390 - SIDEBAR_COLLAPSED })
    // No resize handle for an overlay, and the covered center is inert.
    expect(frame.querySelectorAll('[class*="handle"]')).toHaveLength(0)
    expect(frame.querySelector('[class*="centerCol"]')?.hasAttribute('inert')).toBe(true)
  })

  it('hides the collapsed sidebar entirely behind the floating entry', () => {
    frameWidth = 390
    const { frame, getByTestId, getByRole, slotCalls } = mountFrame()
    // Zero track, and the mounted sidebar subtree leaves the a11y tree while
    // invisible: its rail controls must not linger in the tab order.
    expect(tracks(frame)).toEqual([0, 0, 0])
    const sidebarRegion = getByTestId('sidebar-content').parentElement!
    expect(sidebarRegion.hasAttribute('inert')).toBe(true)
    expect(sidebarRegion.getAttribute('aria-hidden')).toBe('true')
    expect(slotCalls.filter(c => c.key === 'sidebar').at(-1)!.props).toEqual({ collapsed: true, width: 0 })

    // The entry is the frame's own control: opens the drawer, reflects it.
    const entry = getByRole('button', { name: '打开侧边栏' })
    expect(entry.getAttribute('aria-expanded')).toBe('false')
    act(() => { entry.click() })
    expect(frame.hasAttribute('data-sidebar-drawer')).toBe(true)
    expect(entry.getAttribute('aria-expanded')).toBe('true')
    expect(getByTestId('sidebar-content').parentElement?.hasAttribute('inert')).toBe(false)
  })

  it('closes the phone drawer with Escape', () => {
    frameWidth = 390
    const { frame, getByRole } = mountFrame()
    act(() => { getByRole('button', { name: '打开侧边栏' }).click() })
    expect(frame.hasAttribute('data-sidebar-drawer')).toBe(true)

    act(() => { fireEvent.keyDown(document, { key: 'Escape' }) })

    expect(frame.hasAttribute('data-sidebar-drawer')).toBe(false)
    expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(true)
  })

  it('leaves the drawer open when the workbench create input owns Escape', () => {
    frameWidth = 390
    const { frame, instance, getByTestId } = mountFrame()
    act(() => { instance.actions.toggleSidebar() })
    expect(frame.hasAttribute('data-sidebar-drawer')).toBe(true)
    const createInput = getByTestId('sidebar-content')
    createInput.setAttribute('data-workbench-create', 'true')

    act(() => { fireEvent.keyDown(createInput, { key: 'Escape' }) })

    expect(frame.hasAttribute('data-sidebar-drawer')).toBe(true)
  })

  it('opening a center view exits the phone sidebar drawer', () => {
    frameWidth = 390
    const { frame, instance, getByTestId } = mountFrame()
    act(() => { instance.actions.toggleSidebar() })
    expect(frame.hasAttribute('data-sidebar-drawer')).toBe(true)

    act(() => { instance.actions.setCenterView('schedules') })

    // The drawer cannot keep floating over the view that replaced the column.
    expect(frame.hasAttribute('data-sidebar-drawer')).toBe(false)
    expect(getByTestId('center-view-content')).toBeTruthy()
  })

  it('dismisses the phone drawer through the scrim', () => {
    frameWidth = 390
    const { frame, instance, getByRole } = mountFrame()
    act(() => { instance.actions.toggleSidebar() })

    act(() => { getByRole('button', { name: '关闭侧栏遮罩' }).click() })

    expect(frame.hasAttribute('data-sidebar-drawer')).toBe(false)
    expect(frame.hasAttribute('data-sidebar-collapsed')).toBe(true)
    expect(frame.querySelector('[class*="centerCol"]')?.hasAttribute('inert')).toBe(false)
  })

  it('clamps the overlay width into the sidebar drag range', () => {
    // A wide phone-form frame would otherwise overlay past SIDEBAR_MAX.
    frameWidth = 599
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.toggleSidebar() })
    expect(599 - SIDEBAR_COLLAPSED).toBeGreaterThan(SIDEBAR_MAX)
    expect(frame.style.getPropertyValue('--dsh-frame-sidebar-drawer-width')).toBe(`${String(SIDEBAR_MAX)}px`)
  })

  it('a compact frame still expands the sidebar into its own track', () => {
    frameWidth = 800
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.toggleSidebar() })
    expect(frame.hasAttribute('data-sidebar-drawer')).toBe(false)
    expect(tracks(frame)).toEqual([280, 0, 0])
  })

  it('the phone drawer outranks an open right drawer', () => {
    frameWidth = 390
    const { frame, instance, getByTestId } = mountFrame()
    act(() => { instance.actions.openDetails() })
    expect(frame.hasAttribute('data-right-drawer')).toBe(true)

    act(() => { instance.actions.toggleSidebar() })

    expect(getByTestId('sidebar-content').parentElement?.hasAttribute('inert')).toBe(false)
    expect(getByTestId('details-content').parentElement?.hasAttribute('inert')).toBe(true)
  })
})

describe('AppFrame — guard branches', () => {
  it('pointer moves without capture are ignored (no width write)', () => {
    const { frame, instance } = mountFrame()
    const handle = frame.querySelectorAll('[class*="handle"]')[0]!
    const before = instance.getSnapshot().sidebar
    // Move + up without a preceding pointerdown: hasPointerCapture is false.
    act(() => {
      handle.dispatchEvent(new PointerEvent('pointermove', { pointerId: 9, clientX: 500, bubbles: true }))
      vi.advanceTimersByTime(20)
      handle.dispatchEvent(new PointerEvent('pointerup', { pointerId: 9, clientX: 500, bubbles: true }))
    })
    expect(instance.getSnapshot().sidebar).toBe(before)
  })

  it('two moves inside one frame coalesce through the pending rAF', () => {
    const { frame, instance } = mountFrame()
    const handle = frame.querySelectorAll('[class*="handle"]')[0]!
    act(() => { handle.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: 280, bubbles: true })) })
    act(() => {
      // Two moves before the frame flushes: the second must ride the pending
      // rAF (frame.current ??= guard), and the flush sees the latest x.
      handle.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 320, bubbles: true }))
      handle.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 340, bubbles: true }))
      vi.advanceTimersByTime(20)
    })
    act(() => { handle.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: 340, bubbles: true })) })
    expect(instance.getSnapshot().sidebar).toBe(340)
  })

  it('pointerup with a pending rAF cancels it and commits the final position', () => {
    const { frame, instance } = mountFrame()
    const handle = frame.querySelectorAll('[class*="handle"]')[0]!
    act(() => { handle.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: 280, bubbles: true })) })
    act(() => {
      handle.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 360, bubbles: true }))
      // No timer advance: the rAF is still pending when pointerup arrives.
      handle.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: 360, bubbles: true }))
    })
    expect(instance.getSnapshot().sidebar).toBe(360)
  })

  it('zero-width resize reports are ignored (display:none window)', () => {
    const { frame } = mountFrame()
    frameWidth = 0
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    // Track template still reflects the last non-zero viewport.
    expect(tracks(frame)).toEqual([280, 0, 0])
  })
})

describe('AppFrame — shell.backdrop layer', () => {
  it('leaves the frame DOM untouched while no contributor occupies the slot', () => {
    const { frame, slotCalls } = mountFrame()
    // The sidebar column is still the first child: no wrapper, no frame flag.
    expect(frame.firstElementChild?.getAttribute('class')).toContain('sidebarCol')
    expect(frame.hasAttribute('data-backdrop')).toBe(false)
    expect(slotCalls.map(call => call.key)).not.toContain('shell.backdrop')
  })

  it('renders an aria-hidden wrapper as the first child once a contributor occupies the slot', () => {
    backdropOccupied.current = true
    const { frame, slotCalls, getByTestId } = mountFrame()
    const wrapper = frame.firstElementChild as HTMLElement
    expect(wrapper.getAttribute('aria-hidden')).toBe('true')
    expect(wrapper.contains(getByTestId('backdrop-content'))).toBe(true)
    expect(wrapper.nextElementSibling?.getAttribute('class')).toContain('sidebarCol')
    expect(frame.hasAttribute('data-backdrop')).toBe(true)
    expect(slotCalls.find(call => call.key === 'shell.backdrop')?.props).toEqual({})
  })

  it('withdraws the wrapper and the frame flag when the last contributor leaves', () => {
    backdropOccupied.current = true
    const { frame, rerenderFrame, queryByTestId } = mountFrame()
    expect(queryByTestId('backdrop-content')).not.toBeNull()
    backdropOccupied.current = false
    act(() => { rerenderFrame() })
    expect(queryByTestId('backdrop-content')).toBeNull()
    expect(frame.hasAttribute('data-backdrop')).toBe(false)
    expect(frame.firstElementChild?.getAttribute('class')).toContain('sidebarCol')
  })
})

describe('AppFrame — unmount with an in-flight resize frame', () => {
  it('cancels the pending rAF on unmount (no post-unmount setState)', () => {
    const { unmount } = mountFrame()
    frameWidth = 800
    act(() => { fireResize?.() }) // rAF scheduled, NOT flushed
    unmount()
    // Flushing after unmount must be a no-op (the frame was cancelled).
    expect(() => { vi.advanceTimersByTime(20) }).not.toThrow()
  })

  it('double resize inside one frame rides the pending rAF (??= guard)', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openDetails() })
    frameWidth = 1250
    act(() => { fireResize?.(); fireResize?.(); vi.advanceTimersByTime(20) })
    expect(tracks(frame)).toEqual([280, 0, 330])
  })
})

describe('AppFrame — pinned background-jobs column', () => {
  it('mounts the jobs slot closed while unpinned, so the occupant can publish its pinned fact', () => {
    const { frame, slotCalls, getByTestId } = mountFrame()
    expect(frame.getAttribute('data-jobs-mode')).toBe('closed')
    expect(slotCalls.filter(c => c.key === 'jobs').at(-1)?.props).toEqual({ mode: 'closed', width: 0 })
    // The closed column keeps the occupant mounted, out of interaction.
    const column = getByTestId('jobs-content').parentElement as HTMLElement
    expect(column.hasAttribute('inert')).toBe(true)
    expect(column.getAttribute('aria-hidden')).toBe('true')
    expect(frame.querySelectorAll('[data-side="jobs"]')).toHaveLength(0)
  })

  it('docks between the conversation and the right region once pinned', () => {
    const { frame, instance, slotCalls, getByTestId } = mountFrame()
    act(() => { instance.actions.toggleJobsPinned() })
    // 280 + 360 + 640 <= 1920: the column holds its preferred track.
    expect(tracks(frame)).toEqual([280, 360, 0])
    expect(frame.getAttribute('data-jobs-mode')).toBe('column')
    expect(frame.style.getPropertyValue('--dsh-frame-jobs-width')).toBe('360px')
    expect(slotCalls.filter(c => c.key === 'jobs').at(-1)?.props).toEqual({ mode: 'column', width: 360 })
    const column = getByTestId('jobs-content').parentElement as HTMLElement
    expect(column.hasAttribute('inert')).toBe(false)
    expect(column.hasAttribute('aria-hidden')).toBe(false)
    // DOM order follows the geometry: conversation, jobs, details.
    const center = getByTestId('center-content').closest('[class*="centerCol"]') as HTMLElement
    expect(center.nextElementSibling).toBe(column)
    expect(column.nextElementSibling?.getAttribute('class')).toContain('detailsCol')
  })

  it.each([
    // Everything at its preference: conversation 1920-280-360-760 = 520.
    [1920, 360, 760, false],
    // The workbench shrinks to 1440-280-360-480 = 320.
    [1440, 360, 320, false],
    // 280 + 360 + 280 + 480 = 1400 > 1280: the workbench loses its track and
    // hides (pinning a column never pops the modal drawer over the frame).
    [1280, 360, 0, false],
  ] as const)('keeps the jobs column beside an open workbench at %ipx', (viewport, jobs, workbench, drawer) => {
    frameWidth = viewport
    const { frame, instance, slotCalls, getByTestId } = mountFrame()
    act(() => { instance.actions.toggleJobsPinned(); instance.actions.openWorkbench() })
    expect(tracks(frame)).toEqual([280, jobs, workbench])
    expect(frame.getAttribute('data-jobs-mode')).toBe('column')
    expect(frame.hasAttribute('data-right-drawer')).toBe(drawer)
    // A covering right drawer leaves the jobs column mounted but inert.
    expect(getByTestId('jobs-content').parentElement?.hasAttribute('inert')).toBe(drawer)
    // The workbench's open fact follows what shows: a docked column or a
    // drawer shows, a region the jobs column squeezed out does not.
    const shown = workbench > 0 || drawer
    const workbenchProps = slotCalls.filter(c => c.key === 'workbench').at(-1)?.props as { open: boolean } | undefined
    const overlayProps = slotCalls.filter(c => c.key === 'shell.overlay').at(-1)?.props as { rightOpen: boolean } | undefined
    expect(workbenchProps?.open).toBe(shown)
    expect(getByTestId('workbench-content').parentElement?.hasAttribute('inert')).toBe(!shown)
    expect(overlayProps?.rightOpen).toBe(shown)
    // Widening the window brings the hidden region back on its own.
    frameWidth = 1920
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(tracks(frame)).toEqual([280, 360, 760])
    expect((slotCalls.filter(c => c.key === 'workbench').at(-1)?.props as { open: boolean } | undefined)?.open).toBe(true)
  })

  it('overlays the right part of the conversation column when the column has no track, blocking nothing', () => {
    frameWidth = 900 // rail 56 + 360 + 640 > 900 leaves no track; 900 >= 760 keeps it an overlay
    const { frame, instance, slotCalls, getByTestId } = mountFrame()
    act(() => { instance.actions.toggleJobsPinned() })
    expect(tracks(frame)).toEqual([SIDEBAR_COLLAPSED, 0, 0])
    expect(frame.getAttribute('data-jobs-mode')).toBe('overlay')
    expect(frame.style.getPropertyValue('--dsh-frame-jobs-width')).toBe('360px')
    expect(slotCalls.filter(c => c.key === 'jobs').at(-1)?.props).toEqual({ mode: 'overlay', width: 360 })
    // Non-modal: the layer is not a dialog and nothing around it goes inert.
    const column = getByTestId('jobs-content').parentElement as HTMLElement
    expect(column.hasAttribute('inert')).toBe(false)
    expect(column.getAttribute('role')).toBeNull()
    const covered = [
      frame.querySelector('[class*="sidebarCol"]'),
      frame.querySelector('[class*="centerCol"]'),
      getByTestId('center-content').parentElement,
      frame.querySelector('[class*="overlayLayer"]'),
    ]
    for (const region of covered) expect(region?.hasAttribute('inert')).toBe(false)
    expect(frame.querySelectorAll('[role="dialog"]')).toHaveLength(0)
    // A center view under the overlay stays interactive too, and the shell
    // overlay entries keep their owner props.
    act(() => { instance.actions.setCenterView('schedules') })
    expect(getByTestId('center-view-content').parentElement?.hasAttribute('inert')).toBe(false)
    expect(slotCalls.filter(c => c.key === 'shell.overlay').at(-1)?.props)
      .toEqual({ rightMode: 'details', rightOpen: false, rightDrawer: false })
    expect(frame.querySelectorAll('[data-side="jobs"]')).toHaveLength(0)
  })

  it('clamps the overlay width to the conversation column minus a 48px reveal', () => {
    frameWidth = 760
    const { frame, instance, slotCalls } = mountFrame()
    act(() => { instance.actions.setJobsWidth(9999) }) // the JOBS_MAX preference
    act(() => { instance.actions.toggleJobsPinned() })
    // Re-expand the auto-collapsed sidebar into its 280px track: the
    // conversation keeps 480px, so the overlay stops 48px short of its edge.
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)).toEqual([280, 0, 0])
    expect(frame.getAttribute('data-jobs-mode')).toBe('overlay')
    expect(slotCalls.filter(c => c.key === 'jobs').at(-1)?.props).toEqual({ mode: 'overlay', width: 760 - 280 - 48 })
    expect(frame.style.getPropertyValue('--dsh-frame-jobs-width')).toBe('432px')
  })

  it('covers the frame as a modal page below the overlay breakpoint; Escape unpins', () => {
    frameWidth = 700 // rail 56 + 280 + 640 > 700 leaves no track; 700 < 760 makes it a page
    const { frame, instance, slotCalls, getByRole, getByTestId } = mountFrame()
    getByTestId('sidebar-content').focus()
    act(() => { instance.actions.toggleJobsPinned() })
    expect(tracks(frame)).toEqual([SIDEBAR_COLLAPSED, 0, 0])
    expect(frame.getAttribute('data-jobs-mode')).toBe('page')
    expect(frame.style.getPropertyValue('--dsh-frame-jobs-width')).toBe('700px')
    expect(slotCalls.filter(c => c.key === 'jobs').at(-1)?.props).toEqual({ mode: 'page', width: 700 })
    const column = getByTestId('jobs-content').parentElement as HTMLElement
    const dialog = getByRole('dialog', { name: '后台任务' })
    expect(dialog).toBe(column)
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    // Like a right drawer, the page leaves every other region inert and out
    // of the accessibility tree, and withdraws the drag handles.
    const covered = [
      frame.querySelector('[class*="sidebarCol"]'),
      frame.querySelector('[class*="centerCol"]'),
      getByTestId('center-content').parentElement,
      frame.querySelector('[class*="detailsCol"]'),
      frame.querySelector('[class*="overlayLayer"]'),
    ]
    for (const region of covered) {
      expect(region?.hasAttribute('inert')).toBe(true)
      expect(region?.getAttribute('aria-hidden')).toBe('true')
    }
    expect(column.hasAttribute('inert')).toBe(false)
    expect(frame.querySelectorAll('[role="separator"]')).toHaveLength(0)
    // Focus moves in and Tab stays inside.
    const first = getByRole('button', { name: 'Jobs first' })
    const last = getByRole('button', { name: 'Jobs last' })
    expect(getByRole('button', { name: 'Jobs hidden', hidden: true })).toBeTruthy()
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
    // Tab on the container itself, with focus on neither edge control, moves nothing.
    fireEvent.keyDown(dialog, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(frame.getAttribute('data-jobs-mode')).toBe('closed')
    expect(instance.getSnapshot().rightByAccount['']?.jobs.pinned).toBe(false)
    expect(frame.querySelector('[class*="centerCol"]')?.hasAttribute('inert')).toBe(false)
    // Focus returns to the control that had it before the page.
    expect(document.activeElement).toBe(getByTestId('sidebar-content'))
  })

  it('ranks an open right drawer above the page: one Escape peels one layer', () => {
    frameWidth = 700
    const { frame, instance, getByRole, getByTestId, queryByRole } = mountFrame()
    act(() => { instance.actions.toggleJobsPinned(); instance.actions.openDetails() })
    expect(frame.hasAttribute('data-right-drawer')).toBe(true)
    expect(frame.getAttribute('data-jobs-mode')).toBe('page')
    // The page under the drawer is inert and not a second modal.
    expect(getByTestId('jobs-content').parentElement?.hasAttribute('inert')).toBe(true)
    expect(queryByRole('dialog', { name: '后台任务' })).toBeNull()

    fireEvent.keyDown(getByRole('dialog', { name: '会话详情' }), { key: 'Escape' })

    expect(frame.hasAttribute('data-right-drawer')).toBe(false)
    expect(frame.getAttribute('data-jobs-mode')).toBe('page')
    expect(instance.getSnapshot().rightByAccount['']?.jobs.pinned).toBe(true)
    // With the drawer gone the page is the modal, and it takes the focus.
    expect(getByTestId('jobs-content').parentElement?.hasAttribute('inert')).toBe(false)
    expect(document.activeElement).toBe(getByRole('button', { name: 'Jobs first' }))
  })

  it('is a page on a phone, under the phone sidebar drawer', () => {
    frameWidth = 390
    const { frame, instance, getByRole, getByTestId } = mountFrame()
    act(() => { getByRole('button', { name: '打开侧边栏' }).click() })
    expect(frame.hasAttribute('data-sidebar-drawer')).toBe(true)

    act(() => { instance.actions.toggleJobsPinned() })

    expect(tracks(frame)).toEqual([0, 0, 0])
    expect(frame.getAttribute('data-viewport')).toBe('phone')
    expect(frame.getAttribute('data-jobs-mode')).toBe('page')
    expect(frame.style.getPropertyValue('--dsh-frame-jobs-width')).toBe('390px')
    expect(getByTestId('jobs-content').parentElement?.hasAttribute('inert')).toBe(true)
    expect(getByTestId('sidebar-content').parentElement?.hasAttribute('inert')).toBe(false)

    // One Escape peels the top layer only: the sidebar drawer, not the pin.
    act(() => { fireEvent.keyDown(document, { key: 'Escape' }) })

    expect(frame.hasAttribute('data-sidebar-drawer')).toBe(false)
    expect(frame.getAttribute('data-jobs-mode')).toBe('page')
    expect(instance.getSnapshot().rightByAccount['']?.jobs.pinned).toBe(true)
  })

  it('does not mount the jobs slot without a current Session, and keeps the pin for its return', () => {
    const { frame, instance, rerenderFrame, queryByTestId } = mountFrame()
    act(() => { instance.actions.toggleJobsPinned() })
    expect(tracks(frame)).toEqual([280, 360, 0])

    selectedSession.current = undefined
    act(() => { rerenderFrame() })
    expect(queryByTestId('jobs-content')).toBeNull()
    expect(frame.getAttribute('data-jobs-mode')).toBe('closed')
    expect(tracks(frame)).toEqual([280, 0, 0])
    expect(instance.getSnapshot().rightByAccount['']?.jobs.pinned).toBe(true)

    selectedSession.current = 's-test' as SessionId
    act(() => { rerenderFrame() })
    expect(tracks(frame)).toEqual([280, 360, 0])
  })

  it('resizes the jobs column from the handle on its left edge', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openDetails() })
    act(() => { instance.actions.toggleJobsPinned() })
    // 1920 = 280 + 920 + 360 + 360.
    expect(tracks(frame)).toEqual([280, 360, 360])
    // Handles follow the geometry: sidebar edge, jobs edge, details edge.
    expect([...frame.querySelectorAll('[role="separator"]')].map(handle => handle.getAttribute('data-side')))
      .toEqual(['sidebar', 'jobs', 'details'])
    const handle = frame.querySelector('[data-side="jobs"]') as HTMLElement
    expect(handle.getAttribute('aria-label')).toBe('调整后台任务栏宽度')
    expect(handle.getAttribute('aria-orientation')).toBe('vertical')
    expect(handle.getAttribute('aria-valuemin')).toBe('280')
    expect(handle.getAttribute('aria-valuemax')).toBe('480')
    expect(handle.getAttribute('aria-valuenow')).toBe('360')
    expect(handle.style.left).toBe(`${1920 - 360 - 360}px`)
    // Right-handle orientation: ArrowLeft drags the left edge outward.
    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(tracks(frame)[1]).toBe(370)
    expect(handle.getAttribute('aria-valuenow')).toBe('370')
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    expect(tracks(frame)[1]).toBe(360)
    fireEvent.keyDown(handle, { key: 'Home' })
    expect(tracks(frame)[1]).toBe(280)
    fireEvent.keyDown(handle, { key: 'End' })
    expect(tracks(frame)[1]).toBe(480)
    // Pointer drags report against the rendered width and stop at the ceiling.
    drag(handle, 1920 - 360 - 480, 1920 - 360 - 480 - 500)
    expect(tracks(frame)[1]).toBe(480)
    drag(handle, 1920 - 360 - 480, 1920 - 360 - 480 + 60)
    expect(tracks(frame)[1]).toBe(420)
    expect(instance.getSnapshot().rightByAccount['']?.jobs.width).toBe(420)
    fireEvent.doubleClick(handle)
    expect(tracks(frame)[1]).toBe(360)
    expect(instance.getSnapshot().rightByAccount['']?.jobs.width).toBe(360)
  })

  it('drags from the rendered (concession-clamped) jobs width, not the preference', () => {
    frameWidth = 1270 // 1270 - 280 - 640 = 350 renders while the preference is 480
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.setJobsWidth(480) })
    act(() => { instance.actions.toggleJobsPinned() })
    expect(tracks(frame)).toEqual([280, 350, 0])
    drag(frame.querySelector('[data-side="jobs"]')!, 1270 - 350, 1270 - 350 - 10)
    expect(instance.getSnapshot().rightByAccount['']?.jobs.width).toBe(360)
  })

  it('offers the jobs handle only while the column is docked and no drawer covers it', () => {
    // 1000 auto-collapses the sidebar to its rail and leaves the jobs column
    // 1000 - 56 - 640 = 304 above its minimum; 1000 < 1040 shows the
    // workbench as a drawer.
    frameWidth = 1000
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.toggleJobsPinned() })
    expect(tracks(frame)).toEqual([SIDEBAR_COLLAPSED, 304, 0])
    expect(frame.querySelectorAll('[data-side="jobs"]')).toHaveLength(1)
    act(() => { instance.actions.openWorkbench() })
    expect(frame.hasAttribute('data-right-drawer')).toBe(true)
    expect(frame.getAttribute('data-jobs-mode')).toBe('column')
    expect(frame.querySelectorAll('[data-side="jobs"]')).toHaveLength(0)
    act(() => { instance.actions.closeWorkbench() })
    expect(frame.querySelectorAll('[data-side="jobs"]')).toHaveLength(1)
    // Losing the track removes the handle with the column.
    frameWidth = 900
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(frame.getAttribute('data-jobs-mode')).toBe('overlay')
    expect(frame.querySelectorAll('[data-side="jobs"]')).toHaveLength(0)
  })

  it('leaves the Escape of a modal opened from inside the jobs page to that modal', () => {
    frameWidth = 700
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.toggleJobsPinned() })
    expect(frame.getAttribute('data-jobs-mode')).toBe('page')
    jobsModalOpen.current = true
    act(() => { instance.actions.setJobsWidth(300) })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(jobsModalOpen.current).toBe(false)
    expect(frame.getAttribute('data-jobs-mode')).toBe('page')
    act(() => { instance.actions.setJobsWidth(301) }) // the closed viewer leaves the tree
    // The next Escape belongs to the page again.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(frame.getAttribute('data-jobs-mode')).toBe('closed')
  })

  it('withdraws the sidebar handle under the jobs page', () => {
    frameWidth = 700
    const { frame, instance } = mountFrame()
    // A narrow re-expand gives the sidebar its track back; the page still covers it.
    act(() => { instance.actions.toggleJobsPinned(); instance.actions.toggleSidebar() })
    expect(tracks(frame)).toEqual([280, 0, 0])
    expect(frame.getAttribute('data-jobs-mode')).toBe('page')
    expect(frame.querySelectorAll('[role="separator"]')).toHaveLength(0)
    act(() => { instance.actions.toggleJobsPinned() })
    expect(frame.querySelectorAll('[role="separator"]')).toHaveLength(1)
  })

  it('caps the sidebar drag at the widest width that still leaves the jobs track and the center floor', () => {
    // 1300 - 640 (center floor) - 360 (jobs track) = 300.
    frameWidth = 1300
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.toggleJobsPinned() })
    const sidebar = frame.querySelectorAll('[role="separator"]')[0]!
    expect(sidebar.getAttribute('aria-valuemax')).toBe('300')
    drag(frame.querySelectorAll('[class*="handle"]')[0]!, 280, 450)
    expect(tracks(frame)).toEqual([300, 360, 0])
    fireEvent.keyDown(sidebar, { key: 'End' })
    expect(tracks(frame)[0]).toBe(300)
  })

  it('keeps the right minimum in the sidebar cap beside the jobs track', () => {
    // 1600 - 640 - 300 (details minimum) - 360 (jobs track) = 300.
    frameWidth = 1600
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.toggleJobsPinned(); instance.actions.openDetails() })
    // 280 + 360 + 320 + 640 = 1600: details concedes from 360 to 320.
    expect(tracks(frame)).toEqual([280, 360, 320])
    const sidebar = frame.querySelectorAll('[role="separator"]')[0]!
    expect(sidebar.getAttribute('aria-valuemax')).toBe('300')
    fireEvent.keyDown(sidebar, { key: 'End' })
    expect(tracks(frame)).toEqual([300, 360, 300])
  })

  it('keeps --dsh-frame-jobs-width on the rendered jobs width through the resize observer', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.toggleJobsPinned() })
    expect(frame.style.getPropertyValue('--dsh-frame-jobs-width')).toBe('360px')
    // The rendered track lags its 360px target (an animated grid track).
    Element.prototype.getBoundingClientRect = function (this: Element) {
      return typeof this.className === 'string' && this.className.includes('jobsCol') ? box(352) : rectOf(this)
    }
    frameWidth = 1500
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(frame.style.getPropertyValue('--dsh-frame-jobs-width')).toBe('352px')
    // The right region keeps its own variable.
    expect(frame.style.getPropertyValue('--dsh-frame-right-width')).toBe('0px')
  })
})

describe('AppFrame — drawer focus restoration', () => {
  it('skips a restore target that a covering layer made inert, and focuses the next control outside', () => {
    frameWidth = 390
    const { frame, instance, getByRole, getByTestId } = mountFrame()
    const entry = getByRole('button', { name: '打开侧边栏' })
    act(() => { entry.click() })
    const sidebarControl = getByTestId('sidebar-content')
    sidebarControl.focus()
    // The right drawer opens over the phone sidebar drawer and takes the focus
    // (it is aria-hidden under that drawer, so the role query cannot see it).
    act(() => { instance.actions.openDetails() })
    const rightDrawer = getByTestId('details-content').parentElement as HTMLElement
    expect(rightDrawer.getAttribute('role')).toBe('dialog')
    expect(document.activeElement).toBe(rightDrawer)
    // One Escape peels the sidebar drawer: its whole column goes inert under
    // the right drawer, the control included.
    act(() => { fireEvent.keyDown(document, { key: 'Escape' }) })
    expect(frame.hasAttribute('data-sidebar-drawer')).toBe(false)
    expect(sidebarControl.closest('[inert]')).not.toBeNull()

    act(() => { fireEvent.keyDown(document, { key: 'Escape' }) })

    expect(frame.hasAttribute('data-right-drawer')).toBe(false)
    // An inert control cannot take the focus back; the first control outside the drawer does.
    expect(document.activeElement).toBe(entry)
  })

  it('skips a restore target that is no longer rendered', () => {
    frameWidth = 1030
    const { frame, instance, getByRole, getByTestId } = mountFrame()
    const sidebarControl = getByTestId('sidebar-content')
    sidebarControl.focus()
    act(() => { instance.actions.openWorkbench() })
    expect(document.activeElement).toBe(getByRole('button', { name: 'Workbench first' }))
    sidebarControl.style.display = 'none'

    fireEvent.keyDown(getByRole('dialog', { name: '工作区工作台' }), { key: 'Escape' })

    expect(frame.hasAttribute('data-right-drawer')).toBe(false)
    expect(document.activeElement).not.toBe(sidebarControl)
  })

  it('focuses the next control outside when the prior focus is not an HTML element', () => {
    frameWidth = 1030
    const { frame, instance, getByRole, getByTestId } = mountFrame()
    // An SVG glyph with a tab stop is focusable without being an HTMLElement.
    const glyph = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    glyph.setAttribute('tabindex', '0')
    getByTestId('sidebar-content').parentElement!.append(glyph)
    glyph.focus()
    expect(document.activeElement).toBe(glyph)

    act(() => { instance.actions.openWorkbench() })
    expect(document.activeElement).toBe(getByRole('button', { name: 'Workbench first' }))

    fireEvent.keyDown(getByRole('dialog', { name: '工作区工作台' }), { key: 'Escape' })

    expect(frame.hasAttribute('data-right-drawer')).toBe(false)
    expect(document.activeElement).toBe(getByTestId('sidebar-content'))
  })

  it('leaves Tab alone on a docked column: only a drawer traps focus', () => {
    const { instance, getByTestId } = mountFrame()
    act(() => { instance.actions.openDetails() })
    // dispatchEvent reports false once a handler cancels the event.
    expect(fireEvent.keyDown(getByTestId('details-content'), { key: 'Tab' })).toBe(true)
  })
})

describe('AppFrame — frame wiring tails', () => {
  it('publishes a zero right width through the observer while the right drawer covers the frame', () => {
    frameWidth = 1030
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openWorkbench() })
    frame.style.setProperty('--dsh-frame-right-width', '99px')
    act(() => { fireResize?.(); vi.advanceTimersByTime(20) })
    expect(frame.style.getPropertyValue('--dsh-frame-right-width')).toBe('0px')
  })

  it('leaves the phone drawer open for keys other than Escape', () => {
    frameWidth = 390
    const { frame, getByRole } = mountFrame()
    act(() => { getByRole('button', { name: '打开侧边栏' }).click() })
    act(() => { fireEvent.keyDown(document, { key: 'Enter' }) })
    expect(frame.hasAttribute('data-sidebar-drawer')).toBe(true)
  })

  it('hands the workbench a section switch that selects and carries the request in one write', () => {
    const { frame, instance, slotCalls } = mountFrame()
    act(() => { instance.actions.openWorkbench() })
    const workbench = slotCalls.filter(c => c.key === 'workbench').at(-1)!.props as {
      select: (section: string, request?: string) => void
    }
    act(() => { workbench.select('browser', 'https://example.test/') })
    expect(frame.hasAttribute('data-right-drawer')).toBe(false)
    expect(instance.getSnapshot()).toMatchObject({ workbenchSection: 'browser', workbenchSectionRequest: 'https://example.test/' })
    expect(slotCalls.filter(c => c.key === 'workbench').at(-1)?.props)
      .toMatchObject({ section: 'browser', request: 'https://example.test/' })
  })
})
