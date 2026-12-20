/**
 * The root's control enrollment route: a live node proves the root-signed decision that admitted it and the key that
 * decision pinned, and leaves with the control Grant it reaches the governance API with.
 * The route is a public bootstrap route and guards itself: the deployment's request trust fence, a bounded JSON body,
 * a fresh proof inside the request-proof skew, and a Grant that carries the one network capability.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { InboundAuthentication } from '@deepseek-ai/dsh-authentication'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import {
  admissionPathOpen,
  decisionMessage,
  READ_PROOF_SKEW_MS,
  type NetworkId,
  type NetworkNodeId,
  type SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { parseSignedDecision } from './spec.ts'
import type { AuthorityStore } from './store.ts'

/** Exact path of the control enrollment route on the root's web server. */
export const CONTROL_ENROLL_PATH = '/network/control-enroll'

/** Largest enrollment body the route reads; an admission decision with its reservation stays far below it. */
const BODY_LIMIT_BYTES = 64 * 1024

/** Nonces one node's replay bucket retains; memory hygiene, not a replay window. */
const MAX_REMEMBERED_NONCES = 256

/** How long one consumed nonce stays replay-blocked: the full skew window either side of its timestamp. */
const NONCE_TTL_MS = 2 * READ_PROOF_SKEW_MS

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/** One node's proof of possession at the enrollment route. */
interface ControlEnrollProof {
  readonly instanceId: NetworkNodeId
  /** Unix milliseconds; the proof is stale outside {@link READ_PROOF_SKEW_MS}. */
  readonly timestamp: number
  /** Random nonce distinguishing two enrollments in the same millisecond; consumed once. */
  readonly nonce: string
  /** Base64url IEEE-P1363 signature over {@link controlEnrollMessage}. */
  readonly signature: string
}

/**
 * Build the message a node signs to enroll at its root.
 * @param networkId - the network the node belongs to.
 * @param instanceId - the enrolling node.
 * @param timestamp - the proof's time in Unix milliseconds.
 * @param nonce - the proof's single-use nonce.
 * @returns the enrollment domain label followed by the bound fields.
 */
export function controlEnrollMessage(networkId: NetworkId, instanceId: NetworkNodeId, timestamp: number, nonce: string): string {
  return `dsh-network-enroll/1:${networkId}:${instanceId}:${String(timestamp)}:${nonce}`
}

/**
 * The name of the control Grant one node holds at its root, so a later enrollment finds and revokes the earlier one.
 * @param instanceId - the enrolled node.
 * @returns the Grant name.
 */
export function controlGrantName(instanceId: NetworkNodeId): string {
  return `network-node-${instanceId}`
}

/** The members of the connection service the enrollment route consults. */
interface EnrollTrustFence {
  isTrustedWebOrigin(origin: string): boolean
}

/**
 * An optional service read by its name as a plain string, typed as nothing until its caller narrows it.
 * The authority takes no project reference to the connection, which already depends on packages that depend on it.
 * @param ctx - the context to read.
 * @param name - the service name.
 * @returns the mounted service, or `undefined`.
 */
function optionalService(ctx: Context, name: string): unknown {
  return ctx.get(name)
}

/**
 * Whether one request passes the request trust fence the management API uses.
 * The Host fence is the deployment's own, read through its connection service: the Host must name a loopback or a
 * declared trusted authority, which a rebound page cannot forge. This bootstrap route grants a credential and serves
 * non-browser clients, so a request carrying a browser marker is refused outright.
 * @param req - the incoming request.
 * @param connection - the deployment's connection service, `undefined` where none is mounted.
 * @returns whether the request may reach the route.
 */
export function trustedEnrollRequest(
  req: IncomingMessage,
  connection: EnrollTrustFence | undefined,
): boolean {
  const host = req.headers.host
  if (host === undefined || connection === undefined || req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
    return false
  }
  let authority: URL
  try {
    authority = new URL(`http://${host}`)
  } catch {
    // Swallows the URL parser's own error only: a Host that does not parse names no authority the deployment serves.
    return false
  }
  return connection.isTrustedWebOrigin(authority.origin)
}

