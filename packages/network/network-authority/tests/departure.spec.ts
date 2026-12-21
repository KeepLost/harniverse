/**
 * The pure readings behind a node's self-effects: what its projection says it must do, what destroying its credentials
 * touches, and how a root record that still owes an adoption is stored.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join as pathJoin } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { NetworkEdgeId, NetworkId, NetworkNodeId, NetworkOpId, NetworkState, NetworkRuleId, SignedDecision, SubtreeSplit } from '@deepseek-ai/dsh-network-governance'
import { afterEach, describe, expect, it } from 'vitest'
import { create, detach, destroy, grant, identity, join, network, perform, sole, type Identity } from '../../network-governance/tests/harness.ts'
import { departureOf, destroyLocalIdentity, holdsHostSlot } from '../src/lifecycle.ts'
import { parseAuthorityRecord } from '../src/spec.ts'

const directories: string[] = []

afterEach(async () => {
  while (directories.length) await rm(directories.pop() as string, { recursive: true, force: true })
})

/** R → A → C: A joined to R, so it may be cut loose, and C born under a rule R issued A. */
function tree(): { root: Identity; a: Identity; c: Identity; state: NetworkState; edge: NetworkEdgeId; cEdge: NetworkEdgeId } {
  const root = identity()
  const a = identity()
  const c = identity()
  const base = network(root)
  const joined = perform(base, root, join(base, root, root, a))
  const rule = brandString<NetworkRuleId>('11111111-1111-4111-8111-111111111111')
  const issued = grant(a.nodeId, { actions: ['child.create', 'child.join'], targets: [{ kind: 'node', id: a.nodeId }] })
  const granted = perform(joined.state, root, { ...issued, rule: { ...issued.rule, ruleId: rule } })
  const born = create(granted.state, a, c, { basis: rule })
  return { root, a, c, state: born.state, edge: joined.operation.edgeId, cEdge: born.edgeId }
}

/** A split as a detach or a destruction records it, read back from the decision that carries it. */
function splitOf(state: NetworkState, rootId: NetworkNodeId): SubtreeSplit {
  const record = state.decisions.find((decision) => {
    const { delta } = decision
    return (delta.kind === 'edge.ended' || delta.kind === 'node.destroyed') && delta.splits !== undefined
  })
  const { delta } = record ?? {}
  if (delta === undefined || (delta.kind !== 'edge.ended' && delta.kind !== 'node.destroyed') || delta.splits === undefined) {
    throw new Error('no decision carries a split')
  }
  return sole(delta.splits.filter(split => split.rootId === rootId))
}

describe('what a node\'s projection says it must do', () => {
  it('reads nothing under an attached edge, a freed node once its edge ended, and a promoted parent with its members', () => {
    const { root, a, c, state, edge } = tree()
    expect(departureOf(state, root.nodeId)).toBeUndefined()
    expect(departureOf(state, a.nodeId)).toBeUndefined()
    expect(departureOf(state, c.nodeId)).toBeUndefined()
    const loose = perform(state, a, detach(edge)).state
    expect(departureOf(loose, a.nodeId)).toMatchObject({ kind: 'promoted', split: { rootId: a.nodeId } })
    expect(departureOf(loose, c.nodeId)).toMatchObject({ kind: 'member', split: splitOf(loose, a.nodeId) })
    // A joined leaf under the loose parent has no child: once it detaches it merely stands alone.
    const leaf = identity()
    const joinedLeaf = perform(loose, a, join(loose, a, a, leaf, { basis: ruleOf(loose, a.nodeId) })).state
    const leafEdge = sole(joinedLeaf.edges.filter(entry => entry.childId === leaf.nodeId)).edgeId
    const alone = perform(joinedLeaf, leaf, detach(leafEdge)).state
    expect(departureOf(alone, leaf.nodeId)).toMatchObject({ kind: 'freed' })
    expect(departureOf(alone, c.nodeId)).toMatchObject({ kind: 'member' })
  })

  it('reads a tombstone as destroyed before anything else, and a handed-over domain as moved', () => {
    const { root, a, c, state } = tree()
    const dead = perform(state, a, destroy(a.nodeId)).state
    expect(departureOf(dead, a.nodeId)).toMatchObject({ kind: 'destroyed' })
    expect(departureOf(dead, root.nodeId)).toBeUndefined()
    // The child the destruction cut loose stands alone: its own edge ended and no split names it.
    expect(dead.decisions.at(-1)?.delta.kind).toBe('node.destroyed')
    expect(departureOf(dead, c.nodeId)).toMatchObject({ kind: 'freed' })
    const successor = {
      networkId: brandString<NetworkId>('22222222-2222-4333-8444-555555555555'), rootId: root.nodeId, rootKey: root.publicKey,
      opId: brandString<NetworkOpId>('33333333-2222-4333-8444-555555555555'), digest: 'AAAA', phase: 'succeeded' as const,
    }
    const first = state.decisions[0]
    if (first === undefined) throw new Error('the tree holds no decision')
    const record: SignedDecision = { decision: first, signature: 'AAAA' }
    const moved: NetworkState = {
      ...state, successor,
      decisions: [...state.decisions, { ...first, revision: first.revision + 100, delta: { kind: 'subtree.succeeded', successor, record } }],
    }
    expect(departureOf(moved, a.nodeId)).toMatchObject({ kind: 'moved', successor })
    expect(departureOf({ ...moved, successor: { ...successor, phase: 'frozen' } }, a.nodeId)).toBeUndefined()
  })
})

