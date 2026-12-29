/**
 * Layout plugin, browser half: one register() call contributes AppFrame into
 * the runtime's built-in 'root' slot and, in the same breath, declares the
 * eight child slots (declaration = exclusive render authority), seats the
 * layout store (panel geometry + the center-view switch), and wires the
 * panel-action service face. ctx.layout is the cross-plugin panel-action
 * contract; navigation state lives
 * with the runtime sessions service. A second effect seats the theme
 * presenter, which projects ctx.theme snapshots onto document.body.
 */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import type { PanelActions } from './service.ts'
import { AppFrame } from './AppFrame.tsx'
import { createLayoutStore } from './stores.ts'
import { LayoutController } from './service.ts'
import { ThemePresenter } from './theme-presenter.ts'
import { registerLayoutShortcuts } from './shortcuts.ts'
import { en, zh, type LayoutKey } from './locales.ts'

// Contract exports only (export-convergence rule: cross-package consumers
// keep a symbol exported; test-only/package-internal symbols live off /src).
// ILayout: the ctx.layout face consumers and test fakes type against.
// OwnerShare contracts below are the render-side halves registrants compose
// against; the frame components and the store factory are package-internal.
export { LayoutController } from './service.ts'
export type { ILayout } from './service.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The outward face only; the concrete service stays inside this plugin. */
    layout: import('./service.ts').ILayout
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Shell layout accessibility copy. */
    layout: LayoutKey
  }

  interface SlotMap {
    // The 'root' entry itself is the runtime's built-in slot (declared
    // there); the slots below are the frame's children, declared by the same
    // register() call that contributes AppFrame. Session owners never pass
    // sessionId: the framework injects it as a standard prop.
    /**
     * The whole left column. OCCUPIED by ui-sidebar's SidebarRoot, which
     * declares the workspace and settings seats inside it — registering here
     * replaces the navigation column outright rather than adding to it, and
     * the seats it declares disappear with it. To add something to the
     * sidebar, register into one of those inner seats instead.
     *
     * The occupant receives the frame's live column state (collapsed, width)
     * and is expected to render the compact control rail while collapsed.
     */
    'sidebar': { kind: 'single'; scope: 'root'; owner: SidebarOwnerProps }
    /**
     * The whole center column, across both the no-session hero and a live
     * conversation. OCCUPIED by ui-conversation's ConversationRoot, which
     * declares the session body, composer, and input seats inside it —
     * registering here replaces the entire conversation surface (and removes
     * every seat it declares) rather than adding to it.
     *
     * Current-session-optional: the occupant owns both states without
     * changing its React identity, so it keeps its own state across a session
     * switch. It receives no owner props; session facts arrive through the
     * framework hooks of the `session-maybe` scope.
     */
    'conversation': { kind: 'single'; scope: 'session-maybe'; owner: ConvOwnerProps }
    /**
     * A named full-center view over the conversation. Entries render only
     * while the layout names their id (`ctx.layout.setCenterView`); the
     * conversation stays mounted underneath, inert, and a session switch
     * clears the view. Registering adds a candidate view beside the shipped
     * ones (the dashboard) — it never replaces the conversation seat.
     */
    'center.view': { kind: 'list'; scope: 'root'; owner: CenterViewOwnerProps }
    /**
     * One contributed section tab in the workspace workbench, beside the
     * shipped files/changes/search tabs (rendered by the workbench entry's
     * children). Each registrant renders its own tab button: role="tab",
     * id `workspace-workbench-section-<id>`, aria-controls
     * "workspace-workbench-navigation", roving tabIndex, and `data-active`
     * while showing — the workbench's tablist owns arrow-key navigation over
     * its DOM tabs.
     */
    'workbench.section.tab': { kind: 'list'; scope: 'root'; owner: WorkbenchSectionOwnerProps }
    /**
     * One contributed section body inside the workbench's tabpanel (rendered
     * by the workbench entry's children). Registrants render null while
     * another section shows and their own surface otherwise; `request`
     * carries an opener's ask (the browser section's destination URL)
     * verbatim.
     */
    'workbench.section.panel': { kind: 'list'; scope: 'root'; owner: WorkbenchSectionOwnerProps }
    /**
     * The right details column, shown when the layout opens it. OCCUPIED by
     * ui-conversation's DetailsPanel, which declares the tool-details seat
     * inside it — registering here replaces the column and takes that seat
     * with it. Absent an occupant the column renders nothing.
     *
     * No owner props: the framework injects the session id and hooks for the
     * `session` scope, and `ctx.layout` owns whether the column is open.
     */
    'details': { kind: 'single'; scope: 'session'; owner: DetailsOwnerProps }
    /**
     * Workspace-oriented root surface sharing the physical right region with
     * details: the workbench's right column (files, open documents, search,
     * Git, and the contributed sections). The occupant receives the frame's
     * resolved occupancy facts — open, rendered width, and the drawer form —
     * so it can tell the closed column from the open one and the docked
     * column (the center column still exists) from the modal drawer (the
     * region covers the frame and the overlay layer is inert).
     */
    'workbench': { kind: 'single'; scope: 'root'; owner: WorkbenchOwnerProps }
    /**
     * The pinned background-jobs panel, docked as the column between the
     * conversation and the right region. The frame mounts the slot whenever a
     * Session is current — while unpinned too, so the occupant can publish
     * its pinned fact — and hands it the placement the concession solve gave
     * it (`closed`, its own `column`, an `overlay` over the conversation, or
     * a full-frame `page`) with the width it renders at. Absent a current
     * Session the slot does not mount.
     */
    'jobs': { kind: 'single'; scope: 'session'; owner: JobsOwnerProps }
    /**
     * Frame-wide floating layer, above every column and outside their scroll
     * containers. Deliberately generic and unowned by any feature: a badge, a
     * toast stack or a status pill all belong here, and entries order among
     * themselves. The layer itself is click-through — entries opt back into
     * pointer events — so an occupant never blocks the app underneath.
     *
     * This is the additive seat for a frame-wide surface of your own: a fresh
     * `id` is added beside the shipped entries instead of replacing them.
     *
     * Entries receive the frame's resolved occupancy mode. Pure geometry is
     * published on the frame as CSS so presentation stays out of component data.
     */
    'shell.overlay': { kind: 'list'; scope: 'root'; owner: ShellOverlayOwnerProps }
    /**
     * Frame-wide backdrop layer, painted behind every column: a wallpaper, a
     * wash gradient, or any other decoration that should show through the
     * translucent panes. Additive like `shell.overlay` — a fresh `id` joins
     * the stack and entries order among themselves.
     *
     * The frame mounts the layer only while at least one entry occupies the
     * slot, as its first child inside a wrapper that fills the frame, clips
     * overflow, ignores pointer events, and is hidden from assistive
     * technology. Entries therefore draw their own geometry (fill the
     * wrapper) and carry no interaction or content a user needs; the columns
     * above them show the backdrop through whatever the `--dsw-surface-*`
     * tokens leave translucent.
     */
    'shell.backdrop': { kind: 'list'; scope: 'root'; owner: ShellBackdropOwnerProps }
  }
}

