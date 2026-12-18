/**
 * The peer call gate of one home: the business peer calls a governed home sends ride a link the root knows and a
 * permit the root issued, and a link a governed home just established is submitted to the root.
 * @module @deepseek-ai/dsh-network-gate/peer-gate
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-network-authority'
import type { AuthorizationInput, NetworkNodeId, NetworkPeerLinkId, PeerOpenOperation } from '@deepseek-ai/dsh-network-governance'
import type { PeerCallGate } from '@deepseek-ai/dsh-peer-client'
import { PeerError } from '@deepseek-ai/dsh-peer-protocol'
import { askToken, selfOf } from './permit.ts'

/**
 * Build the peer call gate of the home `ctx` serves.
 * Every answer reads the mounted authority at call time, so a home that registers its network while the plugin is
 * mounted is governed from that moment on. A home bound to no network keeps the legacy peer behaviour: it requires
 * no link, obtains no permit, and registers no link.
 * @param ctx - owning Cordis Context, where the network authority is an optional service.
 * @returns the gate peer-client consults.
 */
export function createPeerCallGate(ctx: Context): PeerCallGate {
  return {
    get linkRequired(): boolean {
      const authority = ctx.get('networkAuthority')
      return authority !== undefined && authority.governed
    },
    async authorize(use) {
      const authority = ctx.get('networkAuthority')
      if (authority === undefined || !authority.governed) return undefined
      const peer = use.target.targetInstanceId as NetworkNodeId
      const input: AuthorizationInput = {
        actorId: selfOf(authority), action: 'peer.use', targets: [{ kind: 'node', id: peer }], resource: use.resource, approvals: [],
      }
      const answer = await askToken(authority, input, peer)
      if (answer.kind === 'token') return answer.token
      const { reason, detail } = answer.rejection
      if (reason === 'AUTHORITY_UNAVAILABLE') throw new PeerError('AUTHORITY_UNAVAILABLE', detail)
      throw new PeerError('GOVERNANCE_DENIED', `${reason}: ${detail}`)
    },
    async linkOpened(link, counter) {
      const authority = ctx.get('networkAuthority')
      if (authority === undefined || !authority.governed) return
      const operation: PeerOpenOperation = {
        type: 'peer.open',
        linkId: link.linkId as NetworkPeerLinkId,
        left: link.left as NetworkNodeId,
        right: link.right as NetworkNodeId,
        basis: 'root',
        approvals: [],
        consent: { endpointId: counter.instanceId as NetworkNodeId, expiresAt: counter.expiresAt, signature: counter.signature },
      }
      try {
        await authority.command(operation)
      } catch {
        // Swallows the root's refusal and an unreachable root only: the link is already durable on both sides.
      }
    },
  }
}
