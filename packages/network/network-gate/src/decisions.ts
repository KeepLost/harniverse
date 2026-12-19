/**
 * The local copies of a peer link the root closed: the accepting side's stored link and the initiating side's stored
 * target close with the root's decision.
 * @module @deepseek-ai/dsh-network-gate/decisions
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-network-authority'
import type { SignedDecision } from '@deepseek-ai/dsh-network-governance'
import { closePeerTargetLink } from '@deepseek-ai/dsh-peer-client'
import type {} from '@deepseek-ai/dsh-peer-host'
import { PeerError } from '@deepseek-ai/dsh-peer-protocol'

/**
 * Close this home's copies of the peer link a decision closed, when this instance is one of its endpoints.
 * The accepting copy closes through the peer host and the initiating copy through the target store; a store that
 * holds nothing for the other endpoint is this end's absence, not a failure. Any other failure is reported and never
 * reaches the emitter of the decision.
 * @param ctx - owning Cordis Context, where the network authority and the peer host are optional services.
 * @param home - the Harness home of the initiating side's target store.
 * @param record - the decision the authority published.
 */
export async function closeLocalLinks(ctx: Context, home: string, record: SignedDecision): Promise<void> {
  const { delta } = record.decision
  if (delta.kind !== 'peerLink.closed') return
  const self = ctx.get('networkAuthority')?.self
  const { link } = delta
  if (self === undefined || (link.left !== self && link.right !== self)) return
  const other = link.left === self ? link.right : link.left
  try {
    await ctx.get('peerHost')?.closeLink(link.linkId)
  } catch (error) {
    ctx.logger.warn(`network-gate: the accepting copy of peer link ${link.linkId} did not close (${failureOf(error)})`)
  }
  try {
    await closePeerTargetLink(home, other, self, new Date())
  } catch (error) {
    // Swallows the absence of a stored target only: this end never initiated toward the other endpoint.
    if (!(error instanceof PeerError && error.reason === 'RECORD_NOT_FOUND')) {
      ctx.logger.warn(`network-gate: the initiating copy of peer link ${link.linkId} did not close (${failureOf(error)})`)
    }
  }
}

/** The closed reason of a peer failure and the class of any other, without any message content. */
function failureOf(error: unknown): string {
  return error instanceof PeerError ? error.reason : error instanceof Error ? error.name : 'a value that is not an Error'
}
