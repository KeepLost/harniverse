/**
 * URL length bound and content-type classification for the local HTTP(S) fetch
 * provider — the pure, network-free half it owns. The parse, scheme, and
 * credential rules and the literal public-address classification come from the
 * seam; the provider's `fetch()` composes them with DNS policy, pinned
 * transport, redirect handling, byte caps, and decoding.
 *
 * @module @deepseek-ai/dsh-web-fetch-http/policy
 */

import { isPublicIp, parseHttpUrl } from '@deepseek-ai/dsh-web/target-policy'
import { WebError } from '@deepseek-ai/dsh-web'
import { isIP } from 'node:net'

/** The body kinds this provider decodes. */
export type FetchableKind = 'html' | 'text'

/**
 * Validate a request URL against the basic transport hygiene the provider enforces before any
 * network access: http(s) only, no embedded credentials, and bounded length. Returns the parsed
 * `URL`. Throws {@link WebError} otherwise. The literal-IP scope is policy-dependent, so it is
 * checked separately by {@link assertLiteralScope}; hostname DNS answers are resolved and checked
 * by the provider immediately before its pinned transport request.
 *
 * @param input - the raw URL string from the fetch request.
 * @param maxUrlLength - inclusive upper bound on `input`'s length.
 * @returns the parsed `URL`.
 */
export function validateFetchUrl(input: string, maxUrlLength: number): URL {
  if (input.length > maxUrlLength) {
    throw new WebError(`URL exceeds the maximum length of ${maxUrlLength}`, 'WEB_INVALID_URL')
  }
  return parseHttpUrl(input)
}

/**
 * Enforce the literal-IP scope on one validated URL before any network access: non-public address
 * literals are refused unless the operator's outbound proxy bypass list explicitly names the
 * destination (`no_proxy`), which is the operator's opt-in for reaching it directly.
 *
 * @param url - the URL {@link validateFetchUrl} accepted.
 * @param allowPrivate - whether the operator's bypass list explicitly named this destination.
 * @throws {@link WebError} `WEB_BLOCKED_URL` for a non-public literal outside an operator bypass.
 */
export function assertLiteralScope(url: URL, allowPrivate: boolean): void {
  if (allowPrivate) return
  const hostname = stripIpv6Brackets(url.hostname)
  if (isIP(hostname) !== 0 && !isPublicIp(hostname)) {
    throw new WebError(`non-public IP address "${hostname}" is not allowed`, 'WEB_BLOCKED_URL')
  }
}

/**
 * Compare two URLs by scheme, hostname, and port.
 *
 * @param a - one of the two URLs to compare.
 * @param b - the other URL to compare.
 * @returns `true` when `a` and `b` share scheme, hostname, and port.
 */
export function isSameOrigin(a: URL, b: URL): boolean {
  return a.protocol === b.protocol && a.hostname === b.hostname && a.port === b.port
}

/**
 * Classify a response `Content-Type` into a decodable body kind, or `undefined`
 * for an unsupported (e.g. binary) type. `text/html` and `application/xhtml+xml`
 * are `html`; other `text/*` plus a few structured text types are `text`.
 *
 * @param contentType - the raw `Content-Type` header, or `null` when the
 *   response carries none (unsupported).
 * @returns the decodable kind, or `undefined` for an unsupported type.
 */
export function classifyContentType(contentType: string | null): FetchableKind | undefined {
  const mime = (contentType ?? '').replace(/;.*$/s, '').trim().toLowerCase()
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html'
  if (mime.startsWith('text/')) return 'text'
  if (mime === 'application/json' || mime === 'application/xml' || mime.endsWith('+json') || mime.endsWith('+xml')) return 'text'
  return undefined
}

/**
 * Extract the `charset` parameter from a response `Content-Type`, lower-cased,
 * or `undefined` when absent. The provider feeds this label to `TextDecoder`
 * so a non-UTF-8 response is decoded with its declared encoding rather than
 * silently mangled into replacement characters.
 *
 * @param contentType - the raw `Content-Type` header, or `null` when the
 *   response carries none.
 * @returns the lower-cased charset label, or `undefined` when none is declared.
 */
export function parseCharset(contentType: string | null): string | undefined {
  const match = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType ?? '')
  return match?.[1]?.trim().toLowerCase()
}

/** The WHATWG-encoding-standard labels that all mean UTF-8. */
const UTF8_LABELS: ReadonlySet<string> = new Set([
  'unicode-1-1-utf-8', 'unicode11utf8', 'unicode20utf8', 'unicode-2-0-utf-8',
  'x-unicode20utf8', 'utf-8', 'utf8',
])

/**
 * Build a `TextDecoder` for the declared charset, falling back to UTF-8 when
 * none is declared. A label `TextDecoder` rejects as a whole — a malformed
 * declaration such as `utf-8,gbk` — recovers only when one of its comma- or
 * whitespace-separated labels means UTF-8 (a fatal decoder, so invalid bytes
 * surface instead of corrupting the text); any other label throws
 * {@link WebError} `WEB_UNSUPPORTED_CONTENT_TYPE` — better to fail loudly than
 * return mojibake.
 *
 * @param charset - the declared charset label (from {@link parseCharset}), or
 *   `undefined` to default to UTF-8.
 * @returns a decoder for the declared (or defaulted) encoding.
 */
export function decoderForCharset(charset: string | undefined): TextDecoder {
  if (charset === undefined) return new TextDecoder('utf-8')
  try {
    return new TextDecoder(charset)
  } catch (error: unknown) {
    const hasUtf8Label = charset
      .split(/[,\s]+/)
      .some(label => UTF8_LABELS.has(label.trim().toLowerCase().replaceAll('_', '-')))
    if (hasUtf8Label) return new TextDecoder('utf-8', { fatal: true })
    throw new WebError(`unsupported charset "${charset}"`, 'WEB_UNSUPPORTED_CONTENT_TYPE', { cause: error })
  }
}

function stripIpv6Brackets(address: string): string {
  return address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address
}
