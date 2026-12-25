import { describe, expect, it } from 'vitest'
import {
  CENTER_MIN, clampWidth, computeColumns, computeFrameColumns,
  DETAILS_DEFAULT, DETAILS_MAX, DETAILS_MIN, SIDEBAR_AUTO_COLLAPSE, SIDEBAR_COLLAPSED, SIDEBAR_DEFAULT, SIDEBAR_MIN,
  JOBS_DEFAULT, JOBS_MAX, JOBS_MIN, JOBS_OVERLAY_BREAKPOINT,
  VIEWPORT_PHONE_MAX, viewportForm, WORKBENCH_CENTER_MIN, WORKBENCH_MAX, WORKBENCH_MIN,
  type RightColumnLimits,
} from '@deepseek-ai/dsh-client-ui-layout/src/client/columns.ts'

// Numeric preference form (0 = closed); helpers keep the scenario names readable.
const open = (width: number) => width
const closed = (_width: number) => 0

/** The workbench's right-column constraints, as AppFrame passes them. */
const WORKBENCH_LIMITS: RightColumnLimits = {
  centerMin: WORKBENCH_CENTER_MIN,
  rightMin: WORKBENCH_MIN,
  rightMax: WORKBENCH_MAX,
}

describe('clampWidth', () => {
  it('clamps into the range and rounds', () => {
    expect(clampWidth(250.4, 240, 420)).toBe(250)
    expect(clampWidth(100, 240, 420)).toBe(240)
    expect(clampWidth(9999, 240, 420)).toBe(420)
  })
})

describe('computeColumns', () => {
  it('step 1: everything fits at preferred widths', () => {
    const cols = computeColumns(1920, open(SIDEBAR_DEFAULT), open(DETAILS_DEFAULT))
    expect(cols).toEqual({ sidebar: 280, center: 1920 - 280 - 360, details: 360 })
  })

  it('closed sidebar keeps its compact rail while closed details contribute zero width', () => {
    expect(computeColumns(1920, closed(300), closed(360)))
      .toEqual({ sidebar: SIDEBAR_COLLAPSED, center: 1920 - SIDEBAR_COLLAPSED, details: 0 })
  })

  it('preferences beyond the clamp range are clamped before solving', () => {
    const cols = computeColumns(1920, open(9999), open(1))
    expect(cols.sidebar).toBe(420)
    expect(cols.details).toBe(300)
    expect(computeColumns(1920, open(1), open(DETAILS_DEFAULT)).sidebar).toBe(SIDEBAR_MIN)
  })

  it('step 2: details shrinks first, center pinned at min', () => {
    // 280 + 360 + 640 = 1280 > 1250; details concedes to 1250-280-640 = 330.
    const cols = computeColumns(1250, open(SIDEBAR_DEFAULT), open(DETAILS_DEFAULT))
    expect(cols).toEqual({ sidebar: 280, center: CENTER_MIN, details: 330 })
  })

  it('boundary: exactly at the step-1/step-2 seam', () => {
    const cols = computeColumns(300 + 360 + CENTER_MIN, open(300), open(360))
    expect(cols).toEqual({ sidebar: 300, center: CENTER_MIN, details: 360 })
    const one = computeColumns(300 + 360 + CENTER_MIN - 1, open(300), open(360))
    expect(one).toEqual({ sidebar: 300, center: CENTER_MIN, details: 359 })
  })

  it('step 3: details auto-closes when its min still starves center — sidebar holds its preference', () => {
    // 280 + 300 + 640 = 1220 > 1210 → details 0; sidebar untouched: center = 1210-280 = 930.
    const cols = computeColumns(1210, open(SIDEBAR_DEFAULT), open(DETAILS_DEFAULT))
    expect(cols).toEqual({ sidebar: 280, center: 930, details: 0 })
  })

  it('the sidebar never concedes: center absorbs the deficit below CENTER_MIN', () => {
    // 700 < 280+640: sidebar keeps 280, center takes 420 < CENTER_MIN.
    const cols = computeColumns(700, open(SIDEBAR_DEFAULT), closed(DETAILS_DEFAULT))
    expect(cols).toEqual({ sidebar: SIDEBAR_DEFAULT, center: 420, details: 0 })
  })

  it('sidebar-closed narrow window: details concedes then auto-closes', () => {
    const fits = computeColumns(SIDEBAR_COLLAPSED + DETAILS_MIN + CENTER_MIN, closed(300), open(DETAILS_DEFAULT))
    expect(fits).toEqual({ sidebar: SIDEBAR_COLLAPSED, center: CENTER_MIN, details: DETAILS_MIN })
    const starved = computeColumns(SIDEBAR_COLLAPSED + DETAILS_MIN + CENTER_MIN - 1, closed(300), open(DETAILS_DEFAULT))
    expect(starved).toEqual({
      sidebar: SIDEBAR_COLLAPSED,
      center: DETAILS_MIN + CENTER_MIN - 1,
      details: 0,
    })
  })

  it('tiny viewport: details closes, sidebar holds, center takes the remainder', () => {
    const cols = computeColumns(400, open(SIDEBAR_DEFAULT), open(DETAILS_DEFAULT))
    expect(cols.details).toBe(0)
    expect(cols.sidebar).toBe(SIDEBAR_DEFAULT)
    expect(cols.center).toBe(Math.max(0, 400 - SIDEBAR_DEFAULT))
  })

  it('recovery is pure: re-widening restores preferred widths untouched', () => {
    const squeezed = computeColumns(1100, open(SIDEBAR_DEFAULT), open(DETAILS_DEFAULT))
    expect(squeezed.details).toBe(0)
    const restored = computeColumns(1920, open(SIDEBAR_DEFAULT), open(DETAILS_DEFAULT))
    expect(restored.details).toBe(DETAILS_DEFAULT)
    expect(restored.sidebar).toBe(SIDEBAR_DEFAULT)
  })
})

