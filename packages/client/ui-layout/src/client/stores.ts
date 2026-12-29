/**
 * The root entry's layout store: transient sidebar geometry plus persisted
 * per-Workspace right-region preferences. Module level exports the factory only — a module-level
 * handle would pin the store's identity in the module
 * cache (a de-facto singleton surviving plugin reloads). register() receives
 * the factory (exclusive use: the framework instantiates per entry), AppFrame
 * derives its PropsStore share from the return type, and the service face
 * receives the bound actions through the registration's inject hook.
 */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-runtime/client'
import {
  clampWidth, DETAILS_DEFAULT, DETAILS_MAX, DETAILS_MIN,
  JOBS_DEFAULT, JOBS_MAX, JOBS_MIN,
  SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN,
  WORKBENCH_DEFAULT, WORKBENCH_MAX, WORKBENCH_MIN, WORKBENCH_UNTOUCHED_WIDTHS,
} from './columns.ts'

/**
 * Whether a stored workbench width was never dragged (it still equals a default).
 * @param px - the stored width.
 * @returns true for an untouched width.
 */
export function isUntouchedWorkbenchWidth(px: number): boolean {
  return WORKBENCH_UNTOUCHED_WIDTHS.includes(px)
}

/** The two plugin-owned surfaces sharing the shell's physical right region. */
export type RightPanelMode = 'details' | 'workbench'

/** The background-jobs panel preference of one Workspace account: whether it is pinned, and its docked width. */
export interface JobsPanelPreference {
  pinned: boolean
  width: number
}

/** Persisted right-region preferences for one Workspace account. */
export interface RightPanelPreference {
  mode: RightPanelMode
  open: boolean
  widths: { details: number; workbench: number }
  /** The account's jobs panel; absent only in documents stored before the panel existed. */
  jobs: JobsPanelPreference
}

/** Empty string is the browser-local account for Sessions outside a Workspace. */
export const UNGROUPED_RIGHT_ACCOUNT = ''
/** Non-persisted account prefix used while Workspace baselines are unresolved. */
export const PROVISIONAL_RIGHT_ACCOUNT_PREFIX = '\0provisional:'

const RIGHT_PERSIST_KEY = 'dsh.layout.right.v1'

function defaultRightPreference(): RightPanelPreference {
  return {
    mode: 'details',
    open: false,
    widths: { details: DETAILS_DEFAULT, workbench: WORKBENCH_DEFAULT },
    jobs: { pinned: false, width: JOBS_DEFAULT },
  }
}

function jobsPreference(value: unknown): JobsPanelPreference {
  const defaults = defaultRightPreference().jobs
  if (typeof value !== 'object' || value === null) return defaults
  const candidate = value as { pinned?: unknown; width?: unknown }
  if (typeof candidate.pinned !== 'boolean' || typeof candidate.width !== 'number' || !Number.isFinite(candidate.width)) return defaults
  return { pinned: candidate.pinned, width: clampWidth(candidate.width, JOBS_MIN, JOBS_MAX) }
}

function rightPreference(value: unknown): RightPanelPreference | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as { mode?: unknown; open?: unknown; widths?: unknown; jobs?: unknown }
  if (candidate.mode !== 'details' && candidate.mode !== 'workbench') return undefined
  if (typeof candidate.open !== 'boolean' || typeof candidate.widths !== 'object' || candidate.widths === null) return undefined
  const widths = candidate.widths as Partial<RightPanelPreference['widths']>
  if (typeof widths.details !== 'number' || !Number.isFinite(widths.details)
    || typeof widths.workbench !== 'number' || !Number.isFinite(widths.workbench)) return undefined
  return {
    mode: candidate.mode,
    open: candidate.open,
    widths: {
      details: clampWidth(widths.details, DETAILS_MIN, DETAILS_MAX),
      // An untouched width resolves to the default at read time
      // (workbenchWidthFor); a dragged width stays where the operator left it.
      workbench: clampWidth(widths.workbench, WORKBENCH_MIN, WORKBENCH_MAX),
    },
    jobs: jobsPreference(candidate.jobs),
  }
}

function restoreRightPreferences(value: unknown): Record<string, RightPanelPreference> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const restored: Record<string, RightPanelPreference> = {}
  for (const [key, entry] of Object.entries(value)) {
    const preference = rightPreference(entry)
    if (preference !== undefined) restored[key] = preference
  }
  return restored
}

function ensureRight(draft: LayoutState): RightPanelPreference {
  return draft.rightByAccount[draft.activeRightAccount] ??= defaultRightPreference()
}

