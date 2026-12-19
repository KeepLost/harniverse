/**
 * A governed node over its real control channel with the gate mounted beside its authority, against a real root on
 * loopback: the channel passes as loopback, and the root's answer decides the node's egress. The control routes of a
 * remote root pass as the control channel, which the outbound policy suite covers on its own.
 */
import { outboundPolicy, type OutboundRequest } from '@deepseek-ai/dsh-http-proxy'
import { peerCallGateFor } from '@deepseek-ai/dsh-peer-client'
import { PeerError, peerLinkMessage, type PeerLink, type PeerLinkConsent } from '@deepseek-ai/dsh-peer-protocol'
import { signMessage } from '@deepseek-ai/dsh-network-governance'
import { grant } from '../../network-governance/tests/harness.ts'
import {
  admit, boot, cleanup, commit, controlBinding, granting, nodeHome, treeOf, type Rig,
} from '../../network-authority/tests/harness.ts'
import { afterEach, describe, expect, it } from 'vitest'
import * as Gate from '../src/index.ts'
import { createPeerCallGate } from '../src/peer-gate.ts'
import { targetOf } from './support/gate.ts'

afterEach(cleanup)

/** The relation id of the link the registration cases submit. */
const LINK = '33333333-3333-4333-8333-333333333333'

/** One request to a host no rule names yet. */
const REQUEST: OutboundRequest = { kind: 'http', url: new URL('https://orders.example/v1'), method: 'GET' }

/** The rule the root delegates to a node for one destination: every `rest.call` to the orders origin. */
const ORDERS = { actions: ['rest.call'], targets: [{ kind: 'endpoint', id: 'https://orders.example' }] } as const

/** The policy the gate of the node set; throws naming the miss. */
function policy() {
  const active = outboundPolicy()
  if (active === undefined) throw new Error('the gate set no outbound policy')
  return active
}

/** Boot the home of one admitted child as a node of the rig with the gate beside its authority, enrolled and projecting every record. */
async function gatedNode(rig: Rig, admitted: Awaited<ReturnType<typeof admit>>): Promise<{ home: string }> {
  const home = await nodeHome(admitted.child)
  const rows = ["- name: '@deepseek-ai/dsh-network-gate'", '  config:', `    dshHome: ${JSON.stringify(home)}`]
  const ctx = await boot(home, { authority: { syncIntervalMs: 0 }, extra: { rows, modules: { '@deepseek-ai/dsh-network-gate': Gate } } })
  await ctx.networkAuthority.bindNode(controlBinding(rig, admitted.child, admitted.decision, { controlOrigin: rig.origin as string }))
  await ctx.networkAuthority.sync()
  return { home }
}

/** The refusal a peer call ended with. */
async function refusalOf(run: () => Promise<unknown>): Promise<PeerError> {
  try {
    await run()
  } catch (error) {
    return error as PeerError
  }
  throw new Error('the call was not refused')
}

describe('a governed node over its control channel', () => {
  it('reaches its root through its own policy and sends only what a rule of the root allows', async () => {
    const rig = await granting()
    const first = await admit(rig)
    const { home } = await gatedNode(rig, first)
    expect(peerCallGateFor(home)?.linkRequired).toBe(true)
    await expect(policy().decide(REQUEST)).resolves.toEqual({ kind: 'deny', reason: 'DENIED', detail: 'no rule allows this action' })
    await commit(rig, grant(first.child.nodeId, ORDERS))
    await expect(policy().decide(REQUEST)).resolves.toEqual({ kind: 'allow' })
  }, 20_000)

  it('carries the refusal the root gives a peer use', async () => {
    const rig = await granting()
    const first = await admit(rig)
    const second = await admit(rig)
    const { home } = await gatedNode(rig, first)
    const gate = peerCallGateFor(home)
    if (gate === undefined) throw new Error('the gate installed no peer call gate')
    const refusal = await refusalOf(() => gate.authorize({ target: targetOf(second.child.nodeId), method: 'sessions', resource: { method: 'sessions' } }))
    expect(refusal).toMatchObject({
      reason: 'GOVERNANCE_DENIED', message: 'peer: GOVERNANCE_DENIED (DENIED: no open peer link binds the two endpoints)',
    })
  }, 20_000)

  it('registers a link only when the root proposed it: a node submission is refused, a root submission commits', async () => {
    const rig = await granting()
    const first = await admit(rig)
    const { home } = await gatedNode(rig, first)
    const expiresAt = Date.now() + 60_000
    const consentOf = (signer: { nodeId: string; privateKeyPem: string }, instanceId: string): PeerLinkConsent => ({
      instanceId, publicKey: 'pinned by the network record', expiresAt,
      signature: signMessage(signer.privateKeyPem, peerLinkMessage(LINK, first.child.nodeId, rig.root.nodeId, expiresAt)),
    })
    const consents: [PeerLinkConsent, PeerLinkConsent] = [
      consentOf(first.child, first.child.nodeId), consentOf(rig.root, rig.root.nodeId),
    ]
    const proposed: PeerLink = {
      linkId: LINK, left: first.child.nodeId, right: rig.root.nodeId, consents,
      openedAt: new Date(0).toISOString(), state: 'open',
    }
    // The node proposed: its gate submits, and the root refuses a node that acts without a basis rule.
    const gate = peerCallGateFor(home)
    if (gate?.linkOpened === undefined) throw new Error('the gate installed no link registration')
    await expect(gate.linkOpened(proposed, proposed.consents[1])).resolves.toBeUndefined()
    expect((await treeOf(rig)).peerLinks).toEqual([])
    // The same link proposed by the root commits, countersigned by the node.
    await createPeerCallGate(rig.ctx).linkOpened?.(proposed, proposed.consents[0])
    expect((await treeOf(rig)).peerLinks).toMatchObject([
      { linkId: LINK, left: first.child.nodeId, right: rig.root.nodeId },
    ])
  }, 20_000)

  it('keeps sending under the lease it holds once the root cannot be reached', async () => {
    const rig = await granting({ authority: { offlineLeaseMaxMs: 60_000 } })
    const first = await admit(rig)
    await commit(rig, grant(first.child.nodeId, ORDERS))
    await gatedNode(rig, first)
    // The first ask obtains a permit and, beside it, the lease the root issues for the configured term.
    await expect(policy().decide(REQUEST)).resolves.toEqual({ kind: 'allow' })
    await rig.ctx.fiber.dispose()
    // The root is gone: the ask is refused as unavailable and the lease held for the same request is spent instead.
    await expect(policy().decide(REQUEST)).resolves.toEqual({ kind: 'allow' })
  }, 20_000)

  it('is refused as unavailable once the root cannot be reached and no lease was ever issued', async () => {
    const rig = await granting()
    const first = await admit(rig)
    await commit(rig, grant(first.child.nodeId, ORDERS))
    await gatedNode(rig, first)
    await rig.ctx.fiber.dispose()
    const denial = await policy().decide(REQUEST)
    expect(denial).toMatchObject({ kind: 'deny', reason: 'AUTHORITY_UNAVAILABLE' })
    expect(denial.kind === 'deny' ? denial.detail : 'the send was not denied').toContain('could not be reached')
  }, 20_000)
})
