/**
 * The active outbound policy and the answers read from it.
 *
 * Every routing consumer — the process `fetch`, the installed dispatcher, the web-fetch transport —
 * asks here, so an install or an override lands for all of them at once. The module imports no
 * transport, which is what lets the transport modules read the policy without an import cycle.
 * @module @deepseek-ai/dsh-http-proxy/route
 */

import {
  explicitlyBypasses,
  proxyForUrl,
  type ProxyPolicy,
} from './policy.ts'

/**
 * How this process must send one request.
 *
 * A caller that branches on the answer builds its transport from the returned proxy URL, so the
 * route and the hop cannot disagree after an install or disposal lands between two separate reads.
 * The proxied arm carries no transport of its own: the one shared tunnel builder serves every
 * native consumer, so no caller can send a proxied request some other way.
 */
export type ProxyRoute =
  | { readonly proxied: true; readonly proxy: string }
  | { readonly proxied: false }

/** A route that sends nothing through a proxy, shared because it carries no per-request state. */
const DIRECT_ROUTE: ProxyRoute = { proxied: false }

/** The active policy, or `undefined` until one is installed. Process-wide, like the dispatcher that routes by it. */
let active: ProxyPolicy | undefined

/**
 * The policy every route is answered from.
 *
 * @returns the active policy, or `undefined` while none is installed.
 */
export function activePolicy(): ProxyPolicy | undefined {
  return active
}

/**
 * Make `policy` the one every route is answered from.
 *
 * @param policy - the policy an install or an override settled on, or `undefined` while none is active.
 */
export function activatePolicy(policy: ProxyPolicy | undefined): void {
  active = policy
}

/**
 * Decide how to send one request, answering from a single read of the active policy.
 *
 * @param url - the request URL.
 * @returns the proxied route with its proxy URL, or the direct route.
 */
export function proxyRouteFor(url: URL): ProxyRoute {
  const policy = active
  if (policy === undefined) return DIRECT_ROUTE
  const proxy = proxyForUrl(policy, url)
  return proxy === undefined ? DIRECT_ROUTE : { proxied: true, proxy }
}

/**
 * Whether the active policy's bypass list explicitly names one destination — the operator's entry,
 * not this package's loopback floor and not `*`. A consumer whose direct path is otherwise
 * public-only (`dsh-web-fetch-http`) reads this as the operator's opt-in for that destination,
 * so naming `10.0.0.0/8` or `.corp.internal` under `no_proxy` also permits fetching there while
 * everything un-named keeps its default scope.
 *
 * @param url - the request URL.
 * @returns true when an operator-written bypass entry covers the URL; false when nothing is installed.
 */
export function operatorBypassed(url: URL): boolean {
  const policy = active
  return policy === undefined ? false : explicitlyBypasses(policy.noProxy, url)
}
