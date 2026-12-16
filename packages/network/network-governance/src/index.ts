/** Instance network authority: signed commands, topology records, rule evaluation, and pure state transitions. */
export type * from './types.ts'
export type { CanonicalValue } from './canonical.ts'
export { canonicalJson } from './canonical.ts'
export { applyNetworkCommand, createNetwork, type NetworkSeed } from './transition.ts'
export { approvalMessage, commandDigest, commandMessage, signMessage } from './proof.ts'
export { authorize, ruleEffective, scopeWithin, targetCovers } from './rules.ts'
export { admissionPathOpen, ancestorsOf, lowestCommonAncestor, openAdmissionOf, parentEdgeOf, revisionOf, subtreeDigest, subtreeOf } from './topology.ts'
