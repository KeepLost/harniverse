/** Admission decisions shared by birth, join, and re-admission, plus rule issuance. */
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { retryOf } from './errors.ts'
import { approvalMessage } from './proof.ts'
import { authorize, ruleEffective, scopeWithin } from './rules.ts'
import { admissionPathOpen, nodeOf, ruleOf, subtreeOf } from './topology.ts'
import type {
  AdmissionOperation,
  ApprovalProof,
  ApprovalRole,
  NetworkAction,
  NetworkCommand,
  NetworkErrorReason,
  NetworkNodeId,
  NetworkOpId,
  NetworkRejection,
  NetworkRule,
  NetworkState,
  RuleBasis,
  RuleSpec,
  ScopeTarget,
} from './types.ts'

/** A rejected command; the state is unchanged. */
export interface Refusal {
  /** The typed rejection. */
  readonly rejection: NetworkRejection
}

/**
 * Reject the command in progress.
 * @param opId - the command's operation id.
 * @param reason - closed rejection reason.
 * @param detail - short non-secret context.
 * @returns the refusal to return to the author.
 */
export function refused(opId: NetworkOpId, reason: NetworkErrorReason, detail: string): Refusal {
  return { rejection: { reason, retry: retryOf(reason), detail, opId } }
}

/** What one admitted request resolved to. */
export interface Admitted {
  /** The node that may withdraw the admission. */
  readonly deciderId: NetworkNodeId
  /** Every issuer whose approval the admission needed, nearest to the root first. */
  readonly approvers: readonly NetworkNodeId[]
  /** Signatures of the approvals the admission consumed. */
  readonly consumed: readonly string[]
}

/**
 * Verify one detached signature over the operation's proposal.
 * @param state - the committed state.
 * @param command - the command being admitted.
 * @param operation - the operation whose proposal the signature covers.
 * @param proof - the untrusted proof.
 * @param role - the role the signer must hold.
 * @param now - the verifier's clock in Unix milliseconds.
 * @returns a refusal, or `undefined` when the proof is in role, fresh, and verified.
 */
function verifyProof(
  state: NetworkState,
  command: NetworkCommand,
  operation: AdmissionOperation,
  proof: ApprovalProof,
  role: ApprovalRole,
  now: number,
): Refusal | undefined {
  if (proof.role !== role) return refused(command.opId, 'INVALID_PROOF', 'the signature was made in another role')
  if (proof.expiresAt <= now) return refused(command.opId, 'EXPIRED', 'the signature expired')
  const signer = nodeOf(state, proof.approverId)
  const message = approvalMessage(state.network.networkId, operation, proof.role, proof.expiresAt)
  if (signer === undefined || !verifyPeerSignature(signer.identityKey, message, proof.signature)) {
    return refused(command.opId, 'INVALID_PROOF', 'the signature does not verify')
  }
  return undefined
}

/**
 * Verify the consent of the endpoint that did not sign a join.
 * @param state - the committed state.
 * @param command - the join command.
 * @param operation - the join whose proposal the consent covers.
 * @param proof - the untrusted consent.
 * @param endpoint - the node that must have signed.
 * @param role - the role that endpoint holds in the join.
 * @param now - the verifier's clock in Unix milliseconds.
 * @returns a refusal, or `undefined` when the consent is valid.
 */
export function verifyConsent(
  state: NetworkState,
  command: NetworkCommand,
  operation: AdmissionOperation,
  proof: ApprovalProof,
  endpoint: NetworkNodeId,
  role: ApprovalRole,
  now: number,
): Refusal | undefined {
  if (proof.approverId !== endpoint) return refused(command.opId, 'INVALID_PROOF', 'consent must come from the other endpoint')
  return verifyProof(state, command, operation, proof, role, now)
}

function verifyApprovals(
  state: NetworkState,
  command: NetworkCommand,
  operation: AdmissionOperation,
  required: readonly [NetworkNodeId, ...NetworkNodeId[]],
  proofs: readonly ApprovalProof[],
  now: number,
): readonly string[] | Refusal {
  for (const proof of proofs) {
    const refusal = verifyProof(state, command, operation, proof, 'approver', now)
    if (refusal !== undefined) return refusal
    if (!required.includes(proof.approverId)) return refused(command.opId, 'INVALID_PROOF', 'an approval nobody required')
  }
  const signed = (id: NetworkNodeId): number => proofs.filter(proof => proof.approverId === id).length
  const missing = required.filter(id => signed(id) === 0)
  if (missing.length > 0) return refused(command.opId, 'APPROVAL_REQUIRED', `missing approval from ${String(missing.length)} required approver(s)`)
  if (required.some(id => signed(id) > 1)) return refused(command.opId, 'INVALID_PROOF', 'an approver signed twice')
  return proofs.map(proof => proof.signature)
}

/**
 * Decide whether the holder may open an admission, and who decides over it.
 * The named basis must be one of the holder's matching allow rules; an individual match additionally needs each issuer's approval.
 * @param state - the committed state.
 * @param command - the command being admitted.
 * @param operation - the operation whose proposal any approval covers.
 * @param holder - the node whose rules authorize the admission.
 * @param basis - the rule the author rests on, or `root`.
 * @param proofs - the approvals the author carries.
 * @param action - the admission's action.
 * @param targets - the typed objects the admission touches.
 * @param now - the verifier's clock in Unix milliseconds.
 * @returns the decider and the consumed approval signatures, or a refusal.
 */
