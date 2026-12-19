/** The peer call gate: a governed home's business peer calls need the root's token, and a new link is submitted to the root. */
import { resourceDigestOf, NetworkError, type NetworkPermit } from '@deepseek-ai/dsh-network-governance'
import { PeerError, type PeerLink, type PeerLinkConsent, type PeerUseResource } from '@deepseek-ai/dsh-peer-protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { HELD_LEASE, refused, SELF, ScriptedAuthority } from './support/authority.ts'
import { cleanup, gateFor, mountGate, targetOf } from './support/gate.ts'

afterEach(cleanup)

const PEER = '22222222-2222-4222-8222-222222222222'
const RESOURCE: PeerUseResource = { method: 'sessions' }

/** One endpoint's consent to a link, as the pairing exchange carries it. */
function consentOf(instanceId: string): PeerLinkConsent {
  return { instanceId, publicKey: `key-${instanceId}`, expiresAt: 10, signature: `signed-${instanceId}` }
}

/** The link this home proposed to the peer, both endpoints having consented. */
const LINK: PeerLink = {
  linkId: '33333333-3333-4333-8333-333333333333', left: SELF, right: PEER,
  consents: [consentOf(SELF), consentOf(PEER)], openedAt: '1970-01-01T00:00:00.000Z', state: 'open',
}

