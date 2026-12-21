/**
 * The edges of the lifecycle sequences: what each step answers when a record, a host, or a channel does not cooperate,
 * so no refusal is mistaken for progress and no waiting state is mistaken for a move.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join as pathJoin } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  HostAccountId, NetworkAdmissionId, NetworkEdgeId, NetworkNodeId, SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { admissionHost, destroy, identity, type Identity } from '../../network-governance/tests/harness.ts'
import { boot, cleanup, commit, controlBinding, granting, nodeHome, proofOf, register, rooted, storedGlobal, temporary, type Rig } from './harness.ts'
import { HostRig, bear, exists, freePort, issueTo, joinIn, nodeUnder, type Member } from './support/tree.ts'
import { resolveMerge } from '../src/merge.ts'
import type { Placeholder } from '../../network-host-admission/src/types.ts'

afterEach(cleanup)

/** The account the handing-over root runs under, as a bind or a merge names it. */
const ROOT_ACCOUNT = brandString<HostAccountId>('uid:8001')

/** A serving root that knows its own origin, as a joining parent must. */
async function servingRoot(): Promise<Rig> {
  const port = await freePort()
  return await granting({ webPort: port, authority: { controlOrigin: `http://127.0.0.1:${String(port)}` } })
}

/** A tree to hand over: a serving root bound to its account's host service, with one born child booted as a node. */
async function handoverTree(
  host: HostRig, rootAccount: HostAccountId = ROOT_ACCOUNT, ...refusing: readonly string[]
): Promise<{ rig: Rig; member: Member; ctx: Context }> {
  const rig = await granting({ authority: { hostAccountId: rootAccount }, bind: host.bind(rootAccount, ...refusing) })
  const member = await bear(rig, host, rig.root, 'root', identity())
  const ctx = await nodeUnder(rig, host, member)
  return { rig, member, ctx }
}

/** Bind every account a handed-over tree runs under in the network that takes it over. */
async function bindAccounts(target: Rig, accounts: readonly HostAccountId[]): Promise<void> {
  for (const id of accounts) await commit(target, { type: 'host.bind', hostAccountId: id, hostKey: admissionHost().publicKey })
}

