/** A node against a scripted root: what it projects, what it refuses, and how it binds, enrols, and keeps its channel. */
import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  commandMessage,
  enrollBirth,
  signMessage,
  type HostAccountId,
  type NetworkAdmissionId,
  type NetworkEdgeId,
  type NetworkEnvelope,
  type NetworkId,
  type NetworkOpId,
  type ReservationTicket,
  type ReserveRequest,
  type SignedDecision,
  type SlotPort,
} from '@deepseek-ai/dsh-network-governance'
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NetworkAuthorizeInput } from '../src/types.ts'
import { grant, identity, ticket } from '../../network-governance/tests/harness.ts'
import {
  admit, boot, cleanup, commit, controlBinding, nodeHome, proofOf, rest, rooted, storedGlobal, storedTables, type BootOptions, type Rig,
} from './harness.ts'
import { answered, failed, inputOf, refuse, reply, scriptedRoot, type ScriptedCall, type ScriptedRoot } from './support/scripted-root.ts'

/** Scripted roots still listening, stopped with the suite. */
const roots: ScriptedRoot[] = []

const DENIED = { reason: 'DENIED', retry: 'never', detail: 'no rule allows this action' }
const ID = '11111111-2222-4333-8444-555555555555'
const OTHER = '99999999-8888-4777-8666-555544443333'

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => root.stop()))
  vi.useRealTimers()
  await cleanup()
})

/** How one scripted path is answered: handled, held for the test, or left to the default. */
type Handling = 'handled' | 'hold' | undefined

/** The answers of one scripted root, by the path a request names. */
type Plan = Record<string, (call: ScriptedCall) => Handling>

/**
 * Start one scripted root of the rig's network. Unless the plan answers otherwise, the node enrols without a Grant,
 * a page is empty at the cursor it asked for, and an acknowledgement is recorded.
 */
async function scripted(rig: Rig, plan: Plan = {}): Promise<ScriptedRoot> {
  const root = await scriptedRoot((call) => {
    const handled = plan[call.path]?.(call)
    if (handled !== undefined) return 'hold'
    if (call.path === 'network/control-enroll') {
      call.response.writeHead(200, { 'content-type': 'application/json' })
      call.response.end('{}')
      return
    }
    const after = (inputOf(call).afterRevision as number | undefined) ?? 0
    reply(call, call.path === 'network/changes'
      ? { networkId: rig.networkId, asOfRevision: after, throughRevision: after, decisions: [] }
      : { ok: true, throughRevision: after })
  })
  roots.push(root)
  return root
}

/** One history page the scripted root may serve. */
function page(rig: Rig, throughRevision: number, asOfRevision: number, decisions: readonly unknown[]): Record<string, unknown> {
  return { networkId: rig.networkId, asOfRevision, throughRevision, decisions }
}

/** The paths a scripted root was asked for, in order. */
function paths(root: ScriptedRoot): string[] {
  return root.calls.map(call => call.path)
}

/** Boot the home of one admitted child as a node of the rig, with the sync timer off. */
async function bootNode(
  _rig: Rig, admitted: Awaited<ReturnType<typeof admit>>, authority: Record<string, unknown> = {}, bind?: (ctx: Context) => void,
): Promise<{ ctx: Context; home: string }> {
  const home = await nodeHome(admitted.child)
  const ctx = await boot(home, { authority: { syncIntervalMs: 0, ...authority }, ...(bind === undefined ? {} : { bind }) })
  return { ctx, home }
}

/** Stop one booted context and boot its home again, as a restart would. */
async function restart(ctx: Context, options: BootOptions = {}): Promise<Context> {
  const home = fileURLToPath(ctx.baseUrl as string)
  await ctx.fiber.dispose()
  return await boot(home, options)
}

