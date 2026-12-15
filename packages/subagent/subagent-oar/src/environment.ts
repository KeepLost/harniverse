/** Environment removals carry the seam's `DSH_*` and proxy isolation across OAR's overlay API. */

import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'

/**
 * Translate the seam's ambient base into OAR's inherited-environment overlay.
 * @param extra - explicit deployment entries; null removes an inherited value.
 * @returns only the base's removals (`DSH_*` and proxy names), changed proxy values, and explicit settings, preserving native removals.
 */
export function oarEnvironment(extra: Readonly<Record<string, string | null>>): Record<string, string | null> {
  const scrubbed = scrubbedParentEnv()
  const overlay: Record<string, string | null> = {}
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(scrubbed, key)) overlay[key] = null
  }
  for (const [key, value] of Object.entries(scrubbed)) {
    if (process.env[key] !== value) overlay[key] = value
  }
  return { ...overlay, ...extra }
}
