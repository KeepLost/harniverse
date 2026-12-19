/** The root's decisions reach the local copies: a link the root closed closes at both of this home's ends, and no failure
 * reaches the emitter. */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-network-authority'
import type { NetworkPeerLink, SignedDecision } from '@deepseek-ai/dsh-network-governance'
import { readPeerTargets, writePeerTargets } from '@deepseek-ai/dsh-peer-client'
import type {} from '@deepseek-ai/dsh-peer-host'
import type { PeerLink } from '@deepseek-ai/dsh-peer-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { closeLocalLinks } from '../src/decisions.ts'
import { SELF, ScriptedAuthority, STRANGER } from './support/authority.ts'
import { cleanup, mountGate, targetOf } from './support/gate.ts'
import { closedBetween, linkBetween } from './support/links.ts'

afterEach(cleanup)

const PEER = '22222222-2222-4222-8222-222222222222'
const LINK = '33333333-3333-4333-8333-333333333333'

/** A decision the root publishes; only its delta is read here. */
function decision(delta: SignedDecision['decision']['delta']): SignedDecision {
  return { decision: { delta }, signature: 'root-signature' } as unknown as SignedDecision
}

/** The decision that closed one peer link. */
function closure(link: NetworkPeerLink): SignedDecision {
  return decision({ kind: 'peerLink.closed', link })
}

/** The closed link of a decision, as the root records it. */
function closedLink(left: string, right: string, linkId = LINK): NetworkPeerLink {
  return { linkId, left, right, openedRevision: 1, closedRevision: 2, closedBy: left } as unknown as NetworkPeerLink
}

/** The warning lines the gate logged on one context. */
function warningsOf(ctx: Context): string[] {
  return ctx.logger.buffer.filter(message => message.type === 'warn').map(message => message.args[0] as string)
}

/** The mount options of a gate whose peer host closes links through `closeLink`. */
function withPeerHost(closeLink: (linkId: string) => Promise<unknown>): { provide: (ctx: Context) => void } {
  return {
    provide: (ctx) => { ctx.provide('peerHost', { closeLink } as unknown as Context['peerHost']) },
  }
}

/** Store one target of `id` carrying `link` in the home's target store. */
async function storeTarget(home: string, id: string, link: PeerLink): Promise<void> {
  await writePeerTargets(home, [{ ...targetOf(id), link }])
}

describe('a root decision that closed a peer link', () => {
  it('closes the accepting copy through the peer host and finds nothing at the initiating end', async () => {
    const closeLink = vi.fn(async (_linkId: string) => undefined)
    const { ctx, home } = await mountGate(withPeerHost(closeLink))
    await closeLocalLinks(ctx, home, closure(closedLink(PEER, SELF)))
    expect(closeLink.mock.calls).toEqual([[LINK]])
    expect(warningsOf(ctx)).toEqual([])
  })

  it('closes the initiating copy of the stored target and the accepting copy of the same link', async () => {
    const closeLink = vi.fn(async () => undefined)
    const { ctx, home } = await mountGate(withPeerHost(closeLink))
    await storeTarget(home, PEER, await linkBetween(SELF, PEER, LINK))
    await closeLocalLinks(ctx, home, closure(closedLink(SELF, PEER)))
    expect(closeLink.mock.calls).toEqual([[LINK]])
    const [target] = await readPeerTargets(home)
    expect(target?.link).toMatchObject({ linkId: LINK, state: 'closed', closedBy: SELF })
  })

  it('ignores every other decision, a link between other instances included', async () => {
    const closeLink = vi.fn(async () => undefined)
    const { ctx, home } = await mountGate(withPeerHost(closeLink))
    await storeTarget(home, PEER, await linkBetween(SELF, PEER, LINK))
    await closeLocalLinks(ctx, home, decision({ kind: 'rule.issued', rule: {} } as unknown as SignedDecision['decision']['delta']))
    await closeLocalLinks(ctx, home, closure(closedLink(PEER, STRANGER)))
    expect(closeLink).not.toHaveBeenCalled()
    expect((await readPeerTargets(home))[0]?.link?.state).toBe('open')
    expect(warningsOf(ctx)).toEqual([])
  })

  it('reads this instance from the mounted authority, and does nothing where none is', async () => {
    const script = new ScriptedAuthority()
    script.governed = false
    script.self = undefined
    const closeLink = vi.fn(async () => undefined)
    const { ctx, home } = await mountGate({ authority: script, ...withPeerHost(closeLink) })
    await closeLocalLinks(ctx, home, closure(closedLink(PEER, SELF)))
    expect(closeLink).not.toHaveBeenCalled()
  })

  it('reports an accepting copy that did not close and still closes the initiating one', async () => {
    const closeLink = vi.fn(async () => {
      throw new Error('EIO')
    })
    const { ctx, home } = await mountGate(withPeerHost(closeLink))
    await storeTarget(home, PEER, await linkBetween(SELF, PEER, LINK))
    await closeLocalLinks(ctx, home, closure(closedLink(SELF, PEER)))
    expect(warningsOf(ctx)).toEqual([`network-gate: the accepting copy of peer link ${LINK} did not close (Error)`])
    expect((await readPeerTargets(home))[0]?.link?.state).toBe('closed')
  })

  it('reports a failure that is not an Error by that fact alone', async () => {
    const closeLink = vi.fn(async () => {
      throw 'the store is down'
    })
    const { ctx, home } = await mountGate(withPeerHost(closeLink))
    await closeLocalLinks(ctx, home, closure(closedLink(PEER, SELF)))
    expect(warningsOf(ctx)).toEqual([`network-gate: the accepting copy of peer link ${LINK} did not close (a value that is not an Error)`])
  })

  it('reports an initiating copy that did not close for any reason but its absence', async () => {
    const closeLink = vi.fn(async () => undefined)
    const { ctx, home } = await mountGate(withPeerHost(closeLink))
    await storeTarget(home, PEER, await closedBetween(SELF, PEER, LINK, PEER))
    await closeLocalLinks(ctx, home, closure(closedLink(SELF, PEER)))
    expect(warningsOf(ctx)).toEqual([`network-gate: the initiating copy of peer link ${LINK} did not close (PEER_LINK_CLOSED)`])
  })

  it('reaches the local copies from the event the authority emits, without letting a failure escape to the emitter', async () => {
    const closeLink = vi.fn(async () => {
      throw new Error('EIO')
    })
    const { ctx, home } = await mountGate(withPeerHost(closeLink))
    await writeFile(join(home, 'peer-targets.json'), '{not json')
    expect(() => { ctx.emit('network/decision', closure(closedLink(PEER, SELF))) }).not.toThrow()
    await vi.waitFor(() => {
      expect(warningsOf(ctx)).toEqual([
        `network-gate: the accepting copy of peer link ${LINK} did not close (Error)`,
        `network-gate: the initiating copy of peer link ${LINK} did not close (CORRUPT_INSTANCE)`,
      ])
    })
  })
})
