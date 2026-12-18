/**
 * The outbound policy seam: one process-wide policy, consulted inside every operation that sends
 * bytes — each hop of the process `fetch`, every transport of the proxy dispatcher, the dispatcher
 * behind the symbol a `WebSocket` upgrade resolves through, and the guest egress relay of a local
 * micro-VM world — and the scope of the run a request is made for.
 *
 * The seam decides nothing. With no policy set every send runs exactly as it runs without this
 * module: nothing is asked and no dispatcher is layered. A composition that governs outbound
 * traffic sets a policy and disposes it.
 * @module @deepseek-ai/dsh-http-proxy/outbound
 */

import {
  replaceOutboundPolicy,
  type OutboundPolicy,
} from './admit.ts'
import { syncOutboundDispatcher } from './install.ts'

export {
  currentOutboundScope,
  OutboundDeniedError,
  outboundPolicy,
  runWithOutboundScope,
  type OutboundDecision,
  type OutboundPolicy,
  type OutboundRequest,
  type OutboundScope,
} from './admit.ts'

/**
 * Make `policy` the one every send asks, or clear the policy that is set.
 *
 * Setting a policy also puts its layer behind the global-dispatcher symbol when no proxy dispatcher
 * is installed there, so a `WebSocket` upgrade is judged as every other send is. Clearing the policy
 * takes that layer away and restores the dispatcher that was there before it. A proxy dispatcher an
 * installed proxy policy put behind the symbol is never touched: it judges every dispatch itself.
 *
 * @param policy - the policy to set, or `null` for none.
 * @returns a disposer restoring the policy that was set before, and the dispatcher symbol with it;
 *   a second run of it changes nothing.
 */
export function setOutboundPolicy(policy: OutboundPolicy | null): () => void {
  const previous = replaceOutboundPolicy(policy ?? undefined)
  syncOutboundDispatcher()
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    replaceOutboundPolicy(previous)
    syncOutboundDispatcher()
  }
}
