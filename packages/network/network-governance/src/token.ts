/** One-time permits and offline leases: the root signs one bound request and only its executor honors it, exactly as bound. */
import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { NetworkError, retryOf } from './errors.ts'
import { leaseMessage, permitMessage, requestApprovalMessage, resourceDigestOf } from './proof.ts'
import { authorize } from './rules.ts'
import { admissionOf, admissionPathOpen, nodeOf, openAdmissionOf, openPeerLinkBetween, parentEdgeOf, revisionOf } from './topology.ts'
import { parseLease, parsePermit } from './validate.ts'
import type {
  AuthorizationInput,
  AuthorizationResult,
  NetworkAction,
  NetworkAdmissionId,
  NetworkId,
  NetworkLease,
  NetworkLeaseId,
  NetworkNodeId,
  NetworkPermit,
  NetworkPermitId,
  NetworkRejection,
  NetworkState,
} from './types.ts'

/** Longest life of one permit; it is never cached as a session right. */
export const PERMIT_MAX_LIFETIME_MS = 5_000

/** The business actions an offline lease may cover; topology, exceptions, and audit never run offline. */
export const LEASABLE_ACTIONS = [
  'peer.use',
  'queue.publish',
  'queue.read',
  'queue.subscribe',
  'rest.call',
  'file.export',
  'file.import',
] as const satisfies readonly NetworkAction[]

/** Signer holding the root's P-256 identity key. */
export interface NetworkSigner {
  /** Sign one exact message and return its base64url IEEE-P1363 signature. */
  sign(message: string): string | Promise<string>
}

/** What the consuming node presents for one token: itself, the actor, and the exact request. */
export interface ConsumeExpectation {
  /** The node consuming the token; it must be the token's executor. */
  readonly executorId: NetworkNodeId
  readonly actorId: NetworkNodeId
  readonly action: NetworkAction
  /** Digest of the request's canonical resource description. */
  readonly resourceDigest: string
}

/** The clock an offline evaluation trusts. */
export interface LeaseClock {
  readonly now: number
  /** Whether the holder's time source is trusted and not rolled back. */
  readonly trusted: boolean
}

type RefusalReason = NetworkRejection['reason']

function refused(reason: RefusalReason, detail: string): NetworkRejection {
  return { reason, retry: retryOf(reason), detail }
}

/**
 * The open admissions on one node's path, the root first.
 * A closed edge contributes nothing, so the list is empty whenever the path itself is closed.
 * @param state - the committed state.
 * @param nodeId - the node whose path is read.
 * @returns the admission ids still open from the root down to the node.
 */
export function openAdmissionsOf(state: NetworkState, nodeId: NetworkNodeId): readonly NetworkAdmissionId[] {
  const ids: NetworkAdmissionId[] = []
  for (let edge = parentEdgeOf(state, nodeId); edge !== undefined; edge = parentEdgeOf(state, edge.parentId)) {
    const open = openAdmissionOf(state, edge.edgeId)
    if (open !== undefined) ids.unshift(open.admissionId)
  }
  return ids
}

/** Bound fields every token carries, before the root signs them. */
interface TokenBody {
  readonly audience: NetworkId
  readonly executorId: NetworkNodeId
  readonly action: NetworkAction
  readonly resourceDigest: string
  readonly pathAdmissionIds: readonly NetworkAdmissionId[]
  readonly revision: number
  readonly expiresAt: number
}

function tokenBody(state: NetworkState, input: AuthorizationInput, executorId: NetworkNodeId, now: number, lifetimeMs: number): TokenBody {
  return {
    audience: state.network.networkId,
    executorId,
    action: input.action,
    resourceDigest: resourceDigestOf(input.resource),
    pathAdmissionIds: [...new Set([...openAdmissionsOf(state, input.actorId), ...openAdmissionsOf(state, executorId)])],
    revision: revisionOf(state),
    expiresAt: now + lifetimeMs,
  }
}

/**
 * Adjudicate one data request against the rules, before any token is issued.
 * The order is deny, individual, delegated, none; an individual verdict needs this request's own approvals.
 * @param state - the committed state.
 * @param input - the actor, the action, the objects it touches, and the approvals it carries.
 * @param executorId - the node that will execute the request.
 * @param now - the evaluator's clock in Unix milliseconds.
 * @returns the typed rejection, or `undefined` when the request may proceed.
 */
