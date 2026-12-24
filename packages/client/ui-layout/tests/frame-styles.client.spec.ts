/**
 * AppFrame skin-seam contract, asserted against the CSS text on disk: the
 * docked columns paint the surface tokens (so a skin can make them
 * translucent), the covering layers keep their opaque aliases, the backdrop
 * layer sits behind the columns, the panel glass rides a pseudo-element
 * plate rather than the columns themselves, and the pinned jobs column takes
 * its three forms from the frame's `data-jobs-mode` attribute.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/AppFrame.module.css', import.meta.url)), 'utf8')

interface Rule { selectors: string[]; declarations: Map<string, string> }

/** Every rule in the sheet, comments removed, selector lists split. */
const rules: Rule[] = [...css.replace(/\/\*[\s\S]*?\*\//g, ' ').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectorList = '', body = '']) => ({
  selectors: selectorList.split(',').map(value => value.trim()),
  declarations: new Map(body.split(';').flatMap((part): [string, string][] => {
    const colon = part.indexOf(':')
    return colon === -1 ? [] : [[part.slice(0, colon).trim(), part.slice(colon + 1).trim().replace(/\s+/g, ' ')]]
  })),
}))

/**
 * Declarations of the rule whose selector list contains the exact selector.
 * @param selector - exact selector text.
 * @returns the declarations, or an empty map when no rule matches.
 */
function declarations(selector: string): Map<string, string> {
  return rules.find(rule => rule.selectors.includes(selector))?.declarations ?? new Map<string, string>()
}

const SIDEBAR_PLATE = '.frame[data-backdrop]:not([data-sidebar-drawer]) .sidebarCol::before'
const DETAILS_PLATE = '.frame[data-backdrop] .detailsCol:not([data-right-drawer])::before'
const JOBS_PLATE = ".frame[data-backdrop][data-jobs-mode='column'] .jobsCol::before"