/**
 * Layout store state: transient sidebar and active-account state, persisted
 * right-region preferences, plus the narrow-viewport pair. `narrow` mirrors AppFrame's breakpoint reading
 * (viewport < SIDEBAR_AUTO_COLLAPSE) so toggleSidebar can pick semantics, and
 * `narrowExpanded` is the manual override that re-expands the auto-collapsed
 * sidebar over the squeezed center without rewriting the width preference.
 */
export type LayoutState = {
  sidebar: number
  activeRightAccount: string
  rightByAccount: Record<string, RightPanelPreference>
  narrow: boolean
  narrowExpanded: boolean
  /** Registered center view occupying the center column; undefined = conversation. */
  centerView: string | undefined
  /** Opening request handed to that view; undefined when it was opened bare. */
  centerViewRequest: string | undefined
  /** Section showing in the workspace workbench: a shipped id or a contributed section's id. */
  workbenchSection: string
  /** Opening request handed to that workbench section (the browser panel's URL). */
  workbenchSectionRequest: string | undefined
}

/**
 * Annotation twin of the actions literal below (the export needs a declared
 * return type); drift fails assignability at the defineStore call.
 */
type LayoutActions = {
  setSidebar: (draft: LayoutState, px: number) => void
  setActiveRightAccount: (draft: LayoutState, account: string) => void
  setRightWidth: (draft: LayoutState, mode: RightPanelMode, px: number) => void
  resetRightWidth: (draft: LayoutState, mode: RightPanelMode) => void
  retainRightAccounts: (draft: LayoutState, accounts: readonly string[]) => void
  toggleSidebar: (draft: LayoutState) => void
  setNarrow: (draft: LayoutState, narrow: boolean) => void
  openDetails: (draft: LayoutState) => void
  closeDetails: (draft: LayoutState) => void
  openWorkbench: (draft: LayoutState) => void
  closeWorkbench: (draft: LayoutState) => void
  toggleWorkbench: (draft: LayoutState) => void
  toggleJobsPinned: (draft: LayoutState) => void
  setJobsWidth: (draft: LayoutState, px: number) => void
  resetJobsWidth: (draft: LayoutState) => void
  setCenterView: (draft: LayoutState, id: string | undefined, request?: string) => void
  setWorkbenchSection: (draft: LayoutState, section: string, request?: string) => void
}

/**
 * Create the layout panel store handle. Closing preserves the independent
 * details and workbench widths; reopening restores the active mode's prior
 * preference, while double-click reset writes that mode's default. Actions
 * are the complete write set and drag writes stay within the mode's range.
 * Below the auto-collapse breakpoint (AppFrame feeds setNarrow), the sidebar
 * toggle flips the narrowExpanded override instead of the preference.
 * @returns the store handle (spec + type + identity + factory in one).
 */