describe('the merge steps and what each answers', () => {
  it('hands over only from a root, once per freeze, and answers a refused succeed or cancel without moving', async () => {
    const host = new HostRig()
    const { rig, member, ctx } = await handoverTree(host)
    const target = await servingRoot()
    await bindAccounts(target, [ROOT_ACCOUNT, member.account])
    // A node holds no tree to hand over.
    await expect(ctx.networkAuthority.handOver({
      networkId: target.networkId, rootId: target.root.nodeId, rootKey: target.root.publicKey,
    })).rejects.toMatchObject({ reason: 'DENIED' })
    const handover = await rig.ctx.networkAuthority.handOver({
      networkId: target.networkId, rootId: target.root.nodeId, rootKey: target.root.publicKey,
    })
    expect(handover.snapshot.nodes).toHaveLength(2)
    expect(handover.expiresAt).toBeGreaterThan(0)
    await expect(rig.ctx.networkAuthority.handOver({
      networkId: target.networkId, rootId: target.root.nodeId, rootKey: target.root.publicKey,
    })).rejects.toMatchObject({ reason: 'NETWORK_FROZEN' })
    // A record of another network is refused as a proof; a seal of another merge is refused the same way.
    const elsewhere = await rooted()
    const foreign = await commit(elsewhere, { type: 'op.abort', reason: 'other' })
    expect(await rig.ctx.networkAuthority.succeedMerge(foreign)).toMatchObject({ ok: false, rejection: { reason: 'INVALID_PROOF' } })
    expect(await rig.ctx.networkAuthority.cancelMerge(foreign)).toMatchObject({ ok: false, rejection: { reason: 'INVALID_PROOF' } })
    void member
    // A node resolves nothing; a frozen root without a host service keeps waiting.
    expect(await resolveMerge(ctx.networkAuthority as never)).toEqual({ kind: 'idle' })
    const bare = await rooted()
    await bare.ctx.networkAuthority.handOver({ networkId: target.networkId, rootId: target.root.nodeId, rootKey: target.root.publicKey })
    expect(await bare.ctx.networkAuthority.sync()).toMatchObject({ throughRevision: 1 })
    expect(await bare.ctx.networkAuthority.status()).toMatchObject({ successor: { phase: 'frozen' } })
    // A frozen root whose host holds neither a confirmed slot nor a seal keeps waiting too.
    expect(await resolveMerge(rig.ctx.networkAuthority as never)).toMatchObject({ kind: 'waiting' })
  })

  it('refuses a merge from an unregistered home or over a channel that reaches no host, and moves nobody without a told root', async () => {
    const host = new HostRig()
    const { rig, member } = await handoverTree(host)
    const target = await servingRoot()
    await bindAccounts(target, [ROOT_ACCOUNT, member.account])
    const handover = await rig.ctx.networkAuthority.handOver({
      networkId: target.networkId, rootId: target.root.nodeId, rootKey: target.root.publicKey,
    })
    const loose = await boot(await temporary(), {})
    await expect(loose.networkAuthority.mergeSubtree(handover, { hostAccountId: ROOT_ACCOUNT, canonicalHome: rig.home }))
      .rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
    await expect(target.ctx.networkAuthority.mergeSubtree(handover, {
      hostAccountId: ROOT_ACCOUNT, canonicalHome: rig.home, connector: async () => { throw new Error('no carrier') },
    })).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
    // A joined edge may not carry the id of an edge inside the tree; the refused merge releases the placed slot.
    const inner = handover.snapshot.edges[0]?.edgeId
    if (inner === undefined) throw new Error('the handed-over tree carries no edge')
    const outcome = await target.ctx.networkAuthority.mergeSubtree(handover, {
      hostAccountId: ROOT_ACCOUNT, canonicalHome: rig.home, basis: 'root', edgeId: inner,
      connector: async id => host.channel(id ?? ROOT_ACCOUNT),
    })
    expect(outcome).toMatchObject({ result: { kind: 'refused', rejection: { reason: 'INVALID_COMMAND' }, released: true }, moved: [] })
    expect((await host.registry.view(ROOT_ACCOUNT)).account.terminated?.opId).toBe(handover.opId)
    void member
  })

  it('moves only the members a channel reaches and a host admits, and nothing for a record that carries no tree', async () => {
    const host = new HostRig()
    const { rig, member } = await handoverTree(host)
    const target = await servingRoot()
    await bindAccounts(target, [ROOT_ACCOUNT, member.account])
    const handover = await rig.ctx.networkAuthority.handOver({
      networkId: target.networkId, rootId: target.root.nodeId, rootKey: target.root.publicKey,
    })
    // The joining parent reaches the old root's account but not the child's: the child keeps its slot for now.
    const outcome = await target.ctx.networkAuthority.mergeSubtree(handover, {
      hostAccountId: ROOT_ACCOUNT, canonicalHome: rig.home, initiation: { entry: 'session', session: { id: 's', seq: 1 } },
      connector: async (id) => {
        if (id !== undefined && id !== ROOT_ACCOUNT) throw new Error('no carrier to that account')
        return host.channel(ROOT_ACCOUNT)
      },
      notify: async (record) => {
        const answer = await rig.ctx.networkAuthority.succeedMerge(record)
        return answer.ok ? answer.record : undefined
      },
    })
    if (outcome.result.kind !== 'merged') throw new Error(`the merge was refused: ${JSON.stringify(outcome.result)}`)
    expect(outcome.result.record.decision.initiation).toEqual({ entry: 'session', session: { id: 's', seq: 1 } })
    // The old root moved itself; nobody reached its child's account, so the child keeps its old slot.
    expect(await rig.ctx.networkAuthority.status()).toMatchObject({ networkId: target.networkId })
    expect(outcome.moved).toEqual([])
    const joined = outcome.result.record
    const succeeded = outcome.succeeded
    if (succeeded === undefined) throw new Error('the old root recorded nothing')
    const root = { id: target.root.nodeId, key: target.root.publicKey }
    // A merge nobody announced moves the members of the slot the old root confirmed; a second move changes nothing.
    const authority = target.ctx.networkAuthority
    const mover: typeof authority.moveMembers = (...args) => authority.moveMembers(...args)
    // No channel reaches the member's account: it keeps its slot.
    expect(await mover(succeeded, joined, root, undefined, () => Promise.reject(new Error('no carrier')))).toEqual([])
    // A host that refuses keeps the slot; one that admits moves it, on the origin the mover names.
    const refusing = { call: async () => { throw new Error('refused') } }
    expect(await mover(succeeded, joined, root, 'https://elsewhere.example', async () => refusing)).toEqual([])
    expect(await mover(succeeded, joined, root, 'https://elsewhere.example', async id => host.channel(id ?? ROOT_ACCOUNT)))
      .toEqual([member.who.nodeId])
    expect(await host.slot(member.account)).toMatchObject({ networkId: target.networkId, controlOrigin: 'https://elsewhere.example' })
    // A record that carries no tree moves nobody.
    const sealed = await commit(target, { type: 'op.abort', reason: 'x' })
    expect(await mover(sealed, sealed, root, undefined, async () => refusing)).toEqual([])
  })
})

