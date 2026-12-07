/** Duration formatting on the governor dictionary's unit scale. */

import type { UnitTranslate } from './bytes.ts'

/** Format a duration in milliseconds into the dictionary's unit scale.
 * @param ms - the non-negative duration in milliseconds.
 * @param t - translator resolving the `units.*` templates.
 * @returns the localized duration, e.g. `1.5 s`.
 */
export function formatDuration(ms: number, t: UnitTranslate): string {
  if (ms >= 1000) return t('units.sec', { value: (ms / 1000).toFixed(1) })
  return t('units.ms', { value: String(Math.round(ms)) })
}
