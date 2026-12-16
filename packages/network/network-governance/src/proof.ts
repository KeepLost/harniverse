/** Domain-labelled signatures over canonical digests, made with each instance's P-256 identity key. */
import { createPrivateKey, sign } from 'node:crypto'
import { canonicalJson, sha256Base64Url, type CanonicalValue } from './canonical.ts'
import type { AdmissionOperation, ApprovalRole, NetworkCommand, NetworkId } from './types.ts'

const COMMAND_LABEL = 'harniverse-network-command/1:'
const APPROVAL_LABEL = 'harniverse-network-approval/1:'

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
      }
    }
    case 'admission.readmit': {
      return { type: operation.type, admissionId: operation.admissionId, edgeId: operation.edgeId, basis: operation.basis }
    }
  }
}
