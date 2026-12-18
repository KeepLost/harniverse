/**
 * Proxy installation: the half of this package that swaps what a process sends with. It owns the
 * global-dispatcher symbol Node's `WebSocket` resolves through, mounts the process `fetch`, and
 * records which policy is active.
 *
 * Harniverse carries this natively — Node bundles no importable `undici` — so the installed
 * dispatcher is {@link ProxyDispatcher} and the swap happens through the dispatcher symbol itself.
 * Every change behind the symbol ends with {@link syncOutboundDispatcher}, which keeps the outbound
 * policy's own layer there exactly while a policy is set and no proxy dispatcher is installed.
 * @module @deepseek-ai/dsh-http-proxy/install
 */

import {
  GLOBAL_DISPATCHER_SYMBOL,
  PolicyDispatcher,
  ProxyDispatcher,
  type Dispatcher,
} from './dispatcher.ts'
import { outboundPolicy } from './admit.ts'
import {
  DIRECT_POLICY,
  resolveProxyPolicy,
  PROXY_ENV_NAMES,
  type EnvLookup,
  type ProxyPolicy,
} from './policy.ts'
import { installPolicyFetch } from './fetch.ts'
import { activatePolicy, activePolicy } from './route.ts'

/** The dispatcher installed with {@link activatePolicy}, so a route can hand back the one already routing. */
let installed: ProxyDispatcher | undefined

/** The policy the launch environment resolved to; the target a `null` override restores. */
let launchPolicy: ProxyPolicy | undefined

/** The dispatcher the launch install left, kept open so a `null` override can remount it unchanged. */
let launchAgent: ProxyDispatcher | undefined

/** The global dispatcher before the launch install — usually Node's own default, restored on direct overrides. */
let launchDelegate: Dispatcher | undefined

/** The dispatcher behind the symbol now; `undefined` is Node's own internal default. */
function currentGlobalDispatcher(): Dispatcher | undefined {
  const value = (globalThis as Record<symbol, unknown>)[GLOBAL_DISPATCHER_SYMBOL]
  /* v8 ignore next -- Node normally exposes a dispatcher after fetch boot. */
  return value === undefined ? undefined : value as Dispatcher
}

/** Install `dispatcher` as the global one `fetch` resolves; `undefined` restores Node's default. */
function setGlobalDispatcher(dispatcher: Dispatcher | undefined): void {
  /* v8 ignore next -- Node exposes its default dispatcher from process boot and re-materializes
     the symbol after a deletion, so the clearing arm only undoes a symbol the outbound policy's
     layer created where no dispatcher was in place; a process that already read its dispatcher,
     as every test process has, never shows that arm. */
  if (dispatcher === undefined) Reflect.deleteProperty(globalThis, GLOBAL_DISPATCHER_SYMBOL)
  else (globalThis as Record<symbol, unknown>)[GLOBAL_DISPATCHER_SYMBOL] = dispatcher
}

/**
 * The dispatcher an install stands on, with the outbound policy's own layer left out. The layer is
 * put behind the symbol and taken away again on its own; what displaces it must remember what was
 * beneath it.
 * @param dispatcher - the dispatcher behind the symbol now.
 * @returns the dispatcher without the policy layer, which is `dispatcher` itself when it is none.
 */
function withoutPolicyLayer(dispatcher: Dispatcher | undefined): Dispatcher | undefined {
  return dispatcher instanceof PolicyDispatcher ? dispatcher.delegate : dispatcher
}

/**
 * Put the outbound policy's layer in step with the dispatcher symbol. While a policy is set and no
 * proxy dispatcher is installed, {@link PolicyDispatcher} stands behind the symbol: it is the only
 * thing between a `WebSocket` upgrade and the network. An installed proxy dispatcher judges every
 * dispatch itself and needs no layer beneath it, and a cleared policy takes the layer away,
 * restoring the dispatcher the layer displaced.
 */
export function syncOutboundDispatcher(): void {
  const current = currentGlobalDispatcher()
  const layer = current instanceof PolicyDispatcher ? current : undefined
  if (outboundPolicy() === undefined || installed !== undefined) {
    if (layer !== undefined) setGlobalDispatcher(layer.delegate)
    return
  }
  if (layer === undefined) setGlobalDispatcher(new PolicyDispatcher(current))
}

/**
 * Route this process's outbound HTTP through `policy`.
 *
 * Requests are covered by the mounted `policyFetch`, which reads the policy per hop; installing
 * replaces the dispatcher behind the symbol as well, so every `WebSocket` upgrade follows the
 * policy without knowing this package exists. A policy that proxies nothing installs nothing:
 * with no proxy exported, no proxy dispatcher stands behind the symbol. The process environment is
 * never rewritten — children get the user's own variables or none (see {@link clearedProxyEnv}),
 * never a normalization derived here.
 *
 * @param policy - the resolved policy to install.
 * @returns a disposer restoring the previous dispatcher and policy, then closing the agent.
 */
