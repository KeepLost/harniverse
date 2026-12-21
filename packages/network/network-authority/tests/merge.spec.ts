/**
 * A whole tree joins another network at the real committer with a real host registry (T22): the old root freezes and
 * hands its tree over, the new network commits it against the signed handover, every member follows its moved slot, no
 * old ticket survives the move, and only the new network's sealed termination thaws a cancelled merge.
 */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { HostAccountId } from '../../network-host-admission/src/types.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { admissionHost, identity } from '../../network-governance/tests/harness.ts'
import { accepted, boot, cleanup, commit, digestOf, granting, rest, treeOf, type Rig } from './harness.ts'
import { HostRig, bear, freePort, issueTo, nodeUnder, type Member } from './support/tree.ts'

afterEach(cleanup)

/** The account an old root runs under, as a bind names it. */
const account = (n: number): HostAccountId => brandString<HostAccountId>(`uid:${String(n)}`)

/** A serving root that knows its own origin before it boots, as a joining parent must. */
async function servingRoot(port: number): Promise<Rig> {
  return await granting({ webPort: port, authority: { controlOrigin: `http://127.0.0.1:${String(port)}` } })
}

/**
 * A tree to hand over: a serving root bound to its account's host service, with one born child whose home is a node
 * of the tree.
 */
async function handoverTree(
  host: HostRig, rootAccount: HostAccountId,
): Promise<{ rig: Rig; member: Member; ctx: Awaited<ReturnType<typeof nodeUnder>> }> {
  const rig = await granting({ authority: { hostAccountId: rootAccount }, bind: host.bind(rootAccount) })
  const member = await bear(rig, host, rig.root, 'root', identity())
  const ctx = await nodeUnder(rig, host, member)
  return { rig, member, ctx }
}

/** Bind every account a handed-over tree runs under in the network that takes it over. */
async function bindAccounts(target: Rig, accounts: readonly HostAccountId[]): Promise<void> {
  for (const id of accounts) await commit(target, { type: 'host.bind', hostAccountId: id, hostKey: admissionHost().publicKey })
}

describe('a whole tree joins another network (T22)', () => {
  it('freezes the old domain, commits the merge in the new one, moves every member, and honours no old ticket', async () => {
    const host = new HostRig()
    const rootAccount = account(7101)
    const old = await handoverTree(host, rootAccount)
    await commit(old.rig, { type: 'host.bind', hostAccountId: old.member.account, hostKey: admissionHost().publicKey })
    await issueTo(old.rig, old.rig.root, old.member.who, { actions: ['rest.call'], targets: [{ kind: 'node', id: old.member.who.nodeId }] })
    const port = await freePort()
    const target = await servingRoot(port)
    await bindAccounts(target, [rootAccount, old.member.account])
    // The child holds a permit the old root issued before anything moved.
    await old.ctx.networkAuthority.sync()
    const issued = await old.ctx.networkAuthority.authorize(rest(old.member.who))
    if (issued.kind !== 'permit') throw new Error('the child holds no permit')
    const handover = await old.rig.ctx.networkAuthority.handOver({
      networkId: target.networkId, rootId: target.root.nodeId, rootKey: target.root.publicKey,
    })
    expect(await old.rig.status()).toMatchObject({ successor: { phase: 'frozen', networkId: target.networkId, opId: handover.opId } })
    expect(await old.rig.ctx.networkAuthority.authorize(rest(old.rig.root))).toMatchObject({ kind: 'rejected', rejection: { reason: 'NETWORK_FROZEN' } })
    await old.ctx.networkAuthority.sync()
    expect(await old.ctx.networkAuthority.authorize(rest(old.member.who))).toMatchObject({ kind: 'rejected', rejection: { reason: 'NETWORK_FROZEN' } })
    // Power fails after the freeze: the root comes back still frozen.
    const rootHome = old.rig.home
    await old.rig.ctx.fiber.dispose()
    const back = await boot(rootHome, { serving: 'authenticated', authority: { hostAccountId: rootAccount }, bind: host.bind(rootAccount) })
    expect(await back.networkAuthority.status()).toMatchObject({ successor: { phase: 'frozen' } })
    // The new network commits the merge, tells the old root, and moves the child's slot.
    // The joining parent reaches the old root's host service through a carrier, as a deployment with one would.
    const outcome = await target.ctx.networkAuthority.mergeSubtree(handover, {
      hostAccountId: rootAccount, canonicalHome: rootHome,
      connector: async id => host.channel(id ?? rootAccount),
      notify: async record => accepted(await back.networkAuthority.succeedMerge(record)).record,
    })
    expect(outcome.result.kind).toBe('merged')
    expect(outcome.succeeded?.decision.operation).toBe('subtree.succeed')
    expect(outcome.moved).toEqual([old.member.who.nodeId])
    // The merge was one more local entry: the joining parent's log held it before anything was signed.
    const requested = target.ctx.networkAuthority.entries(0, Date.now()).entries
    expect(requested).toHaveLength(1)
    expect(requested[0]).toMatchObject({
      seq: 1, opId: handover.opId, principal: target.root.nodeId, auth: 'identity-key', request: { type: 'subtree.join' },
    })
    expect((requested[0]?.request.ids as Record<string, string>).parent).toBe(target.root.nodeId)
    // The old root is a node of the new network now; nothing of the old one remains bound to it.
    const moved = await back.networkAuthority.status()
    expect(moved).toMatchObject({ mode: 'normal', networkId: target.networkId, rootId: target.root.nodeId })
    expect(moved.successor).toBeUndefined()
    expect(back.networkAuthority.isRoot).toBe(false)
    const tree = await treeOf(target)
    expect(tree.nodes.map(node => node.nodeId).sort()).toEqual([target.root.nodeId, old.rig.root.nodeId, old.member.who.nodeId].sort())
    expect(tree.edges.find(edge => edge.childId === old.member.who.nodeId)?.evidence.origin?.networkId).toBe(old.rig.networkId)
    // The child follows its moved slot into the new network.
    await old.ctx.networkAuthority.sync()
    expect(await old.ctx.networkAuthority.status()).toMatchObject({ networkId: target.networkId, rootId: target.root.nodeId })
    expect(await host.slot(old.member.account)).toMatchObject({ networkId: target.networkId })
    // A ticket either of them holds from the old domain is worth nothing in the new one.
    await expect(old.ctx.networkAuthority.consume(issued.permit, {
      expected: { executorId: old.member.who.nodeId, actorId: old.member.who.nodeId, action: 'rest.call', resourceDigest: digestOf(rest(old.member.who).resource) },
    }, () => Promise.resolve(true))).rejects.toMatchObject({ reason: 'INVALID_PROOF' })
  })
})