describe('the peer call gate', () => {
  it('lets a home bound to no network keep the legacy peer behaviour', async () => {
    const authority = new ScriptedAuthority()
    authority.governed = false
    authority.self = undefined
    const { home } = await mountGate({ authority })
    const gate = gateFor(home)
    expect(gate.linkRequired).toBe(false)
    await expect(gate.authorize({ target: targetOf(PEER), method: 'sessions', resource: RESOURCE })).resolves.toBeUndefined()
    await expect(gate.linkOpened?.(LINK, consentOf(PEER))).resolves.toBeUndefined()
    expect(authority.asked).toEqual([])
    expect(authority.commands).toEqual([])
  })

  it('reads whether the home is governed at every call', async () => {
    const authority = new ScriptedAuthority()
    authority.governed = false
    const { home } = await mountGate({ authority })
    expect(gateFor(home).linkRequired).toBe(false)
    authority.governed = true
    expect(gateFor(home).linkRequired).toBe(true)
  })

  it('asks the root for a permit for the use, then for a lease it may refuse, and answers the permit', async () => {
    const { home, authority } = await mountGate()
    const permit = { permitId: 'permit-1' } as unknown as NetworkPermit
    authority.authorization = { kind: 'permit', permit }
    const use = { target: targetOf(PEER), method: 'sessions' as const, resource: RESOURCE }
    await expect(gateFor(home).authorize(use)).resolves.toBe(permit)
    const input = { actorId: SELF, action: 'peer.use', targets: [{ kind: 'node', id: PEER }], resource: RESOURCE, approvals: [] }
    expect(authority.asked).toEqual([{ input, executorId: PEER }])
    expect(authority.leaseAsks).toEqual([{ input, executorId: PEER }])
    expect(authority.heldFor).toEqual([])
  })

  it('keeps the permit when the lease the root is asked for afterwards fails', async () => {
    const { home, authority } = await mountGate()
    const permit = { permitId: 'permit-2' } as unknown as NetworkPermit
    authority.authorization = { kind: 'permit', permit }
    authority.lease = async () => {
      throw new NetworkError('STATE_CORRUPT', 'the medium is damaged')
    }
    await expect(gateFor(home).authorize({ target: targetOf(PEER), method: 'sessions', resource: RESOURCE })).resolves.toBe(permit)
  })

  it('answers the lease this home still holds when the root cannot be reached', async () => {
    const { home, authority } = await mountGate()
    authority.authorization = { kind: 'rejected', rejection: refused('AUTHORITY_UNAVAILABLE', 'the root could not be reached') }
    authority.held = HELD_LEASE
    await expect(gateFor(home).authorize({ target: targetOf(PEER), method: 'sessions', resource: RESOURCE })).resolves.toBe(HELD_LEASE)
    expect(authority.heldFor).toEqual([{ executorId: PEER, actorId: SELF, action: 'peer.use', resourceDigest: resourceDigestOf(RESOURCE) }])
    expect(authority.leaseAsks).toEqual([])
  })

  it('refuses with AUTHORITY_UNAVAILABLE when the root cannot be reached and no lease is held', async () => {
    const { home, authority } = await mountGate()
    authority.authorization = { kind: 'rejected', rejection: refused('AUTHORITY_UNAVAILABLE', 'the root could not be reached') }
    const refusal = await gateFor(home).authorize({ target: targetOf(PEER), method: 'sessions', resource: RESOURCE }).catch((error: unknown) => error as PeerError)
    expect(refusal).toBeInstanceOf(PeerError)
    expect(refusal).toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', message: 'peer: AUTHORITY_UNAVAILABLE (the root could not be reached)' })
    expect(authority.heldFor).toHaveLength(1)
  })

  it('carries every other rejection of the root as GOVERNANCE_DENIED and asks for nothing else', async () => {
    const { home, authority } = await mountGate()
    authority.authorization = { kind: 'rejected', rejection: refused('DENIED', 'no open peer link binds the two endpoints') }
    await expect(gateFor(home).authorize({ target: targetOf(PEER), method: 'sessions', resource: RESOURCE }))
      .rejects.toMatchObject({ reason: 'GOVERNANCE_DENIED', message: 'peer: GOVERNANCE_DENIED (DENIED: no open peer link binds the two endpoints)' })
    expect(authority.leaseAsks).toEqual([])
    expect(authority.heldFor).toEqual([])
  })

  it('carries a refusal the authority raises as the same denial, and lets a defect through', async () => {
    const { home, authority } = await mountGate()
    authority.authorize = async () => {
      throw new NetworkError('STATE_CORRUPT', 'the medium is damaged')
    }
    await expect(gateFor(home).authorize({ target: targetOf(PEER), method: 'sessions', resource: RESOURCE }))
      .rejects.toMatchObject({ reason: 'GOVERNANCE_DENIED', message: 'peer: GOVERNANCE_DENIED (STATE_CORRUPT: the medium is damaged)' })
    authority.authorize = async () => {
      throw new Error('the ledger is unreadable')
    }
    await expect(gateFor(home).authorize({ target: targetOf(PEER), method: 'sessions', resource: RESOURCE })).rejects.toThrow('the ledger is unreadable')
  })

  it('submits a new link to the root on the accepting endpoint countersignature', async () => {
    const { home, authority } = await mountGate()
    await expect(gateFor(home).linkOpened?.(LINK, consentOf(PEER))).resolves.toBeUndefined()
    expect(authority.commands).toEqual([{
      type: 'peer.open', linkId: LINK.linkId, left: SELF, right: PEER, basis: 'root', approvals: [],
      consent: { endpointId: PEER, expiresAt: 10, signature: 'signed-22222222-2222-4222-8222-222222222222' },
    }])
  })

  it('ignores the root answer to the link submission, a refusal and a failure alike', async () => {
    const { home, authority } = await mountGate()
    authority.commandAnswer = { ok: false, rejection: refused('DENIED', 'only the root acts without a basis rule') }
    await expect(gateFor(home).linkOpened?.(LINK, consentOf(PEER))).resolves.toBeUndefined()
    authority.commandAnswer = new NetworkError('AUTHORITY_UNAVAILABLE', 'this node holds no control channel')
    await expect(gateFor(home).linkOpened?.(LINK, consentOf(PEER))).resolves.toBeUndefined()
    authority.commandAnswer = new Error('the control channel dropped')
    await expect(gateFor(home).linkOpened?.(LINK, consentOf(PEER))).resolves.toBeUndefined()
    expect(authority.commands).toHaveLength(3)
  })
})
