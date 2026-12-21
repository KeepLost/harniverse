/**
 * The outbound policy of a governed home: what leaves the process needs the root's permit, except what is local, what
 * the owner's own execution policy decides, and the control channel through which a node reaches its root.
 * @module @deepseek-ai/dsh-network-gate/outbound
 */

import type { Context } from '@deepseek-ai/cordis'
import type { OutboundDecision, OutboundPolicy, OutboundRequest, OutboundScope } from '@deepseek-ai/dsh-http-proxy'
import type { NetworkAuthority } from '@deepseek-ai/dsh-network-authority'
import { NetworkError, normalizeOrigin, type CanonicalValue, type NetworkNodeId, type NetworkRejection, type ScopeTarget } from '@deepseek-ai/dsh-network-governance'
import { isLoopbackHost } from './loopback.ts'
import { askToken, expectationOf, PERMIT_HEADER, selfOf } from './permit.ts'

/**
 * The routes of the root a node's control channel dials: the Grant's challenge and token exchanges, the enrollment
 * route, and the governance RPCs.
 */
const CONTROL_PATHS: ReadonlySet<string> = new Set([
  '/auth/challenge',
  '/auth/token',
  '/network/control-enroll',
  '/api/network/authorize',
  '/api/network/apply',
  '/api/network/changes',
  '/api/network/ack',
  '/api/network/operation',
])

const ALLOW: OutboundDecision = { kind: 'allow' }

type Forward = NonNullable<OutboundScope['forward']>
type HttpRequest = Extract<OutboundRequest, { readonly kind: 'http' }>
type DialRequest = Extract<OutboundRequest, { readonly kind: 'dial' }>

/**
 * What one forward names: the instance it was made for, the action it carries, the node that executes it, and the
 * outside endpoint that instance is registered as, when it is one.
 */
interface Forwarded {
  readonly instanceId: string
  readonly action: string
  readonly executorId: NetworkNodeId
  readonly endpoint?: string
}

/** One request as a `rest.call` authorization names it: the objects it touches, the resource it binds, and the node that executes it. */
interface Call {
  readonly targets: readonly ScopeTarget[]
  readonly resource: CanonicalValue
  readonly executorId: NetworkNodeId
}

/** The prefix of the endpoint a node registers for a runtime outside the network. */
const OUTSIDE_ENDPOINT = 'instance:'

/**
 * Build the outbound policy of the home `ctx` serves. Every request reads the mounted authority at call time; a home
 * bound to no network sends everything untouched.
 * @param ctx - owning Cordis Context, where the network authority is an optional service.
 * @returns the policy every send asks while the plugin is mounted.
 */
export function createOutboundPolicy(ctx: Context): OutboundPolicy {
  return { decide: request => judge(ctx, request) }
}

/**
 * Judge one outbound request for a governed home.
 * The control channel to the root passes first. A run on behalf of a remote instance has no egress. Loopback that is
 * not a forward is this host. The root's own egress is the owner's to decide. A business call to an instance the
 * network registered as an endpoint passes on the permit its own service consumes. Everything else is a `rest.call` this
 * instance asks the root for: the token is spent in the same call, or, for a forward, rides the request as its permit
 * header for the receiving instance to spend. A forward to an instance nobody registered as a node executes at the
 * owner of the outside endpoint registered under that instance id, when there is one.
 * @param ctx - owning Cordis Context, where the network authority is an optional service.
 * @param request - the request about to be sent.
 * @returns the decision; a refusal carries the network reason.
 * @throws any failure of the authority that is not one of its own refusals.
 */
