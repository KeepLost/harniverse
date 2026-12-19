/** Registry of the peer call gates: at most one gate per Harness home, installed by the plugin that governs that home. */

import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { PeerLink, PeerLinkConsent, PeerTarget } from '@deepseek-ai/dsh-peer-protocol'
import type { PeerUseMethod, PeerUseResource } from '@deepseek-ai/dsh-peer-protocol'

/** The decisions a governed home makes about the business calls and the links of its peer targets. */
export interface PeerCallGate {
  /** This home is governed: business calls need a link and a permit. */
  readonly linkRequired: boolean
  /**
   * Obtain the root's permit for one use; rejects with PeerError.
   * @param use - the target addressed, the business method, and the canonical description the permit binds.
   * @returns the permit to attach to the request.
   * @throws a {@link PeerError} with `GOVERNANCE_DENIED` carrying the network rejection, or with `AUTHORITY_UNAVAILABLE`.
   */
  authorize(use: { readonly target: PeerTarget; readonly method: PeerUseMethod; readonly resource: PeerUseResource }): Promise<unknown>
  /**
   * A new link was just established with this target; the gate registers it at the root. Best effort: a rejection is
   * swallowed by the caller.
   * @param link - the open link both endpoints consented to.
   * @param counter - the accepting endpoint's countersignature.
   */
  linkOpened?(link: PeerLink, counter: PeerLinkConsent): Promise<void>
}

/** The installed gates, keyed by the resolved home they govern. */
const gates = new Map<string, PeerCallGate>()

/**
 * Install the peer call gate of one home, replacing any gate already registered for it.
 * @param home - Harness home the gate governs; relative and absolute spellings of one home agree.
 * @param gate - the gate a governed home answers business calls and new links through.
 * @returns the gate's disposer; it removes the gate only while this installation is still the registered one.
 */
export function installPeerCallGate(home: string, gate: PeerCallGate): () => void {
  const key = resolveDshHome(home)
  gates.set(key, gate)
  return () => {
    if (gates.get(key) === gate) gates.delete(key)
  }
}

/**
 * Read the peer call gate of one home.
 * @param home - Harness home the call names.
 * @returns the installed gate, or `undefined` for an ungoverned home.
 */
export function peerCallGateFor(home: string): PeerCallGate | undefined {
  return gates.get(resolveDshHome(home))
}