// OwnerShare contracts — the render-side share the slot owner supplies at
// renderSlot. Registrants IMPORT these and compose their full component props
// through the four-share intersection (PropsRuntime & PropsRenderSlots &
// PropsStore & I). Conversation business state and actions arrive through
// framework-standard hooks and each registrant's inject face, not owner props.

/** Sidebar owner share: live column state from the frame's concession solve. */
export interface SidebarOwnerProps {
  /** True when the sidebar is closed (the column renders the compact control rail). */
  collapsed: boolean
  /** Rendered column width in px (SIDEBAR_COLLAPSED when collapsed). */
  width: number
}

/** Conversation owner share: business state and actions belong to the registrant. */
export interface ConvOwnerProps {}

/**
 * Center-view owner share: the occupancy fact the frame alone resolves. The
 * frame renders only the named entry, so `active` is always true at the
 * render site — it exists so an entry can treat its mount as activation.
 */
export interface CenterViewOwnerProps {
  /** True while this view occupies the center column. */
  active: boolean
  /**
   * What the opener asked this view to show, when it asked for something
   * specific (the browser panel's destination URL is the shipped case). The
   * layout carries the string verbatim and never interprets it; a view opened
   * from its own trigger receives undefined and shows its default state.
   */
  request?: string
}

/** Details owner share: empty — sessionId arrives as a framework-standard prop. */
export interface DetailsOwnerProps {}

/**
 * Jobs owner share: the placement the frame's concession solve gave the
 * pinned background-jobs panel, and the width it renders at.
 */
export interface JobsOwnerProps {
  /**
   * `closed` while the panel is unpinned or no Session is current; `column`
   * docked between the conversation and the right region; `overlay` over the
   * right part of the conversation column; `page` covering the whole frame.
   */
  mode: 'closed' | 'column' | 'overlay' | 'page'
  /** Rendered width in px: the docked track, the overlay width, the frame's width as a page, or 0 while closed. */
  width: number
}

/**
 * Overlay-layer owner share: the frame geometry a frame-wide surface needs.
 *
 * Resolved track widths are published as `--dsh-frame-sidebar-width` and
 * `--dsh-frame-right-width` on the frame element for pure-CSS alignment; only
 * occupancy facts are component logic.
 */
