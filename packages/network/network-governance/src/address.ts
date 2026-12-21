/**
 * The registry decisions a network routes by: the business addresses nodes register, and the queues subtree brokers
 * keep. An address is only a routing clue — every connection still proves the instance and its permit — and a queue
 * exists for publish and audit only once its broker registered it at the root.
 */
import { brandString } from '@deepseek-ai/dsh-brand'
import { admit, audienceOf, refused } from './admission.ts'
import { withEndpoint, withRegistration } from './records.ts'
import { accepted, type Reduction } from './reduction.ts'
import { endpointOf, nodeOf, registrationOf, revisionOf } from './topology.ts'
import type {
  EndpointRegisterOperation,
  EndpointReleaseOperation,
  NetworkCommand,
  NetworkEndpoint,
  NetworkNodeId,
  NetworkQueueRegistration,
  NetworkState,
  QueueCloseOperation,
  QueueRegisterOperation,
} from './types.ts'

/** The prefix of an endpoint that names a runtime outside the network by its instance id. */
const OUTSIDE = 'instance:'

/**
 * Register one business address: an origin a registered node serves on, or a runtime outside the network by its id.
 * @param state - the committed state.
 * @param command - the command.
 * @param op - the registration operation.
 * @returns the reduction, or a refusal.
 */
export function registerEndpoint(state: NetworkState, command: NetworkCommand, op: EndpointRegisterOperation): Reduction {
  const { opId } = command
  const owner = op.ownerId ?? command.actorId
  const holder = nodeOf(state, owner)
  if (holder === undefined || holder.life !== 'live') return refused(opId, 'NOT_FOUND', 'the endpoint owner is not a live node')
  if (command.actorId !== owner && command.actorId !== state.network.rootId) return refused(opId, 'DENIED', 'only the owner or the root registers an endpoint')
  const held = endpointOf(state, op.endpointId)
  if (held !== undefined && held.releasedRevision === undefined) return refused(opId, 'INVALID_COMMAND', 'the endpoint is already registered')
  let endpointId: string
  let served: NetworkNodeId | undefined
  if (op.endpointId.startsWith(OUTSIDE)) {
    const named = op.endpointId.slice(OUTSIDE.length)
    if (op.instanceId !== undefined) return refused(opId, 'INVALID_COMMAND', 'an outside endpoint names one instance id and no serving node')
    if (nodeOf(state, brandString<NetworkNodeId>(named)) !== undefined) return refused(opId, 'INVALID_COMMAND', 'a registered node is reached by the origin it serves on')
    endpointId = op.endpointId
  } else {
    endpointId = op.endpointId
    served = op.instanceId ?? owner
    const server = nodeOf(state, served)
    if (server === undefined || server.life !== 'live') return refused(opId, 'NOT_FOUND', 'the serving node is not a live node')
  }
  if (held !== undefined && held.ownerId !== owner) return refused(opId, 'DENIED', 'a released endpoint is re-registered by its owner only')
  const endpoint: NetworkEndpoint = {
    endpointId, ownerId: owner, registeredRevision: revisionOf(state) + 1,
    ...(served === undefined ? {} : { instanceId: served }),
  }
  return accepted(withEndpoint(state, endpoint), {
    subject: endpointId,
    basis: 'root',
    affectedIds: [endpointId],
    recipients: audienceOf(state, [owner, state.network.rootId]),
    consumedApprovals: [],
    delta: { kind: 'endpoint.registered', endpoint },
  })
}

/**
 * Release one business address; traffic to it is no longer this network's.
 * @param state - the committed state.
 * @param command - the command.
 * @param op - the release operation.
 * @returns the reduction, or a refusal.
 */
export function releaseEndpoint(state: NetworkState, command: NetworkCommand, op: EndpointReleaseOperation): Reduction {
  const { opId } = command
  const held = endpointOf(state, op.endpointId)
  if (held === undefined) return refused(opId, 'NOT_FOUND', 'unknown endpoint')
  if (held.releasedRevision !== undefined) return refused(opId, 'DENIED', 'the endpoint is already released')
  if (command.actorId !== held.ownerId && command.actorId !== state.network.rootId) return refused(opId, 'DENIED', 'only the owner or the root releases an endpoint')
  const endpoint: NetworkEndpoint = { ...held, releasedRevision: revisionOf(state) + 1 }
  return accepted(withEndpoint(state, endpoint), {
    subject: op.endpointId,
    basis: 'root',
    affectedIds: [op.endpointId],
    recipients: audienceOf(state, [held.ownerId, state.network.rootId]),
    reason: op.reason,
    consumedApprovals: [],
    delta: { kind: 'endpoint.released', endpoint },
  })
}

/**
 * Register one queue this node keeps as a subtree broker; the root itself needs no rule, anyone else a `queue.create` basis.
 * @param state - the committed state.
 * @param command - the command.
 * @param op - the registration operation.
 * @param now - the verifier's clock in Unix milliseconds.
 * @returns the reduction, or a refusal.
 */
export function registerQueue(state: NetworkState, command: NetworkCommand, op: QueueRegisterOperation, now: number): Reduction {
  const { opId } = command
  const held = registrationOf(state, command.actorId, op.queueId)
  if (held !== undefined && held.closedRevision === undefined) return refused(opId, 'INVALID_COMMAND', 'the queue id is already registered')
  const admitted = admit(state, command, op, command.actorId, op.basis, op.approvals, 'queue.create', [{ kind: 'node', id: command.actorId }], now)
  if ('rejection' in admitted) return admitted
  const registration: NetworkQueueRegistration = {
    networkId: state.network.networkId, brokerId: command.actorId, queueId: op.queueId, registeredRevision: revisionOf(state) + 1,
  }
  return accepted(withRegistration(state, registration), {
    subject: op.queueId,
    basis: op.basis,
    affectedIds: [op.queueId],
    recipients: audienceOf(state, [command.actorId, state.network.rootId]),
    consumedApprovals: admitted.consumed,
    delta: { kind: 'queue.registered', registration },
  })
}

/**
 * Close one registered queue: publishing stops, the audit log stays.
 * @param state - the committed state.
 * @param command - the command.
 * @param op - the close operation.
 * @returns the reduction, or a refusal.
 */
export function closeQueue(state: NetworkState, command: NetworkCommand, op: QueueCloseOperation): Reduction {
  const { opId } = command
  const held = registrationOf(state, op.brokerId ?? command.actorId, op.queueId)
  if (held === undefined) return refused(opId, 'NOT_FOUND', 'unknown queue')
  if (held.closedRevision !== undefined) return refused(opId, 'DENIED', 'the queue is already closed')
  if (command.actorId !== held.brokerId && command.actorId !== state.network.rootId) return refused(opId, 'DENIED', 'only the broker or the root closes a queue')
  const registration: NetworkQueueRegistration = { ...held, closedRevision: revisionOf(state) + 1 }
  return accepted(withRegistration(state, registration), {
    subject: op.queueId,
    basis: 'root',
    affectedIds: [op.queueId],
    recipients: audienceOf(state, [held.brokerId, state.network.rootId]),
    reason: op.reason,
    consumedApprovals: [],
    delta: { kind: 'queue.closed', registration },
  })
}
