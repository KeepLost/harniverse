/**
 * The reads and the one submission the management plane makes of an authority: each node of the tree with the relation
 * it stands under and the decisions it has not acknowledged, and the relation operation the owner asks this home to
 * sign. Pure functions over committed projections; the service reads the operational facts, signs, and commits.
 */

import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  NetworkError, openAdmissionOf, parentEdgeOf,
  type DelegateOperation, type DestroyOperation, type DetachOperation, type EndpointRegisterOperation, type EndpointReleaseOperation,
  type NetworkAdmissionId, type NetworkEdgeId, type NetworkId, type NetworkNodeId, type NetworkRuleId, type NetworkState,
  type ReadmitOperation, type RevokeOperation, type RuleBasis, type WithdrawOperation,
} from '@deepseek-ai/dsh-network-governance'
import type {
  AckRecord, NetworkAuditPage, NetworkNodeRow, NetworkRelationRequest, QueueOverview, TransferOverview,
} from './types.ts'

/** The relation operations the management plane submits, each named as the governance kernel names it. */
export type RelationOperation =
  | WithdrawOperation | ReadmitOperation | DetachOperation | DestroyOperation | EndpointRegisterOperation | EndpointReleaseOperation
  | DelegateOperation | RevokeOperation

/** The queue service, as far as the management plane reads it: one queue's audit body, and the operational facts. */
export interface QueueReader {
  auditRead(
    queueRef: { readonly networkId: NetworkId; readonly brokerId: NetworkNodeId; readonly queueId: string },
    options: { readonly fromOffset: number; readonly toOffset?: number; readonly reason: string },
  ): Promise<NetworkAuditPage>
  overview(): Promise<QueueOverview>
}

/** The transfer service, as far as the management plane reads it. */
export interface TransferReader {
  overview(): Promise<TransferOverview>
}

/**
 * List every node of the tree with the relation it stands under and the decisions addressed to it that it has not
 * acknowledged. A root holds every decision, so it counts none; a node that never acknowledged one has every decision
 * addressed to it still unconfirmed.
 * @param state - the committed projections, or `undefined` while the home's store opened none.
 * @param acks - every acknowledgement the root holds.
 * @returns the rows sorted by node id.
 */
export function nodeRowsOf(state: NetworkState | undefined, acks: readonly AckRecord[]): NetworkNodeRow[] {
  if (state === undefined) return []
  const through = new Map(acks.map(ack => [ack.nodeId, ack] as const))
  const { rootId } = state.network
  const unconfirmed = new Map<NetworkNodeId, number>()
  for (const decision of state.decisions) {
    for (const nodeId of decision.recipients) {
      if (nodeId === rootId) continue
      const ack = through.get(nodeId)
      if (ack !== undefined && decision.revision <= ack.throughRevision) continue
      unconfirmed.set(nodeId, (unconfirmed.get(nodeId) ?? 0) + 1)
    }
  }
  return [...state.nodes].sort((left, right) => left.nodeId.localeCompare(right.nodeId)).map((node): NetworkNodeRow => {
    const ack = through.get(node.nodeId)
    const row: NetworkNodeRow = {
      nodeId: node.nodeId, identityKey: node.identityKey, hostAccountId: node.hostAccountId, life: node.life,
      relation: node.nodeId === rootId ? 'root' : 'ended', unconfirmed: unconfirmed.get(node.nodeId) ?? 0,
      ...(ack === undefined ? {} : { acknowledged: { throughRevision: ack.throughRevision, at: ack.at } }),
    }
    const edge = parentEdgeOf(state, node.nodeId)
    if (edge === undefined) return row
    const admission = openAdmissionOf(state, edge.edgeId)
    return {
      ...row,
      relation: admission === undefined ? 'withdrawn' : 'attached',
      edge: { edgeId: edge.edgeId, parentId: edge.parentId, kind: edge.kind },
      ...(admission === undefined ? {} : { admission: { admissionId: admission.admissionId, deciderId: admission.deciderId } }),
    }
  })
}

/**
 * Build the relation operation the owner asked for from the fields the request carries. Only an omission is refused
 * here; who may commit the operation, and over what, the root judges when the signed command arrives.
 * @param input - the request as the wire carried it.
 * @returns the operation the home signs.
 * @throws a `NetworkError` with `INVALID_COMMAND` when an operation lacks a field it reads.
 */
export function relationOf(input: NetworkRelationRequest): RelationOperation {
  const { operation } = input
  const needed = (field: 'admissionId' | 'edgeId' | 'nodeId' | 'endpointId' | 'basis' | 'ruleId' | 'reason'): string => {
    const value = input[field]
    if (typeof value !== 'string' || value === '') throw new NetworkError('INVALID_COMMAND', `${operation} needs ${field}`)
    return value
  }
  switch (operation) {
    case 'admission.withdraw':
      return { type: operation, admissionId: brandString<NetworkAdmissionId>(needed('admissionId')), reason: needed('reason') }
    case 'admission.readmit':
      return {
        type: operation, admissionId: brandString<NetworkAdmissionId>(randomUUID()), edgeId: brandString<NetworkEdgeId>(needed('edgeId')),
        basis: needed('basis') as RuleBasis, approvals: [],
      }
    case 'edge.detach':
      return { type: operation, edgeId: brandString<NetworkEdgeId>(needed('edgeId')), reason: needed('reason') }
    case 'node.destroy':
      return { type: operation, nodeId: brandString<NetworkNodeId>(needed('nodeId')), reason: needed('reason') }
    case 'endpoint.register':
      return {
        type: operation, endpointId: needed('endpointId'),
        ...(input.instanceId === undefined ? {} : { instanceId: brandString<NetworkNodeId>(input.instanceId) }),
      }
    case 'endpoint.release':
      return { type: operation, endpointId: needed('endpointId'), reason: needed('reason') }
    case 'rule.delegate': {
      const rule = input.rule
      if (rule === undefined) throw new NetworkError('INVALID_COMMAND', `${operation} needs rule`)
      const holder = rule.holder
      if (typeof holder !== 'string' || holder === '') throw new NetworkError('INVALID_COMMAND', `${operation} needs rule.holder`)
      const holderId = brandString<NetworkNodeId>(holder)
      return {
        type: operation, basis: needed('basis') as RuleBasis,
        rule: {
          ruleId: brandString<NetworkRuleId>(rule.ruleId === undefined || rule.ruleId === '' ? randomUUID() : rule.ruleId),
          holder: holderId, effect: 'allow',
          scope: { actions: rule.actions, targets: rule.targets ?? [{ kind: 'node', id: holderId }] },
          mode: rule.mode, limits: rule.maxChildren === undefined ? {} : { maxChildren: rule.maxChildren },
          validUntil: rule.validUntil, redelegable: rule.redelegable,
        },
      }
    }
    case 'rule.revoke':
      return { type: operation, ruleId: brandString<NetworkRuleId>(needed('ruleId')), reason: needed('reason') }
  }
}
