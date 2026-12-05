/**
 * The outbound HTTP transport of DeepSeek Harness, carried natively in Harniverse: the one `fetch`
 * a process sends with, and the proxy policy that routes it.
 *
 * Node's built-in `fetch` ignores `HTTP_PROXY` and friends, refuses the ports the Fetch standard
 * reserves for other protocols, and reads its dispatcher through a symbol any imported `undici` can
 * redefine — none of which a server-side harness can afford. The launcher therefore resolves one
 * policy from the launch environment and mounts {@link policyFetch} as the process `fetch`: LLM
 * adapters, web search, provider SDKs, and any plain `fetch()` caller are covered without touching
 * their code, and `WebSocket` upgrades keep the policy through the dispatcher symbol.
 *
 * This is a library, not a plugin: transport policy has one answer per process, so there is nothing
 * for a composition to mount, swap, or scope.
 *
 * One resolver, one tunnel: `requestViaProxy` is the single way a proxied request is spoken, so the
 * process `fetch`, the installed dispatcher, `dsh-web-fetch-http`, and any later native consumer
 * cannot disagree.
 * @module @deepseek-ai/dsh-http-proxy
 */

export {
  clearedProxyEnv,
  installOutboundTransport,
  installProxyFromEnvironment,
  setProxyOverride,
} from './install.ts'
export { createPolicyFetch, installPolicyFetch, policyFetch, type FetchTimeouts, type PolicyFetchInit } from './fetch.ts'
export { operatorBypassed, proxyRouteFor, type ProxyRoute } from './route.ts'
export {
  requestViaProxy,
  type DispatchHandlers,
  type DispatchOptions,
  type Dispatcher,
  type ProxyHop,
  type ProxyRequestOptions,
} from './dispatcher.ts'
export { policyFromManual, type EnvLookup, type ProxyPolicy } from './policy.ts'
