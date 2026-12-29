/**
 * LayoutController behavior: the cross-plugin panel-action face. Geometry
 * lives in the entry store (layout-store.spec.ts) — here we assert the
 * delegation contract: attachPanels wiring, the three actions forwarding, the
 * unwired fail-loud, and re-attach overwriting a stale action set.
 */
import { describe, expect, it, vi } from 'vitest'
import { LayoutController } from '@deepseek-ai/dsh-client-ui-layout/src/client/service.ts'
import type { PanelActions } from '@deepseek-ai/dsh-client-ui-layout/src/client/service.ts'

function fakePanels(): PanelActions {
  return {
    setSidebar: vi.fn(),
    setActiveRightAccount: vi.fn(),
    setRightWidth: vi.fn(),
    resetRightWidth: vi.fn(),
    retainRightAccounts: vi.fn(),
    toggleSidebar: vi.fn(),
    setNarrow: vi.fn(),
    openDetails: vi.fn(),
    closeDetails: vi.fn(),
    openWorkbench: vi.fn(),
    closeWorkbench: vi.fn(),
    toggleWorkbench: vi.fn(),
    toggleJobsPinned: vi.fn(),
    setJobsWidth: vi.fn(),
    resetJobsWidth: vi.fn(),
    setCenterView: vi.fn(),
    setWorkbenchSection: vi.fn(),
  }
}

describe('LayoutController', () => {
  it('forwards the three panel actions to the attached set', () => {
    const service = new LayoutController()
    const panels = fakePanels()
    service.attachPanels(panels)

    service.toggleSidebar()
    service.openDetails()
    service.closeDetails()
    service.openWorkbench()
    service.closeWorkbench()
    service.toggleWorkbench()

    expect(panels.toggleSidebar).toHaveBeenCalledTimes(1)
    expect(panels.openDetails).toHaveBeenCalledTimes(1)
    expect(panels.closeDetails).toHaveBeenCalledTimes(1)
    expect(panels.openWorkbench).toHaveBeenCalledTimes(1)
    expect(panels.closeWorkbench).toHaveBeenCalledTimes(1)
    expect(panels.toggleWorkbench).toHaveBeenCalledTimes(1)
    expect(panels.setSidebar).not.toHaveBeenCalled()
    expect(panels.setRightWidth).not.toHaveBeenCalled()
  })

  it('forwards center-view occupancy as a named set and an undefined clear', () => {
    const service = new LayoutController()
    const panels = fakePanels()
    service.attachPanels(panels)

    service.setCenterView('schedules')
    service.clearCenterView()

    expect(panels.setCenterView).toHaveBeenNthCalledWith(1, 'schedules', undefined)
    expect(panels.setCenterView).toHaveBeenNthCalledWith(2, undefined)
  })

  it('opens the workbench on one section with an opener request', () => {
    const service = new LayoutController()
    const panels = fakePanels()
    service.attachPanels(panels)

    service.openWorkbenchSection('browser', 'https://example.test/')

    expect(panels.openWorkbench).toHaveBeenCalledExactlyOnceWith()
    expect(panels.setWorkbenchSection).toHaveBeenCalledExactlyOnceWith('browser', 'https://example.test/')
  })

  it('carries an opener request to the view it names', () => {
    const service = new LayoutController()
    const panels = fakePanels()
    service.attachPanels(panels)

    service.setCenterView('browser', 'https://example.test/')

    expect(panels.setCenterView).toHaveBeenNthCalledWith(1, 'browser', 'https://example.test/')
  })

  it('forwards the jobs pin, width, and reset to the attached set', () => {
    const service = new LayoutController()
    const panels = fakePanels()
    service.attachPanels(panels)

    service.toggleJobsPinned()
    service.setJobsWidth(420)
    service.resetJobsWidth()

    expect(panels.toggleJobsPinned).toHaveBeenCalledExactlyOnceWith()
    expect(panels.setJobsWidth).toHaveBeenCalledExactlyOnceWith(420)
    expect(panels.resetJobsWidth).toHaveBeenCalledExactlyOnceWith()
    // The jobs verbs are a class of their own: none of them touches a right-region width.
    expect(panels.setRightWidth).not.toHaveBeenCalled()
    expect(panels.resetRightWidth).not.toHaveBeenCalled()
  })

  it('fails loud before the root entry wired its actions', () => {
    const service = new LayoutController()
    expect(() => { service.toggleSidebar() }).toThrow(/panel actions not wired/)
    expect(() => { service.openDetails() }).toThrow(/panel actions not wired/)
    expect(() => { service.closeDetails() }).toThrow(/panel actions not wired/)
    expect(() => { service.openWorkbench() }).toThrow(/panel actions not wired/)
    expect(() => { service.closeWorkbench() }).toThrow(/panel actions not wired/)
    expect(() => { service.setCenterView('schedules') }).toThrow(/panel actions not wired/)
    expect(() => { service.clearCenterView() }).toThrow(/panel actions not wired/)
    expect(() => { service.toggleJobsPinned() }).toThrow(/panel actions not wired/)
    expect(() => { service.setJobsWidth(360) }).toThrow(/panel actions not wired/)
    expect(() => { service.resetJobsWidth() }).toThrow(/panel actions not wired/)
  })

  it('re-attach overwrites the stale action set (entry re-register)', () => {
    const service = new LayoutController()
    const stale = fakePanels()
    const fresh = fakePanels()
    service.attachPanels(stale)
    service.attachPanels(fresh)

    service.toggleSidebar()

    expect(stale.toggleSidebar).not.toHaveBeenCalled()
    expect(fresh.toggleSidebar).toHaveBeenCalledTimes(1)
  })
})