describe('a node over its control channel', () => {
  it('projects every page the root holds, acknowledges the cursor, and publishes every record it projects', async () => {
    const rig = await rooted()
    const first = await admit(rig)
    const second = await admit(rig)
    let serve: (call: ScriptedCall) => Record<string, unknown> = () => page(rig, 1, 2, [first.decision])
    const root = await scripted(rig, {
      'network/changes': (call) => {
        reply(call, serve(call))
        return 'handled'
      },
    })
    const { ctx } = await bootNode(rig, first)
    const seen: SignedDecision[] = []
    ctx.on('network/decision', (record: SignedDecision) => { seen.push(record) })
    await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin }))
    expect(ctx.networkAuthority.governed).toBe(true)
    expect(ctx.networkAuthority.isRoot).toBe(false)
    expect(ctx.networkAuthority.self).toBe(first.child.nodeId)
    expect(await ctx.networkAuthority.status()).toMatchObject({ mode: 'normal', controlOrigin: root.origin, rootKey: rig.root.publicKey })
    serve = (call) => {
      const after = inputOf(call).afterRevision as number
      if (after === 0) return page(rig, 1, 2, [first.decision])
      return page(rig, 2, 2, after === 1 ? [second.decision] : [])
    }
    expect(await ctx.networkAuthority.sync()).toEqual({ throughRevision: 2 })
    expect(ctx.networkAuthority.revision).toBe(2)
    expect(seen.map(record => record.decision.revision)).toEqual([1, 2])
    expect(paths(root)).toEqual(['network/control-enroll', 'network/changes', 'network/changes', 'network/ack'])
    const ack = root.calls[3]
    if (ack === undefined) throw new Error('the node acknowledged nothing')
    expect(inputOf(ack).throughRevision).toBe(2)
    // Nothing new: the page is cut at the held revision and the cursor is not acknowledged a second time.
    await ctx.networkAuthority.sync()
    expect(paths(root).filter(path => path === 'network/ack')).toHaveLength(1)
  })

  it('refuses a record that is not later and root-signed', async () => {
    const rig = await rooted()
    const first = await admit(rig)
    let serve: (call: ScriptedCall) => Record<string, unknown> = () => page(rig, 1, 1, [{ ...first.decision, signature: 'AAAA' }])
    const root = await scripted(rig, { 'network/changes': (call) => { reply(call, serve(call)); return 'handled' } })
    const { ctx } = await bootNode(rig, first)
    await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin }))
    const authority = ctx.networkAuthority
    const refused = { reason: 'INVALID_PROOF', detail: 'record 1 is not a later decision signed by this network\'s root' }
    // A forged signature is no record of this root, whatever revision it carries.
    await expect(authority.sync()).rejects.toMatchObject(refused)
    expect(authority.revision).toBe(0)
    serve = () => page(rig, 1, 1, [first.decision])
    expect(await authority.sync()).toEqual({ throughRevision: 1 })
    // The record the node already holds is not a later one, whoever signed it.
    serve = () => page(rig, 2, 2, [first.decision])
    await expect(authority.sync()).rejects.toMatchObject(refused)
    expect(authority.revision).toBe(1)
  })

  it('leaves its projection untouched and answers an unavailable authority when the pull fails', async () => {
    const rig = await rooted()
    const first = await admit(rig)
    let pull: (call: ScriptedCall) => void = (call) => { reply(call, page(rig, 1, 1, [first.decision])) }
    const root = await scripted(rig, { 'network/changes': (call) => { pull(call); return 'handled' } })
    const { ctx } = await bootNode(rig, first)
    await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin }))
    const authority = ctx.networkAuthority
    expect(await authority.sync()).toEqual({ throughRevision: 1 })
    const failures: Array<(call: ScriptedCall) => void> = [
      (call) => { refuse(call, 500) },
      (call) => { call.response.writeHead(200); call.response.end('not the envelope') },
      (call) => { call.response.writeHead(200, { 'content-type': 'application/json' }); call.response.end(answered('another request', { ok: true, value: 1 })) },
      (call) => { reply(call, page(rig, 1, 9, [])) },
      (call) => { reply(call, page(rig, 2, 2, [{ decision: {}, signature: 'AAAA' }])) },
    ]
    for (const failure of failures) {
      pull = failure
      await expect(authority.sync()).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
      expect(authority.revision).toBe(1)
    }
    // A typed refusal keeps the reason the root gave, on either side of the wire.
    pull = (call) => { reply(call, { ok: false, rejection: DENIED }) }
    await expect(authority.sync()).rejects.toMatchObject({ reason: 'DENIED', detail: DENIED.detail })
    pull = (call) => {
      call.response.writeHead(200, { 'content-type': 'application/json' })
      call.response.end(answered((call.body as { rpcId: string }).rpcId, failed('network-failed', 'network: STALE_REVISION (older)', { reason: 'STALE_REVISION', retry: 'refresh' })))
    }
    await expect(authority.sync()).rejects.toMatchObject({ reason: 'STALE_REVISION', detail: 'older' })
    expect(authority.revision).toBe(1)
  })

  it('acknowledges what it projected once the root records it again, after a refusal or a failure of the acknowledgement', async () => {
    const rig = await rooted()
    const first = await admit(rig)
    const second = await admit(rig)
    let ack: (call: ScriptedCall) => void = (call) => { reply(call, { ok: false, rejection: { reason: 'STATE_CORRUPT', retry: 'never', detail: 'read-only' } }) }
    const root = await scripted(rig, {
      'network/changes': (call) => {
        reply(call, inputOf(call).afterRevision === 0 ? page(rig, 2, 2, [first.decision, second.decision]) : page(rig, 2, 2, []))
        return 'handled'
      },
      'network/ack': (call) => { ack(call); return 'handled' },
    })
    const { ctx } = await bootNode(rig, first)
    await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin }))
    const authority = ctx.networkAuthority
    await expect(authority.sync()).rejects.toMatchObject({ reason: 'STATE_CORRUPT' })
    expect(authority.revision).toBe(2)
    ack = (call) => { refuse(call, 503) }
    await expect(authority.sync()).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
    ack = (call) => { reply(call, { ok: true, throughRevision: inputOf(call).throughRevision }) }
    expect(await authority.sync()).toEqual({ throughRevision: 2 })
    const acks = root.calls.filter(call => call.path === 'network/ack').map(call => inputOf(call).throughRevision)
    expect(acks).toEqual([2, 2, 2])
  })

  it('enrols again after a refusal, once per process, and keeps a lease only when it is its root\'s signature', async () => {
    const rig = await rooted({ authority: { offlineLeaseMaxMs: 10_000 } })
    let refusing = true
    let authorize: (call: ScriptedCall) => void = (call) => { reply(call, { kind: 'rejected', rejection: DENIED }) }
    const root = await scripted(rig, {
      'network/control-enroll': (call) => { if (!refusing) return undefined; refuse(call, 403); return 'handled' },
      'network/authorize': (call) => { authorize(call); return 'handled' },
    })
    const first = await admit(rig)
    const { ctx, home } = await bootNode(rig, first)
    await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin }))
    const authority = ctx.networkAuthority
    // The node stays bound without a Grant, and every pull asks the root again.
    expect(await storedGlobal(home)).toMatchObject({ kind: 'node', control: { origin: root.origin } })
    expect((await storedGlobal(home)).control).toEqual({ origin: root.origin })
    await expect(authority.sync()).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'the root refused the control enrollment (HTTP 403)' })
    expect(await authority.authorize(rest(first.child))).toMatchObject({ kind: 'rejected', rejection: { reason: 'AUTHORITY_UNAVAILABLE' } })
    expect(paths(root)).not.toContain('network/authorize')
    refusing = false
    const answers = await Promise.all([authority.sync(), authority.authorize(rest(first.child)), authority.authorize(rest(first.child))])
    expect(answers[0]).toEqual({ throughRevision: 0 })
    // The refusal at bind, the refused pull, the refused ask, and one enrollment for every call that followed.
    expect(paths(root).filter(path => path === 'network/control-enroll')).toHaveLength(4)
    expect(paths(root).filter(path => path === 'network/authorize')).toHaveLength(2)
    // A lease is kept exactly as the root signed it; one that is not its root's signature is refused and kept nowhere.
    await commit(rig, grant(first.child.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: first.child.nodeId }] }))
    const issued = await rig.ctx.networkAuthority.lease(rest(first.child), { executorId: first.child.nodeId })
    if (!('lease' in issued)) throw new Error(issued.rejection.detail)
    authorize = (call) => { reply(call, { kind: 'lease', lease: { ...issued.lease, signature: 'AAAA' } }) }
    expect(await authority.lease(rest(first.child))).toEqual({
      rejection: { reason: 'AUTHORITY_UNAVAILABLE', retry: 'reconnect', detail: 'the root answered with a lease that is not its signature' },
    })
    expect((await storedTables(home)).leases).toEqual({})
    authorize = (call) => { reply(call, { kind: 'lease', lease: issued.lease }) }
    expect(await authority.lease(rest(first.child))).toEqual({ lease: issued.lease })
    expect(await storedTables(home)).toMatchObject({
      leases: { [issued.lease.leaseId]: { lease: issued.lease, issuedAt: issued.lease.issuedAt } },
    })
    const expected = {
      executorId: first.child.nodeId, actorId: first.child.nodeId, action: 'rest.call' as const, resourceDigest: issued.lease.resourceDigest,
    }
    expect(authority.heldLease(expected, Date.now())).toEqual(issued.lease)
    expect(authority.heldLease({ ...expected, action: 'file.export' }, Date.now())).toBeUndefined()
  })

  it('asks the root for one enrollment however many calls need it at once', async () => {
    const rig = await rooted()
    const first = await admit(rig)
    const held: ScriptedCall[] = []
    const root = await scripted(rig, {
      'network/control-enroll': (call) => { held.push(call); return 'hold' },
      'network/authorize': (call) => { reply(call, { kind: 'rejected', rejection: DENIED }); return 'handled' },
    })
    const { ctx } = await bootNode(rig, first)
    const binding = ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin }))
    await vi.waitFor(() => { expect(held).toHaveLength(1) })
    const pull = ctx.networkAuthority.sync()
    const ask = ctx.networkAuthority.authorize(rest(first.child))
    // Both callers wait on the enrollment under way; neither asks the root for another.
    const enrolled = held[0] as ScriptedCall
    enrolled.response.writeHead(200, { 'content-type': 'application/json' })
    enrolled.response.end('{}')
    await binding
    expect(await pull).toEqual({ throughRevision: 0 })
    expect(await ask).toMatchObject({ kind: 'rejected', rejection: DENIED })
    expect([...paths(root)].sort()).toEqual(['network/ack', 'network/authorize', 'network/changes', 'network/control-enroll'])
  })

  it('takes a Grant handed directly without enrolling, and rides it into its root', async () => {
    const rig = await rooted()
    const root = await scripted(rig)
    const first = await admit(rig)
    const { ctx, home } = await bootNode(rig, first)
    await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin, grantId: 'handed-grant' }))
    expect((await storedGlobal(home)).control).toEqual({ origin: root.origin, grantId: 'handed-grant' })
    // The root here answers no challenge, so the Grant carries the node nowhere; the refusal names the root, not the Grant.
    await expect(ctx.networkAuthority.sync()).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
    expect(paths(root)).toEqual(['auth/challenge'])
  })

  it('binds only to its own root-signed admission and a parsable control origin', async () => {
    const rig = await rooted()
    const first = await admit(rig)
    const ruled = await commit(rig, grant(first.child.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: first.child.nodeId }] }))
    const foreign = await admit(await rooted())
    const { ctx } = await bootNode(rig, first)
    const base = { networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey, hostAccountId: brandString<HostAccountId>('uid:2000') }
    const refused = 'the admission decision is not this root\'s admission of this node'
    for (const admission of [{ ...first.decision, signature: 'AAAA' }, foreign.decision, ruled]) {
      await expect(ctx.networkAuthority.bindNode({ ...base, admission })).rejects.toMatchObject({ reason: 'INVALID_COMMAND', detail: refused })
    }
    await expect(ctx.networkAuthority.bindNode({ ...base, admission: { hello: 1 } } as never)).rejects.toMatchObject({ reason: 'INVALID_COMMAND', detail: refused })
    await expect(ctx.networkAuthority.bindNode({ ...base, admission: first.decision, controlOrigin: 'https://root.example/path' })).rejects.toMatchObject({
      reason: 'INVALID_COMMAND', detail: 'an endpoint is a bare http or https origin without a path',
    })
    expect(await ctx.networkAuthority.status()).toMatchObject({ mode: 'none' })
    expect(ctx.networkAuthority.governed).toBe(false)
    // An unregistered home names no port, no command, and no revision to report.
    expect(() => ctx.networkAuthority.rootPort()).toThrow(/no network is registered here/)
    await expect(ctx.networkAuthority.command(grant(first.child.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: first.child.nodeId }] })))
      .rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'no network is registered here' })
    expect(await ctx.networkAuthority.sync()).toEqual({ throughRevision: 0 })
  })

  it('signs with its stored key and never mints one', async () => {
    const rig = await rooted()
    const root = await scripted(rig)
    const first = await admit(rig)
    const { ctx, home } = await bootNode(rig, first)
    await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin }))
    await rm(join(home, 'peers', 'identity.pem'))
    // A start that finds no key reads none and mints none: the key it read while it ran left with that process.
    const slot = { networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey, admission: first.decision }
    const again = await restart(ctx, { bind: (bound) => { bound.provide('networkHost', { hostAccountId: 'uid:2000', launch: 'managed', slot }) } })
    await expect(again.networkAuthority.sync()).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'this home carries no identity key to sign with' })
    await expect(readFile(join(home, 'peers', 'identity.pem'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('re-arms at every start: a managed start hands the admission decision again for an enrollment the node never completed', async () => {
    const rig = await rooted()
    const first = await admit(rig)
    let refusing = true
    const root = await scripted(rig, {
      'network/control-enroll': (call) => { if (!refusing) return undefined; refuse(call, 403); return 'handled' },
    })
    const { ctx } = await bootNode(rig, first)
    await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin }))
    refusing = false
    const slot = { networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey }
    const host = (admission?: SignedDecision) => (bound: Context): void => {
      bound.provide('networkHost', { hostAccountId: 'uid:2000', launch: 'managed', slot: admission === undefined ? slot : { ...slot, admission } })
    }
    const unenrolled = 'this node holds no admission decision to enroll with'
    // The decision left with the process that bound the node: a later start without the host slot has nothing to enrol with.
    const bare = await restart(ctx)
    expect(bare.networkAuthority.governed).toBe(true)
    await expect(bare.networkAuthority.sync()).rejects.toMatchObject({ detail: unenrolled })
    expect(paths(root).filter(path => path === 'network/control-enroll')).toHaveLength(1)
    const forged = await restart(bare, { bind: host({ ...first.decision, signature: 'AAAA' }) })
    await expect(forged.networkAuthority.sync()).rejects.toMatchObject({ detail: unenrolled })
    const managed = await restart(forged, { bind: host(first.decision) })
    expect(await managed.networkAuthority.sync()).toEqual({ throughRevision: 0 })
    expect(paths(root).filter(path => path === 'network/control-enroll')).toHaveLength(2)
  })

  it('binds a managed start from its host slot and enrols with the decision the slot hands', async () => {
    const rig = await rooted()
    const first = await admit(rig)
    const root = await scripted(rig)
    const slot = {
      networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey, controlOrigin: root.origin, admission: first.decision,
    }
    const ctx = await boot(await nodeHome(first.child), { bind: (bound) => { bound.provide('networkHost', { hostAccountId: 'uid:2000', launch: 'managed', slot }) } })
    expect(await ctx.networkAuthority.status()).toMatchObject({ mode: 'normal', networkId: rig.networkId, controlOrigin: root.origin, rootKey: rig.root.publicKey })
    expect(paths(root)).toEqual(['network/control-enroll'])
    expect(ctx.networkAuthority.self).toBe(first.child.nodeId)
    // A start the host admitted otherwise stays unbound, whatever slot it names.
    const free = await boot(await nodeHome(identity()), {
      bind: (bound) => { bound.provide('networkHost', { hostAccountId: 'uid:2000', launch: 'free', slot }) },
    })
    expect(await free.networkAuthority.status()).toMatchObject({ mode: 'none' })
  })

  it('keeps pulling on its timer, swallows a failed tick, and takes the timer with it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const rig = await rooted()
    const root = await scripted(rig)
    const first = await admit(rig)
    const second = await admit(rig)
    const before = vi.getTimerCount()
    const quiet = await bootNode(rig, first)
    await quiet.ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin }))
    expect(vi.getTimerCount()).toBe(before)
    const ticking = await bootNode(rig, second, { syncIntervalMs: 20 })
    expect(vi.getTimerCount()).toBe(before)
    await ticking.ctx.networkAuthority.bindNode(controlBinding(rig, second.child, second.decision, { controlOrigin: root.origin }))
    expect(vi.getTimerCount()).toBe(before + 1)
    await vi.advanceTimersByTimeAsync(80)
    await vi.waitFor(() => { expect(paths(root).filter(path => path === 'network/changes').length).toBeGreaterThanOrEqual(2) })
    // A root that went away fails its tick and nothing else.
    await root.stop()
    await vi.advanceTimersByTimeAsync(80)
    expect(ticking.ctx.networkAuthority.revision).toBe(0)
    await ticking.ctx.fiber.dispose()
    expect(vi.getTimerCount()).toBe(before)
  })

  it('issues nothing over its own Remote: the link is the only way a node reaches its root', async () => {
    const rig = await rooted()
    const root = await scripted(rig)
    const first = await admit(rig)
    const { ctx } = await bootNode(rig, first)
    await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin }))
    const refused = {
      ok: false, rejection: { reason: 'AUTHORITY_UNAVAILABLE', retry: 'reconnect', detail: 'this home is not the root; the root issues permits' },
    }
    const wire: NetworkAuthorizeInput = { ...rest(rig.root), resource: { origin: 'https://orders.example', method: 'GET', path: '/orders/1' } }
    expect(await ctx.networkAuthority.authorizeOverLink({ input: wire, lease: false, proof: proofOf(rig.root, 'network/authorize', { input: wire, lease: false }) })).toEqual(refused)
    expect(await ctx.networkAuthority.authorizeOverLink({ input: wire, lease: true, proof: proofOf(rig.root, 'network/authorize', { input: wire, lease: true }) })).toEqual(refused)
  })

  it('ports a node to its root: a submission and an operation lookup ride the link, as the root answers them', async () => {
    const rig = await rooted()
    const first = await admit(rig)
    let refuseApply = false
    // The root answers a submission and the lookup of the same operation with one record beside the receipt.
    const receipt = { opId: ID, revision: 4, affectedIds: [ID] }
    const committed = { ok: true, replayed: true, receipt, record: first.decision }
    const plan: Plan = {
      'network/apply': (call) => {
        if (refuseApply) { reply(call, { ok: false, rejection: DENIED }); return 'handled' }
        reply(call, committed)
        return 'handled'
      },
      'network/operation': (call) => {
        const answer = { ok: true, status: 'committed', receipt, record: committed.record }
        reply(call, inputOf(call).opId === ID ? answer : { ok: true, status: 'absent' })
        return 'handled'
      },
    }
    const root = await scripted(rig, plan)
    const { ctx } = await bootNode(rig, first)
    await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin }))
    const port = ctx.networkAuthority.rootPort()
    const envelope = { command: { v: 1 }, proof: { signature: 'AAAA' } }
    expect(await port.apply(envelope as never)).toEqual(committed)
    expect(inputOf(root.calls[1] as ScriptedCall)).toEqual({ envelope })
    refuseApply = true
    expect(await port.apply(envelope as never)).toEqual({ ok: false, rejection: DENIED })
    expect(await port.committed(brandString<NetworkOpId>(ID))).toEqual(first.decision)
    expect(await port.committed(brandString<NetworkOpId>(OTHER))).toBeUndefined()
    expect(inputOf(root.calls[4] as ScriptedCall)).toMatchObject({ opId: OTHER })
    // A refusal of the lookup is not a record: it is thrown to the caller, as a transport failure would be.
    plan['network/operation'] = (call) => { reply(call, { ok: false, rejection: DENIED }); return 'handled' }
    await expect(port.committed(brandString<NetworkOpId>(ID))).rejects.toMatchObject({ reason: 'DENIED', detail: DENIED.detail })
  })

  it('hands an enrollment the record the root answered its submission with', async () => {
    const rig = await rooted()
    const first = await admit(rig)
    const receipt = { opId: ID, revision: 4, affectedIds: [ID] }
    const root = await scripted(rig, {
      'network/apply': (call) => {
        reply(call, { ok: true, replayed: false, receipt, record: first.decision })
        return 'handled'
      },
    })
    const { ctx } = await bootNode(rig, first)
    await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin }))
    // The host service of the account reserves as the harness host does, and records what it is asked to activate.
    const reservations: ReservationTicket[] = []
    const activated: SignedDecision[] = []
    const slot: SlotPort = {
      reserve: async (request: ReserveRequest) => {
        const reservation = ticket({
          reservationId: randomUUID(), networkId: request.networkId, opId: request.opId, actorId: request.actorId,
          parentKey: request.parentKey, rootId: request.rootId, rootKey: request.rootKey, commandDigest: request.commandDigest,
          childId: request.childId, childKey: request.childKey, hostAccountId: request.hostAccountId,
          canonicalHome: request.canonicalHome, runningSetDigest: 'AAAA', hostGeneration: 'boot-1', expiresAt: Date.now() + 3_600_000,
        })
        reservations.push(reservation)
        return reservation
      },
      activate: async (_reservation, record) => { activated.push(record) },
      abort: async () => {},
      prepareJoin: async () => {},
      confirmJoin: async () => {},
      release: async () => {},
    }
    const child = identity()
    const born = await enrollBirth(ctx.networkAuthority.rootPort(), slot, {
      networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey, revision: 0,
      opId: brandString<NetworkOpId>(ID), edgeId: brandString<NetworkEdgeId>(ID), admissionId: brandString<NetworkAdmissionId>(ID),
      parent: { nodeId: first.child.nodeId, publicKey: first.child.publicKey }, child: { nodeId: child.nodeId, publicKey: child.publicKey },
      hostAccountId: brandString<HostAccountId>('uid:2000'), canonicalHome: '/srv/agents/managed', basis: 'root', parentDeath: 'survive',
      approvals: [], freeExceptions: [], initiation: { entry: 'caller' }, sign: async message => signMessage(first.child.privateKeyPem, message),
    })
    // The record that activated the slot is the one the link answered with, exactly as the root published it.
    expect(born).toEqual({ kind: 'born', receipt, record: first.decision })
    expect(activated).toEqual([first.decision])
    // The submission rode the link as the node signed it, against the reservation the host issued.
    const submission = root.calls.find(call => call.path === 'network/apply')
    if (submission === undefined) throw new Error('the enrollment submitted nothing')
    const { envelope } = inputOf(submission) as { envelope: NetworkEnvelope }
    expect(envelope.command.actorId).toBe(first.child.nodeId)
    expect(envelope.command.operation).toMatchObject({ type: 'child.create', parent: first.child.nodeId, child: child.nodeId })
    expect(reservations).toHaveLength(1)
    expect(envelope.reservation).toEqual(reservations[0])
    expect(verifyPeerSignature(first.child.publicKey, commandMessage(envelope.command), envelope.proof.signature)).toBe(true)
  })

  it('accounts for a page that hid its decision: it pages from its cursor, acknowledges the one it reached, and reports it to the watermark', async () => {
    const rig = await rooted()
    const first = await admit(rig)
    await admit(rig)
    const scope = { actions: ['rest.call' as const], targets: [{ kind: 'node' as const, id: first.child.nodeId }] }
    const third = await commit(rig, grant(first.child.nodeId, { ...scope, redelegable: true }))
    // The middle page counted a revision it showed nothing of; the cursor still advanced past it.
    const serve = (call: ScriptedCall): Record<string, unknown> => {
      const after = inputOf(call).afterRevision as number
      if (after === 0) return page(rig, 1, 3, [first.decision])
      if (after === 1) return page(rig, 2, 3, [])
      return page(rig, 3, 3, after === 2 ? [third] : [])
    }
    const plan: Plan = { 'network/changes': (call) => { reply(call, serve(call)); return 'handled' } }
    const root = await scripted(rig, plan)
    const observed: Array<[NetworkId, number]> = []
    const { ctx, home } = await bootNode(rig, first, {}, (bound) => {
      bound.provide('networkWatermark', {
        highestRevision: async () => 0,
        observed: async (networkId: NetworkId, revision: number) => { observed.push([networkId, revision]) },
      })
    })
    await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin }))
    const authority = ctx.networkAuthority
    const seen: SignedDecision[] = []
    ctx.on('network/decision', (record: SignedDecision) => { seen.push(record) })
    expect(await authority.sync()).toEqual({ throughRevision: 3 })
    expect(authority.revision).toBe(3)
    expect(seen.map(record => record.decision.revision)).toEqual([1, 3])
    expect(authority.recordAt(2)).toBeUndefined()
    expect(authority.recordAt(3)).toEqual(third)
    expect((await storedGlobal(home)).control).toEqual({ origin: root.origin, throughRevision: 3 })
    const asked = (path: string) => root.calls.filter(call => call.path === path).map(inputOf)
    expect(asked('network/changes').map(input => input.afterRevision)).toEqual([0, 1, 2])
    expect(asked('network/ack').map(input => input.throughRevision)).toEqual([3])
    expect(observed).toEqual([[rig.networkId, 3]])
    // Nothing new: the pull starts from the cursor, publishes and acknowledges nothing a second time, and reports the same cursor.
    expect(await authority.sync()).toEqual({ throughRevision: 3 })
    expect(asked('network/changes').map(input => input.afterRevision)).toEqual([0, 1, 2, 3])
    expect(asked('network/ack').map(input => input.throughRevision)).toEqual([3])
    expect(seen.map(record => record.decision.revision)).toEqual([1, 3])
    expect(observed).toEqual([[rig.networkId, 3], [rig.networkId, 3]])
    // The node signs its next command against that cursor, so the root is not asked to answer it stale over a revision
    // the node never read.
    const committed = { ok: true, replayed: false, receipt: { opId: ID, revision: 4, affectedIds: [ID] }, record: third }
    plan['network/apply'] = (call) => { reply(call, committed); return 'handled' }
    const rule = third.decision.delta
    if (rule.kind !== 'rule.issued') throw new Error('the third record issued no rule')
    expect(await authority.command(grant(first.child.nodeId, { ...scope, basis: rule.rule.ruleId }))).toEqual(committed)
    const submission = root.calls.find(call => call.path === 'network/apply')
    if (submission === undefined) throw new Error('the command submitted nothing')
    expect((inputOf(submission).envelope as { command: { expectedRevision: number } }).command.expectedRevision).toBe(3)
  })

  it('keeps its cursor when the root reports one behind the records it holds, or serves a record behind that cursor', async () => {
    const rig = await rooted()
    const first = await admit(rig)
    const second = await admit(rig)
    const third = await commit(rig, grant(first.child.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: first.child.nodeId }] }))
    let serve: (call: ScriptedCall) => Record<string, unknown> = () => page(rig, 3, 3, [first.decision, third])
    const root = await scripted(rig, { 'network/changes': (call) => { reply(call, serve(call)); return 'handled' } })
    const { ctx, home } = await bootNode(rig, first)
    await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin }))
    const authority = ctx.networkAuthority
    const seen: SignedDecision[] = []
    ctx.on('network/decision', (record: SignedDecision) => { seen.push(record) })
    expect(await authority.sync()).toEqual({ throughRevision: 3 })
    // A root that lost history reports a cursor behind the records the node holds: the node keeps its own.
    serve = () => page(rig, 2, 2, [])
    await expect(authority.sync()).rejects.toMatchObject({ reason: 'STATE_CORRUPT', detail: 'the cursor names a revision behind the ones held' })
    expect(authority.revision).toBe(3)
    // A record behind the cursor is not a later one, though the node never held it.
    for (const through of [3, 4]) {
      serve = () => page(rig, through, through, [second.decision])
      await expect(authority.sync()).rejects.toMatchObject({
        reason: 'INVALID_PROOF', detail: 'record 2 is not a later decision signed by this network\'s root',
      })
    }
    expect(authority.revision).toBe(3)
    expect(authority.recordAt(2)).toBeUndefined()
    expect(seen.map(record => record.decision.revision)).toEqual([1, 3])
    expect((await storedGlobal(home)).control).toEqual({ origin: root.origin, throughRevision: 3 })
    expect(paths(root).filter(path => path === 'network/ack')).toHaveLength(1)
  })

  it('refuses a record beyond the cursor the root reported, and leaves its projection untouched', async () => {
    const rig = await rooted()
    const first = await admit(rig)
    const second = await admit(rig)
    // A page whose record lies past the cursor it reports is not the root's history.
    let serve: (call: ScriptedCall) => Record<string, unknown> = () => page(rig, 1, 1, [second.decision])
    const root = await scripted(rig, { 'network/changes': (call) => { reply(call, serve(call)); return 'handled' } })
    const { ctx, home } = await bootNode(rig, first)
    await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin }))
    const authority = ctx.networkAuthority
    const seen: SignedDecision[] = []
    ctx.on('network/decision', (record: SignedDecision) => { seen.push(record) })
    await expect(authority.sync()).rejects.toMatchObject({ reason: 'INVALID_PROOF', detail: 'record 2 lies beyond the cursor the root reported' })
    expect(authority.revision).toBe(0)
    expect(authority.recordAt(2)).toBeUndefined()
    expect(seen).toEqual([])
    expect((await storedTables(home)).decisions).toEqual({})
    expect((await storedGlobal(home)).control).toEqual({ origin: root.origin })
    expect(paths(root)).not.toContain('network/ack')
    serve = () => page(rig, 2, 2, [first.decision, second.decision])
    expect(await authority.sync()).toEqual({ throughRevision: 2 })
    expect(seen.map(record => record.decision.revision)).toEqual([1, 2])
  })

  it('reports an unusable control channel as an authority it cannot reach', async () => {
    const rig = await rooted()
    const root = await scripted(rig)
    const first = await admit(rig)
    const { ctx } = await bootNode(rig, first)
    // An empty Grant id is no credential the channel can ride.
    await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: root.origin, grantId: '' }))
    await expect(ctx.networkAuthority.sync()).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'GrantAccess: grantId must not be empty' })
    expect(await ctx.networkAuthority.authorize(rest(first.child))).toMatchObject({
      kind: 'rejected', rejection: { reason: 'AUTHORITY_UNAVAILABLE', detail: 'GrantAccess: grantId must not be empty' },
    })
  })
})
