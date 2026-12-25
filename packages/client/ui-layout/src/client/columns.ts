/**
 * Pure concession-chain column solver for the three-column AppFrame.
 * Chain order is fixed by contract: keep center >= CENTER_MIN by shrinking
 * details, then auto-closing it (derived zero width — preferred width
 * preferences are never rewritten, so widening the window restores them).
 * The sidebar never concedes: its rendered width is always the drag
 * preference (or the collapsed rail), and center absorbs any remaining
 * deficit as the last resort. Inputs are the layout store's plain width
 * preferences (0 = closed); a closed sidebar resolves to the fixed
 * SIDEBAR_COLLAPSED control rail while closed details resolve to zero width.
 * The SIDEBAR_AUTO_COLLAPSE breakpoint is consumed by AppFrame, which decides
 * the effective sidebar preference before solving; the solver itself stays
 * breakpoint-free.
 */

/** Resolved widths for one frame; center may drop below CENTER_MIN only at the final fallback. */
export interface Columns { sidebar: number; center: number; details: number }

/**
 * Where a pinned background-jobs panel renders: not pinned, its own docked
 * column between the conversation and the right region, an overlay over the
 * conversation column, or a full-frame page.
 */
export type JobsPlacement = 'none' | 'column' | 'overlay' | 'page'

/** Resolved widths of the four-column frame, with the jobs panel's placement. */
export interface FrameColumns extends Columns {
  /** Docked jobs track width; 0 unless `jobsPlacement` is `column`. */
  jobs: number
  jobsPlacement: JobsPlacement
}

/**
 * The frame's coarse form factor, published as `data-viewport` on the frame
 * element. It is the ONE breakpoint scale for the whole client: feature CSS
 * selects on the frame attribute instead of declaring its own media query, so
 * a component cannot invent a fourth width class.
 *
 * - `phone`: single-column device. The sidebar cannot hold a track beside the
 *   center column, so an expanded sidebar overlays it (AppFrame).
 * - `compact`: the sidebar auto-collapses to its rail but still holds a track.
 * - `regular`: the full three-column desktop frame.
 */
export type ViewportForm = 'phone' | 'compact' | 'regular'

/** Frame width below which the frame is a single-column phone surface. */
export const VIEWPORT_PHONE_MAX = 600

// Contract-frozen geometry: the three-column concession chain's fixed points.
/** Center column floor; only the final fallback may go below it. */
export const CENTER_MIN = 640
/** Sidebar drag clamp floor. */
export const SIDEBAR_MIN = 264
/** Sidebar drag clamp ceiling. */
export const SIDEBAR_MAX = 420
/** Sidebar width before any user drag. */
export const SIDEBAR_DEFAULT = 280
/** Closed-sidebar rail: a 24px icon column between 16px horizontal paddings. */
export const SIDEBAR_COLLAPSED = 56
/** Viewport width below which the sidebar auto-collapses to the rail (deepsuite
 * LG breakpoint); a manual toggle below it re-expands over the squeezed center
 * (stores.ts narrowExpanded). */
export const SIDEBAR_AUTO_COLLAPSE = 1024
/** Details drag clamp floor. */
export const DETAILS_MIN = 300
/** Details drag clamp ceiling. */
export const DETAILS_MAX = 520
/** Details width before any user drag. */
export const DETAILS_DEFAULT = 360
/** Details switches to a full-frame drawer below this width. */
export const DETAILS_DRAWER_BREAKPOINT = 760
/** Workspace workbench drag clamp floor. */
export const WORKBENCH_MIN = 280
/** Workspace workbench drag clamp ceiling. */
export const WORKBENCH_MAX = 1040
/** Workspace workbench width before any user drag, for every section. */
export const WORKBENCH_DEFAULT = 760
/**
 * Stored workbench widths that were never dragged: the default and the
 * widths earlier releases shipped as section defaults (a narrow navigation
 * column, a wide body). An untouched width follows the default.
 */
export const WORKBENCH_UNTOUCHED_WIDTHS: readonly number[] = [WORKBENCH_DEFAULT, 360, 880]
/** Center floor while the workspace workbench is docked. */
export const WORKBENCH_CENTER_MIN = 480
/** Workbench switches to a full-frame drawer below this width. */
export const WORKBENCH_DRAWER_BREAKPOINT = 1040
/** Pinned background-jobs column drag clamp floor. */
export const JOBS_MIN = 280
/** Pinned background-jobs column drag clamp ceiling. */
export const JOBS_MAX = 480
/** Pinned background-jobs column width before any user drag. */
export const JOBS_DEFAULT = 360
/**
 * Below this width a pinned jobs panel that lost its track becomes a
 * full-frame page instead of an overlay; a phone frame is always a page.
 */
export const JOBS_OVERLAY_BREAKPOINT = 760

/**
 * Classify a frame width into its form factor. Pure and hysteresis-free, like
 * the column solve: crossing a boundary in either direction is symmetric.
 * @param viewport - available frame width in px.
 * @returns the form factor whose rules apply at that width.
 */
export function viewportForm(viewport: number): ViewportForm {
  if (viewport < VIEWPORT_PHONE_MAX) return 'phone'
  if (viewport < SIDEBAR_AUTO_COLLAPSE) return 'compact'
  return 'regular'
}

/** Mode-specific right-column constraints. */
export interface RightColumnLimits { centerMin: number; rightMin: number; rightMax: number }

const DETAILS_LIMITS: RightColumnLimits = {
  centerMin: CENTER_MIN,
  rightMin: DETAILS_MIN,
  rightMax: DETAILS_MAX,
}