describe('a merge that does not complete (T22)', () => {
  it('keeps the old domain frozen across restarts and thaws it only on the new network\'s sealed termination', async () => {
    const host = new HostRig()
    const rootAccount = account(7201)
    const old = await handoverTree(host, rootAccount)
    const target = await servingRoot(await freePort())
    await bindAccounts(target, [rootAccount, old.member.account])
    const handover = await old.rig.ctx.networkAuthority.handOver({
      networkId: target.networkId, rootId: target.root.nodeId, rootKey: target.root.publicKey,
    })
    // Power fails after the freeze; nothing the old root can read thaws it.
    await old.rig.ctx.fiber.dispose()
    const back = await boot(old.rig.home, { serving: 'authenticated', authority: { hostAccountId: rootAccount }, bind: host.bind(rootAccount) })
    await back.networkAuthority.settleSelf()
    expect(await back.networkAuthority.status()).toMatchObject({ successor: { phase: 'frozen' } })
    expect(await back.networkAuthority.resolve()).toMatchObject({ kind: 'waiting' })
    expect(await back.networkAuthority.command({ type: 'op.abort', reason: 'still frozen' })).toMatchObject({ ok: false, rejection: { reason: 'NETWORK_FROZEN' } })
    // The new network refuses a tree the old root did not sign over, seals the operation id, and hands the seal to the host.
    const refused = await target.ctx.networkAuthority.mergeSubtree(
      { ...handover, snapshot: { ...handover.snapshot, digest: 'AAAA' } },
      { hostAccountId: rootAccount, canonicalHome: old.rig.home, connector: async id => host.channel(id ?? rootAccount) },
    )
    expect(refused.result).toMatchObject({ kind: 'refused', rejection: { reason: 'INVALID_PROOF' }, released: true })
    expect((await host.registry.view(rootAccount)).account.terminated?.opId).toBe(handover.opId)
    await back.networkAuthority.settleSelf()
    const thawed = await back.networkAuthority.status()
    expect(thawed.successor).toBeUndefined()
    expect(thawed.networkId).toBe(old.rig.networkId)
    expect(await back.networkAuthority.command({ type: 'op.abort', reason: 'thawed' })).toMatchObject({ ok: true })
    expect(await back.networkAuthority.resolve()).toEqual({ kind: 'idle' })
  })

  it('settles a merge the new domain committed while the old root was down, from the slot the host confirmed', async () => {
    const host = new HostRig()
    const rootAccount = account(7301)
    const old = await handoverTree(host, rootAccount)
    const target = await servingRoot(await freePort())
    await bindAccounts(target, [rootAccount, old.member.account])
    const handover = await old.rig.ctx.networkAuthority.handOver({
      networkId: target.networkId, rootId: target.root.nodeId, rootKey: target.root.publicKey,
    })
    // Power fails after the freeze; the new domain commits without anyone to tell the old root.
    await old.rig.ctx.fiber.dispose()
    const outcome = await target.ctx.networkAuthority.mergeSubtree(handover, {
      hostAccountId: rootAccount, canonicalHome: old.rig.home, connector: async id => host.channel(id ?? rootAccount),
    })
    expect(outcome.result.kind).toBe('merged')
    expect(outcome.moved).toEqual([])
    // The old root comes back, reads the slot the merge confirmed for it, records the merge, and moves itself and its child.
    const back = await boot(old.rig.home, { serving: 'authenticated', authority: { hostAccountId: rootAccount }, bind: host.bind(rootAccount) })
    expect(await back.networkAuthority.status()).toMatchObject({ networkId: target.networkId, rootId: target.root.nodeId })
    expect(back.networkAuthority.isRoot).toBe(false)
    await old.ctx.networkAuthority.sync()
    expect(await old.ctx.networkAuthority.status()).toMatchObject({ networkId: target.networkId, rootId: target.root.nodeId })
    const tree = await treeOf(target)
    expect(tree.nodes.map(node => node.nodeId).sort()).toEqual([target.root.nodeId, old.rig.root.nodeId, old.member.who.nodeId].sort())
    expect(tree.edges.find(edge => edge.childId === old.rig.root.nodeId)).toMatchObject({ kind: 'joined', parentId: target.root.nodeId })
  })
})
