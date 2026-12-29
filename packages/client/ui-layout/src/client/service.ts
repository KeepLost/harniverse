/**
 * LayoutController: the cross-plugin panel-action face behind ctx.layout.
 * Panel geometry itself lives in the root entry's layout store (stores.ts);
 * the current-session selection lives with the runtime sessions service, and
 * the per-session active view dissolved into ui-conversation's session store
 * (its only consumer). What remains here is the contract other plugins'
 * apply worlds reach for panel transitions (sidebar toggle from ui-sidebar,
 * details open/close from ui-conversation) — writes stay inside the store's
 * declared action set, delivered as the registration's bound actions.
 */
import type { BoundActions } from '@deepseek-ai/dsh-client-ui-slots'
import type { createLayoutStore } from './stores.ts'

/** The layout store's bound action set (framework-baked, draft params peeled). */
export type PanelActions = BoundActions<ReturnType<typeof createLayoutStore>>

/**
 * The outward layout face (`ctx.layout`): the panel transitions other
 * plugins may trigger — and exactly what a test fake must supply. The
 * attachPanels wiring hook stays on the concrete class (root-entry assembly
 * only).
 */
export interface ILayout {
  /** Toggle the sidebar panel (closed ⟷ contract default width). */
  toggleSidebar(): void
  /** Open the details panel (no-op when already open). */
  openDetails(): void
  /** Close the details panel. */
  closeDetails(): void
  /** Open the workspace workbench in the shared right region. */
  openWorkbench(): void
  /** Close an open workbench; otherwise open it on the workbench mode, leaving details. */
  toggleWorkbench(): void
  /** Close the workspace workbench while retaining its width. */
  closeWorkbench(): void
  /**
   * Open the workspace workbench on one section, handing it an optional
   * request (the browser section's destination URL).
   * @param section - section id: a shipped tab ('files', 'changes', 'search') or a contributed section's id.
   * @param request - what the section should show, when the opener asks for something specific.
   */
  openWorkbenchSection(section: string, request?: string): void
  /**
   * Occupy the center column with one registered center view.
   * @param id - the registered center view's id.
   * @param request - what the view should show, when the opener asks for something specific.
   */
  setCenterView(id: string, request?: string): void
  /** Return to the conversation in the center column. */
  clearCenterView(): void
  /** Pin the background-jobs panel into its column, or unpin it back to the header popover. */
  toggleJobsPinned(): void
  /**
   * Set the pinned jobs column's width.
   * @param px - requested width in px, clamped to the column's range.
   */
  setJobsWidth(px: number): void
  /** Restore the pinned jobs column's default width. */
  resetJobsWidth(): void
}

/** Cross-plugin panel-action face (ctx.layout). */
export class LayoutController implements ILayout {
  #panels: PanelActions | undefined

  /**
   * Adopt the root entry's bound store actions. Called from the root
   * registration's inject hook (a sanctioned assembly side effect), so the
   * face is live from the entry's first render; on entry re-register the
   * fresh actions overwrite the stale set.
   * @param actions - bound actions of the entry's layout store instance.
   */
  attachPanels(actions: PanelActions): void {
    this.#panels = actions
  }

  /** Toggle the sidebar panel (closed ⟷ contract default width). */
  toggleSidebar(): void {
    this.#require().toggleSidebar()
  }

  /** Open the details panel (no-op when already open). */
  openDetails(): void {
    this.#require().openDetails()
  }

  /** Close the details panel. */
  closeDetails(): void {
    this.#require().closeDetails()
  }

  /** Open the workspace workbench in the shared right region. */
  openWorkbench(): void {
    this.#require().openWorkbench()
  }

  /** Close the workspace workbench while retaining its width. */
  closeWorkbench(): void {
    this.#require().closeWorkbench()
  }

  /** Close an open workbench; otherwise open it on the workbench mode, leaving details. */
  toggleWorkbench(): void {
    this.#require().toggleWorkbench()
  }

  /**
   * Open the workspace workbench on one section with an optional request.
   * @param section - section id: a shipped tab or a contributed section's id.
   * @param request - what the section should show, when the opener asks.
   */
  openWorkbenchSection(section: string, request?: string): void {
    const panels = this.#require()
    panels.openWorkbench()
    panels.setWorkbenchSection(section, request)
  }

  /**
   * Occupy the center column with one registered center view; the
   * conversation stays mounted underneath, inert.
   * @param id - registrant id of the center view ('schedules', …).
   * @param request - what the view should show, for an opener that asks for
   * something specific (a URL for the browser panel); omitted opens it bare.
   */
  setCenterView(id: string, request?: string): void {
    this.#require().setCenterView(id, request)
  }

  /** Return to the conversation in the center column. */
  clearCenterView(): void {
    this.#require().setCenterView(undefined)
  }

  /** Pin the background-jobs panel into its column, or unpin it back to the header popover. */
  toggleJobsPinned(): void {
    this.#require().toggleJobsPinned()
  }

  /**
   * Set the pinned jobs column's width.
   * @param px - requested width in px, clamped to the column's range.
   */
  setJobsWidth(px: number): void {
    this.#require().setJobsWidth(px)
  }

  /** Restore the pinned jobs column's default width. */
  resetJobsWidth(): void {
    this.#require().resetJobsWidth()
  }

  #require(): PanelActions {
    // Callers are UI gestures, which cannot fire before the root entry
    // rendered (the inject hook runs in its first render) — reaching this
    // unwired is a boot-order bug, not a race to tolerate.
    if (this.#panels === undefined) throw new Error('layout: panel actions not wired (root entry not mounted)')
    return this.#panels
  }
}
