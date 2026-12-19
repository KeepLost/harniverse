/** Domain-labelled signatures over canonical digests, made with each instance's P-256 identity key. */
import { createPrivateKey, sign } from 'node:crypto'
import { canonicalJson, sha256Base64Url, type CanonicalValue } from './canonical.ts'
import type { AdmissionOperation, ApprovalRole, NetworkAction, NetworkCommand, NetworkDecision, NetworkId, NetworkLease, NetworkNodeId, NetworkOpId, NetworkPermit } from './types.ts'

const COMMAND_LABEL = 'harniverse-network-command/1:'
const APPROVAL_LABEL = 'harniverse-network-approval/1:'
const DECISION_LABEL = 'harniverse-network-decision/1:'
const PERMIT_LABEL = 'harniverse-network-permit/1:'
const LEASE_LABEL = 'harniverse-network-lease/1:'
const READ_LABEL = 'harniverse-network-request/1:'
const REQUEST_APPROVAL_LABEL = 'harniverse-network-request-approval/1:'
const HANDOVER_LABEL = 'harniverse-network-handover/1:'

/**
 * Digest the exact command content.
 * @param command - the command to sign or compare.
 * @returns unpadded base64url SHA-256 of the command's canonical JSON.
 */
export function commandDigest(command: NetworkCommand): string {
  return sha256Base64Url(canonicalJson(command))
}

/**
 * Build the message a command's actor signs.
 * @param command - the command being signed.
 * @returns the command domain label followed by {@link commandDigest}.
 */
export function commandMessage(command: NetworkCommand): string {
  return `${COMMAND_LABEL}${commandDigest(command)}`
}

/**
 * Build the message an approver or a joining endpoint signs for one proposal.
 * The digest covers the network and the operation's fields, never the proofs carried beside them.
 * @param networkId - the network the proposal belongs to.
 * @param operation - the operation the signature consents to.
 * @param role - the signer's role in the proposal.
 * @param expiresAt - the signature's deadline in Unix milliseconds.
 * @returns the approval domain label, the proposal digest, the role, and the deadline.
 */
export function approvalMessage(networkId: NetworkId, operation: AdmissionOperation, role: ApprovalRole, expiresAt: number): string {
  return `${APPROVAL_LABEL}${sha256Base64Url(canonicalJson({ networkId, operation: proposalOf(operation) }))}:${role}:${String(expiresAt)}`
}

/**
 * Sign one message with a P-256 identity key.
 * @param privateKeyPem - the signer's PKCS#8 PEM private key.
 * @param message - the exact text to sign.
 * @returns unpadded base64url IEEE-P1363 ECDSA/SHA-256 signature.
 */
export function signMessage(privateKeyPem: string, message: string): string {
  return sign('sha256', Buffer.from(message, 'utf8'), { key: createPrivateKey(privateKeyPem), dsaEncoding: 'ieee-p1363' }).toString('base64url')
}

function proposalOf(operation: AdmissionOperation): CanonicalValue {
  switch (operation.type) {
    case 'child.create': {
      return {
        type: operation.type,
        edgeId: operation.edgeId,
        admissionId: operation.admissionId,
        parent: operation.parent,
        child: operation.child,
        childKey: operation.childKey,
        hostAccountId: operation.hostAccountId,
        parentDeath: operation.parentDeath,
        basis: operation.basis,
        freeExceptions: operation.freeExceptions,
      }
    }
    case 'child.join': {
      return {
        type: operation.type,
        edgeId: operation.edgeId,
        admissionId: operation.admissionId,
        parent: operation.parent,
        child: operation.child,
        childKey: operation.childKey,
        hostAccountId: operation.hostAccountId,
        basis: operation.basis,
        freeExceptions: operation.freeExceptions,
      }
    }
    case 'admission.readmit': {
      return { type: operation.type, admissionId: operation.admissionId, edgeId: operation.edgeId, basis: operation.basis }
    }
    case 'peer.open': {
      return { type: operation.type, linkId: operation.linkId, left: operation.left, right: operation.right, basis: operation.basis }
    }
    case 'subtree.join': {
      return {
        type: operation.type,
        edgeId: operation.edgeId,
        admissionId: operation.admissionId,
        parent: operation.parent,
        child: operation.child,
        childKey: operation.childKey,
        hostAccountId: operation.hostAccountId,
        basis: operation.basis,
        freeExceptions: operation.freeExceptions,
        snapshotDigest: operation.snapshot.digest,
      }
    }
    case 'queue.register': return { type: operation.type, queueId: operation.queueId, basis: operation.basis }
  }
}

