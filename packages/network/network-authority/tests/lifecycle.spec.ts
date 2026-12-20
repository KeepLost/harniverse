/**
 * Withdrawal, take-over, and the narrow channel of a withdrawn node at the real committer and over the real control
 * channel (T06, T07, T08): who may withdraw, what a root takes over, what still counts, and what a withdrawn node reads.
 */
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  ApprovalProof, BirthOperation, HostAccountId, NetworkAdmissionId, NetworkEdgeId, NetworkRuleId, NetworkState, RuleBasis, SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import { afterEach, describe, expect, it } from 'vitest'
import { approve, birth, grant, identity, LATER, newRuleId, readmit, withdraw, type GrantInit, type Identity } from '../../network-governance/tests/harness.ts'
import {
  accepted, admit, boot, cleanup, commit, digestOf, envelope, granting, nodeHome, pageOf, proofOf, rest, rooted, treeOf, type Rig,
} from './harness.ts'

afterEach(cleanup)

/** One born child of a parent: the edge and admission its birth opened, the record that committed it, and its rule. */
interface Member {
  readonly who: Identity
  readonly admission: NetworkAdmissionId
  readonly edge: NetworkEdgeId
  readonly record: SignedDecision
  readonly rule: NetworkRuleId
}

/** Commit one operation as `actor` against the revision the root holds now. */
async function submit(rig: Rig, actor: Identity, operation: BirthOperation | ReturnType<typeof withdraw>) {
  return await rig.ctx.networkAuthority.apply({ envelope: envelope(rig.networkId, (await rig.status()).revision, actor, operation) })
}

/** One delegated rule with the id the test chose. */
function ruleOf(operation: ReturnType<typeof grant>, ruleId: NetworkRuleId): ReturnType<typeof grant> {
  return { ...operation, rule: { ...operation.rule, ruleId } }
}

/** Issue one rule to `holder` as `issuer` commits it, and name its id. */
async function issue(rig: Rig, issuer: Identity, holder: Identity, init: GrantInit): Promise<NetworkRuleId> {
  const ruleId = newRuleId()
  await commit(rig, ruleOf(grant(holder.nodeId, init), ruleId), issuer)
  return ruleId
}

/** Bear `child` under `parent`; `approveWith` supplies the approvals an individual rule asks for. */
async function bear(
  rig: Rig, parent: Identity, basis: RuleBasis, child: Identity, approveWith: (operation: BirthOperation) => ApprovalProof[] = () => [],
): Promise<{ admission: NetworkAdmissionId; edge: NetworkEdgeId; record: SignedDecision }> {
  const proposal = birth(parent.nodeId, child, { basis })
  const answer = accepted(await submit(rig, parent, { ...proposal, approvals: approveWith(proposal) }))
  const record = rig.ctx.networkAuthority.recordAt(answer.receipt.revision)
  if (record === undefined) throw new Error('the birth left no record')
  return { admission: proposal.admissionId, edge: proposal.edgeId, record }
}

/** The root's first child, born with no rule, then issued `scope` by the root. */
async function firstChild(rig: Rig, scope: (child: Identity) => GrantInit): Promise<Member> {
  const first = await admit(rig)
  if (first.decision.decision.delta.kind !== 'admission.opened') throw new Error('the birth opened no admission')
  return {
    who: first.child, admission: first.decision.decision.delta.admission.admissionId, edge: first.decision.decision.delta.edge.edgeId,
    record: first.decision, rule: await issue(rig, rig.root, first.child, scope(first.child)),
  }
}

/** Bear `child` under `parent` and issue it `scope`, signed by its parent under `basis`. */
async function branch(rig: Rig, parent: Member, basis: RuleBasis, child: Identity, scope: (child: Identity) => GrantInit): Promise<Member> {
  const born = await bear(rig, parent.who, basis, child)
  return { who: child, ...born, rule: await issue(rig, parent.who, child, { ...scope(child), basis }) }
}

/** A rule letting a node run data calls on itself. */
const callsOnItself = (child: Identity): GrantInit => ({ actions: ['rest.call'], targets: [{ kind: 'node', id: child.nodeId }] })

/** A rule letting a node create children and run data calls across its own subtree, and delegate both on. */
const overSubtree = (child: Identity): GrantInit => ({
  actions: ['child.create', 'rest.call'], targets: [{ kind: 'subtree', id: child.nodeId }], redelegable: true,
})

