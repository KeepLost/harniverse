/**
 * Workspace skin-seam contract, asserted against the CSS text on disk: the
 * workbench leaves its surface to the layout's details column (its tab band,
 * segmented control, fields, body row, and document pane paint no opaque alias
 * over it), the sidebar list fades its rows out rather than painting a fill
 * over them, the Files body shows the directory as a fixed-width card beside
 * the document when split, and the tab strip marks a preview tab in italics.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Declarations of one exact selector across a stylesheet, whitespace collapsed.
 * @param relative - stylesheet path relative to this spec.
 * @param selector - exact selector text.
 * @returns the merged declarations keyed by property.
 */
function declarations(relative: string, selector: string): Map<string, string> {
  const css = stylesheet(relative).replace(/\/\*[\s\S]*?\*\//g, ' ')
  const found = new Map<string, string>()
  for (const [, selectorList = '', body = ''] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectorList.split(',').map(value => value.trim()).includes(selector)) continue
    for (const part of body.split(';')) {
      const colon = part.indexOf(':')
      if (colon !== -1) found.set(part.slice(0, colon).trim(), part.slice(colon + 1).trim().replace(/\s+/g, ' '))
    }
  }
  return found
}

/** The stylesheet's text, comments stripped. */
function stylesheet(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
}

/**
 * Whether a fill lets the column behind it show through: no fill, `transparent`,
 * or an alpha interactive token. Every layer, button, and input alias is opaque.
 * @param value - the declared `background`, if any.
 * @returns true when the fill cannot patch a translucent column.
 */
function isTranslucentFill(value: string | undefined): boolean {
  return value === undefined || value === 'transparent' || /^var\(--dsw-alias-interactive-bg-(hover|active)\)$/.test(value)
}

const WORKBENCH = '../src/client/WorkspaceWorkbench.module.css'
const BROWSER = '../src/client/WorkspaceBrowser.module.css'
const PREVIEW = '../src/client/WorkbenchPreview.module.css'
const BUTTON = '../src/client/WorkspaceWorkbenchButton.module.css'
const ROWS = '../src/client/rows/Rows.module.css'

/** The top fade every scrolling region of the column wears instead of a painted band. */
const ROW_FADE = 'linear-gradient(to bottom, transparent 0, #000 8px)'

describe('WorkspaceWorkbench.module.css surface', () => {
  it('paints no fill on the root or the navigator: the details column owns the surface', () => {
    expect(declarations(WORKBENCH, '.root').has('background')).toBe(false)
    expect(declarations(WORKBENCH, '.navigator').has('background')).toBe(false)
  })

  it('paints no fill on the section tab band and keeps its bottom rule', () => {
    const band = declarations(WORKBENCH, '.sectionTabs')
    expect(band.has('background')).toBe(false)
    expect(band.get('border-bottom')).toBe('1px solid var(--dsw-alias-border-l1)')
  })

  it('pins the section headers by structure, not by an opaque band', () => {
    for (const selector of ['.filesToolbar', '.searchHeader', '.changesHeader']) {
      const header = declarations(WORKBENCH, selector)
      expect(header.has('background'), selector).toBe(false)
      expect(header.has('position'), selector).toBe(false)
    }
    // Each header feeds a scrolling region that fades its rows instead of painting under them.
    for (const selector of ['.filesTree', '.searchResults', '.changesScroll']) {
      expect(declarations(WORKBENCH, selector).get('mask-image'), selector).toBe(ROW_FADE)
    }
    // The pre-split navigator had one scroll region of its own; it is gone.
    expect(stylesheet(WORKBENCH)).not.toMatch(/\.navigatorScroll\b/)
  })

  it('draws the segmented control as a hairline track with the selection on an alpha fill', () => {
    const track = declarations(WORKBENCH, '.segmented')
    expect(track.has('background')).toBe(false)
    expect(track.get('border')).toBe('1px solid var(--dsw-alias-border-l2)')
    expect(declarations(WORKBENCH, '.segmented button').get('background')).toBe('transparent')
    // The selected fill must be an alpha token so it reads in both palettes: the opaque button fill is white in light.
    expect(declarations(WORKBENCH, '.segmented button[data-active]').get('background')).toBe('var(--dsw-alias-interactive-bg-active)')
  })

  it('leaves the search box and the filter field transparent, with a hairline and an accent focus border', () => {
    expect(declarations(WORKBENCH, '.searchBox').get('background')).toBe('transparent')
    expect(declarations(WORKBENCH, '.searchBox').get('border')).toBe('1px solid var(--dsw-alias-border-l2)')
    expect(declarations(WORKBENCH, '.searchBox:focus-within').get('border-color')).toBe('var(--dsw-alias-state-business-primary)')
    expect(declarations(WORKBENCH, '.filterField input').get('background')).toBe('transparent')
    expect(declarations(WORKBENCH, '.filterField input').get('border')).toBe('1px solid var(--dsw-alias-border-l2)')
    expect(declarations(WORKBENCH, '.filterField input:focus').get('border-color')).toBe('var(--dsw-alias-state-business-primary)')
  })

  it('declares no opaque alias fill on any control it seats on the translucent column', () => {
    for (const selector of ['.sectionTabs', '.sectionTab', '.segmented', '.segmented button', '.segmented button[data-active]', '.searchBox', '.filterField input', '.treeCreateInput']) {
      expect(isTranslucentFill(declarations(WORKBENCH, selector).get('background')), selector).toBe(true)
    }
  })
})

