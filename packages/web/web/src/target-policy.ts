/**
 * The target hygiene every fetch provider applies before it dispatches a URL:
 * the parse, scheme, and embedded-credential rules and the literal
 * public-address classification. The local HTTP provider composes these with
 * DNS policy and its pinned transport; a remote provider, which hands the
 * target to a service that resolves it, applies {@link assertPublicTarget} so
 * an obviously non-public target never leaves for that service.
 * @module @deepseek-ai/dsh-web
 */

import { isIP } from 'node:net'
import { WebError } from './types.ts'

const NON_PUBLIC_IPV4_RANGES: readonly (readonly [number, number])[] = [
  [0x00000000, 8],
  [0x0a000000, 8],
  [0x64400000, 10],
  [0x7f000000, 8],
  [0xa9fe0000, 16],
  [0xac100000, 12],
  [0xc0000000, 24],
  [0xc0000200, 24],
  [0xc01fc400, 24],
  [0xc034c100, 24],
  [0xc0586300, 24],
  [0xc0a80000, 16],
  [0xc0af3000, 24],
  [0xc6120000, 15],
  [0xc6336400, 24],
  [0xcb007100, 24],
  [0xe0000000, 4],
  [0xf0000000, 4],
]

const NON_PUBLIC_IPV6_RANGES: readonly (readonly [bigint, number])[] = [
  [0n, 96],
  [0xffffn << 32n, 96],
  [1n << 120n, 64],
  [0x2001n << 112n, 23],
  [(0x2001n << 112n) | (0x2n << 96n), 48],
  [(0x2001n << 112n) | (0x10n << 96n), 28],
  [(0x2001n << 112n) | (0x20n << 96n), 28],
  [0x20010db8n << 96n, 32],
  [0x64ff9bn << 96n, 96],
  [0x64ff9b0001n << 80n, 48],
  [0x3fffn << 112n, 20],
  [0xfc00n << 112n, 7],
  [0xfe80n << 112n, 10],
  [0xfec0n << 112n, 10],
  [0xff00n << 112n, 8],
]

/**
 * Parse a fetch target and enforce the transport hygiene every provider
 * applies before any dispatch: http(s) only and no embedded credentials.
 * Returns the parsed `URL`.
 * @param input - the raw URL string from the fetch request.
 * @returns the parsed `URL`.
 * @throws {@link WebError} `WEB_INVALID_URL` for an unparseable or non-http(s) input, `WEB_BLOCKED_URL` for embedded credentials.
 */
export function parseHttpUrl(input: string): URL {
  let url: URL
  try {
    url = new URL(input)
  } catch (error: unknown) {
    throw new WebError(`invalid URL: ${input}`, 'WEB_INVALID_URL', { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError(`unsupported URL scheme "${url.protocol}" (only http and https are allowed)`, 'WEB_INVALID_URL')
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new WebError('credentials in URLs are not allowed', 'WEB_BLOCKED_URL')
  }
  return url
}

/**
 * Refuse a target that is obviously non-public without resolving it: a
 * non-public address literal or a `localhost` name. The remote service that
 * resolves the target owns the rest of the network policy; this is the local
 * floor that keeps such a target from leaving for that service at all.
 * @param url - the target {@link parseHttpUrl} accepted.
 * @throws {@link WebError} `WEB_BLOCKED_URL` for a non-public literal or a `localhost` name.
 */
export function assertPublicTarget(url: URL): void {
  const hostname = stripIpv6Brackets(url.hostname)
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new WebError(`non-public host "${hostname}" is not allowed`, 'WEB_BLOCKED_URL')
  }
  if (isIP(hostname) !== 0 && !isPublicIp(hostname)) {
    throw new WebError(`non-public IP address "${hostname}" is not allowed`, 'WEB_BLOCKED_URL')
  }
}

/**
 * Return whether an IPv4 or IPv6 address is globally routable.
 * IPv4-mapped IPv6 addresses are rejected even when their embedded IPv4 address
 * would otherwise be public.
 * @param address - an unbracketed IPv4 or IPv6 address.
 * @returns `true` only for an address outside the non-public ranges.
 */
export function isPublicIp(address: string): boolean {
  const normalized = stripIpv6Brackets(address)
  const family = isIP(normalized)
  if (family === 4) {
    const value = parseIpv4(normalized)
    return !NON_PUBLIC_IPV4_RANGES.some(range => matchesIpv4Range(value, range))
  }
  if (family === 6) {
    const value = parseIpv6(normalized)
    return !NON_PUBLIC_IPV6_RANGES.some(range => matchesIpv6Range(value, range))
  }
  return false
}

function stripIpv6Brackets(address: string): string {
  return address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address
}

/**
 * Fold one `isIP`-validated dotted-quad IPv4 address into its 32-bit value.
 * @param address - a literal IPv4 address (`isIP(address) === 4`).
 * @returns the address as one unsigned 32-bit integer.
 */
function parseIpv4(address: string): number {
  return address.split('.').reduce((value, octet) => value * 256 + Number(octet), 0)
}

/**
 * Fold one `isIP`-validated IPv6 address (full, `::`-compressed, or with an
 * embedded IPv4 tail) into its 128-bit value.
 * @param address - a literal IPv6 address (`isIP(address) === 6`).
 * @returns the address as one unsigned 128-bit integer.
 */
function parseIpv6(address: string): bigint {
  const sections = address.toLowerCase().split('::')
  const left = parseIpv6Sections(sections[0] ? sections[0].split(':') : [])
  const right = parseIpv6Sections(sections[1] ? sections[1].split(':') : [])
  const missing = 8 - left.length - right.length
  const words = [...left, ...new Array<number>(missing).fill(0), ...right]
  return words.reduce((value, word) => (value << 16n) | BigInt(word), 0n)
}

/**
 * Fold the colon sections of one half of a validated IPv6 address; the final
 * section may be an embedded dotted-quad IPv4 address.
 * @param sections - colon-separated hex sections, at most one trailing IPv4.
 * @returns the sections as 16-bit words, an embedded IPv4 as its two words.
 */
function parseIpv6Sections(sections: string[]): number[] {
  const words: number[] = []
  for (const section of sections) {
    if (section.includes('.')) {
      const ipv4 = parseIpv4(section)
      words.push(ipv4 >>> 16, ipv4 & 0xffff)
      continue
    }
    words.push(Number.parseInt(section, 16))
  }
  return words
}

function matchesIpv4Range(value: number, [network, prefixLength]: readonly [number, number]): boolean {
  const mask = (0xffffffff << (32 - prefixLength)) >>> 0
  return (value & mask) === (network & mask)
}

function matchesIpv6Range(value: bigint, [network, prefixLength]: readonly [bigint, number]): boolean {
  const mask = ((1n << BigInt(prefixLength)) - 1n) << BigInt(128 - prefixLength)
  return (value & mask) === network
}
