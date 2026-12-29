/** Cheat-sheet search over action names (both locales) and keycaps. */
import type { ShortcutNames } from '@deepseek-ai/dsh-client-shortcuts/client'

/** One searchable catalog row: an application command or a read-only local action. */
export interface ShortcutRow {
  readonly id: string
  /** Name in the active locale. */
  readonly label: string
  readonly names: ShortcutNames
  readonly keys: readonly string[]
}

/** Split a query into lowercase whitespace-separated terms; an empty query has none. */
function termsOf(query: string): readonly string[] {
  return query.trim().toLowerCase().split(/\s+/u).filter(term => term !== '')
}

/**
 * Keep the rows whose Chinese name, English name, or keycaps contain every query term.
 * @param rows - catalog rows in display order.
 * @param query - user search text.
 * @returns the matching rows in catalog order.
 */
export function filterShortcuts<R extends ShortcutRow>(rows: readonly R[], query: string): readonly R[] {
  const terms = termsOf(query)
  return rows.filter((row) => {
    const keys = row.keys.join('').toLowerCase()
    const haystack = `${row.names.zh}\n${row.names.en}\n${keys}\n${keys.replaceAll('+', '')}`.toLowerCase()
    return terms.every(term => haystack.includes(term))
  })
}