export function refuseData(
  state: NetworkState, input: AuthorizationInput, executorId: NetworkNodeId, now: number,
): NetworkRejection | undefined {
  const networkId = state.network.networkId
  const resourceDigest = resourceDigestOf(input.resource)
  if (state.successor !== undefined) return refused('NETWORK_FROZEN', 'this network is handed over to another; it issues no business permit')
  if (!admissionPathOpen(state, executorId)) return refused('DENIED', 'the execution node is not live on an open path')
  // Two registered nodes do business only over a link both consented to at the root.
  if (input.action === 'peer.use' && nodeOf(state, input.actorId) !== undefined && nodeOf(state, executorId) !== undefined
    && openPeerLinkBetween(state, input.actorId, executorId) === undefined) {
    return refused('DENIED', 'no open peer link binds the two endpoints')
  }
  const verdict = authorize(state, { actorId: input.actorId, action: input.action, targets: input.targets, now })
  if (verdict.kind === 'deny') return refused('DENIED', 'a deny rule matches, or the actor has no open admission path')
  if (verdict.kind === 'none') return refused('DENIED', 'no rule allows this action')
  if (verdict.kind === 'individual') {
    const satisfied = verdict.approvers.every((approverId) => {
      const approver = nodeOf(state, approverId)
      return approver !== undefined && approver.life === 'live' && input.approvals.some((approval) => {
        return approval.approverId === approverId && approval.expiresAt > now
          && verifyPeerSignature(
            approver.identityKey,
            requestApprovalMessage(networkId, input.actorId, input.action, resourceDigest, approval.expiresAt),
            approval.signature,
          )
      })
    })
    if (!satisfied) return refused('APPROVAL_REQUIRED', 'an individual rule needs this request\'s own approvals')
  }
  return undefined
}

/**
 * Issue one permit for a data request.
 * The permit binds the actor, the executor, the action, the resource digest, the open path admissions, and a five-second deadline.
 * @param state - the committed state.
 * @param input - the request and its approvals.
 * @param executorId - the node that will execute the request.
 * @param signer - the root's signing key.
 * @param now - the issuer's clock in Unix milliseconds.
 * @returns the signed permit, or the typed rejection.
 */
export async function issuePermit(
  state: NetworkState, input: AuthorizationInput, executorId: NetworkNodeId, signer: NetworkSigner, now: number,
): Promise<AuthorizationResult> {
  const rejection = refuseData(state, input, executorId, now)
  if (rejection !== undefined) return { kind: 'rejected', rejection }
  const permitId = brandString<NetworkPermitId>(randomUUID())
  const body = { permitId, actorId: input.actorId, ...tokenBody(state, input, executorId, now, PERMIT_MAX_LIFETIME_MS) }
  return { kind: 'permit', permit: { ...body, signature: await signer.sign(permitMessage(body)) } }
}

/**
 * Issue one offline lease for a business action.
 * A lease is issued only for a configured term and never for topology, exceptions, or audit.
 * @param state - the committed state.
 * @param input - the request and its approvals.
 * @param executorId - the node that will honor the lease.
 * @param signer - the root's signing key.
 * @param now - the issuer's clock in Unix milliseconds.
 * @param maxMs - the configured longest lease term; zero or less issues nothing.
 * @returns the signed lease, or the typed rejection.
 */
export async function issueLease(
  state: NetworkState, input: AuthorizationInput, executorId: NetworkNodeId, signer: NetworkSigner, now: number, maxMs: number,
): Promise<{ readonly lease: NetworkLease } | { readonly rejection: NetworkRejection }> {
  if (!Number.isSafeInteger(maxMs) || maxMs <= 0) return { rejection: refused('DENIED', 'no offline lease term is configured') }
  if (!(LEASABLE_ACTIONS as readonly string[]).includes(input.action)) return { rejection: refused('DENIED', 'this action never runs offline') }
  const rejection = refuseData(state, input, executorId, now)
  if (rejection !== undefined) return { rejection }
  const body = {
    leaseId: brandString<NetworkLeaseId>(randomUUID()),
    holder: input.actorId,
    ...tokenBody(state, input, executorId, now, maxMs),
    issuedAt: now,
  }
  return { lease: { ...body, signature: await signer.sign(leaseMessage(body)) } }
}

