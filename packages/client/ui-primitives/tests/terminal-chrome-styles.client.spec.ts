/**
 * TerminalBlock chrome contract, asserted against the CSS text on disk: a
 * drag-selection over the card takes the command and the output only, since
 * the prompt label, the run-state label, the status pill, and every button
 * opt out of selection; the live output box is height-bounded; and command
 * and output soft-wrap only while the card carries the wrap state.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/** One rule: its selector list and declaration text, comments stripped. */
interface Rule { selectors: string[]; body: string }

/**
 * Rules of one stylesheet.
 * @param relative - stylesheet path relative to this spec.
 * @returns its rules.
 */
function rulesOf(relative: string): Rule[] {
  const sheet = readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
  return [...sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(([, selectors = '', body = '']) => ({ selectors: selectors.split(',').map(value => value.trim()), body }))
}

/**
 * Declaration text of every rule whose selector list contains the selector.
 * @param rules - parsed rules.
 * @param selector - exact selector text.
 * @returns the matching declaration text.
 */
function declarationsOf(rules: Rule[], selector: string): string {
  return rules.filter(rule => rule.selectors.includes(selector)).map(rule => rule.body).join(';')
}

describe('TerminalBlock.module.css chrome', () => {
  const rules = rulesOf('../src/TerminalBlock.module.css')

  it('keeps every piece of prompt chrome out of a drag selection', () => {
    for (const selector of ['.cwd', '.runStateLabel', '.status', '.block button']) {
      expect(declarationsOf(rules, selector), selector).toContain('user-select: none')
    }
  })

  it('leaves the command and the output selectable', () => {
    expect(declarationsOf(rules, '.command')).not.toContain('user-select')
    expect(declarationsOf(rules, '.line')).not.toContain('user-select')
  })

  it('bounds the live output box so it scrolls inside the card', () => {
    expect(declarationsOf(rules, '.block[data-running] .output')).toContain('max-height')
    expect(declarationsOf(rules, '.output')).toContain('overflow-y: auto')
  })

  it('soft-wraps command and output only while the card carries the wrap state', () => {
    expect(declarationsOf(rules, '.block[data-wrapped] .command')).toContain('white-space: pre-wrap')
    expect(declarationsOf(rules, '.block[data-wrapped] .line')).toContain('white-space: pre-wrap')
    expect(declarationsOf(rules, '.line')).toContain('white-space: pre')
    expect(declarationsOf(rules, '.command')).toContain('white-space: pre')
  })

  it('draws the banner divider from the presence of a body, not from the run state', () => {
    expect(declarationsOf(rules, '.block[data-body] .header')).toContain('border-bottom')
    expect(rules.some(rule => rule.selectors.includes('.block:not([data-running]) .header'))).toBe(false)
  })
})