export interface ShellOverlayOwnerProps {
  /** Selected right occupant, including while its region is closed. */
  rightMode: 'details' | 'workbench'
  /** True while the selected right occupant is visible. */
  rightOpen: boolean
  /** True while the visible right occupant covers the frame as a drawer. */
  rightDrawer: boolean
}

/** Backdrop-layer owner share: empty — the layer is geometry-free and the frame passes it no facts. */
export interface ShellBackdropOwnerProps {}

/**
 * Owner share both workbench-section holes hand their registrants: which
 * section is showing, how to switch to one's own, and an opener's verbatim
 * request. A registrant self-identifies by its registration id — `current`
 * and `select` are the workbench's, `request` is whatever an opener asked
 * the showing section to display.
 */
export interface WorkbenchSectionOwnerProps {
  /** Section id currently showing ('files' | 'changes' | 'search' | a contributed id). */
  current: string
  /** Switch the workbench to a section (the registrant passes its own id). */
  select: (section: string) => void
  /** What an opener asked the showing section to display; undefined when opened bare. */
  request: string | undefined
}

/** Frame-owned presentation and section selection passed to the workbench. */
export interface WorkbenchOwnerProps {
  /**
   * True while the column shows. The frame keeps the occupant mounted, inert,
   * while the column is closed, so mount alone is not the open fact.
   */
  open: boolean
  /**
   * Rendered column width in px: the docked track, or the frame's width while
   * the drawer covers it. A surface that lays itself out by width reads this
   * instead of measuring the DOM.
   */
  width: number
  /**
   * True when the region covers the frame as a modal drawer (narrow viewport or
   * a fully conceded column). While true the frame's `shell.overlay` layer and
   * the center column are inert, so a companion surface must render inside
   * this column instead.
   */
  drawer: boolean
  /** Section showing in the workbench: a shipped id or a contributed section's id. */
  section: string
  /** Switch the workbench to a section; an opener may hand that section a request. */
  select: (section: string, request?: string) => void
  /**
   * What an opener asked the showing section to display, when it asked for
   * something specific (the browser section's destination URL). Carried
   * verbatim; the layout never interprets it.
   */
  request: string | undefined
}

/** Required services (cordis fiber inject — the loader passes all module exports as an object plugin). */
export const inject = ['slots', 'theme', 'locale']

/**
 * Client plugin body: provide ctx.layout, then one register() call — AppFrame
 * into 'root' with the eight child-slot declarations, the layout store seat,
 * and the inject hook that hands the store's bound actions to the service and
 * the backdrop-occupancy source to the frame.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register('layout', { zh, en }), 'ui-layout: dictionaries')

  const layout = new LayoutController()
  // One source for the plugin's lifetime: the renderer caches hook bindings per
  // source object, and the boolean snapshot is stable until occupancy moves.
  const backdropOccupied: HostObservable<boolean> = {
    getSnapshot: () => ctx.slots.entries('shell.backdrop').length > 0,
    subscribe: listener => ctx.slots.subscribe('shell.backdrop', listener),
  }
  ctx.effect(() => {
    const disposeService = ctx.reflect.provide('layout', layout)
    const disposeRegistration = ctx.slots.register({
      name: 'root',
      locale: 'layout',
      children: {
        'sidebar': { kind: 'single', scope: 'root' },
        'conversation': { kind: 'single', scope: 'session-maybe' },
        'center.view': { kind: 'list', scope: 'root' },
        'details': { kind: 'single', scope: 'session' },
        'workbench': { kind: 'single', scope: 'root' },
        'jobs': { kind: 'single', scope: 'session' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'shell.backdrop': { kind: 'list', scope: 'root' },
      },
      // Exclusive store: the factory itself — the framework instantiates per
      // entry and delivers useStore/actions to AppFrame as standard props.
      store: createLayoutStore,
      // The hook connects the root store to ctx.layout (conversation business
      // actions belong to their registrants) and hands the frame the one
      // reactive fact it owns no channel for: whether `shell.backdrop` has a
      // contributor.
      inject: (actions: PanelActions) => {
        layout.attachPanels(actions)
        return { hooks: { backdropOccupied } }
      },
    }, AppFrame)
    return () => {
      disposeRegistration()
      // provide()'s disposer settles asynchronously; teardown is synchronous fire-and-forget.
      void disposeService()
    }
  }, 'ui-layout: service + root registration')
  registerLayoutShortcuts(ctx, layout)

  // Theme presentation: pure DOM writes from resolved snapshots — initial
  // state through the getter once, then event-driven only; no React path.
  ctx.effect(() => {
    const presenter = new ThemePresenter()
    presenter.apply(ctx.theme.getTheme())
    const off = ctx.on('theme/change', (snapshot) => { presenter.apply(snapshot) })
    return () => {
      off()
      presenter.dispose()
    }
  }, 'ui-layout: theme presenter')
}