function installGlobalProxy(policy: ProxyPolicy): Promise<() => Promise<void>> {
  const previousPolicy = activePolicy()
  if (policy.source === 'none') {
    // A direct policy mounted over an installed one must actually stop proxying. Recording the policy
    // alone would leave the previous dispatcher as the global one, so a plain `fetch()` would keep
    // tunnelling while `proxyRouteFor()` reported a direct connection — and a layer meant to switch
    // proxying off would be a silent no-op. With nothing installed there is nothing to displace.
    if (previousPolicy === undefined) {
      activatePolicy(policy)
      return Promise.resolve(() => {
        activatePolicy(previousPolicy)
        return Promise.resolve()
      })
    }
    const previousInstalled = installed
    // The dispatcher the proxied install displaced is the direct one this window restores — Node's
    // own default when there was none, which is exactly the pre-install behavior.
    setGlobalDispatcher(previousInstalled?.delegate)
    activatePolicy(policy)
    installed = undefined
    syncOutboundDispatcher()
    return Promise.resolve(() => {
      setGlobalDispatcher(previousInstalled)
      activatePolicy(previousPolicy)
      installed = previousInstalled
      syncOutboundDispatcher()
      return Promise.resolve()
    })
  }
  const previousDispatcher = withoutPolicyLayer(currentGlobalDispatcher())
  const previousInstalled = installed
  const agent = new ProxyDispatcher(policy, previousDispatcher)
  setGlobalDispatcher(agent)
  activatePolicy(policy)
  installed = agent
  syncOutboundDispatcher()
  return Promise.resolve(async () => {
    setGlobalDispatcher(previousDispatcher)
    activatePolicy(previousPolicy)
    installed = previousInstalled
    syncOutboundDispatcher()
    await agent.close()
  })
}

/**
 * Resolve this process's proxy policy from `env` and install it.
 *
 * Resolution, reporting, and installation are one operation because no caller needs them apart: the
 * launcher does all three in sequence before the first plugin mounts, and a policy resolved but not
 * installed routes nothing.
 *
 * A value the environment supplies but this package cannot use is reported and skipped rather than
 * thrown: the variable may have been exported for another tool, and a proxy the harness cannot use
 * must not stop the agent from starting.
 *
 * @param env - the launch environment, whose own layering already prefers real variables over `.env` files.
 * @param report - receives one message per rejected value, in the order the values were considered.
 * @returns a disposer restoring the previous dispatcher, policy, and environment.
 */
export async function installProxyFromEnvironment(
  env: EnvLookup,
  report: (message: string) => void,
): Promise<() => Promise<void>> {
  const { policy, diagnostics } = resolveProxyPolicy(env)
  for (const diagnostic of diagnostics) report(diagnostic.message)
  const preLaunch = withoutPolicyLayer(currentGlobalDispatcher())
  const dispose = await installGlobalProxy(policy)
  launchDelegate = preLaunch
  launchPolicy = policy
  launchAgent = installed
  return async () => {
    await dispose()
    launchDelegate = undefined
    launchPolicy = undefined
    launchAgent = undefined
  }
}

/**
 * Mount the whole outbound transport of a process from `env`: the proxy policy, installed for the
 * upgrades Node's `WebSocket` still routes through the dispatcher symbol, and the `fetch` every
 * later caller in the process sends with. The launcher calls it before the first plugin mounts;
 * nothing needs the two halves apart.
 *
 * @param env - the launch environment, whose own layering already prefers real variables over `.env` files.
 * @param report - receives one message per rejected value, in the order the values were considered.
 * @returns a disposer restoring the `fetch` that was in place, the previous dispatcher, policy, and environment.
 */
export async function installOutboundTransport(
  env: EnvLookup,
  report: (message: string) => void,
): Promise<() => Promise<void>> {
  const restoreFetch = installPolicyFetch()
  const disposePolicy = await installProxyFromEnvironment(env, report)
  return async () => {
    restoreFetch()
    await disposePolicy()
  }
}

/**
 * Switch the process-wide proxy policy after launch — the runtime half of the network-proxy
 * settings page. `null` restores the launch environment's policy exactly (direct when launch
 * exported nothing); a policy whose source is `none` uninstalls to the pre-launch dispatcher.
 *
 * The launch-installed dispatcher is never closed here, only unmounted — a later `null` override
 * remounts the very agent, sockets and all. A superseded runtime dispatcher is closed once no
 * route can reach it.
 *
 * @param policy - the policy to route by, or `null` for the launch policy.
 * @returns after the swap settles and a superseded runtime agent has closed.
 */
export async function setProxyOverride(policy: ProxyPolicy | null): Promise<void> {
  const next = policy ?? launchPolicy ?? DIRECT_POLICY
  const previousAgent = installed
  if (next.source === 'none') {
    setGlobalDispatcher(launchDelegate)
    activatePolicy(next)
    installed = undefined
  } else {
    const agent = new ProxyDispatcher(next, launchDelegate)
    setGlobalDispatcher(agent)
    activatePolicy(next)
    installed = agent
  }
  syncOutboundDispatcher()
  if (previousAgent !== undefined && previousAgent !== launchAgent) await previousAgent.close()
}

/**
 * The environment overlay that removes every proxy name from a spawned child.
 *
 * The scrubbed child base is isolated from the user's network routing, and a harness that replays
 * a recorded session must reach its own fixture server, not the proxy a developer or a CI runner
 * exported; `undefined` is how a spawn removes a name it inherits. The full-access base keeps the
 * user's own `process.env` spellings, which this package never rewrites.
 *
 * @returns one entry per proxy name, each `undefined`.
 */
export function clearedProxyEnv(): Record<string, undefined> {
  return Object.fromEntries(PROXY_ENV_NAMES.map(name => [name, undefined]))
}