async function judge(ctx: Context, request: OutboundRequest): Promise<OutboundDecision> {
  const authority = ctx.get('networkAuthority')
  if (authority === undefined || !authority.governed || isControlChannel(authority, request)) return ALLOW
  if (request.scope?.origin !== undefined) return denied('DENIED', 'a run on behalf of a remote instance has no egress of its own')
  const forward = request.scope?.forward
  const local = request.kind === 'http'
    ? forward === undefined && (isLoopbackHost(request.url.hostname) || authority.isRoot)
    : isLoopbackHost(request.host)
  if (local) return ALLOW
  if (forward === undefined && request.kind === 'http' && isBusinessCall(authority, request)) return ALLOW
  const self = selfOf(authority)
  const forwarded = forward === undefined ? undefined : forwardedOf(authority, forward)
  let call: Call
  if (request.kind === 'http') {
    const origin = endpointOf(request.url)
    if (origin === undefined) return denied('INVALID_COMMAND', 'an endpoint is a bare http or https origin')
    call = httpCall(request, forwarded, self, origin)
  } else {
    call = dialCall(request, forwarded, self)
  }
  const answer = await askToken(authority, { actorId: self, action: 'rest.call', targets: call.targets, resource: call.resource, approvals: [] }, call.executorId)
  if (answer.kind === 'rejected') return denied(answer.rejection.reason, answer.rejection.detail)
  if (forward !== undefined) return { kind: 'allow', headers: { [PERMIT_HEADER]: JSON.stringify(answer.token) } }
  try {
    await authority.consume(answer.token, { expected: expectationOf({ actorId: self, action: 'rest.call', resource: call.resource }, self) }, () => Promise.resolve(true))
  } catch (error) {
    // The authority reports a refused token as a NetworkError; any other failure belongs to the ledger and propagates.
    if (!(error instanceof NetworkError)) throw error
    return denied(error.reason, error.detail)
  }
  return ALLOW
}

/**
 * Whether a request is the control channel through which this node reaches its root: one of the governance routes,
 * addressed to the network's control origin. The channel is how a node asks the root for anything, so it cannot
 * itself wait for a permit; the root's own gates judge every call it carries.
 * @param authority - the authority of a governed home.
 * @param request - the request about to be sent.
 * @returns whether the request is the authority's own traffic.
 */
/**
 * The routes a registered instance serves to the other instances of its network: its business enrollment, its queue
 * and transfer services, and the chunk route a transfer pulls from.
 */
const BUSINESS_PATHS: readonly string[] = ['/network/network-enroll', '/api/networkQueue/', '/api/networkTransfer/', '/network/transfer/']

/**
 * Whether an HTTP request is a business call to an instance this network registered as an endpoint. The service there
 * consumes the permit the caller carries, so the gate asks for no `rest.call` of its own.
 * @param authority - the authority of this home.
 * @param request - the request about to be sent.
 * @returns whether the request rides free of the outbound policy.
 */
function isBusinessCall(authority: NetworkAuthority, request: HttpRequest): boolean {
  const path = request.url.pathname
  if (!BUSINESS_PATHS.some(route => path === route || path.startsWith(route))) return false
  const origin = endpointOf(request.url)
  const state = authority.snapshot()
  return origin !== undefined && state !== undefined
    && state.endpoints.some(endpoint => endpoint.endpointId === origin && endpoint.releasedRevision === undefined)
}

function isControlChannel(authority: NetworkAuthority, request: OutboundRequest): boolean {
  if (request.kind !== 'http') return false
  const control = authority.view().controlOrigin
  return control !== undefined && CONTROL_PATHS.has(request.url.pathname) && endpointOf(request.url) === control
}

/**
 * The network endpoint a URL names. `ws:` and `wss:` name the origin their HTTP(S) upgrade rides; any other scheme
 * than HTTP and HTTPS names none.
 * @param url - the request target.
 * @returns the normalized origin, or `undefined` for a URL that is no HTTP(S) destination.
 */
function endpointOf(url: URL): string | undefined {
  const scheme = url.protocol === 'ws:' ? 'http:' : url.protocol === 'wss:' ? 'https:' : url.protocol
  if (scheme !== 'http:' && scheme !== 'https:') return undefined
  return normalizeOrigin(`${scheme}//${url.host}`)
}