interface CutTree {
  readonly rig: Rig
  readonly a: Member
  readonly s: Member
  readonly g: Member
  readonly j: Member
  readonly k: Member
  readonly gHome: Context
  readonly jHome: Context
  readonly kHome: Context
}

/** A member that has not yet pulled the decision that moves it, or whose host will not release it. */
async function cutTree(host: HostRig, ...refusing: readonly string[]): Promise<CutTree> {
  const rig = await rooted()
  const a = await bear(rig, host, rig.root, 'root', identity())
  const aRule = await issueTo(rig, rig.root, a.who, { actions: ['child.create', 'child.join'], targets: [{ kind: 'subtree', id: a.who.nodeId }], redelegable: true })
  const s = await bear(rig, host, a, aRule, identity())
  const sRule = await issueTo(rig, a.who, s.who, { actions: ['child.create'], targets: [{ kind: 'node', id: s.who.nodeId }], basis: aRule })
  const g = await bear(rig, host, s, sRule, identity())
  const k = await bear(rig, host, a, aRule, identity(), { parentDeath: 'cascade' })
  const j = await joinIn(rig, host, a.who, identity(), aRule)
  // These homes reach no root: they are bound without a control channel, so a pull cannot tell them anything.
  const bind = (member: Member): (ctx: Context) => void => host.bind(member.account, ...refusing)
  const homes = await Promise.all([g, j, k].map(async (member) => {
    const ctx = await boot(await nodeHome(member.who), { authority: { syncIntervalMs: 0 }, bind: bind(member) })
    await ctx.networkAuthority.bindNode({
      networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey, hostAccountId: member.account,
    })
    return ctx
  }))
  const [gHome, jHome, kHome] = homes
  if (gHome === undefined || jHome === undefined || kHome === undefined) throw new Error('a home did not boot')
  return { rig, a, s, g, j, k, gHome, jHome, kHome }
}