function parseToken<T>(value: unknown, parse: (token: unknown) => T): T {
  try {
    return parse(value)
  } catch {
    // The parser reports every malformed field as NetworkError; a presented token is only ever INVALID_PROOF.
    throw new NetworkError('INVALID_PROOF', 'the token is malformed')
  }
}

function verifyRootSignature(
  state: NetworkState, token: { readonly audience: NetworkId; readonly signature: string }, message: string,
): void {
  const root = nodeOf(state, state.network.rootId)
  if (root === undefined) throw new NetworkError('STATE_CORRUPT', 'the root identity is missing')
  if (token.audience !== state.network.networkId || !verifyPeerSignature(root.identityKey, message, token.signature)) {
    throw new NetworkError('INVALID_PROOF', 'the token is not the root\'s signature over this network')
  }
}

/** The request a token names; the lease's holder plays the actor. */
type BoundRequest = ConsumeExpectation & { readonly pathAdmissionIds: readonly NetworkAdmissionId[] }

function expectBound(state: NetworkState, bound: BoundRequest, expected: ConsumeExpectation): void {
  if (bound.executorId !== expected.executorId || bound.actorId !== expected.actorId
    || bound.action !== expected.action || bound.resourceDigest !== expected.resourceDigest) {
    throw new NetworkError('DENIED', 'the token does not match this request')
  }
  const actor = nodeOf(state, bound.actorId)
  const revoked = bound.pathAdmissionIds.some((id) => {
    const admission = admissionOf(state, id)
    return admission === undefined || admission.closedRevision !== undefined
  })
  if (actor === undefined || actor.life !== 'live' || revoked) throw new NetworkError('DENIED', 'the actor or a path admission is no longer open')
}

/**
 * Bind one presented permit to the request it names, without regard to its deadline.
 * The signature, the network, the executor, the actor, the action, the resource, and every path admission must still hold.
 * @param state - the executor's committed state.
 * @param token - the untrusted permit.
 * @param expected - what the executor was asked to run.
 * @returns the validated permit.
 * @throws a {@link NetworkError} naming why the permit is refused.
 */
export function bindPermit(state: NetworkState, token: unknown, expected: ConsumeExpectation): NetworkPermit {
  const permit = parseToken(token, parsePermit)
  verifyRootSignature(state, permit, permitMessage(permit))
  expectBound(state, permit, expected)
  return permit
}

/**
 * Verify one presented permit at its executor.
 * A permit is honored only while unexpired, exactly bound to the request, and with every path admission still open.
 * @param state - the executor's committed state.
 * @param token - the untrusted permit.
 * @param expected - what the executor was asked to run.
 * @param now - the executor's clock in Unix milliseconds.
 * @returns the validated permit.
 * @throws a {@link NetworkError} naming why the permit is refused.
 */
export function verifyPermit(state: NetworkState, token: unknown, expected: ConsumeExpectation, now: number): NetworkPermit {
  const permit = bindPermit(state, token, expected)
  if (now >= permit.expiresAt) throw new NetworkError('EXPIRED', 'the permit has expired')
  return permit
}

/**
 * Evaluate one presented lease at its executor.
 * A lease is honored only under a trusted clock, before its deadline, and while the executor has received no decision later than the lease.
 * @param state - the executor's committed state.
 * @param token - the untrusted lease.
 * @param expected - what the executor was asked to run.
 * @param clock - the executor's time and whether it is trusted.
 * @returns the validated lease.
 * @throws a {@link NetworkError} naming why the lease is refused.
 */
export function evaluateLease(state: NetworkState, token: unknown, expected: ConsumeExpectation, clock: LeaseClock): NetworkLease {
  const lease = parseToken(token, parseLease)
  verifyRootSignature(state, lease, leaseMessage(lease))
  if (!clock.trusted || clock.now < lease.issuedAt) throw new NetworkError('AUTHORITY_UNAVAILABLE', 'the clock cannot be trusted for offline use')
  if (clock.now >= lease.expiresAt) throw new NetworkError('EXPIRED', 'the lease has expired')
  if (revisionOf(state) > lease.revision) throw new NetworkError('STALE_REVISION', 'a decision newer than the lease has arrived')
  expectBound(state, {
    executorId: lease.executorId,
    actorId: lease.holder,
    action: lease.action,
    resourceDigest: lease.resourceDigest,
    pathAdmissionIds: lease.pathAdmissionIds,
  }, expected)
  return lease
}