describe('viewportForm', () => {
  it('classifies the three form factors on their boundaries', () => {
    expect(viewportForm(390)).toBe('phone')
    expect(viewportForm(VIEWPORT_PHONE_MAX - 1)).toBe('phone')
    expect(viewportForm(VIEWPORT_PHONE_MAX)).toBe('compact')
    expect(viewportForm(SIDEBAR_AUTO_COLLAPSE - 1)).toBe('compact')
    expect(viewportForm(SIDEBAR_AUTO_COLLAPSE)).toBe('regular')
    expect(viewportForm(1920)).toBe('regular')
  })

  it('is hysteresis-free: the same width always classifies the same way', () => {
    expect(viewportForm(800)).toBe(viewportForm(800))
    expect(viewportForm(VIEWPORT_PHONE_MAX)).not.toBe(viewportForm(VIEWPORT_PHONE_MAX - 1))
  })
})

describe('computeColumns — degenerate viewports', () => {
  it('sidebar closed and viewport below CENTER_MIN: details auto-closes, center takes the rest', () => {
    // Reaches step 3's auto-close with the compact rail sidebar.
    expect(computeColumns(500, closed(300), open(DETAILS_DEFAULT)))
      .toEqual({ sidebar: SIDEBAR_COLLAPSED, center: 500 - SIDEBAR_COLLAPSED, details: 0 })
  })
})

describe('computeFrameColumns — the documented viewports', () => {
  it.each([
    // 280 + 360 + 760 + 480 = 1880 <= 1920: everything at its preference.
    [1920, 1920 - 280 - 360 - 760, 760, 360, 'column'],
    // The workbench shrinks to 1440 - 280 - 360 - 480.
    [1440, WORKBENCH_CENTER_MIN, 320, 360, 'column'],
    // 280 + 280 + 480 does not fit beside the jobs column: the workbench closes.
    [1280, 1280 - 280 - 360, 0, 360, 'column'],
    // 280 + 280 + 480 = 1040 > 1000: the jobs panel leaves its track.
    [1000, 1000 - 280, 0, 0, 'overlay'],
  ] as const)('sidebar 280, jobs 360, workbench 760 at %ipx', (viewport, center, details, jobs, jobsPlacement) => {
    expect(computeFrameColumns(viewport, 280, 760, 360, WORKBENCH_LIMITS))
      .toEqual({ sidebar: 280, center, details, jobs, jobsPlacement })
  })
})