/**
 * Clamp a panel width into its contract range.
 * @param px - requested width.
 * @param min - range lower bound.
 * @param max - range upper bound.
 * @returns the clamped width.
 */
export function clampWidth(px: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(px)))
}

/**
 * Solve the three column widths for one viewport frame. Pure: no hysteresis —
 * the output is a function of (viewport, preferences) only, so recovery on
 * re-widening is automatic. Preferences re-clamp here because they cross the
 * store boundary and callers may still supply stale ranges.
 * @param viewport - available frame width in px.
 * @param sidebar - sidebar width preference in px (0 = closed).
 * @param details - details width preference in px (0 = closed).
 * @param limits - active right mode's center and width constraints.
 * @returns resolved widths; details 0 means visually closed (never unmounted), while a closed sidebar keeps its compact rail.
 */
export function computeColumns(
  viewport: number,
  sidebar: number,
  details: number,
  limits: RightColumnLimits = DETAILS_LIMITS,
): Columns {
  // The sidebar is fixed at its preference (or the rail) — it never concedes.
  const s = sidebar === 0 ? SIDEBAR_COLLAPSED : clampWidth(sidebar, SIDEBAR_MIN, SIDEBAR_MAX)
  const d0 = details === 0 ? 0 : clampWidth(details, limits.rightMin, limits.rightMax)

  // Step 1: everything fits at preferred widths.
  if (s + d0 + limits.centerMin <= viewport) return { sidebar: s, center: viewport - s - d0, details: d0 }

  // Step 2: shrink details toward its minimum.
  const d1 = d0 === 0 ? 0 : Math.max(limits.rightMin, viewport - s - limits.centerMin)
  if (s + d1 + limits.centerMin <= viewport) return { sidebar: s, center: limits.centerMin, details: d1 }

  // Step 3: auto-close details (derived — preferences untouched); center
  // absorbs any remaining deficit (may drop below CENTER_MIN).
  return { sidebar: s, center: Math.max(0, viewport - s), details: 0 }
}

/**
 * Solve the four column widths for one viewport frame. Pure, like
 * {@link computeColumns}: the output is a function of (viewport, preferences)
 * only, so recovery on re-widening is automatic and no stored preference is
 * ever rewritten by a squeeze.
 *
 * Without a pinned jobs panel the result is exactly the three-column chain.
 * With one, space is conceded in this order: the right region shrinks to its
 * minimum, then auto-closes; the conversation column then gives up width down
 * to {@link CENTER_MIN}; the jobs column shrinks to {@link JOBS_MIN}; last, the
 * jobs panel leaves the track (an overlay, or a page below
 * {@link JOBS_OVERLAY_BREAKPOINT}) and the conversation column takes the rest.
 * @param viewport - available frame width in px.
 * @param sidebar - sidebar width preference in px (0 = closed).
 * @param right - right-region width preference in px (0 = closed).
 * @param jobs - pinned jobs panel width preference in px (0 = not pinned).
 * @param limits - active right mode's center and width constraints.
 * @returns resolved widths and the jobs panel's placement.
 */
export function computeFrameColumns(
  viewport: number,
  sidebar: number,
  right: number,
  jobs: number,
  limits: RightColumnLimits = DETAILS_LIMITS,
): FrameColumns {
  const s = sidebar === 0 ? SIDEBAR_COLLAPSED : clampWidth(sidebar, SIDEBAR_MIN, SIDEBAR_MAX)
  const j0 = jobs === 0 ? 0 : clampWidth(jobs, JOBS_MIN, JOBS_MAX)
  if (j0 === 0) return { ...computeColumns(viewport, sidebar, right, limits), jobs: 0, jobsPlacement: 'none' }
  // A closed right region has nothing to concede: the chain starts at step 3.
  const d0 = right === 0 ? 0 : clampWidth(right, limits.rightMin, limits.rightMax)
  if (d0 > 0) {
    // Step 1: everything fits at preferred widths.
    if (s + j0 + d0 + limits.centerMin <= viewport) {
      return { sidebar: s, center: viewport - s - j0 - d0, details: d0, jobs: j0, jobsPlacement: 'column' }
    }
    // Step 2: the right region shrinks toward its minimum.
    const d1 = Math.max(limits.rightMin, viewport - s - j0 - limits.centerMin)
    if (s + j0 + d1 + limits.centerMin <= viewport) {
      return { sidebar: s, center: limits.centerMin, details: d1, jobs: j0, jobsPlacement: 'column' }
    }
  }
  // Step 3: the right region is closed (by preference or by concession);
  // the conversation floor is the plain CENTER_MIN once nothing is docked.
  if (s + j0 + CENTER_MIN <= viewport) {
    return { sidebar: s, center: viewport - s - j0, details: 0, jobs: j0, jobsPlacement: 'column' }
  }
  // Step 4: the jobs column shrinks toward its minimum.
  const j1 = Math.max(JOBS_MIN, viewport - s - CENTER_MIN)
  if (s + j1 + CENTER_MIN <= viewport) {
    return { sidebar: s, center: CENTER_MIN, details: 0, jobs: j1, jobsPlacement: 'column' }
  }
  // Step 5: the jobs panel leaves the track.
  return {
    sidebar: s,
    center: Math.max(0, viewport - s),
    details: 0,
    jobs: 0,
    jobsPlacement: viewport < JOBS_OVERLAY_BREAKPOINT ? 'page' : 'overlay',
  }
}