describe('rows/Rows.module.css rename field', () => {
  it('leaves the inline rename input transparent over the sidebar column', () => {
    expect(declarations(ROWS, '.renameInput').get('background')).toBe('transparent')
    expect(declarations(ROWS, '.renameInput').get('border')).toBe('1px solid var(--dsw-alias-border-l2)')
  })
})

describe('WorkspaceBrowser.module.css list fade', () => {
  it('dissolves the rows into the sidebar instead of painting a fill over them', () => {
    const list = declarations(BROWSER, '.list')
    // A fill over the rows would stack on a translucent sidebar's own fill and darken the column foot.
    expect(list.get('mask-image')).toBe('linear-gradient(to bottom, #000 calc(100% - 24px), transparent), linear-gradient(#000, #000)')
    expect(list.get('mask-position')).toBe('0 0, 100% 0')
    expect(list.get('mask-repeat')).toBe('no-repeat')
    expect(readFileSync(fileURLToPath(new URL(BROWSER, import.meta.url)), 'utf8')).not.toContain('.fade')
  })
})

describe('WorkspaceWorkbench.module.css navigation column', () => {
  it('gives the whole column to the navigation: no split, no data-preview state', () => {
    const css = readFileSync(fileURLToPath(new URL(WORKBENCH, import.meta.url)), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ' ')
    expect(css).not.toMatch(/\.body\s*\{/)
    expect(css).not.toMatch(/data-preview/)
    expect(declarations(WORKBENCH, '.navigator').get('flex')).toBe('1')
  })

  it('seats the file-row actions in one hover-revealed group inside the row hit area', () => {
    const group = declarations(WORKBENCH, '.treeRowActions')
    expect(group.get('position')).toBe('absolute')
    expect(group.get('display')).toBe('inline-flex')
    const action = declarations(WORKBENCH, '.treeRowAction')
    expect(action.get('opacity')).toBe('0')
    expect(action.has('position')).toBe(false)
  })
})

describe('WorkspaceWorkbench.module.css Files section', () => {
  it('seats the directory toggle, the tab strip, and the tools on one non-scrolling toolbar row above the body', () => {
    const toolbar = declarations(WORKBENCH, '.filesToolbar')
    expect(toolbar.get('display')).toBe('flex')
    expect(toolbar.get('flex')).toBe('none')
    expect(toolbar.has('background')).toBe(false)
    expect(declarations(WORKBENCH, '.filesTools').get('display')).toBe('inline-flex')
    expect(declarations(WORKBENCH, '.filesTools').get('flex')).toBe('none')
    // The body below takes the rest of the column and paints nothing itself.
    const body = declarations(WORKBENCH, '.filesBody')
    expect(body.get('display')).toBe('flex')
    expect(body.get('flex')).toBe('1')
    expect(body.has('background')).toBe(false)
  })

  it('keeps the directory as a fixed-width card beside the document in a split body only', () => {
    // Unsplitted, the directory takes the whole body.
    const tree = declarations(WORKBENCH, '.filesTree')
    expect(tree.get('flex')).toBe('1')
    expect(tree.has('width')).toBe(false)
    expect(tree.has('border-right')).toBe(false)
    expect(tree.has('background')).toBe(false)
    // The workbench marks a wide column with data-split: the directory then
    // narrows to a card with a rule toward the document.
    const card = declarations(WORKBENCH, '.filesBody[data-split] .filesTree')
    expect(card.get('flex')).toBe('none')
    expect(card.get('width')).toBe('260px')
    expect(card.get('border-right')).toBe('1px solid var(--dsw-alias-border-l1)')
    expect(card.has('background')).toBe(false)
  })
})

describe('WorkbenchPreview.module.css tab strip', () => {
  it('gives the strip its own horizontal scroll and drops the old row and tree-toggle rules', () => {
    expect(declarations(PREVIEW, '.tabStrip').get('overflow-x')).toBe('auto')
    expect(declarations(PREVIEW, '.documentTab').get('height')).toBe('30px')
    const css = stylesheet(PREVIEW)
    expect(css).not.toMatch(/\.stripRow\b/)
    expect(css).not.toMatch(/\.treeToggle\b/)
  })

  it('titles a preview tab in italics and a kept-open tab upright', () => {
    expect(declarations(PREVIEW, '.documentTab[data-preview] .tabSelect > span:first-child').get('font-style')).toBe('italic')
    expect(declarations(PREVIEW, '.tabSelect > span:first-child').has('font-style')).toBe(false)
    // Both tab kinds share the one chip surface; only the active one takes the fill.
    expect(declarations(PREVIEW, '.documentTab').get('background')).toBe('transparent')
    expect(declarations(PREVIEW, '.documentTab[data-active]').get('background')).toBe('var(--dsw-alias-interactive-bg-active)')
  })
})

describe('WorkspaceWorkbenchButton.module.css', () => {
  it('is a 28×28 icon button on the row\'s 8px radius, filled while pressed', () => {
    const button = declarations(BUTTON, '.workbenchButton')
    expect(button.get('width')).toBe('28px')
    expect(button.get('height')).toBe('28px')
    expect(button.get('border-radius')).toBe('8px')
    expect(button.get('background')).toBe('transparent')
    expect(button.has('font')).toBe(false)
    expect(declarations(BUTTON, ".workbenchButton[aria-pressed='true']").get('background'))
      .toBe('var(--dsw-alias-interactive-bg-active)')
    expect(declarations(BUTTON, ".workbenchButton[aria-pressed='true']").get('color')).toBe('var(--dsw-alias-label-primary)')
  })

  it('carries no phone-width rule: the icon button fits the header row in every form', () => {
    expect(stylesheet(BUTTON)).not.toContain('[data-viewport=\'phone\']')
    expect(stylesheet(BUTTON)).not.toMatch(/@container|@media/)
  })
})

describe('WorkbenchPreview.module.css pane', () => {
  it('paints no fill or edge on the pane or its status line: the workbench column owns the surface', () => {
    const host = declarations(PREVIEW, '.host')
    expect(host.has('background')).toBe(false)
    expect(host.has('border-left')).toBe(false)
    expect(host.get('flex')).toBe('1')
    expect(declarations(PREVIEW, '.statusLine').has('background')).toBe(false)
  })

  it('draws the mode toggle like the workbench segmented control: hairline track, alpha selection', () => {
    const track = declarations(PREVIEW, '.modeToggle')
    expect(track.has('background')).toBe(false)
    expect(track.get('border')).toBe('1px solid var(--dsw-alias-border-l2)')
    expect(declarations(PREVIEW, '.modeToggle button').get('background')).toBe('transparent')
    expect(declarations(PREVIEW, '.modeToggle button[data-active]').get('background')).toBe('var(--dsw-alias-interactive-bg-active)')
  })

  it('washes a removed diff line instead of filling it with the solid error color its text uses', () => {
    const removed = declarations(PREVIEW, ".diffPreview span[data-kind='delete']")
    expect(removed.get('color')).toBe('var(--dsw-alias-state-error-primary)')
    expect(removed.get('background')).toBe('color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent)')
  })
})