describe('computeFrameColumns — concession order', () => {
  it('step 1: everything fits at preferred widths; the right region keeps its preference', () => {
    // 280 + 360 + 360 + 640 = 1640 <= 1920: the conversation takes the rest.
    expect(computeFrameColumns(1920, open(SIDEBAR_DEFAULT), open(DETAILS_DEFAULT), open(JOBS_DEFAULT)))
      .toEqual({ sidebar: 280, center: 1920 - 280 - 360 - 360, details: 360, jobs: 360, jobsPlacement: 'column' })
  })

  it('step 2: the right region shrinks toward its minimum before anything else moves', () => {
    // 1640 > 1600: details concedes to 1600-280-360-640 = 320; sidebar, jobs and the floor hold.
    expect(computeFrameColumns(1600, open(SIDEBAR_DEFAULT), open(DETAILS_DEFAULT), open(JOBS_DEFAULT)))
      .toEqual({ sidebar: 280, center: CENTER_MIN, details: 320, jobs: 360, jobsPlacement: 'column' })
    // The workbench concedes by its own floor and minimum: 1440-280-360-480 = 320.
    expect(computeFrameColumns(1440, 280, 760, 360, WORKBENCH_LIMITS).details).toBe(320)
  })

  it('step 3: the right region auto-closes; the conversation keeps the plain floor beside the jobs column', () => {
    // 280 + 360 + 300 + 640 = 1580 > 1579: details 0, conversation 1579-280-360.
    const cols = computeFrameColumns(1579, open(SIDEBAR_DEFAULT), open(DETAILS_DEFAULT), open(JOBS_DEFAULT))
    expect(cols).toEqual({ sidebar: 280, center: 1579 - 280 - 360, details: 0, jobs: 360, jobsPlacement: 'column' })
  })

  it('step 4: the jobs column shrinks toward its minimum before it leaves the track', () => {
    // 280 + 360 + 640 = 1280 > 1279: jobs concedes to 1279-280-640 = 359.
    const cols = computeFrameColumns(1279, open(SIDEBAR_DEFAULT), closed(DETAILS_DEFAULT), open(JOBS_DEFAULT))
    expect(cols).toEqual({ sidebar: 280, center: CENTER_MIN, details: 0, jobs: 359, jobsPlacement: 'column' })
  })

  it('step 5: the jobs panel leaves the track — an overlay from 760px, a page below', () => {
    // 280 + 280 + 640 = 1200 > 1199.
    expect(computeFrameColumns(1199, open(SIDEBAR_DEFAULT), closed(DETAILS_DEFAULT), open(JOBS_DEFAULT)))
      .toEqual({ sidebar: 280, center: 1199 - 280, details: 0, jobs: 0, jobsPlacement: 'overlay' })
    // A closed right region and a collapsed rail still cannot dock below 56+280+640 = 976.
    const page = computeFrameColumns(759, closed(300), closed(DETAILS_DEFAULT), open(JOBS_DEFAULT))
    expect(page).toEqual({ sidebar: SIDEBAR_COLLAPSED, center: 759 - SIDEBAR_COLLAPSED, details: 0, jobs: 0, jobsPlacement: 'page' })
  })

  it('preferences beyond the clamp range are clamped before solving', () => {
    const wide = computeFrameColumns(2400, open(SIDEBAR_DEFAULT), closed(DETAILS_DEFAULT), open(9999))
    expect(wide.jobs).toBe(JOBS_MAX)
    expect(wide.center).toBe(2400 - 280 - JOBS_MAX)
    const narrow = computeFrameColumns(2400, open(SIDEBAR_DEFAULT), closed(DETAILS_DEFAULT), open(1))
    expect(narrow.jobs).toBe(JOBS_MIN)
  })
})

describe('computeFrameColumns — step boundaries', () => {
  const S = SIDEBAR_DEFAULT
  const J = JOBS_DEFAULT

  it('step 1 / step 2 seam: one pixel below the preferred fit, the right region gives up that pixel', () => {
    const fits = S + J + DETAILS_MAX + CENTER_MIN
    expect(computeFrameColumns(fits, open(S), open(DETAILS_MAX), open(J)))
      .toEqual({ sidebar: S, center: CENTER_MIN, details: DETAILS_MAX, jobs: J, jobsPlacement: 'column' })
    expect(computeFrameColumns(fits - 1, open(S), open(DETAILS_MAX), open(J)))
      .toEqual({ sidebar: S, center: CENTER_MIN, details: DETAILS_MAX - 1, jobs: J, jobsPlacement: 'column' })
  })

  it('step 2 / step 3 seam: below the right minimum the region closes and the conversation takes the rest', () => {
    const fits = S + J + DETAILS_MIN + CENTER_MIN
    expect(computeFrameColumns(fits, open(S), open(DETAILS_MAX), open(J)))
      .toEqual({ sidebar: S, center: CENTER_MIN, details: DETAILS_MIN, jobs: J, jobsPlacement: 'column' })
    expect(computeFrameColumns(fits - 1, open(S), open(DETAILS_MAX), open(J)))
      .toEqual({ sidebar: S, center: fits - 1 - S - J, details: 0, jobs: J, jobsPlacement: 'column' })
  })

  it('step 3 / step 4 seam: one pixel below the jobs preference, the jobs column gives up that pixel', () => {
    const fits = S + J + CENTER_MIN
    expect(computeFrameColumns(fits, open(S), closed(DETAILS_DEFAULT), open(J)))
      .toEqual({ sidebar: S, center: CENTER_MIN, details: 0, jobs: J, jobsPlacement: 'column' })
    expect(computeFrameColumns(fits - 1, open(S), closed(DETAILS_DEFAULT), open(J)))
      .toEqual({ sidebar: S, center: CENTER_MIN, details: 0, jobs: J - 1, jobsPlacement: 'column' })
  })

  it('step 4 / step 5 seam: below the jobs minimum the panel leaves the track', () => {
    const fits = S + JOBS_MIN + CENTER_MIN
    expect(computeFrameColumns(fits, open(S), closed(DETAILS_DEFAULT), open(J)))
      .toEqual({ sidebar: S, center: CENTER_MIN, details: 0, jobs: JOBS_MIN, jobsPlacement: 'column' })
    expect(computeFrameColumns(fits - 1, open(S), closed(DETAILS_DEFAULT), open(J)))
      .toEqual({ sidebar: S, center: fits - 1 - S, details: 0, jobs: 0, jobsPlacement: 'overlay' })
  })

  it('overlay / page seam at JOBS_OVERLAY_BREAKPOINT', () => {
    const at = computeFrameColumns(JOBS_OVERLAY_BREAKPOINT, closed(S), closed(DETAILS_DEFAULT), open(J))
    const below = computeFrameColumns(JOBS_OVERLAY_BREAKPOINT - 1, closed(S), closed(DETAILS_DEFAULT), open(J))
    expect(at).toEqual({
      sidebar: SIDEBAR_COLLAPSED, center: JOBS_OVERLAY_BREAKPOINT - SIDEBAR_COLLAPSED, details: 0, jobs: 0, jobsPlacement: 'overlay',
    })
    expect(below).toEqual({
      sidebar: SIDEBAR_COLLAPSED, center: JOBS_OVERLAY_BREAKPOINT - 1 - SIDEBAR_COLLAPSED, details: 0, jobs: 0, jobsPlacement: 'page',
    })
  })
})