/**
 * Replay guard for enrollment proofs: a nonce is consumed once and remembered for two skew windows.
 * One node's bucket holds a bounded number of nonces; the bound is memory hygiene, not a replay window.
 */
export class EnrollNonces {
  private readonly consumed = new Map<NetworkNodeId, Map<string, number>>()

  /**
   * Record one verified nonce as consumed; the first use wins.
   * @param instanceId - the node whose bucket holds the nonce.
   * @param nonce - the verified proof nonce.
   * @param now - current epoch milliseconds.
   * @returns whether the nonce was fresh.
   */
  consume(instanceId: NetworkNodeId, nonce: string, now: number): boolean {
    let bucket = this.consumed.get(instanceId)
    if (bucket === undefined) {
      bucket = new Map<string, number>()
      this.consumed.set(instanceId, bucket)
    }
    for (const [entry, expiresAt] of bucket) {
      if (expiresAt <= now) bucket.delete(entry)
    }
    if (bucket.has(nonce)) return false
    bucket.set(nonce, now + NONCE_TTL_MS)
    while (bucket.size > MAX_REMEMBERED_NONCES) bucket.delete(bucket.keys().next().value as string)
    return true
  }
}

/** The control enrollment route of one root. */
export class ControlEnrollment {
  private readonly nonces = new EnrollNonces()

  /**
   * @param ctx - the root's context; the route reads its optional authentication and connection services.
   * @param store - the root's records.
   * @param now - the verifier's clock in Unix milliseconds.
   */
  constructor(
    private readonly ctx: Context,
    private readonly store: AuthorityStore,
    private readonly now: () => number,
  ) {}

  /** The route registration; the caller owns its lifetime. */
  get route(): WebRoute {
    return { kind: 'exact', path: CONTROL_ENROLL_PATH, handler: (req, res) => this.serve(req, res) }
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The body is read, and discarded past its limit, before any refusal: a connection answered ahead of its request
    // body falls out of step for the request that follows it.
    const body = await bodyOf(req)
    const outcome = req.method === 'POST' ? await this.enroll(req, body) : 'method not allowed'
    if (typeof outcome === 'string') {
      reply(res, 403, outcome)
      return
    }
    reply(res, 200, JSON.stringify(outcome), 'application/json')
  }

