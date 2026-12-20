/** Business addresses and subtree queues: the registry decisions that let one node be reached and one queue be found. */
import { describe, expect, it } from 'vitest'
import type { NetworkRuleId, NetworkState, QueueRegisterOperation } from '../src/index.ts'
import {
  decisionVisibleTo, endpointOf, foldDecisions, parseDecision, parseEnvelope, QUEUE_ID, readDomainOf, registrationOf,
  retryOf, seedOf, topologyView,
} from '../src/index.ts'
import {
  approve, create, destroy, identity, issue, network, newOpId, no, perform, send, sole, type Identity,
} from './harness.ts'

const ORIGIN = 'https://node-a.example'

/** R with a born child A that holds a delegated `queue.create` rule, and a second child B that holds nothing. */
function governed(): { root: Identity; a: Identity; b: Identity; state: NetworkState; ruleId: NetworkRuleId } {
  const root = identity()
  const a = identity()
  const b = identity()
  const born = create(network(root), root, a)
  const granted = issue(born.state, root, a.nodeId, { actions: ['queue.create'], targets: [{ kind: 'node', id: a.nodeId }] })
  return { root, a, b, state: create(granted.state, root, b).state, ruleId: granted.ruleId }
}

/** An envelope as the wire carries it, with the operation a test hands in. */
function wire(state: NetworkState, actor: Identity, operation: unknown, extra: Record<string, unknown> = {}): unknown {
  return {
    command: {
      v: 1, networkId: state.network.networkId, opId: newOpId(), expectedRevision: 0, actorId: actor.nodeId,
      audience: state.network.networkId,
      initiation: { entry: 'caller' }, operation, ...extra,
    },
    proof: { signature: 'AAAA' },
  }
}