describe('computeFrameColumns — right region and phone rules', () => {
  it('a right region closed by preference has nothing to concede: the chain starts at step 3', () => {
    expect(computeFrameColumns(1280, open(SIDEBAR_DEFAULT), closed(DETAILS_DEFAULT), open(JOBS_DEFAULT)))
      .toEqual({ sidebar: 280, center: 1280 - 280 - 360, details: 0, jobs: 360, jobsPlacement: 'column' })
    // 1200-280-640 = 280: the jobs column lands exactly on its minimum.
    expect(computeFrameColumns(1200, open(SIDEBAR_DEFAULT), closed(DETAILS_DEFAULT), open(JOBS_DEFAULT)))
      .toEqual({ sidebar: 280, center: CENTER_MIN, details: 0, jobs: JOBS_MIN, jobsPlacement: 'column' })
  })

  it('a right region covered as a drawer contributes nothing: re-solving with right = 0 keeps the jobs track', () => {
    // Below the workbench breakpoint with the rail sidebar the solve already
    // closes the workbench; re-solving with right = 0 leaves the same jobs
    // track, which the conversation floor squeezes from 360 to 1000-56-640.
    const withRight = computeFrameColumns(1000, closed(300), 760, 360, WORKBENCH_LIMITS)
    expect(withRight).toEqual({ sidebar: SIDEBAR_COLLAPSED, center: CENTER_MIN, details: 0, jobs: 1000 - SIDEBAR_COLLAPSED - CENTER_MIN, jobsPlacement: 'column' })
    expect(computeFrameColumns(1000, closed(300), closed(760), 360, WORKBENCH_LIMITS)).toEqual(withRight)
  })

  it('a phone frame is always a page: no phone width holds a track beside the conversation floor', () => {
    for (const viewport of [0, 1, 390, VIEWPORT_PHONE_MAX - 1]) {
      expect(computeFrameColumns(viewport, closed(300), closed(DETAILS_DEFAULT), open(JOBS_DEFAULT)).jobsPlacement).toBe('page')
    }
  })
})

describe('computeFrameColumns — unpinned equals the three-column chain', () => {
  it('matches computeColumns over a sweep of viewports, sidebars, and right preferences', () => {
    const limits: RightColumnLimits[] = [
      { centerMin: CENTER_MIN, rightMin: DETAILS_MIN, rightMax: DETAILS_MAX },
      WORKBENCH_LIMITS,
    ]
    const sidebars = [0, 1, SIDEBAR_MIN, SIDEBAR_DEFAULT, 400, 9999]
    const rights = [0, 1, 300, 360, 520, 9999]
    for (const limit of limits) {
      for (let viewport = 0; viewport <= 2200; viewport += 13) {
        for (const sidebar of sidebars) {
          for (const right of rights) {
            const label = `${viewport}/${sidebar}/${right}`
            expect(computeFrameColumns(viewport, sidebar, right, 0, limit), label)
              .toEqual({ ...computeColumns(viewport, sidebar, right, limit), jobs: 0, jobsPlacement: 'none' })
          }
        }
      }
    }
  })
})