/** Boot the home of one member as a node of the rig, enrolled with the record that admitted it; the sync timer is off. */
async function node(rig: Rig, member: Member, account = 'uid:2000'): Promise<Context> {
  const ctx = await boot(await nodeHome(member.who), { authority: { syncIntervalMs: 0 } })
  await ctx.networkAuthority.bindNode({
    networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey, hostAccountId: brandString<HostAccountId>(account),
    controlOrigin: rig.origin as string, admission: member.record,
  })
  return ctx
}

/** The state of one network as the approval helper reads it: its id alone is signed. */
const networkOf = (rig: Rig): NetworkState => ({ network: { networkId: rig.networkId } } as unknown as NetworkState)

describe('withdrawal and take-over at the committer (T06)', () => {
  it('lets only the decider withdraw; a take-over hands the withdrawal to the root while the node stays attached', async () => {
    const rig = await rooted()
    const a = await firstChild(rig, overSubtree)
    const b = await branch(rig, a, a.rule, identity(), callsOnItself)
    expect(await submit(rig, rig.root, withdraw(b.admission))).toMatchObject({ ok: false, rejection: { reason: 'NOT_DECIDER' } })
    expect((await treeOf(rig)).admissions.find(entry => entry.admissionId === b.admission)).not.toHaveProperty('closedRevision')
    const taken = await commit(rig, {
      type: 'admission.changeMode', basis: 'root', existing: [b.admission], reason: 'audit',
      rule: { ruleId: newRuleId(), holder: rig.root.nodeId, effect: 'allow', mode: 'delegated', limits: {}, validUntil: LATER, redelegable: false,
        scope: { actions: ['child.create'], targets: [{ kind: 'node', id: b.who.nodeId }] } },
    })
    const shut = await commit(rig, withdraw(b.admission))
    expect([taken.decision.operation, shut.decision.operation]).toEqual(['admission.changeMode', 'admission.withdraw'])
    const tree = await treeOf(rig)
    expect(tree.edges.find(entry => entry.childId === b.who.nodeId)?.state).toBe('attached')
    expect(tree.nodes.find(entry => entry.nodeId === b.who.nodeId)?.life).toBe('live')
    expect(tree.admissions.find(entry => entry.admissionId === b.admission)?.closedRevision).toBe(shut.decision.revision)
  })

  it('counts a withdrawn child against its parent: one of two concurrent births commits and a third is over quota', async () => {
    const rig = await rooted()
    const a = await firstChild(rig, child => ({ actions: ['child.create'], targets: [{ kind: 'node', id: child.nodeId }] }))
    const tight = await issue(rig, rig.root, a.who, {
      actions: ['child.create'], targets: [{ kind: 'node', id: a.who.nodeId }], limits: { maxChildren: 2 },
    })
    const first = await bear(rig, a.who, tight, identity())
    await commit(rig, withdraw(first.admission), a.who)
    const revision = (await rig.status()).revision
    const answers = await Promise.all([identity(), identity()].map(child =>
      rig.ctx.networkAuthority.apply({ envelope: envelope(rig.networkId, revision, a.who, birth(a.who.nodeId, child, { basis: tight })) })))
    expect(answers.filter(answer => answer.ok)).toHaveLength(1)
    expect(await submit(rig, a.who, birth(a.who.nodeId, identity(), { basis: tight })))
      .toMatchObject({ ok: false, rejection: { reason: 'QUOTA_EXCEEDED' } })
  })
})