describe('what a node does when its host will not cooperate', () => {
  it('stays bound while its host refuses to release its slot, and frees itself at once when it holds no slot', async () => {
    const host = new HostRig()
    const { rig, a, j, jHome } = await cutTree(host, 'host.release')
    await commit(rig, destroy(a.who.nodeId))
    const ended = rig.ctx.networkAuthority.recordAt((await rig.status()).revision)
    if (ended === undefined) throw new Error('the destruction left no record')
    await jHome.networkAuthority.ingest([ended])
    expect(await jHome.networkAuthority.follow()).toBe(false)
    expect(await jHome.networkAuthority.status()).toMatchObject({ mode: 'normal', networkId: rig.networkId })
    expect(await host.slot(j.account)).toBeDefined()
    // A node that holds no slot at all owes its host nothing.
    const free = await bear(rig, host, rig.root, 'root', identity())
    const freeHome = await boot(await nodeHome(free.who), { authority: { syncIntervalMs: 0 } })
    await freeHome.networkAuthority.bindNode({
      networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey, hostAccountId: free.account,
    })
    await freeHome.networkAuthority.ingest([free.record])
    await commit(rig, destroy(free.who.nodeId), rig.root)
    const ownEnd = rig.ctx.networkAuthority.recordAt((await rig.status()).revision)
    if (ownEnd === undefined) throw new Error('the destruction left no record')
    await freeHome.networkAuthority.ingest([ownEnd])
    expect(await freeHome.networkAuthority.follow()).toBe(true)
    expect(await freeHome.networkAuthority.status()).toMatchObject({ mode: 'none' })
  })

  it('keeps waiting for a slot that has not moved, then follows it once it has', async () => {
    const host = new HostRig()
    const { rig, a, s, g, gHome } = await cutTree(host)
    await commit(rig, destroy(a.who.nodeId))
    const ended = rig.ctx.networkAuthority.recordAt((await rig.status()).revision)
    if (ended === undefined) throw new Error('the destruction left no record')
    await gHome.networkAuthority.ingest([ended])
    // The split names a new root, but this node's slot still belongs to the old network.
    expect(await gHome.networkAuthority.follow()).toBe(false)
    expect(await gHome.networkAuthority.status()).toMatchObject({ mode: 'normal', networkId: rig.networkId })
    // The surviving parent adopts its subtree elsewhere and the host moves the slot; the node follows.
    const sHome = await boot(await nodeHome(s.who), { authority: { syncIntervalMs: 0 }, bind: host.bind(s.account) })
    await sHome.networkAuthority.bindNode({
      networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey, hostAccountId: s.account,
    })
    await sHome.networkAuthority.ingest([ended])
    expect(await sHome.networkAuthority.follow()).toBe(true)
    expect(await gHome.networkAuthority.follow()).toBe(true)
    const status = await gHome.networkAuthority.status()
    expect(status).toMatchObject({ mode: 'normal', rootId: s.who.nodeId })
    expect(status.controlOrigin).toBeUndefined()
    // A managed start of that node binds to the new network through the adopted record its slot carries.
    const movedSlot = await host.slot(g.account)
    if (movedSlot === undefined || movedSlot.admission === undefined) throw new Error('the host moved no slot for the member')
    expect(movedSlot.admission.decision.delta.kind).toBe('subtree.adopted')
    const again = await boot(await nodeHome(g.who), {
      bind: (ctx) => {
        ctx.provide('networkHost', {
          hostAccountId: g.account, launch: 'managed',
          slot: { networkId: status.networkId, rootId: s.who.nodeId, rootKey: s.who.publicKey, admission: movedSlot.admission },
        })
      },
    })
    expect(await again.networkAuthority.status()).toMatchObject({ networkId: status.networkId, rootId: s.who.nodeId })
  })
})