/**
 * What one forward names, as the policy judges it: the instance it was made for, and the node the root is asked to
 * let execute. An instance registered as a node executes itself. One registered as an outside endpoint executes at
 * the node that registered the endpoint and answers for its traffic. Any other instance names itself, which the root
 * refuses.
 * @param authority - the authority of a governed home.
 * @param forward - the forward a request is made for.
 * @returns what the forward names.
 */
function forwardedOf(authority: NetworkAuthority, forward: Forward): Forwarded {
  const { instanceId, action } = forward
  const endpoint = instanceId === ''
    ? undefined
    : authority.snapshot()?.endpoints.find(entry => entry.endpointId === `${OUTSIDE_ENDPOINT}${instanceId}` && entry.releasedRevision === undefined)
  return {
    instanceId, action,
    executorId: endpoint === undefined ? instanceId as NetworkNodeId : endpoint.ownerId,
    ...(endpoint === undefined ? {} : { endpoint: endpoint.endpointId }),
  }
}

/**
 * Describe one HTTP request as the `rest.call` it needs.
 * A forward names the instance behind it as the executor and binds the action it carries; its own egress binds the
 * origin, the method, and the path. A forward to a runtime with no instance id names no node, and the root refuses it.
 * @param request - the request about to be sent.
 * @param forwarded - what the forward the request is made for names, when it is one.
 * @param self - this instance's node id.
 * @param origin - the normalized origin the request targets.
 * @returns the objects the call touches, the resource it binds, and its executor.
 */
function httpCall(request: HttpRequest, forwarded: Forwarded | undefined, self: NetworkNodeId, origin: string): Call {
  const method = request.method.toUpperCase()
  const path = request.url.pathname
  const nodes: ScopeTarget[] = forwarded !== undefined && forwarded.instanceId !== '' ? [{ kind: 'node', id: forwarded.executorId }] : []
  return {
    targets: [{ kind: 'endpoint', id: origin, method, path }, ...nodes],
    resource: forwarded === undefined
      ? { via: 'http', origin, method, path }
      : { via: 'ssh-forward', ...(forwarded.endpoint === undefined ? { instanceId: forwarded.instanceId } : { endpoint: forwarded.endpoint }), action: forwarded.action },
    executorId: forwarded === undefined ? self : forwarded.executorId,
  }
}

/**
 * Describe one dial as the `rest.call` it needs: the bare endpoint origin, with its default port only when the port
 * is not that scheme's default.
 * @param request - the dial about to be made.
 * @param forwarded - what the forward the dial is made for names, when it is one.
 * @param self - this instance's node id.
 * @returns the objects the call touches, the resource it binds, and its executor.
 */
function dialCall(request: DialRequest, forwarded: Forwarded | undefined, self: NetworkNodeId): Call {
  return {
    targets: [{ kind: 'endpoint', id: dialEndpoint(request.host, request.port) }],
    resource: { via: 'dial', host: request.host, port: request.port },
    executorId: forwarded === undefined ? self : forwarded.executorId,
  }
}

/**
 * The endpoint origin of one dial: port 443 is `https://<host>`, port 80 is `http://<host>`, and any other port keeps
 * its port. An IPv6 host is bracketed as a URL writes it.
 * @param host - the host to dial.
 * @param port - the port to dial.
 * @returns the normalized origin.
 */
function dialEndpoint(host: string, port: number): string {
  const name = host.includes(':') ? `[${host}]` : host
  const scheme = port === 443 ? 'https:' : 'http:'
  return normalizeOrigin(port === 443 || port === 80 ? `${scheme}//${name}` : `${scheme}//${name}:${String(port)}`)
}

/** Refuse the request with the reason the network gives. */
function denied(reason: NetworkRejection['reason'], detail: string): OutboundDecision {
  return { kind: 'deny', reason, detail }
}