describe('endpoint.register', () => {
  it('registers the origin a node serves on, for that node, and lists it until it is released', () => {
    const { root, a, state } = governed()
    const held = perform(state, a, { type: 'endpoint.register', endpointId: ORIGIN }).state
    expect(endpointOf(held, ORIGIN)).toMatchObject({ ownerId: a.nodeId, instanceId: a.nodeId, registeredRevision: 4 })
    expect(held.decisions.at(-1)?.delta.kind).toBe('endpoint.registered')
    const freed = perform(held, root, { type: 'endpoint.release', endpointId: ORIGIN, reason: 'moved' }).state
    expect(endpointOf(freed, ORIGIN)?.releasedRevision).toBe(5)
    expect(freed.decisions.at(-1)?.delta.kind).toBe('endpoint.released')
    // The stored records rebuild and fold back to the same projections.
    expect(foldDecisions(seedOf(freed), freed.decisions)).toEqual(freed)
    for (const decision of freed.decisions.slice(3)) expect(parseDecision(JSON.parse(JSON.stringify(decision)))).toEqual(decision)
    // A view lists only the addresses still in service.
    expect(topologyView(held, root.nodeId).endpoints.map(entry => entry.endpointId)).toEqual([ORIGIN])
    expect(topologyView(freed, root.nodeId).endpoints).toEqual([])
  })

  it('lets the root register a node by name, and refuses an owner or a serving node that is not live, or an actor that is neither', () => {
    const { root, a, b, state } = governed()
    const outsider = identity()
    const named = perform(state, root, { type: 'endpoint.register', endpointId: 'http://10.0.0.9:8080', ownerId: a.nodeId }).state
    expect(endpointOf(named, 'http://10.0.0.9:8080')).toMatchObject({ ownerId: a.nodeId, instanceId: a.nodeId })
    expect(parseDecision(JSON.parse(JSON.stringify(named.decisions.at(-1)))).delta).toMatchObject({ kind: 'endpoint.registered' })
    expect(no(send(named, b, { type: 'endpoint.register', endpointId: ORIGIN, ownerId: a.nodeId })).reason).toBe('DENIED')
    expect(no(send(named, root, { type: 'endpoint.register', endpointId: 'https://b.example', ownerId: outsider.nodeId })).reason).toBe('NOT_FOUND')
    expect(no(send(named, root, { type: 'endpoint.register', endpointId: 'https://b.example', instanceId: outsider.nodeId })).reason).toBe('NOT_FOUND')
    const dead = perform(named, root, destroy(b.nodeId)).state
    expect(no(send(dead, root, { type: 'endpoint.register', endpointId: 'https://b.example', ownerId: b.nodeId })).reason).toBe('NOT_FOUND')
    expect(no(send(dead, root, { type: 'endpoint.register', endpointId: 'https://b.example', instanceId: b.nodeId })).reason).toBe('NOT_FOUND')
    const served = perform(dead, root, { type: 'endpoint.register', endpointId: 'https://b.example', instanceId: a.nodeId }).state
    expect(endpointOf(served, 'https://b.example')).toMatchObject({ ownerId: root.nodeId, instanceId: a.nodeId })
    const parsed = parseEnvelope(wire(served, root, { type: 'endpoint.register', endpointId: 'https://c.example', ownerId: a.nodeId }, { expectedRevision: 6 }))
    expect(parsed.command.operation).toEqual({ type: 'endpoint.register', endpointId: 'https://c.example', ownerId: a.nodeId })
  })

  it('shows an address to the whole network as a routing clue and keeps a queue inside its broker\'s domain', () => {
    const { root, a, b, state, ruleId } = governed()
    const held = perform(state, a, { type: 'endpoint.register', endpointId: ORIGIN }).state
    const address = held.decisions.at(-1)
    if (address === undefined) throw new Error('the registration left no decision')
    expect(decisionVisibleTo(held, readDomainOf(held, a.nodeId), address)).toBe(true)
    expect(decisionVisibleTo(held, readDomainOf(held, b.nodeId), address)).toBe(true)
    expect(topologyView(held, root.nodeId).endpoints.map(entry => entry.endpointId)).toEqual([ORIGIN])
    const registered = perform(held, a, { type: 'queue.register', queueId: 'q', basis: ruleId, approvals: [] }).state
    const registration = registered.decisions.at(-1)
    if (registration === undefined) throw new Error('the registration left no decision')
    expect(decisionVisibleTo(registered, readDomainOf(registered, a.nodeId), registration)).toBe(true)
    expect(decisionVisibleTo(registered, readDomainOf(registered, b.nodeId), registration)).toBe(false)
    expect(topologyView(registered, root.nodeId).registrations.map(entry => entry.queueId)).toEqual(['q'])
    const closed = perform(registered, root, { type: 'queue.close', queueId: 'q', brokerId: a.nodeId, reason: 'x' }).state
    expect(topologyView(closed, root.nodeId).registrations).toEqual([])
    expect(foldDecisions(seedOf(closed), closed.decisions)).toEqual(closed)
    for (const decision of closed.decisions) expect(parseDecision(JSON.parse(JSON.stringify(decision)))).toEqual(decision)
    expect(retryOf('BROKER_UNAVAILABLE')).toBe('reconnect')
  })

  it('refuses an address that is already registered, one that is not an origin, and a node named as an outside runtime', () => {
    const { root, a, state } = governed()
    const held = perform(state, a, { type: 'endpoint.register', endpointId: ORIGIN }).state
    expect(no(send(held, a, { type: 'endpoint.register', endpointId: ORIGIN })).reason).toBe('INVALID_COMMAND')
    expect(no(send(held, a, { type: 'endpoint.register', endpointId: 'https://x.example/path' })).reason).toBe('INVALID_COMMAND')
    expect(no(send(held, root, { type: 'endpoint.register', endpointId: `instance:${a.nodeId}` })).reason).toBe('INVALID_COMMAND')
    expect(no(send(held, root, { type: 'endpoint.register', endpointId: `instance:${a.nodeId}`, instanceId: a.nodeId })).reason).toBe('INVALID_COMMAND')
  })

  it('names a runtime outside the network by its instance id, and hands a released address back only to its owner', () => {
    const { root, a, state } = governed()
    const runtime = identity()
    const outside = `instance:${runtime.nodeId}`
    const held = perform(state, a, { type: 'endpoint.register', endpointId: outside }).state
    expect(endpointOf(held, outside)).not.toHaveProperty('instanceId')
    expect(parseDecision(JSON.parse(JSON.stringify(held.decisions.at(-1)))).delta).toMatchObject({ kind: 'endpoint.registered', endpoint: { endpointId: outside } })
    const freed = perform(held, a, { type: 'endpoint.release', endpointId: outside, reason: 'retired' }).state
    expect(no(send(freed, root, { type: 'endpoint.register', endpointId: outside })).reason).toBe('DENIED')
    expect(endpointOf(perform(freed, a, { type: 'endpoint.register', endpointId: outside }).state, outside)?.releasedRevision).toBeUndefined()
  })

  it('refuses a release of an unknown or already released address by anyone but its owner or the root', () => {
    const { root, a, b, state } = governed()
    const held = perform(state, a, { type: 'endpoint.register', endpointId: ORIGIN }).state
    expect(no(send(held, root, { type: 'endpoint.release', endpointId: 'https://none.example', reason: 'x' })).reason).toBe('NOT_FOUND')
    expect(no(send(held, b, { type: 'endpoint.release', endpointId: ORIGIN, reason: 'x' })).reason).toBe('DENIED')
    const freed = perform(held, a, { type: 'endpoint.release', endpointId: ORIGIN, reason: 'x' }).state
    expect(no(send(freed, a, { type: 'endpoint.release', endpointId: ORIGIN, reason: 'x' })).reason).toBe('DENIED')
  })

  it('rebuilds both address operations from the wire and refuses an unknown field, a missing address, or a doubled endpoint', () => {
    const { a, b, state } = governed()
    const parsed = parseEnvelope(wire(state, a, { type: 'endpoint.register', endpointId: ORIGIN, instanceId: b.nodeId }))
    expect(parsed.command.operation).toEqual({ type: 'endpoint.register', endpointId: ORIGIN, instanceId: b.nodeId })
    const refused: readonly unknown[] = [
      { type: 'endpoint.register', endpointId: ORIGIN, extra: 1 },
      { type: 'endpoint.register', endpointId: 'instance:not-a-uuid' },
      { type: 'endpoint.register' },
      { type: 'endpoint.release', endpointId: ORIGIN },
    ]
    for (const operation of refused) {
      expect(() => parseEnvelope(wire(state, a, operation)), JSON.stringify(operation)).toThrow(/INVALID_COMMAND/u)
    }
  })
})

