/**
 * The one way the gate asks the network authority for a token: a permit for the request at hand, a best-effort
 * offline lease for the same request, and a held lease when the root cannot be reached.
 * @module @deepseek-ai/dsh-network-gate/permit
 */

import type { NetworkAuthority } from '@deepseek-ai/dsh-network-authority'
import {
  NetworkError,
  resourceDigestOf,
  retryOf,
  type AuthorizationInput,
  type ConsumeExpectation,
  type NetworkNodeId,
  type NetworkRejection,
} from '@deepseek-ai/dsh-network-governance'

/** The HTTP header a forwarded call carries its network token in. */
export const PERMIT_HEADER = 'x-dsh-network-permit'

/** What the authority issued for one data request, or why it refused it. */
type TokenAnswer =
  | { readonly kind: 'token'; readonly token: unknown }
  | { readonly kind: 'rejected'; readonly rejection: NetworkRejection }

/**
 * This instance's node id while a network is registered here.
 * A governed authority always holds one: the root record names the root, a node record names the node.
 * @param authority - the authority of a governed home.
 * @returns the node id this home acts as.
 */
export function selfOf(authority: NetworkAuthority): NetworkNodeId {
  return authority.self as NetworkNodeId
}

/**
 * What an executor presents for the operation a token was issued for.
 * @param input - the request the token answers.
 * @param executorId - the node that runs the operation.
 * @returns the expectation the token must be bound to.
 */
export function expectationOf(input: Pick<AuthorizationInput, 'actorId' | 'action' | 'resource'>, executorId: NetworkNodeId): ConsumeExpectation {
  return { executorId, actorId: input.actorId, action: input.action, resourceDigest: resourceDigestOf(input.resource) }
}

/**
 * Obtain the root's token for one data request.
 * A permit is the token. After a permit the gate also asks for an offline lease for the same request, best effort:
 * the root issues leases only for a configured term, and a refusal there leaves the permit in force. When the root
 * cannot be reached the gate answers the lease this home still holds for the same request, or the refusal.
 * @param authority - the authority of a governed home.
 * @param input - the request and the approvals it carries.
 * @param executorId - the node that will execute the request.
 * @returns the token to present, or the typed rejection.
 * @throws any failure of the authority that is not one of its own refusals.
 */
export async function askToken(authority: NetworkAuthority, input: AuthorizationInput, executorId: NetworkNodeId): Promise<TokenAnswer> {
  const permit = await answered(() => authority.authorize(input, { executorId }))
  if ('rejection' in permit) {
    if (permit.rejection.reason !== 'AUTHORITY_UNAVAILABLE') return { kind: 'rejected', rejection: permit.rejection }
    const lease = authority.heldLease(expectationOf(input, executorId), Date.now())
    return lease === undefined ? { kind: 'rejected', rejection: permit.rejection } : { kind: 'token', token: lease }
  }
  await answered(() => authority.lease(input, { executorId }))
  return { kind: 'token', token: permit.permit }
}

/**
 * Run one call on the authority. Its typed refusal comes back as it is, and a `NetworkError` it raises instead of
 * answering comes back as the same typed refusal; any other failure is a defect and propagates.
 * @param call - one call on the authority.
 * @returns the call's answer, or the refusal it raised.
 */
async function answered<T extends object>(call: () => Promise<T>): Promise<T | { readonly rejection: NetworkRejection }> {
  try {
    return await call()
  } catch (error) {
    if (!(error instanceof NetworkError)) throw error
    return { rejection: { reason: error.reason, retry: retryOf(error.reason), detail: error.detail } }
  }
}