  /**
   * Judge one enrollment request.
   * @param req - the request, for the trust fence and for the socket peer the provider rate-limits by.
   * @param body - the parsed request body.
   * @returns the refusal the request earned, or the answer the root gives: the Grant it minted, or none in `bypass` mode.
   */
  private async enroll(req: IncomingMessage, body: unknown): Promise<string | { readonly grantId?: string }> {
    if (!trustedEnrollRequest(req, optionalService(this.ctx, 'connection') as EnrollTrustFence | undefined)) return 'forbidden'
    if (!isRecord(body) || Object.keys(body).length !== 2) return 'the enrollment request is malformed'
    const proof = enrollProof(body.proof)
    if (proof === undefined) return 'the enrollment request is malformed'
    const { record, state } = this.store
    if (record.kind !== 'root' || state === undefined) return 'no root is registered here'
    let decision: SignedDecision
    try {
      decision = parseSignedDecision(body.decision)
    } catch {
      // Swallows the parser's own error only: a decision that does not parse is refused like any other.
      return 'the decision is malformed'
    }
    const { delta } = decision.decision
    // A birth, a join, a carried tree: every record that opened this node's edge admits it here.
    const opens = delta.kind === 'admission.opened' ? delta.edge.childId === proof.instanceId
      : delta.kind === 'subtree.joined' ? delta.edge.childId === proof.instanceId || delta.nodes.some(node => node.nodeId === proof.instanceId)
        : delta.kind === 'subtree.adopted' && delta.nodes.some(node => node.nodeId === proof.instanceId)
    if (decision.decision.networkId !== record.networkId || !opens
      || !verifyPeerSignature(record.rootKey, decisionMessage(decision.decision), decision.signature)) {
      return 'the decision is not this root\'s admission of the node'
    }
    const node = state.nodes.find(entry => entry.nodeId === proof.instanceId)
    if (node === undefined || !admissionPathOpen(state, proof.instanceId)) return 'the node is not live on an open path'
    const now = this.now()
    if (Math.abs(now - proof.timestamp) > READ_PROOF_SKEW_MS) return 'the proof is stale'
    const message = controlEnrollMessage(record.networkId, proof.instanceId, proof.timestamp, proof.nonce)
    if (!verifyPeerSignature(node.identityKey, message, proof.signature)) return 'the proof is not the node\'s signature'
    if (!this.nonces.consume(proof.instanceId, proof.nonce, now)) return 'the proof was replayed'
    const authentication = this.ctx.get('authentication')
    if (authentication === undefined) return 'authentication unavailable'
    if (authentication.mode === 'bypass') return {}
    try {
      const name = controlGrantName(proof.instanceId)
      return { grantId: await mintNetworkGrant(authentication, name, node.identityKey, req.socket.remoteAddress) }
    } catch {
      // Swallows the provider's own error only: no key, Grant, or decision content reaches a log from this route.
      this.ctx.logger.warn('network-authority: a control enrollment could not mint its Grant')
      return 'enrollment unavailable'
    }
  }
}

/**
 * Mint one network Grant: a single live Grant of its name, carrying only the network capability and no lifetime bound,
 * exactly as a paired peer's Grant is approved; the owner revokes it to cut the channel.
 * @param authentication - the serving instance's authentication provider.
 * @param name - the Grant's name; an earlier Grant of that name is revoked first.
 * @param publicKey - the key the network pins for the node.
 * @param peerAddress - the direct socket peer the provider rate-limits by.
 * @returns the id of the committed Grant.
 * @throws the provider's own error when it refuses the enrollment.
 */
export async function mintNetworkGrant(
  authentication: InboundAuthentication, name: string, publicKey: string, peerAddress: string | undefined,
): Promise<string> {
  for (const grant of await authentication.listGrants()) {
    if (grant.name === name) await authentication.revokeGrant(grant.id)
  }
  const enrollment = await authentication.requestEnrollment({ name, kind: 'peer', publicKey }, peerAddress)
  if (enrollment.kind === 'rejected') {
    throw new Error(`network-authority: the authentication provider refused the network enrollment (${enrollment.reason})`)
  }
  const grant = await authentication.approveEnrollment(enrollment.value.id, { capabilities: ['harniverse.network'] })
  return grant.id
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Rebuild the proof of one enrollment request; `undefined` for any other shape. */
function enrollProof(value: unknown): ControlEnrollProof | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 4) return undefined
  const { instanceId, timestamp, nonce, signature } = value
  if (typeof instanceId !== 'string' || !UUID.test(instanceId) || !Number.isSafeInteger(timestamp) || (timestamp as number) < 0
    || typeof nonce !== 'string' || nonce.length === 0 || nonce.length > 128
    || typeof signature !== 'string' || signature.length === 0 || signature.length > 512) {
    return undefined
  }
  return { instanceId: brandString<NetworkNodeId>(instanceId), timestamp: timestamp as number, nonce, signature }
}

/** Read one request body up to the limit; `undefined` when it is larger or is not one JSON document. */
async function bodyOf(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size <= BODY_LIMIT_BYTES) chunks.push(chunk as Buffer)
  }
  if (size > BODY_LIMIT_BYTES) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    // Swallows the parser's own error only: a body that is not JSON carries nothing to act on.
    return undefined
  }
}

function reply(res: ServerResponse, status: number, body: string, type = 'text/plain'): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
  res.end(body)
}