describe('AppFrame.module.css surfaces', () => {
  it('paints the docked frame, sidebar, details, and jobs fills through the surface tokens', () => {
    expect(declarations('.frame').get('background')).toBe('var(--dsw-surface-pane)')
    expect(declarations('.sidebarCol').get('background')).toBe('var(--dsw-surface-sidebar)')
    expect(declarations('.detailsCol').get('background')).toBe('var(--dsw-surface-pane)')
    expect(declarations('.jobsCol').get('background')).toBe('var(--dsw-surface-pane)')
    expect(declarations('.jobsCol').get('border-left')).toBe('1px solid var(--dsw-alias-border-l2)')
  })

  it('keeps the covering layers on the opaque aliases', () => {
    expect(declarations('.frame[data-sidebar-drawer] .sidebarCol').get('background')).toBe('var(--dsw-specific-sidebar-fill)')
    expect(declarations('.detailsCol[data-right-drawer]').get('background')).toBe('var(--dsw-alias-bg-base)')
    expect(declarations('.centerViewLayer').get('background')).toBe('var(--dsw-alias-bg-base)')
    expect(declarations(".frame[data-jobs-mode='overlay'] .jobsCol").get('background')).toBe('var(--dsw-alias-bg-base)')
    expect(declarations(".frame[data-jobs-mode='page'] .jobsCol").get('background')).toBe('var(--dsw-alias-bg-base)')
  })

  it('declares every color and shadow through a token', () => {
    const values = rules.flatMap(rule => [...rule.declarations.values()])
    for (const value of values) expect(value, value).not.toMatch(/rgba?\(|hsla?\(|#[0-9a-f]{3,8}\b/i)
  })

  it('selects responsive rules on the frame attribute, never on a media query', () => {
    const media = [...css.replace(/\/\*[\s\S]*?\*\//g, ' ').matchAll(/@media[^{]*/g)].map(([query = '']) => query)
    expect(media.length).toBeGreaterThan(0)
    for (const query of media) expect(query, query).not.toMatch(/width/)
  })
})

describe('AppFrame.module.css backdrop layer', () => {
  it('stacks behind the columns without capturing pointer events', () => {
    const backdrop = declarations('.backdrop')
    expect(backdrop.get('position')).toBe('absolute')
    expect(backdrop.get('inset')).toBe('0')
    expect(backdrop.get('z-index')).toBe('-1')
    expect(backdrop.get('overflow')).toBe('hidden')
    expect(backdrop.get('pointer-events')).toBe('none')
  })

  it('isolates the frame only while a backdrop exists', () => {
    expect(declarations('.frame[data-backdrop]').get('isolation')).toBe('isolate')
    expect(declarations('.frame').has('isolation')).toBe(false)
  })
})

describe('AppFrame.module.css panel glass', () => {
  it('puts the panel filter on a pseudo-element plate behind each docked column', () => {
    for (const plate of [SIDEBAR_PLATE, DETAILS_PLATE, JOBS_PLATE]) {
      const declared = declarations(plate)
      expect(declared.get('content'), plate).toBe("''")
      expect(declared.get('position'), plate).toBe('absolute')
      expect(declared.get('inset'), plate).toBe('0')
      expect(declared.get('z-index'), plate).toBe('-1')
      expect(declared.get('pointer-events'), plate).toBe('none')
      expect(declared.get('backdrop-filter'), plate).toBe('var(--dsw-material-panel-filter)')
    }
  })

  it('anchors the plates to relatively positioned docked columns only', () => {
    const anchored = declarations('.frame[data-backdrop]:not([data-sidebar-drawer]) .sidebarCol')
    expect(anchored.get('position')).toBe('relative')
    expect(declarations('.frame[data-backdrop] .detailsCol:not([data-right-drawer])').get('position')).toBe('relative')
    expect(declarations(".frame[data-backdrop][data-jobs-mode='column'] .jobsCol").get('position')).toBe('relative')
  })

  it('never declares a backdrop-filter on an element that can hold fixed descendants', () => {
    const filtered = rules.filter(rule => rule.declarations.has('backdrop-filter')).flatMap(rule => rule.selectors)
    expect(filtered.sort()).toEqual([DETAILS_PLATE, JOBS_PLATE, SIDEBAR_PLATE].sort())
  })
})

describe('AppFrame.module.css jobs column', () => {
  const OVERLAY = ".frame[data-jobs-mode='overlay'] .jobsCol"
  const PAGE = ".frame[data-jobs-mode='page'] .jobsCol"

  /** Stacking level of one rule. */
  const zIndex = (selector: string): number => Number(declarations(selector).get('z-index'))

  it('drops the seam border while the column is closed', () => {
    expect(declarations(".frame[data-jobs-mode='closed'] .jobsCol").get('border-left')).toBe('none')
  })

  it('lays the overlay over the conversation column: full height, flush right, at the solved width, with a shadow edge', () => {
    const overlay = declarations(OVERLAY)
    expect(overlay.get('position')).toBe('absolute')
    expect(overlay.get('top')).toBe('0')
    expect(overlay.get('bottom')).toBe('0')
    expect(overlay.get('right')).toBe('0')
    expect(overlay.get('width')).toBe('var(--dsh-frame-jobs-width)')
    expect(overlay.get('border-left')).toBe('0')
    expect(overlay.get('box-shadow')).toBe('var(--dsw-shadow-lv3)')
  })

  it('lays the page over the whole frame', () => {
    const page = declarations(PAGE)
    expect(page.get('position')).toBe('absolute')
    expect(page.get('inset')).toBe('0')
    expect(page.get('border-left')).toBe('0')
  })

  it('ranks the jobs forms: overlay above the columns, page under both drawers, both under shell.overlay', () => {
    expect(zIndex(OVERLAY)).toBeGreaterThan(zIndex('.centerViewLayer'))
    expect(zIndex(OVERLAY)).toBeGreaterThan(zIndex('.handle'))
    expect(zIndex(PAGE)).toBeGreaterThan(zIndex('.sidebarEntry'))
    expect(zIndex(PAGE)).toBeGreaterThan(zIndex(OVERLAY))
    // An open right drawer and the phone sidebar drawer cover the page.
    expect(zIndex(PAGE)).toBeLessThan(zIndex('.detailsCol[data-right-drawer]'))
    expect(zIndex(PAGE)).toBeLessThan(zIndex('.frame[data-sidebar-drawer] .sidebarCol'))
    expect(zIndex(PAGE)).toBeLessThan(zIndex('.overlayLayer'))
    expect(zIndex(OVERLAY)).toBeLessThan(zIndex('.detailsCol[data-right-drawer]'))
  })
})

describe('AppFrame.module.css jobs handle', () => {
  it("gives the jobs handle the details handle's hover-revealed pill", () => {
    const pill = declarations(".handle[data-side='jobs']::after")
    expect([...pill.entries()]).toEqual([...declarations(".handle[data-side='details']::after").entries()])
    expect(pill.get('opacity')).toBe('0')
    // Revealed by the pointer over the column, the strip, or a drag: each
    // trigger sits in exactly one opacity rule, and that rule reveals.
    const reveals = [
      ".jobsCol:hover ~ .handle[data-side='jobs']::after",
      ".handle[data-side='jobs']:hover::after",
      ".handle[data-side='jobs'][data-dragging='true']::after",
    ]
    for (const selector of reveals) {
      const rule = rules.filter(candidate => candidate.selectors.includes(selector) && candidate.declarations.has('opacity'))
      expect(rule, selector).toHaveLength(1)
      expect(rule[0]?.declarations.get('opacity'), selector).toBe('1')
    }
  })
})