/**
 * Build the message the root of one tree signs to hand its whole tree over to another network.
 * @param targetNetworkId - the network the tree joins.
 * @param opId - the operation id the joining parent commits under.
 * @param child - the handing-over root, which becomes the child of that network.
 * @param sourceNetworkId - the network the tree leaves.
 * @param snapshotDigest - digest of the whole tree as both roots read it.
 * @param expiresAt - the consent's deadline in Unix milliseconds.
 * @returns the handover domain label, the bound digest, and the deadline.
 */
export function subtreeHandoverMessage(
  targetNetworkId: NetworkId, opId: NetworkOpId, child: NetworkNodeId, sourceNetworkId: NetworkId, snapshotDigest: string,
  expiresAt: number,
): string {
  return `${HANDOVER_LABEL}${sha256Base64Url(canonicalJson({ targetNetworkId, opId, child, sourceNetworkId, snapshotDigest }))}:${String(expiresAt)}`
}

/**
 * Build the message the root signs for one committed decision.
 * @param decision - the decision as stored and published.
 * @returns the decision domain label followed by the digest of the decision without any signature.
 */
export function decisionMessage(decision: NetworkDecision): string {
  return `${DECISION_LABEL}${sha256Base64Url(canonicalJson(decision))}`
}

/**
 * Build the message an approver signs to admit one exact data request under an `individual` rule.
 * @param networkId - the network the request belongs to.
 * @param actorId - the node that will act.
 * @param action - the gated action.
 * @param resourceDigest - digest of the request's canonical resource description.
 * @param expiresAt - the approval's deadline in Unix milliseconds.
 * @returns the request-approval domain label, the bound digest, and the deadline.
 */
export function requestApprovalMessage(
  networkId: NetworkId, actorId: NetworkNodeId, action: NetworkAction, resourceDigest: string, expiresAt: number,
): string {
  return `${REQUEST_APPROVAL_LABEL}${sha256Base64Url(canonicalJson({ networkId, actorId, action, resourceDigest }))}:${String(expiresAt)}`
}

/**
 * Build the message a reader signs for one exact `network.*` request.
 * @param viewerId - the registered node whose key signs.
 * @param method - the Remote method name.
 * @param params - the request's parameters.
 * @param timestamp - the request's time in Unix milliseconds.
 * @param nonce - random nonce distinguishing two requests in the same millisecond.
 * @returns the request domain label followed by the digest of every bound field.
 */
export function readRequestMessage(
  viewerId: NetworkNodeId, method: string, params: CanonicalValue, timestamp: number, nonce: string,
): string {
  return `${READ_LABEL}${sha256Base64Url(canonicalJson({ viewerId, method, params, timestamp, nonce }))}`
}

/**
 * Digest one canonical resource description.
 * @param resource - the description a request binds into its permit or lease.
 * @returns unpadded base64url SHA-256 of the description's canonical JSON.
 */
export function resourceDigestOf(resource: CanonicalValue): string {
  return sha256Base64Url(canonicalJson(resource))
}

function tokenMessage(label: string, token: object): string {
  return `${label}${sha256Base64Url(canonicalJson(Object.fromEntries(Object.entries(token).filter(([key]) => key !== 'signature'))))}`
}

/**
 * Build the message the root signs for one permit.
 * @param permit - the permit without regard to its signature.
 * @returns the permit domain label followed by the digest of the bound fields.
 */
export function permitMessage(permit: Omit<NetworkPermit, 'signature'>): string {
  return tokenMessage(PERMIT_LABEL, permit)
}

/**
 * Build the message the root signs for one lease.
 * @param lease - the lease without regard to its signature.
 * @returns the lease domain label followed by the digest of the bound fields.
 */
export function leaseMessage(lease: Omit<NetworkLease, 'signature'>): string {
  return tokenMessage(LEASE_LABEL, lease)
}
