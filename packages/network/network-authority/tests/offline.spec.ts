/**
 * T14: a node whose root went away. Its local computation goes on; with no lease term no business permit is issued;
 * with a ten-second lease that object alone works and expires; neither a child nor an approval of a free instance is
 * submitted; and a restart keeps the original deadline.
 */
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { NetworkRejection, SignedDecision } from '@deepseek-ai/dsh-network-governance'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { birth, grant, identity, join, network } from '../../network-governance/tests/harness.ts'
import {
  admit, boot, cleanup, commit, controlBinding, digestOf, nodeHome, rest, rooted, storedTables, type Rig,
} from './harness.ts'
import { failed, inputOf, reply, scriptedRoot, type ScriptedRoot } from './support/scripted-root.ts'

/** Scripted control channels, stopped with the suite. */
const roots: ScriptedRoot[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => root.stop()))
  vi.useRealTimers()
  await cleanup()
})

/** Whether the root authority answered a node's ask with a typed refusal. */
function isRefusal(answer: unknown): answer is { ok: false; rejection: NetworkRejection } {
  return typeof answer === 'object' && answer !== null && (answer as { ok?: unknown }).ok === false
}

/**
 * A control channel that stands in front of the real root authority: it enrols the node without a Grant, serves an
 * history of `decisions`, and answers every authorization ask with what the root authority itself decides.
 */
async function liveRoot(rig: Rig, decisions: readonly SignedDecision[]): Promise<ScriptedRoot> {
  const root = await scriptedRoot((call) => {
    switch (call.path) {
      case 'network/control-enroll':
        call.response.writeHead(200, { 'content-type': 'application/json' })
        call.response.end('{}')
        return 'hold'
      case 'network/authorize':
        void rig.ctx.networkAuthority.authorizeOverLink(inputOf(call) as never).then((answer) => {
          if (!isRefusal(answer)) {
            reply(call, answer)
            return
          }
          const { rejection } = answer
          reply(call, failed('network-failed', `network: ${rejection.reason} (${rejection.detail})`, { ...rejection }))
        })
        return 'hold'
      default: {
        const after = (inputOf(call).afterRevision as number | undefined) ?? 0
        const later = decisions.filter(record => record.decision.revision > after)
        const reached = later.at(-1)?.decision.revision ?? after
        reply(call, call.path === 'network/changes'
          ? { networkId: rig.networkId, asOfRevision: reached, throughRevision: reached, decisions: later }
          : { ok: true, throughRevision: after })
        return 'hold'
      }
    }
  })
  roots.push(root)
  return root
}

/** One admitted child, with the rule that lets it call one REST resource of its own. */
interface Admitted extends Awaited<ReturnType<typeof admit>> {
  readonly rule: SignedDecision
}

/** Admit one child and let it call one REST resource of its own. */
async function admitted(rig: Rig): Promise<Admitted> {
  const first = await admit(rig)
  const rule = await commit(rig, grant(first.child.nodeId, { actions: ['rest.call'], targets: [{ kind: 'node', id: first.child.nodeId }] }))
  return { ...first, rule }
}

/** The decisions a node must project before it knows its own admission and its rule. */
function historyOf(first: Admitted): SignedDecision[] {
  return [first.decision, first.rule]
}

/** Boot the home of one admitted child as a node bound to `origin`. */
async function node(rig: Rig, first: Admitted, origin: string) {
  const home = await nodeHome(first.child)
  const ctx = await boot(home, { authority: { syncIntervalMs: 0 } })
  await ctx.networkAuthority.bindNode(controlBinding(rig, first.child, first.decision, { controlOrigin: origin }))
  expect(await ctx.networkAuthority.sync()).toEqual({ throughRevision: first.rule.decision.revision })
  return { ctx, home }
}

/** Whether a failed submission reports a root that cannot be reached. */
function unreachable(error: unknown): boolean {
  const { reason, rejection } = error as { reason?: string; rejection?: NetworkRejection }
  return reason === 'AUTHORITY_UNAVAILABLE' || rejection?.reason === 'AUTHORITY_UNAVAILABLE'
}

/** Stop one booted node and boot its home again, as a managed start would. */
async function restart(previous: Context, rig: Rig, decision: SignedDecision): Promise<Context> {
  const home = fileURLToPath(previous.baseUrl as string)
  await previous.fiber.dispose()
  const slot = { networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey }
  return await boot(home, {
    authority: { syncIntervalMs: 0 },
    bind: (bound) => {
      bound.provide('networkHost', { hostAccountId: 'uid:2000', launch: 'managed', slot: { ...slot, admission: decision } })
    },
  })
}

