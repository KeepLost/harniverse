/**
 * Background-task skin-seam contract, asserted against the CSS text on disk:
 * the popover reads the popover surface and material tokens (so a skin can
 * make it translucent or glassy) instead of the opaque `--dsw-specific-menu`
 * alias, the live ring animates a token color and settles into a static
 * highlight under reduced motion, and the output card bounds its output so the
 * card scrolls inside instead of growing the popover.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const sheet = readFileSync(fileURLToPath(new URL('../src/client/Jobs.module.css', import.meta.url)), 'utf8')
const css = sheet.replace(/\/\*[\s\S]*?\*\//g, ' ')

/**
 * Declarations of every rule whose selector list contains the exact selector.
 * @param selector - exact selector text.
 * @returns the merged declarations keyed by property, whitespace collapsed.
 */
function declarations(selector: string): Map<string, string> {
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

describe('Jobs.module.css popover surface', () => {
  it('fills the popover with the popover surface token and carries the popover material', () => {
    const popover = declarations('.popover')
    expect(popover.get('background')).toBe('var(--dsw-surface-popover)')
    expect(popover.get('backdrop-filter')).toBe('var(--dsw-material-popover-filter)')
  })

  it('anchors the popover under the trigger at the right edge, so it never leaves the viewport', () => {
    const popover = declarations('.popover')
    expect(popover.get('right')).toBe('0')
    expect(popover.get('position')).toBe('absolute')
  })

  it('never reads the opaque menu alias', () => {
    expect(css).not.toContain('--dsw-specific-menu')
  })
})

describe('Jobs.module.css live ring', () => {
  it('turns a ring colored by a state token', () => {
    const ring = declarations('.ring')
    expect(ring.get('border-top-color')).toBe('var(--dsw-alias-state-business-primary)')
    expect(css).toContain('animation: jobs-ring-spin 900ms linear infinite')
  })

  it('replaces the turning ring with a static highlight under reduced motion', () => {
    const reduced = /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.ring\s*\{([^}]*)\}/.exec(css)
    expect(reduced).not.toBeNull()
    const body = reduced?.[1] ?? ''
    expect(body).toContain('animation: none')
    expect(body).toContain('border-color: var(--dsw-alias-state-business-primary)')
  })
})

describe('Jobs.module.css output card', () => {
  it('bounds the output so the card scrolls inside instead of growing its surface', () => {
    expect(declarations('.terminal').get('--dsl-terminal-output-max-height')).toBe('260px')
  })

  it('clamps the row command to two monospace lines', () => {
    const command = declarations('.command')
    expect(command.get('-webkit-line-clamp')).toBe('2')
    expect(command.get('font')).toBe('var(--dsw-font-markdown-code-block-small)')
  })
})