/** The rule A holds in `state`, as the basis of a join A authors. */
function ruleOf(state: NetworkState, holder: NetworkNodeId): NetworkRuleId {
  return sole(state.rules.filter(rule => rule.holder === holder)).ruleId
}

describe('destroying a home\'s identity credentials', () => {
  it('removes the instance record and the key, keeping a tombstone of the record', async () => {
    const home = await mkdtemp(pathJoin(tmpdir(), 'departure-'))
    directories.push(home)
    await mkdir(pathJoin(home, 'peers'), { recursive: true })
    await writeFile(pathJoin(home, 'peers', 'identity.pem'), 'key', { mode: 0o600 })
    await writeFile(pathJoin(home, 'instance.json'), '{"instanceId":"x"}')
    await destroyLocalIdentity(home)
    expect(await readFile(pathJoin(home, 'peers', 'identity.destroyed'), 'utf8')).toBe('{"instanceId":"x"}')
    await expect(readFile(pathJoin(home, 'peers', 'identity.pem'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(pathJoin(home, 'instance.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    // A home that already lost its record loses nothing more; the tombstone stays as it was written.
    await destroyLocalIdentity(home)
    expect(await readFile(pathJoin(home, 'peers', 'identity.destroyed'), 'utf8')).toBe('{"instanceId":"x"}')
  })

  it('tells a launch that holds a slot from one that holds none', () => {
    expect(holdsHostSlot({ get: () => undefined } as never)).toBe(false)
    expect(holdsHostSlot({ get: () => ({ launch: 'free' }) } as never)).toBe(false)
    expect(holdsHostSlot({ get: () => ({ launch: 'exception' }) } as never)).toBe(true)
    expect(holdsHostSlot({ get: () => ({ launch: 'managed' }) } as never)).toBe(true)
  })
})

describe('the stored record of a root that owes an adoption', () => {
  const base = {
    kind: 'root', networkId: brandString('11111111-2222-4333-8444-555555555555'), rootId: brandString('aaaaaaaa-2222-4333-8444-555555555555'),
    rootKey: 'AAAA', hostAccountId: 'uid:1', createdAt: 1, hosts: [],
  }
  const predecessor = { networkId: brandString('bbbbbbbb-2222-4333-8444-555555555555'), rootId: brandString('cccccccc-2222-4333-8444-555555555555'), rootKey: 'BBBB' }

  it('rebuilds the pending adoption whole, and refuses one that does not parse', () => {
    const held = tree().state.decisions[0]
    if (held === undefined) throw new Error('the tree holds no decision')
    const adoption = { record: { decision: held, signature: 'SIG' }, predecessor }
    expect(parseAuthorityRecord({ ...base, adoption })).toEqual({ ...base, adoption })
    expect(parseAuthorityRecord(base)).toEqual(base)
    expect(() => parseAuthorityRecord({ ...base, adoption: { record: { decision: 1, signature: 'SIG' }, predecessor } })).toThrow()
    expect(() => parseAuthorityRecord({ ...base, adoption: { record: adoption.record, predecessor: { ...predecessor, rootKey: 'not a key!' } } })).toThrow()
    expect(() => parseAuthorityRecord({ ...base, adoption: { record: adoption.record } })).toThrow()
  })
})