describe('a node whose root went away', () => {
  it('goes on computing locally and holds no permit at all when the network grants no lease term', async () => {
    const rig = await rooted()
    const first = await admitted(rig)
    const root = await liveRoot(rig, historyOf(first))
    const { ctx, home } = await node(rig, first, root.origin)
    const authority = ctx.networkAuthority
    const input = rest(first.child)
    expect(await authority.authorize(input)).toMatchObject({ kind: 'permit' })
    expect(await authority.lease(input)).toMatchObject({ rejection: { reason: 'DENIED' } })

    await root.stop()

    // The projection, the identity, and the stored state are all this home's own: nothing of them needs the root.
    expect(authority.governed).toBe(true)
    expect(authority.isRoot).toBe(false)
    expect(authority.view()).toMatchObject({ networkId: rig.networkId, rootId: rig.root.nodeId, offlineLeaseMaxMs: 0 })
    expect((await storedTables(home)).leases).toEqual({})
    // No business permit is signed, and no lease stands in for one.
    expect(await authority.authorize(input)).toMatchObject({ kind: 'rejected', rejection: { reason: 'AUTHORITY_UNAVAILABLE' } })
    await expect(authority.sync()).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
    const expected = {
      executorId: first.child.nodeId, actorId: first.child.nodeId, action: 'rest.call' as const,
      resourceDigest: digestOf(input.resource),
    }
    expect(authority.heldLease(expected, Date.now())).toBeUndefined()
  })

  it('holds a ten-second lease for that object alone, spends it until it expires, submits nothing, and keeps the deadline across a restart', async () => {
    const rig = await rooted({ authority: { offlineLeaseMaxMs: 10_000 } })
    const first = await admitted(rig)
    const root = await liveRoot(rig, historyOf(first))
    const { ctx, home } = await node(rig, first, root.origin)
    const authority = ctx.networkAuthority
    const issued = await authority.lease(rest(first.child))
    if (!('lease' in issued)) throw new Error(issued.rejection.detail)
    expect(issued.lease.expiresAt - issued.lease.issuedAt).toBe(10_000)
    const expected = {
      executorId: first.child.nodeId, actorId: first.child.nodeId, action: 'rest.call' as const,
      resourceDigest: issued.lease.resourceDigest,
    }
    const other = { ...expected, resourceDigest: digestOf(rest(first.child, '/orders/2').resource) }

    await root.stop()
    vi.useFakeTimers({ toFake: ['Date'] })

    // Only that object, and only while the term lasts.
    expect(authority.heldLease(expected, issued.lease.issuedAt + 5_000)).toEqual(issued.lease)
    expect(authority.heldLease(other, issued.lease.issuedAt + 5_000)).toBeUndefined()
    vi.setSystemTime(issued.lease.expiresAt - 1)
    expect(await authority.consume(issued.lease, { expected }, async () => 'done')).toBe('done')
    await expect(authority.consume(issued.lease, { expected: other }, async () => 'done')).rejects.toMatchObject({ reason: 'DENIED' })

    vi.setSystemTime(issued.lease.expiresAt)
    expect(authority.heldLease(expected, Date.now())).toBeUndefined()
    await expect(authority.consume(issued.lease, { expected }, async () => 'done')).rejects.toMatchObject({ reason: 'EXPIRED' })
    // Neither a child nor an approval of a free instance reaches a root.
    await expect(authority.command(birth(first.child.nodeId, identity()))).rejects.toSatisfy(unreachable)
    await expect(authority.command(join(network(rig.root), rig.root, rig.root, identity()))).rejects.toSatisfy(unreachable)

    // A restart reads the same lease with its original deadline: nothing of the term begins again.
    const again = await restart(ctx, rig, first.decision)
    expect(again.networkAuthority.heldLease(expected, issued.lease.issuedAt + 5_000)).toEqual(issued.lease)
    expect(again.networkAuthority.heldLease(expected, issued.lease.expiresAt)).toBeUndefined()
    expect((await storedTables(home)).leases?.[issued.lease.leaseId]?.lease).toMatchObject({ expiresAt: issued.lease.expiresAt })
    vi.setSystemTime(issued.lease.issuedAt + 5_000)
    expect(await again.networkAuthority.consume(issued.lease, { expected }, async () => 'again')).toBe('again')
  })
})