describe('take-over decisions a node reads after it comes back (T07)', () => {
  it('lets the root withdraw what it approved, leaves the other admission to its decider, and takes over only what it names', async () => {
    const rig = await granting()
    const first = await admit(rig)
    const strict = await issue(rig, rig.root, first.child, { actions: ['child.create'], targets: [{ kind: 'node', id: first.child.nodeId }], mode: 'individual' })
    const loose = await issue(rig, rig.root, first.child, {
      actions: ['child.create'], targets: [{ kind: 'subtree', id: first.child.nodeId }], redelegable: true,
    })
    if (first.decision.decision.delta.kind !== 'admission.opened') throw new Error('the birth opened no admission')
    const a: Member = {
      who: first.child, admission: first.decision.decision.delta.admission.admissionId, edge: first.decision.decision.delta.edge.edgeId,
      record: first.decision, rule: loose,
    }
    const offline = await node(rig, a)
    // B is born under A by the root's own approval; D is born under B by a rule A delegated, so B decides over D.
    const bWho = identity()
    const approved = await bear(rig, a.who, strict, bWho, operation => [approve(rig.root, networkOf(rig), operation)])
    const bRule = await issue(rig, a.who, bWho, { actions: ['child.create'], targets: [{ kind: 'node', id: bWho.nodeId }], basis: loose })
    const d = await bear(rig, bWho, bRule, identity())
    const deciderOf = async (admission: NetworkAdmissionId): Promise<string | undefined> =>
      (await treeOf(rig)).admissions.find(entry => entry.admissionId === admission)?.deciderId
    expect(await deciderOf(approved.admission)).toBe(rig.root.nodeId)
    expect(await deciderOf(d.admission)).toBe(bWho.nodeId)
    const shut = await commit(rig, withdraw(approved.admission))
    const future = await commit(rig, {
      type: 'admission.changeMode', basis: 'root', existing: [], reason: 'from now on',
      rule: { ruleId: newRuleId(), holder: rig.root.nodeId, effect: 'allow', mode: 'delegated', limits: {}, validUntil: LATER, redelegable: false,
        scope: { actions: ['child.create'], targets: [{ kind: 'subtree', id: a.who.nodeId }] } },
    })
    expect(await deciderOf(d.admission)).toBe(bWho.nodeId)
    const named = await commit(rig, {
      type: 'admission.changeMode', basis: 'root', existing: [d.admission], reason: 'audit',
      rule: { ruleId: newRuleId(), holder: rig.root.nodeId, effect: 'allow', mode: 'delegated', limits: {}, validUntil: LATER, redelegable: false,
        scope: { actions: ['child.create'], targets: [{ kind: 'subtree', id: a.who.nodeId }] } },
    })
    expect(await deciderOf(d.admission)).toBe(rig.root.nodeId)
    // The node was offline throughout; one pull shows it the withdrawal and both take-overs as separate decisions.
    const seen: number[] = []
    offline.on('network/decision', (record: { decision: { revision: number } }) => { seen.push(record.decision.revision) })
    expect((await offline.networkAuthority.sync()).throughRevision).toBe((await rig.status()).revision)
    expect(seen).toEqual(expect.arrayContaining([shut.decision.revision, future.decision.revision, named.decision.revision]))
  })
})

describe('a withdrawn node keeps its narrow governance channel (T08)', () => {
  it('refuses the data a descendant asks for over the old path, answers the governance reads, and re-admits under a new id', async () => {
    const rig = await granting()
    const b = await firstChild(rig, overSubtree)
    const bHome = await node(rig, b)
    const c = await branch(rig, b, b.rule, identity(), callsOnItself)
    const cHome = await node(rig, c, 'uid:3000')
    const ask = () => cHome.networkAuthority.authorize({ ...rest(c.who), targets: [{ kind: 'node', id: c.who.nodeId }] })
    const before = await ask()
    if (before.kind !== 'permit') throw new Error(`the first request was refused: ${JSON.stringify(before)}`)
    const shut = await commit(rig, { ...withdraw(b.admission), reason: 'contract ended' })
    expect(await ask()).toMatchObject({ kind: 'rejected', rejection: { reason: 'DENIED' } })
    await bHome.networkAuthority.sync()
    const page = await pageOf(rig, b.who, 0, 256)
    expect(page.decisions.find(record => record.decision.revision === shut.decision.revision)?.decision.reason).toBe('contract ended')
    const view = accepted(await bHome.networkAuthority.topology({ proof: proofOf(b.who, 'network/topology', {}) }))
    expect(view.edges.filter(entry => entry.childId === c.who.nodeId || entry.childId === b.who.nodeId).map(entry => entry.state))
      .toEqual(['attached', 'attached'])
    const again = await commit(rig, readmit(b.edge, 'root'))
    const reopened = (await treeOf(rig)).admissions.find(entry => entry.edgeId === b.edge && entry.closedRevision === undefined)
    expect(reopened?.admissionId).not.toBe(b.admission)
    expect(again.decision.revision).toBeGreaterThan(shut.decision.revision)
    await cHome.networkAuthority.sync()
    expect((await ask()).kind).toBe('permit')
    // The permit the root issued before the withdrawal does not revive with the re-admission.
    await expect(rig.ctx.networkAuthority.consume(before.permit, {
      expected: { executorId: c.who.nodeId, actorId: c.who.nodeId, action: 'rest.call', resourceDigest: digestOf(rest(c.who).resource) },
    }, () => Promise.resolve(true))).rejects.toMatchObject({ reason: 'DENIED' })
  })
})
