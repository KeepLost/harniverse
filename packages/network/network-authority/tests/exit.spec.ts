/**
 * Leaving at the real committer with a real host registry: a joined node detaches itself, a born edge never does, a
 * destruction is executed edge by edge, the survivors release or move their slots, and a surviving parent becomes the
 * root of a network of its own (T09). A root that destroys itself hands its disposal list to its host first.
 */
import { fileURLToPath } from 'node:url'
import { join as pathJoin } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { HostAccountId, NetworkId } from '../../network-host-admission/src/types.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { detach, destroy, grant, identity } from '../../network-governance/tests/harness.ts'
import { accepted, boot, cleanup, commit, digestOf, granting, proofOf, register, rest, temporary, treeOf } from './harness.ts'
import { HostRig, bear, exists, firstChild, issueTo, joinIn, nodeUnder, freePort, submit } from './support/tree.ts'

afterEach(cleanup)

describe('a joined node leaves at the committer (T09)', () => {
  it('lets either endpoint of a joined edge detach it, releases the slot, and never detaches a born edge', async () => {
    const rig = await granting()
    const host = new HostRig()
    const born = await firstChild(rig, host)
    const x = await joinIn(rig, host, rig.root, identity())
    const y = await joinIn(rig, host, rig.root, identity())
    const [xHome, yHome] = await Promise.all([nodeUnder(rig, host, x), nodeUnder(rig, host, y)])
    expect(await submit(rig, rig.root, detach(born.edge))).toMatchObject({ ok: false, rejection: { reason: 'BIRTH_IMMUTABLE' } })
    // The joined endpoint signs its own detach over the control channel.
    expect(await xHome.networkAuthority.command({ type: 'edge.detach', edgeId: x.edge, reason: 'leaving' })).toMatchObject({ ok: true })
    await xHome.networkAuthority.sync()
    expect(await xHome.networkAuthority.status()).toMatchObject({ mode: 'none' })
    expect(await host.slot(x.account)).toBeUndefined()
    // The parent detaches the other joined child; the child learns it and releases its slot too.
    const parentSide = await commit(rig, detach(y.edge))
    expect(parentSide.decision.delta.kind).toBe('edge.ended')
    await yHome.networkAuthority.sync()
    expect(await yHome.networkAuthority.status()).toMatchObject({ mode: 'none' })
    expect(await host.slot(y.account)).toBeUndefined()
    const tree = await treeOf(rig)
    expect(tree.edges.map(edge => edge.state)).toEqual(['attached', 'ended', 'ended'])
    expect(tree.nodes.map(node => node.life)).toEqual(['live', 'live', 'live', 'live'])
  })
})

