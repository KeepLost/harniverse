/** What one command handler reports back to the reducer: the fields of its decision beside the next projections. */
import type { Refusal } from './admission.ts'
import type { DecisionDelta, NetworkNodeId, NetworkState, RuleBasis } from './types.ts'

/** The fields of the decision one handler records; the command supplies the rest. */
export interface Change {
  /** Id of the primary object the decision touches. */
  readonly subject: string
  readonly basis: RuleBasis
  /** Every id the decision creates, changes, or closes. */
  readonly affectedIds: readonly string[]
  /** Nodes that must see the decision. */
  readonly recipients: readonly NetworkNodeId[]
  readonly reason?: string
  /** Signatures of the approvals the decision consumed. */
  readonly consumedApprovals: readonly string[]
  readonly delta: DecisionDelta
}

/** A handler's answer: updated projections with the fields of its decision, or a refusal. */
export type Reduction = { readonly next: NetworkState; readonly change: Change } | Refusal

/**
 * Wrap one handler's projections with the fields of the decision it records.
 * @param next - the projections after the transition.
 * @param change - the decision's own fields.
 * @returns the accepted reduction.
 */
export function accepted(next: NetworkState, change: Change): Reduction {
  return { next, change }
}
