/** Network destinations a `rest.call` rule names: a normalized origin, an optional HTTP method, and an optional path-segment prefix. */
import { NetworkError } from './errors.ts'

const DEFAULT_PORTS: Readonly<Record<string, string>> = { 'http:': '80', 'https:': '443' }
const METHOD = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u

/**
 * Normalize one absolute origin.
 * @param value - the origin as written on the wire or in configuration.
 * @returns the lowercase scheme and host, with a port only when it is not the scheme's default.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for anything that is not a bare HTTP or HTTPS origin.
 */
export function normalizeOrigin(value: string): string {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new NetworkError('INVALID_COMMAND', 'an endpoint is an absolute origin')
  }
  const bare = parsed.protocol === 'http:' || parsed.protocol === 'https:'
  if (!bare || parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new NetworkError('INVALID_COMMAND', 'an endpoint is a bare http or https origin without a path')
  }
  const port = parsed.port === '' || parsed.port === DEFAULT_PORTS[parsed.protocol] ? '' : `:${parsed.port}`
  return `${parsed.protocol}//${parsed.hostname}${port}`
}

/**
 * Normalize one path-segment prefix.
 * @param value - the prefix as written.
 * @returns the prefix unchanged: a leading slash and no trailing slash, except for the root `/`.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for a prefix that is not a clean path prefix.
 */
export function normalizePrefix(value: string): string {
  const clean = value.startsWith('/') && !value.includes('?') && !value.includes('#') && !value.includes('\\')
    && !value.includes('//') && (value.length === 1 || !value.endsWith('/'))
  if (value.length === 0 || value.length > 2048 || !clean) {
    throw new NetworkError('INVALID_COMMAND', 'a path prefix starts with a slash and carries no query, fragment, or trailing slash')
  }
  return value
}

/**
 * Normalize one concrete request path.
 * @param value - the path as requested.
 * @returns the path unchanged.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for an empty path, one without a leading slash, or one
 *   carrying a query or fragment.
 */
export function normalizePath(value: string): string {
  if (value.length === 0 || value.length > 2048 || !value.startsWith('/') || value.includes('?') || value.includes('#') || value.includes('\\')) {
    throw new NetworkError('INVALID_COMMAND', 'a request path starts with a slash and carries no query or fragment')
  }
  return value
}

/**
 * Normalize one HTTP method.
 * @param value - the method as written.
 * @returns the uppercase method.
 * @throws a {@link NetworkError} with `INVALID_COMMAND` for an empty string or a non-token.
 */
export function normalizeMethod(value: string): string {
  const upper = value.toUpperCase()
  if (upper.length === 0 || upper.length > 32 || !METHOD.test(upper)) {
    throw new NetworkError('INVALID_COMMAND', 'a method is an HTTP token')
  }
  return upper
}

/**
 * Test whether one path-segment prefix covers one path.
 * `/x` covers `/x` and `/x/y`, never `/xyz`.
 * @param prefix - the covering prefix.
 * @param path - the request path, starting with a slash.
 * @returns whether the path lies inside the prefix.
 */
export function prefixCovers(prefix: string, path: string): boolean {
  if (prefix === '/') return true
  return path === prefix || path.startsWith(`${prefix}/`)
}