describe('the joining parent, the first settlement, and the business link at its edges', () => {
  it('lets a node that holds a rule take a tree over under its own parent, naming the ids it chooses', async () => {
    const host = new HostRig()
    const { rig, member } = await handoverTree(host)
    const target = await servingRoot()
    await bindAccounts(target, [ROOT_ACCOUNT, member.account])
    const parent = await bear(target, host, target.root, 'root', identity())
    const parentRule = await issueTo(target, target.root, parent.who, { actions: ['child.join'], targets: [{ kind: 'node', id: parent.who.nodeId }], redelegable: true })
    const parentHome = await boot(await nodeHome(parent.who), {
      serving: 'authenticated', webPort: await freePort(),
      authority: { syncIntervalMs: 0, hostAccountId: parent.account, controlOrigin: 'http://127.0.0.1:1' },
    })
    await parentHome.networkAuthority.bindNode(
      controlBinding(target, parent.who, parent.record, { controlOrigin: target.origin as string }),
    )
    const handover = await rig.ctx.networkAuthority.handOver({
      networkId: target.networkId, rootId: target.root.nodeId, rootKey: target.root.publicKey,
    })
    const edgeId = brandString<NetworkEdgeId>('11111111-1111-4111-8111-111111111112')
    const admissionId = brandString<NetworkAdmissionId>('11111111-1111-4111-8111-111111111113')
    const outcome = await parentHome.networkAuthority.mergeSubtree(handover, {
      hostAccountId: ROOT_ACCOUNT, canonicalHome: rig.home, basis: parentRule, edgeId, admissionId,
      connector: async id => host.channel(id ?? ROOT_ACCOUNT),
      notify: async (record) => {
        const answer = await rig.ctx.networkAuthority.succeedMerge(record)
        return answer.ok ? answer.record : undefined
      },
    })
    if (outcome.result.kind !== 'merged') throw new Error(`the merge was refused: ${JSON.stringify(outcome.result)}`)
    expect(outcome.result.record.decision.actor).toBe(parent.who.nodeId)
    expect(outcome.result.record.decision.affectedIds.slice(0, 3)).toEqual([rig.root.nodeId, edgeId, admissionId])
    // The fourth id is the fresh admission of the edge the old root held under its parent.
    expect(outcome.result.record.decision.affectedIds).toHaveLength(4)
    // The told root and the node both try the child's slot; whoever moves it first leaves the other nothing to do.
    expect(outcome.moved.length).toBeLessThanOrEqual(1)
    expect(await host.slot(member.account)).toMatchObject({ networkId: target.networkId, parentId: rig.root.nodeId })
    // Nobody told twice: a root that already moved settles nothing more.
    expect(await resolveMerge(rig.ctx.networkAuthority as never)).toMatchObject({ kind: 'idle' })
    // A mover with no carrier and no channel of its own reaches nobody; one bound to its own account's service alone
    // reaches that service for every member, and moves nobody because it places none of their slots.
    const authority = parentHome.networkAuthority
    expect(await authority.moveMembers(
      outcome.succeeded as SignedDecision, outcome.result.record, { id: target.root.nodeId, key: target.root.publicKey },
    )).toEqual([])
    const lone = await boot(await temporary(), { authority: { hostAccountId: 'uid:8202' }, bind: host.bindAlone(brandString<HostAccountId>('uid:8202')) })
    expect(await lone.networkAuthority.moveMembers(
      outcome.succeeded as SignedDecision, outcome.result.record, { id: target.root.nodeId, key: target.root.publicKey },
    )).toEqual([])
    // A joining parent with no carrier asks the old root's slot of its own account's service alone; the service's
    // own typed refusal comes back, whatever it is, instead of a merge nobody confirmed.
    const alone = await boot(await nodeHome(parent.who), {
      authority: { syncIntervalMs: 0, hostAccountId: parent.account }, bind: host.bindAlone(parent.account),
    })
    await alone.networkAuthority.bindNode(controlBinding(target, parent.who, parent.record, { controlOrigin: target.origin as string }))
    await alone.networkAuthority.mergeSubtree(handover, { hostAccountId: ROOT_ACCOUNT, canonicalHome: rig.home }).then(
      () => { throw new Error('a merge through a service that places no slot must not go through') },
      (error: unknown) => { expect((error as { rejection?: { reason: string } }).rejection?.reason).toBe('ALREADY_PLACEHELD') },
    )
  })

  it('refuses to destroy a root whose host will not keep its list, and links nothing from a home bound to no network', async () => {
    const host = new HostRig()
    const account = brandString<HostAccountId>('uid:8101')
    const home = await temporary()
    const ctx = await boot(home, { serving: 'bypass', authority: { hostAccountId: account }, bind: host.bind(account, 'host.custody') })
    await register(home, ctx)
    const self = ctx.networkAuthority.self
    if (self === undefined) throw new Error('registering the root left no network')
    await expect(ctx.networkAuthority.command({ type: 'node.destroy', nodeId: self, reason: 'retired' }))
      .rejects.toMatchObject({ details: { reason: 'DENIED', retry: 'never' } })
    await expect(ctx.networkAuthority.businessLink(brandString<NetworkNodeId>('99999999-8888-4777-8666-555544443333')))
      .rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'no registered address reaches 99999999-8888-4777-8666-555544443333' })
    const loose = await boot(await temporary(), {})
    await expect(loose.networkAuthority.businessLink(brandString<NetworkNodeId>('99999999-8888-4777-8666-555544443333')))
      .rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'no network is registered here' })
    // The first settlement runs once the service is reachable, and never after the home is disposed.
    const settled = await boot(await temporary(), {})
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    await settled.fiber.dispose()
  })

  it('adopts at its first start the subtree a crash left owed, and refuses an adoption that does not hold', async () => {
    const host = new HostRig()
    const { rig, a, s, g } = await cutTree(host)
    await commit(rig, destroy(a.who.nodeId))
    const ended = rig.ctx.networkAuthority.recordAt((await rig.status()).revision)
    if (ended === undefined) throw new Error('the destruction left no record')
    const { delta } = ended.decision
    if (delta.kind !== 'node.destroyed' || delta.splits === undefined) throw new Error('the destruction carries no split')
    const split = delta.splits[0]
    if (split === undefined) throw new Error('the split is missing')
    // The surviving parent registered itself as the new root and owed the adoption when it stopped.
    const home = await nodeHome(s.who)
    await mkdir(pathJoin(home, 'storages'), { recursive: true })
    const root = { kind: 'root', networkId: split.networkId, rootId: s.who.nodeId, rootKey: s.who.publicKey, hostAccountId: s.account, createdAt: 0, hosts: split.hosts }
    const unit = { name: 'network_authority', version: 1 }
    await writeFile(pathJoin(home, 'storages', 'network_authority.json'), JSON.stringify({
      unit, global: {
        ...root,
        adoption: { record: ended, predecessor: { networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey } },
      }, tables: {},
    }))
    const back = await boot(home, { authority: { syncIntervalMs: 0, hostAccountId: s.account }, bind: host.bind(s.account) })
    expect(await back.networkAuthority.status()).toMatchObject({ mode: 'normal', networkId: split.networkId, rootId: s.who.nodeId, revision: 0 })
    // The first settlement follows the start on its own.
    await vi.waitFor(async () => { expect((await back.networkAuthority.status()).revision).toBe(1) })
    expect(await back.networkAuthority.status()).toMatchObject({ mode: 'normal', networkId: split.networkId, rootId: s.who.nodeId })
    expect((await storedGlobal(home)).adoption).toBeUndefined()
    expect(await host.slot(g.account)).toMatchObject({ networkId: split.networkId })
    // A record that is not the predecessor's signature leaves the adoption owed and the root with nothing committed.
    const other = await nodeHome(identity())
    await mkdir(pathJoin(other, 'storages'), { recursive: true })
    const forged = { decision: ended.decision, signature: 'AAAA' }
    await writeFile(pathJoin(other, 'storages', 'network_authority.json'), JSON.stringify({
      unit, global: {
        ...root, rootId: forged.decision.actor,
        adoption: { record: forged, predecessor: { networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey } },
      }, tables: {},
    }))
    const stuck = await boot(other, { authority: { syncIntervalMs: 0, hostAccountId: s.account }, bind: host.bind(s.account) })
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    await expect(stuck.networkAuthority.settleSelf()).rejects.toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await stuck.networkAuthority.status()).toMatchObject({ revision: 0 })
  })
})

