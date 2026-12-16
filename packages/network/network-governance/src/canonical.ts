/** RFC 8785 canonical JSON over the subset a command can carry, plus the digest every network signature covers. */
import { createHash } from 'node:crypto'

/** JSON subset a command can carry: every number is a safe integer and no key holds `undefined`. */
export type CanonicalValue =
  | string
  | boolean
  | number
  | null
  | readonly CanonicalValue[]
  | object

/**
 * Serialize one command-shaped value so independent authors derive the same bytes.
 * @param value - a value built by the command parser or from the same closed field types.
 * @returns canonical JSON: object keys in UTF-16 code-unit order, no insignificant whitespace.
 */
export function canonicalJson(value: CanonicalValue): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value !== 'object') return String(value)
  if (value === null) return 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  // Interfaces carry no index signature; every caller passes parsed command records.
  const members = Object.entries(value as Record<string, CanonicalValue>).sort(([left], [right]) => (left < right ? -1 : 1))
  return `{${members.map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`).join(',')}}`
}

/**
 * Hash one UTF-8 text.
 * @param text - the exact bytes to digest, as text.
 * @returns unpadded base64url SHA-256.
 */
export function sha256Base64Url(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('base64url')
}