describe('queue.register', () => {
  it('registers a queue for the root without a rule and for a delegated holder under its rule, then closes it', () => {
    const root = identity()
    const mine = perform(network(root), root, { type: 'queue.register', queueId: 'orders', basis: 'root', approvals: [] }).state
    expect(registrationOf(mine, root.nodeId, 'orders')).toMatchObject({ brokerId: root.nodeId, registeredRevision: 1 })
    const { root: other, a, state, ruleId } = governed()
    expect(mine.decisions[0]?.delta.kind).toBe('queue.registered')
    const theirs = perform(state, a, { type: 'queue.register', queueId: 'orders', basis: ruleId, approvals: [] }).state
    expect(registrationOf(theirs, a.nodeId, 'orders')).not.toHaveProperty('closedRevision')
    const closed = perform(theirs, other, { type: 'queue.close', queueId: 'orders', brokerId: a.nodeId, reason: 'retired' }).state
    expect(registrationOf(closed, a.nodeId, 'orders')?.closedRevision).toBe(5)
  })

  it('takes an individual approval for a subtree broker, and refuses the queue without it', () => {
    const root = identity()
    const a = identity()
    const born = create(network(root), root, a)
    const strict = issue(born.state, root, a.nodeId, { actions: ['queue.create'], targets: [{ kind: 'node', id: a.nodeId }], mode: 'individual' })
    const proposal: QueueRegisterOperation = { type: 'queue.register', queueId: 'audit', basis: strict.ruleId, approvals: [] }
    expect(no(send(strict.state, a, proposal)).reason).toBe('APPROVAL_REQUIRED')
    const approved = perform(strict.state, a, { ...proposal, approvals: [approve(root, strict.state, proposal)] }).state
    expect(approved.decisions.at(-1)?.consumedApprovals).toHaveLength(1)
    expect(registrationOf(approved, a.nodeId, 'audit')).not.toHaveProperty('closedRevision')
  })

  it('refuses a malformed id, a second open queue of one id, a holder without a basis, and a close by a stranger', () => {
    const { root, a, b, state, ruleId } = governed()
    expect(no(send(state, a, { type: 'queue.register', queueId: '-nope', basis: ruleId, approvals: [] })).reason).toBe('INVALID_COMMAND')
    expect(no(send(state, a, { type: 'queue.register', queueId: 'q', basis: 'root', approvals: [] })).reason).toBe('DENIED')
    const held = perform(state, a, { type: 'queue.register', queueId: 'q', basis: ruleId, approvals: [] }).state
    expect(no(send(held, a, { type: 'queue.register', queueId: 'q', basis: ruleId, approvals: [] })).reason).toBe('INVALID_COMMAND')
    expect(no(send(held, root, { type: 'queue.close', queueId: 'q', reason: 'x' })).reason).toBe('NOT_FOUND')
    expect(no(send(held, b, { type: 'queue.close', queueId: 'q', brokerId: a.nodeId, reason: 'x' })).reason).toBe('DENIED')
    expect(no(send(held, root, { type: 'queue.close', queueId: 'none', brokerId: a.nodeId, reason: 'x' })).reason).toBe('NOT_FOUND')
    expect(perform(held, root, { type: 'queue.close', queueId: 'q', brokerId: a.nodeId, reason: 'x' }).state.decisions.at(-1)?.delta.kind).toBe('queue.closed')
    const closed = perform(held, a, { type: 'queue.close', queueId: 'q', reason: 'x' }).state
    expect(no(send(closed, a, { type: 'queue.close', queueId: 'q', reason: 'x' })).reason).toBe('DENIED')
    expect(sole(closed.registrations).closedRevision).toBeDefined()
  })

  it('rebuilds both registry deltas from their stored form and refuses an unknown field or kind', () => {
    const root = identity()
    const mine = perform(network(root), root, { type: 'queue.register', queueId: 'orders', basis: 'root', approvals: [] }).state
    const stored = mine.decisions[0]
    if (stored === undefined) throw new Error('the registration left no decision')
    expect(parseDecision(JSON.parse(JSON.stringify(stored)))).toEqual(stored)
    expect(() => parseDecision({ ...stored, delta: { kind: 'queue.registerd' } })).toThrow(/INVALID_COMMAND/u)
    expect(QUEUE_ID.test('orders.2026:europe-1')).toBe(true)
    expect(() => parseEnvelope(wire(mine, root, { type: 'queue.register', queueId: 'orders', basis: 'root', approvals: [], extra: true }, { expectedRevision: 1 })))
      .toThrow(/INVALID_COMMAND/u)
    expect(() => parseEnvelope(wire(mine, root, { type: 'queue.close', queueId: 'orders', reason: '' }, { expectedRevision: 1 }))).toThrow(/INVALID_COMMAND/u)
  })
})
