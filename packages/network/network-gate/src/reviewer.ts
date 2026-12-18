/**
 * The gateway reviewer of a governed home: a forwarded business call must carry a network permit the root issued for
 * exactly that call, and a presented permit is always spent with the invocation it admits.
 * @module @deepseek-ai/dsh-network-gate/reviewer
 */

import type { Context } from '@deepseek-ai/cordis'
import { TypertGatewayError, type InvokeRemoteRequest, type TypertGatewayReviewer } from '@deepseek-ai/dsh-api-gateway'
import type {} from '@deepseek-ai/dsh-network-authority'
import { NetworkError, type NetworkNodeId } from '@deepseek-ai/dsh-network-governance'
import { expectationOf, PERMIT_HEADER, selfOf } from './permit.ts'

/**
 * The gateway reviewer of the home `ctx` serves. Every invocation reads the mounted authority at call time; a home
 * bound to no network and a caller that is not a Grant change nothing. A presented permit is always verified and the
 * invocation runs inside its consumption, so the permit is spent exactly once. Without one, a coordinator Grant that
 * forwards a business endpoint is refused, while the control endpoints, local owners, and peers keep their own checks.
 * @param ctx - owning Cordis Context, where the network authority is an optional service.
 * @returns the reviewer the gateway consults after its capability check admitted the invocation.
 */
export function createGatewayReviewer(ctx: Context): TypertGatewayReviewer {
  return {
    async review(request, endpoint, proceed) {
      const authority = ctx.get('networkAuthority')
      const principal = request.principal
      if (authority === undefined || !authority.governed || principal === undefined || principal.kind !== 'grant') return proceed()
      const header = request.headers?.get(PERMIT_HEADER) ?? null
      if (header === null) {
        if (isControl(endpoint) || !isCoordinator(principal)) return proceed()
        throw new TypertGatewayError('authorization-denied', endpoint, 'a forwarded business call carries no network permit')
      }
      const self = selfOf(authority)
      try {
        const token = presented(header)
        const resource = { via: 'ssh-forward', instanceId: self, action: `POST /api/${endpoint}` }
        const expected = expectationOf({ actorId: actorOf(token), action: 'rest.call', resource }, self)
        return await authority.consume(token, { expected }, proceed)
      } catch (error) {
        // The authority reports a refused token as a NetworkError; the invocation's own failure keeps its identity.
        if (!(error instanceof NetworkError)) throw error
        throw new TypertGatewayError('authorization-denied', endpoint, `${error.reason}: ${error.detail}`)
      }
    },
  }
}

/** The text a permit header carries as a token; text that is not JSON is a malformed token. */
function presented(header: string): unknown {
  try {
    return JSON.parse(header)
  } catch {
    // Swallows the JSON parser's own error only: text that is not JSON is not a token the authority can judge.
    throw new NetworkError('INVALID_PROOF', 'the permit is malformed')
  }
}

/** The actor a presented token claims; untrusted until the root's signature over the whole token has verified. */
function actorOf(token: unknown): NetworkNodeId {
  return (token as { readonly actorId?: NetworkNodeId } | null)?.actorId as NetworkNodeId
}

/**
 * Whether the endpoint is control rather than business use: the remote runtime's own control, the network's governance,
 * or peer pairing.
 */
function isControl(endpoint: string): boolean {
  return endpoint === 'peer/challenge' || endpoint === 'peer/hello' || endpoint.startsWith('remoteRuntime/') || endpoint.startsWith('network/')
}

/** Whether a Grant is the coordinator's: named for a remote host record and holding the capability that administers one. */
function isCoordinator(principal: NonNullable<InvokeRemoteRequest['principal']>): boolean {
  return principal.kind === 'grant' && principal.name?.startsWith('remote-host-') === true && principal.capabilities.includes('harniverse.administer')
}