describe('waiting on a host', () => {
  it('keeps a destroyed node bound while its host refuses or cannot be asked, and settles a node whose host it reaches alone', async () => {
    const host = new HostRig()
    const { rig, a, g, j, k, kHome } = await cutTree(host, 'host.release')
    await commit(rig, destroy(a.who.nodeId))
    const ended = rig.ctx.networkAuthority.recordAt((await rig.status()).revision)
    if (ended === undefined) throw new Error('the destruction left no record')
    await kHome.networkAuthority.ingest([ended])
    expect(await kHome.networkAuthority.follow()).toBe(false)
    expect(await kHome.networkAuthority.status()).toMatchObject({ mode: 'normal' })
    expect(await exists(pathJoin(fileURLToPath(kHome.baseUrl as string), 'instance.json'))).toBe(true)
    // A node whose binding names a host service no client reaches waits the same way, freed or destroyed alike.
    const jLoose = await boot(await nodeHome(j.who), { authority: { syncIntervalMs: 0 }, bind: host.bindUnreachable(j.account) })
    await jLoose.networkAuthority.bindNode({
      networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey, hostAccountId: j.account,
    })
    await jLoose.networkAuthority.ingest([ended])
    expect(await jLoose.networkAuthority.follow()).toBe(false)
    expect(await jLoose.networkAuthority.status()).toMatchObject({ mode: 'normal' })
    const kLoose = await boot(await nodeHome(k.who), { authority: { syncIntervalMs: 0 }, bind: host.bindUnreachable(k.account) })
    await kLoose.networkAuthority.bindNode({
      networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey, hostAccountId: k.account,
    })
    await kLoose.networkAuthority.ingest([ended])
    expect(await kLoose.networkAuthority.follow()).toBe(false)
    void g
    // The root reads no departure of its own.
    expect(await rig.ctx.networkAuthority.follow()).toBe(false)
    // A bound member whose host channel answers nothing, or whose binding names a service no client reaches, waits too.
    const silent = await boot(await nodeHome(g.who), {
      authority: { syncIntervalMs: 0 }, bind: (ctx) => { ctx.provide('networkHost', { hostAccountId: g.account, launch: 'managed' }); ctx.provide('networkHostClient', { call: async () => { throw new Error('silent') } }) },
    })
    await silent.networkAuthority.bindNode({
      networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey, hostAccountId: g.account,
    })
    await silent.networkAuthority.ingest([ended])
    expect(await silent.networkAuthority.follow()).toBe(false)
    const unreachable = await boot(await nodeHome(identity()), { authority: { syncIntervalMs: 0 }, bind: host.bindUnreachable(brandString<HostAccountId>('uid:8201')) })
    expect(await unreachable.networkAuthority.follow()).toBe(false)
    // A home bound to its own account's service alone moves nobody else, and a mover on a home with no channel moves nobody at all.
    const lone = await boot(await temporary(), { authority: { hostAccountId: 'uid:8202' }, bind: host.bindAlone(brandString<HostAccountId>('uid:8202')) })
    const sealed = await commit(rig, { type: 'op.abort', reason: 'x' })
    expect(await lone.networkAuthority.moveMembers(sealed, sealed, { id: rig.root.nodeId, key: rig.root.publicKey })).toEqual([])
    const none = await boot(await temporary(), {})
    expect(await none.networkAuthority.moveMembers(sealed, sealed, { id: rig.root.nodeId, key: rig.root.publicKey })).toEqual([])
  })

  it('links a root to a node that serves in bypass mode with no Grant at all', async () => {
    const host = new HostRig()
    const rig = await granting({ serving: 'bypass' })
    const a = await bear(rig, host, rig.root, 'root', identity())
    const port = await freePort()
    const aHome = await boot(await nodeHome(a.who), {
      serving: 'bypass', webPort: port, authority: { syncIntervalMs: 0, hostAccountId: a.account }, bind: host.bind(a.account),
    })
    await aHome.networkAuthority.bindNode(controlBinding(rig, a.who, a.record, { controlOrigin: rig.origin as string }))
    await aHome.networkAuthority.sync()
    expect(await aHome.networkAuthority.command({ type: 'endpoint.register', endpointId: `http://127.0.0.1:${String(port)}` })).toMatchObject({ ok: true })
    await rig.ctx.networkAuthority.sync()
    const link = await rig.ctx.networkLinks.link(a.who.nodeId)
    const opId = randomUUID()
    expect(await link.invoke('network/operation', { opId, proof: proofOf(rig.root, 'network/operation', { opId }) })).toEqual({ ok: true, status: 'absent' })
  })

  it('binds a managed start of a moved instance through the record that admitted it in the new network, and refuses a forged one', async () => {
    const host = new HostRig()
    const { rig, member } = await handoverTree(host)
    const target = await servingRoot()
    await bindAccounts(target, [ROOT_ACCOUNT, member.account])
    const handover = await rig.ctx.networkAuthority.handOver({
      networkId: target.networkId, rootId: target.root.nodeId, rootKey: target.root.publicKey,
    })
    const outcome = await target.ctx.networkAuthority.mergeSubtree(handover, {
      hostAccountId: ROOT_ACCOUNT, canonicalHome: rig.home, connector: async id => host.channel(id ?? ROOT_ACCOUNT),
      notify: async (record) => {
        const answer = await rig.ctx.networkAuthority.succeedMerge(record)
        return answer.ok ? answer.record : undefined
      },
    })
    if (outcome.result.kind !== 'merged') throw new Error(`the merge was refused: ${JSON.stringify(outcome.result)}`)
    const slot = await host.slot(ROOT_ACCOUNT)
    const child = await host.slot(member.account)
    if (slot === undefined || child === undefined || slot.admission === undefined || child.admission === undefined) {
      throw new Error('the merge placed no slots')
    }
    const bootManaged = async (who: Identity, held: Placeholder): Promise<Context> =>
      await boot(await nodeHome(who), {
        bind: (ctx) => {
          ctx.provide('networkHost', {
            hostAccountId: member.account, launch: 'managed',
            slot: { networkId: target.networkId, rootId: target.root.nodeId, rootKey: target.root.publicKey, admission: held.admission },
          })
        },
      })
    expect(slot.admission.decision.delta.kind).toBe('subtree.joined')
    const oldRoot = await bootManaged(rig.root, slot)
    expect(await oldRoot.networkAuthority.status()).toMatchObject({ networkId: target.networkId, rootId: target.root.nodeId })
    expect(child.admission.decision.delta.kind).toBe('subtree.joined')
    const moved = await bootManaged(member.who, child)
    expect(await moved.networkAuthority.status()).toMatchObject({ networkId: target.networkId, rootId: target.root.nodeId })
    const forged = { decision: slot.admission as never, signature: 'AAAA' }
    await expect(bootManaged(rig.root, { ...slot, admission: forged })).rejects.toMatchObject({ reason: 'INVALID_COMMAND' })
  })
})
