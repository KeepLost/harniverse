/** Rule evaluation: which effective rules match one request, and in which order they decide. */
import { prefixCovers } from './endpoint.ts'
import { ancestorsOf, admissionPathOpen, nodeOf, ruleOf, subtreeOf } from './topology.ts'
import type {
  AuthorizationRequest,
  AuthorizationVerdict,
  NetworkAction,
  NetworkNodeId,
  NetworkRule,
  NetworkState,
  RuleScope,
  ScopeTarget,
} from './types.ts'

/**
 * Test whether one scope target covers another.
 * A subtree covers its members; a host or a node covers only itself; an endpoint covers the same origin inside its
 * method and path-prefix bounds.
 * @param state - the committed state.
 * @param target - the covering target.
 * @param other - the target to test.
 * @returns whether `other` lies inside `target`.
 */
export function targetCovers(state: NetworkState, target: ScopeTarget, other: ScopeTarget): boolean {
  if (target.kind === 'subtree') return subtreeOf(state, target.id).some(member => member === other.id)
  if (target.kind === 'endpoint' || other.kind === 'endpoint') return endpointCovers(target, other)
  return target.kind === other.kind && target.id === other.id
}

/** Whether one endpoint target covers another; a narrowed bound covers only a request that carries that same bound. */
function endpointCovers(outer: ScopeTarget, inner: ScopeTarget): boolean {
  if (outer.kind !== 'endpoint' || inner.kind !== 'endpoint' || outer.id !== inner.id) return false
  if (outer.method !== undefined && outer.method !== inner.method) return false
  if (outer.prefix === undefined) return true
  const path = inner.path ?? inner.prefix
  return path !== undefined && prefixCovers(outer.prefix, path)
}

/**
 * Test whether every action and object of one scope lies inside another.
 * @param state - the committed state.
 * @param inner - the scope being delegated.
 * @param outer - the delegating scope.
 * @returns whether `inner` is a subset of `outer`.
 */
export function scopeWithin(state: NetworkState, inner: RuleScope, outer: RuleScope): boolean {
  return inner.actions.every(action => outer.actions.includes(action))
    && inner.targets.every(target => outer.targets.some(candidate => targetCovers(state, candidate, target)))
}

/**
 * Test whether a rule is in force.
 * A rule is in force while it is unrevoked, unexpired, issued by an admitted node, and resting on an in-force basis.
 * @param state - the committed state.
 * @param rule - the rule to test.
 * @param now - the verifier's clock in Unix milliseconds.
 * @returns whether the rule currently counts.
 */
export function ruleEffective(state: NetworkState, rule: NetworkRule, now: number): boolean {
  if (rule.revokedAt !== undefined || now >= rule.validUntil || !admissionPathOpen(state, rule.issuer)) return false
  if (rule.basis === 'root') return true
  const basis = ruleOf(state, rule.basis)
  return basis !== undefined && basis.holder === rule.issuer && ruleEffective(state, basis, now)
}

function scopeMatches(state: NetworkState, scope: RuleScope, action: NetworkAction, targets: readonly ScopeTarget[]): boolean {
  return scope.actions.includes(action)
    && scope.targets.some(outer => targets.some(inner => targetCovers(state, outer, inner)))
}

function nearestFirst(state: NetworkState, issuers: readonly NetworkNodeId[]): readonly [NetworkNodeId, ...NetworkNodeId[]] {
  const unique = [...new Set(issuers)]
  const sorted = unique.slice().sort((left, right) => ancestorsOf(state, left).length - ancestorsOf(state, right).length)
  // An individual verdict always comes from at least one rule, so the first issuer exists.
  return [sorted[0] as NetworkNodeId, ...sorted.slice(1)]
}

/**
 * Evaluate the rules that match one request.
 * Deny wins; an individual match asks for its issuers' approvals; a delegated match allows the holder to act alone.
 * @param state - the committed state.
 * @param request - the actor, the action, the objects it touches, and the clock.
 * @returns the verdict, with no allow at all reported as `none`.
 */
export function authorize(state: NetworkState, request: AuthorizationRequest): AuthorizationVerdict {
  const actor = nodeOf(state, request.actorId)
  if (actor === undefined || actor.life !== 'live' || !admissionPathOpen(state, request.actorId)) return { kind: 'deny' }
  const matching = state.rules.filter(rule => rule.holder === request.actorId
    && ruleEffective(state, rule, request.now)
    && scopeMatches(state, rule.scope, request.action, request.targets))
  if (matching.some(rule => rule.effect === 'deny')) return { kind: 'deny' }
  const allows = matching.filter(rule => rule.effect === 'allow').map(rule => rule.ruleId)
  const individual = matching.filter(rule => rule.effect === 'allow' && rule.mode === 'individual')
  if (individual.length > 0) return { kind: 'individual', rules: allows, approvers: nearestFirst(state, individual.map(rule => rule.issuer)) }
  if (allows.length > 0) return { kind: 'delegated', rules: allows }
  return { kind: 'none' }
}