export function admit(
  state: NetworkState,
  command: NetworkCommand,
  operation: AdmissionOperation,
  holder: NetworkNodeId,
  basis: RuleBasis,
  proofs: readonly ApprovalProof[],
  action: NetworkAction,
  targets: readonly ScopeTarget[],
  now: number,
): Admitted | Refusal {
  const verdict = authorize(state, { actorId: holder, action, targets, now })
  if (verdict.kind === 'deny') return refused(command.opId, 'DENIED', 'a deny rule or a closed admission path blocks the request')
  if (basis === 'root') {
    if (holder !== state.network.rootId) return refused(command.opId, 'DENIED', 'only the root acts without a basis rule')
  } else {
    const rule = ruleOf(state, basis)
    const allowed = verdict.kind === 'individual' || verdict.kind === 'delegated' ? verdict.rules : []
    if (rule === undefined || !allowed.includes(rule.ruleId)) return refused(command.opId, 'DENIED', 'the named basis does not authorize this request')
  }
  if (verdict.kind !== 'individual') {
    if (proofs.length > 0) return refused(command.opId, 'INVALID_PROOF', 'approvals nobody required')
    return { deciderId: holder, approvers: [], consumed: [] }
  }
  const consumed = verifyApprovals(state, command, operation, verdict.approvers, proofs, now)
  return 'rejection' in consumed ? consumed : { deciderId: verdict.approvers[0], approvers: verdict.approvers, consumed }
}

/**
 * Validate one rule an actor issues.
 * A rule must stay inside the issuer's subtree and, past the root, inside its basis rule's scope, lifetime, and limits.
 * @param state - the committed state.
 * @param command - the command issuing the rule.
 * @param spec - the rule's content.
 * @param basis - the rule the issuer delegates under, or `root`.
 * @param now - the verifier's clock in Unix milliseconds.
 * @returns the rule with its issuer and basis, or a refusal.
 */
export function issuedRule(
  state: NetworkState,
  command: NetworkCommand,
  spec: RuleSpec,
  basis: RuleBasis,
  now: number,
): NetworkRule | Refusal {
  const issuer = command.actorId
  const holder = nodeOf(state, spec.holder)
  if (holder === undefined || holder.life !== 'live') return refused(command.opId, 'NOT_FOUND', 'the holder is not a live node')
  if (!subtreeOf(state, issuer).includes(spec.holder)) return refused(command.opId, 'DENIED', 'a rule may only be issued inside the issuer subtree')
  if (!admissionPathOpen(state, issuer)) return refused(command.opId, 'DENIED', 'the issuer has no open admission path')
  if (spec.scope.actions.length === 0 || spec.scope.targets.length === 0) return refused(command.opId, 'SCOPE_VIOLATION', 'a rule names at least one action and one target')
  if (spec.validUntil <= now) return refused(command.opId, 'EXPIRED', 'the rule would already be expired')
  if (ruleOf(state, spec.ruleId) !== undefined) return refused(command.opId, 'INVALID_COMMAND', 'rule id already used')
  if (basis === 'root') {
    if (issuer !== state.network.rootId) return refused(command.opId, 'DENIED', 'only the root issues rules without a basis')
    return { ...spec, issuer, basis }
  }
  const parent = ruleOf(state, basis)
  if (parent === undefined || parent.holder !== issuer || parent.effect !== 'allow' || !parent.redelegable || !ruleEffective(state, parent, now)) {
    return refused(command.opId, 'DENIED', 'the basis rule does not allow delegation')
  }
  if (!scopeWithin(state, spec.scope, parent.scope)) return refused(command.opId, 'SCOPE_VIOLATION', 'the rule exceeds its basis scope')
  if (spec.validUntil > parent.validUntil) return refused(command.opId, 'SCOPE_VIOLATION', 'the rule outlives its basis')
  const bound = parent.limits.maxChildren
  if (bound !== undefined && (spec.limits.maxChildren === undefined || spec.limits.maxChildren > bound)) {
    return refused(command.opId, 'SCOPE_VIOLATION', 'the rule loosens its basis limit')
  }
  return { ...spec, issuer, basis }
}

/**
 * Count the not-ended direct edges of one parent; a withdrawn but still attached child counts.
 * @param state - the committed state.
 * @param parentId - the parent to count.
 * @returns the number of attached edges under the parent.
 */
export function childCount(state: NetworkState, parentId: NetworkNodeId): number {
  return state.edges.filter(edge => edge.parentId === parentId && edge.state === 'attached').length
}

/**
 * Find the narrowest child limit along a basis chain.
 * @param state - the committed state.
 * @param basis - the rule the author rests on, or `root`.
 * @returns the smallest `maxChildren` on the chain, or `undefined` when none is bounded.
 */
export function childQuota(state: NetworkState, basis: RuleBasis): number | undefined {
  let limit: number | undefined
  for (let rule = basis === 'root' ? undefined : ruleOf(state, basis); rule !== undefined; rule = rule.basis === 'root' ? undefined : ruleOf(state, rule.basis)) {
    if (rule.limits.maxChildren !== undefined) limit = Math.min(limit ?? rule.limits.maxChildren, rule.limits.maxChildren)
  }
  return limit
}

/**
 * Reduce a list of nodes to the live ones that a decision must reach.
 * @param state - the committed state.
 * @param ids - the nodes a decision names.
 * @returns the live nodes, each once, in first-mentioned order.
 */
export function audienceOf(state: NetworkState, ids: readonly NetworkNodeId[]): readonly NetworkNodeId[] {
  const live = (id: NetworkNodeId): boolean => {
    const node = nodeOf(state, id)
    return node !== undefined && node.life === 'live'
  }
  return [...new Set(ids)].filter(live)
}