describe('a destruction at the committer (T09)', () => {
  it('applies each birth term once, releases or moves the survivors, and promotes a surviving parent to a root', async () => {
    const rig = await granting()
    const host = new HostRig()
    const a = await firstChild(rig, host)
    const aRule = await issueTo(rig, rig.root, a.who, {
      actions: ['child.create', 'child.join', 'rest.call'], targets: [{ kind: 'subtree', id: a.who.nodeId }], redelegable: true,
    })
    const s = await bear(rig, host, a, aRule, identity())
    const sRule = await issueTo(rig, a.who, s.who, { actions: ['child.create'], targets: [{ kind: 'node', id: s.who.nodeId }], basis: aRule })
    const g = await bear(rig, host, s, sRule, identity())
    const k = await bear(rig, host, a, aRule, identity(), { parentDeath: 'cascade' })
    const j = await joinIn(rig, host, a.who, identity(), aRule)
    const port = await freePort()
    const [jHome, kHome, sHome, gHome] = await Promise.all([
      nodeUnder(rig, host, j), nodeUnder(rig, host, k), nodeUnder(rig, host, s, port), nodeUnder(rig, host, g),
    ])
    // The surviving parent holds a permit the old root issued before its world changed.
    await commit(rig, grant(s.who.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: s.who.nodeId }] }))
    await sHome.networkAuthority.sync()
    const issued = await sHome.networkAuthority.authorize(rest(s.who))
    if (issued.kind !== 'permit') throw new Error('the surviving parent holds no permit')
    const dead = await commit(rig, destroy(a.who.nodeId))
    const delta = dead.decision.delta
    if (delta.kind !== 'node.destroyed') throw new Error('expected a destruction')
    expect(delta.nodes.map(node => node.nodeId).sort()).toEqual([a.who.nodeId, k.who.nodeId].sort())
    expect(delta.edges.map(edge => edge.childId).sort()).toEqual([a.who.nodeId, s.who.nodeId, k.who.nodeId, j.who.nodeId].sort())
    expect(delta.splits?.map(split => split.rootId)).toEqual([s.who.nodeId])
    expect(await submit(rig, rig.root, destroy(a.who.nodeId))).toMatchObject({ ok: false, rejection: { reason: 'ALREADY_DESTROYED' } })
    // The joined child stands alone again: its slot is released and its home is bound to nothing.
    await jHome.networkAuthority.sync()
    expect(await jHome.networkAuthority.status()).toMatchObject({ mode: 'none' })
    expect(await host.slot(j.account)).toBeUndefined()
    // The cascaded child is a tombstone: its identity credentials are gone with it.
    await kHome.networkAuthority.sync()
    expect(await kHome.networkAuthority.status()).toMatchObject({ mode: 'none' })
    const kDir = fileURLToPath(kHome.baseUrl as string)
    expect(await exists(pathJoin(kDir, 'instance.json'))).toBe(false)
    expect(await exists(pathJoin(kDir, 'peers', 'identity.pem'))).toBe(false)
    expect(await exists(pathJoin(kDir, 'peers', 'identity.destroyed'))).toBe(true)
    // The surviving parent becomes the root of a new network, adopts its child, and moves the child's slot.
    await sHome.networkAuthority.sync()
    const status = await sHome.networkAuthority.status()
    expect(sHome.networkAuthority.isRoot).toBe(true)
    expect(status).toMatchObject({ mode: 'normal', rootId: s.who.nodeId, revision: 1 })
    expect(status.networkId).not.toBe(rig.networkId)
    const tree = accepted(await sHome.networkAuthority.topology({ proof: proofOf(s.who, 'network/topology', {}) }))
    expect(tree.nodes.map(node => node.nodeId).sort()).toEqual([s.who.nodeId, g.who.nodeId].sort())
    expect(tree.edges[0]?.evidence.origin?.networkId).toBe(rig.networkId)
    expect(tree.admissions[0]?.deciderId).toBe(s.who.nodeId)
    expect(await host.slot(g.account)).toMatchObject({ networkId: status.networkId, parentId: s.who.nodeId })
    await gHome.networkAuthority.sync()
    expect(await gHome.networkAuthority.status()).toMatchObject({ networkId: status.networkId, rootId: s.who.nodeId })
    // Nothing the old root signed is worth anything in the new network.
    await expect(sHome.networkAuthority.consume(issued.permit, {
      expected: { executorId: s.who.nodeId, actorId: s.who.nodeId, action: 'rest.call', resourceDigest: digestOf(rest(s.who).resource) },
    }, () => Promise.resolve(true))).rejects.toMatchObject({ reason: 'INVALID_PROOF' })
    // The old tree keeps its history: the ended edges stay and the tombstones remain.
    const old = await treeOf(rig)
    expect(old.nodes.find(node => node.nodeId === k.who.nodeId)?.life).toBe('destroyed')
    expect(old.edges.filter(edge => edge.state === 'ended')).toHaveLength(4)
  })
})

describe('a root destroying itself', () => {
  it('hands its signed disposal list to its host first, and destroys itself only once the host keeps it', async () => {
    const host = new HostRig()
    const account = brandString<HostAccountId>('uid:6000')
    // Without a host admission service this root cannot hand its list over, so it does not destroy itself.
    const bareHome = await temporary()
    const bare = await boot(bareHome, { authority: { hostAccountId: account } })
    await register(bareHome, bare)
    await expect(bare.networkAuthority.command({ type: 'node.destroy', nodeId: bare.networkAuthority.self as never, reason: 'retired' }))
      .rejects.toMatchObject({ details: { reason: 'DENIED' } })
    expect(bare.networkAuthority.snapshot()?.nodes.map(node => node.life)).toEqual(['live'])
    const home = await temporary()
    const ctx = await boot(home, { authority: { hostAccountId: account }, bind: host.bind(account) })
    const status = await register(home, ctx)
    const dead = await ctx.networkAuthority.command({ type: 'node.destroy', nodeId: status.rootId as never, reason: 'retired' })
    if (!dead.ok) throw new Error(`the root could not destroy itself: ${dead.rejection.reason}`)
    expect(dead.record.decision.delta.kind).toBe('node.destroyed')
    const kept = host.registry.custodyRead(status.networkId as never)
    expect(kept?.decision.delta.kind).toBe('node.destroyed')
    expect(kept?.signature).toBe(dead.record.signature)
    expect(host.registry.custodyRead(brandString<NetworkId>('11111111-2222-4333-8444-555555555555'))).toBeUndefined()
    // The root stays a frozen tombstone of itself: it issues nothing more.
    expect(ctx.networkAuthority.snapshot()?.nodes.map(node => node.life)).toEqual(['destroyed'])
    expect(await ctx.networkAuthority.command({ type: 'node.destroy', nodeId: status.rootId as never, reason: 'again' }))
      .toMatchObject({ ok: false, rejection: { reason: 'INVALID_PROOF' } })
  })
})
