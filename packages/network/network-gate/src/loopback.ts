/** The destinations that are this host itself, which a network never sits between. */

/**
 * Whether a destination is loopback: the IPv4 loopback block, `localhost`, or the IPv6 loopback, bracketed as a URL
 * writes its hostname or bare as a dial names its host.
 * @param host - a URL hostname or a dial host.
 * @returns whether the destination is this host.
 */
export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '[::1]' || host === '::1' || /^127\.\d+\.\d+\.\d+$/u.test(host)
}