export function createLayoutStore(): EngineStoreHandle<LayoutState, LayoutActions>  {
  const handle = defineStore({
    init: (): LayoutState => ({
      sidebar: SIDEBAR_DEFAULT,
      activeRightAccount: UNGROUPED_RIGHT_ACCOUNT,
      rightByAccount: {},
      narrow: false,
      narrowExpanded: false,
      centerView: undefined,
      centerViewRequest: undefined,
      workbenchSection: 'files',
      workbenchSectionRequest: undefined,
    }),
    persist: {
      name: RIGHT_PERSIST_KEY,
      select: (state: LayoutState): unknown => Object.fromEntries(
        Object.entries(state.rightByAccount).filter(([account]) => !account.startsWith(PROVISIONAL_RIGHT_ACCOUNT_PREFIX)),
      ),
      restore: (stored: unknown, initial: LayoutState): LayoutState => ({
        ...initial,
        rightByAccount: restoreRightPreferences(stored),
      }),
    },
    actions: {
      setSidebar: (d, px: number) => { d.sidebar = clampWidth(px, SIDEBAR_MIN, SIDEBAR_MAX) },
      setActiveRightAccount: (d, account: string) => {
        const previous = d.activeRightAccount
        if (previous.startsWith(PROVISIONAL_RIGHT_ACCOUNT_PREFIX) && !account.startsWith(PROVISIONAL_RIGHT_ACCOUNT_PREFIX)) {
          const provisional = d.rightByAccount[previous]
          if (provisional !== undefined) {
            const existing = d.rightByAccount[account]
            if (existing === undefined) {
              d.rightByAccount[account] = provisional
            } else {
              d.rightByAccount[account] = {
                mode: provisional.mode,
                open: provisional.open,
                widths: {
                  details: provisional.widths.details === defaultRightPreference().widths.details
                    ? existing.widths.details
                    : provisional.widths.details,
                  workbench: isUntouchedWorkbenchWidth(provisional.widths.workbench)
                    ? existing.widths.workbench
                    : provisional.widths.workbench,
                },
                // An untouched provisional jobs preference never displaces
                // the account's own; a pinned or dragged one does.
                jobs: provisional.jobs.pinned || provisional.jobs.width !== JOBS_DEFAULT
                  ? provisional.jobs
                  : existing.jobs,
              }
            }
            d.rightByAccount = Object.fromEntries(
              Object.entries(d.rightByAccount).filter(([key]) => key !== previous),
            )
          }
        }
        d.activeRightAccount = account
      },
      setRightWidth: (d, mode: RightPanelMode, px: number) => {
        ensureRight(d).widths[mode] = mode === 'details'
          ? clampWidth(px, DETAILS_MIN, DETAILS_MAX)
          : clampWidth(px, WORKBENCH_MIN, WORKBENCH_MAX)
      },
      resetRightWidth: (d, mode: RightPanelMode) => {
        ensureRight(d).widths[mode] = mode === 'details' ? DETAILS_DEFAULT : WORKBENCH_DEFAULT
      },
      retainRightAccounts: (d, accounts: readonly string[]) => {
        const retained = new Set(accounts)
        if (Object.keys(d.rightByAccount).every(key => retained.has(key))) return
        d.rightByAccount = Object.fromEntries(
          Object.entries(d.rightByAccount).filter(([key]) => retained.has(key)),
        )
      },
      // Narrow toggles flip only the override: the width preference survives
      // untouched, so re-widening restores the pre-squeeze layout.
      toggleSidebar: (d) => {
        if (d.narrow) d.narrowExpanded = !d.narrowExpanded
        else d.sidebar = d.sidebar === 0 ? SIDEBAR_DEFAULT : 0
      },
      // Crossing the breakpoint in either direction drops the override: the
      // narrow default is auto-collapsed, the wide state is the preference.
      setNarrow: (d, narrow: boolean) => {
        if (d.narrow === narrow) return
        d.narrow = narrow
        d.narrowExpanded = false
      },
      openDetails: (d) => { const right = ensureRight(d); right.mode = 'details'; right.open = true },
      closeDetails: (d) => { ensureRight(d).open = false },
      openWorkbench: (d) => { const right = ensureRight(d); right.mode = 'workbench'; right.open = true },
      closeWorkbench: (d) => { ensureRight(d).open = false },
      // Toggling from details or a closed region lands on the workbench; only
      // an open workbench closes.
      toggleWorkbench: (d) => {
        const right = ensureRight(d)
        if (right.mode === 'workbench' && right.open) { right.open = false; return }
        right.mode = 'workbench'
        right.open = true
      },
      toggleJobsPinned: (d) => {
        const right = ensureRight(d)
        right.jobs.pinned = !right.jobs.pinned
      },
      setJobsWidth: (d, px: number) => { ensureRight(d).jobs.width = clampWidth(px, JOBS_MIN, JOBS_MAX) },
      resetJobsWidth: (d) => { ensureRight(d).jobs.width = JOBS_DEFAULT },
      // Center views are transient viewing state: assigning undefined returns
      // to the conversation. Session selection clears the view in AppFrame.
      setCenterView: (d, id: string | undefined, request?: string) => {
        d.centerView = id
        d.centerViewRequest = request
      },
      // Workbench sections are transient viewing state beside the shipped
      // files/changes/search tabs; an opener may hand the section a request
      // (the browser section's destination URL) it carries verbatim.
      setWorkbenchSection: (d, section: string, request?: string) => {
        d.workbenchSection = section
        d.workbenchSectionRequest = request
      },
    },
  })
  return handle
}

/**
 * Resolve the active account without allocating a persisted default on reads.
 * @param state - current layout state.
 * @returns the active account's preference or a fresh default.
 */
export function activeRightPreference(state: LayoutState): RightPanelPreference {
  return state.rightByAccount[state.activeRightAccount] ?? defaultRightPreference()
}

/**
 * Resolve one Workspace account without mutating the persisted preference map.
 * @param state - current layout state.
 * @param account - Workspace id or the ungrouped browser-local account.
 * @returns the account's preference or a fresh default.
 */
export function rightPreferenceFor(state: LayoutState, account: string): RightPanelPreference {
  return state.rightByAccount[account] ?? defaultRightPreference()
}

/**
 * The width the workbench renders at: an untouched stored width follows the
 * default, a dragged one stands as the operator left it.
 * @param preference - the account's right-region preference.
 * @returns the width in px.
 */
export function workbenchWidthFor(preference: RightPanelPreference): number {
  const stored = preference.widths.workbench
  return isUntouchedWorkbenchWidth(stored) ? WORKBENCH_DEFAULT : stored
}
