import { describe, expect, it } from 'vitest'
import { generateKeyPairSync, sign } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { consentToPeerLink, ensureInstanceIdentity, newPeerLinkId, peerHelloMessage, peerInstanceId, type PeerRecord } from '@deepseek-ai/dsh-peer-protocol'
import PeerHost from '../src/index.ts'
import * as PeerHostInvariant from '../src/invariant.ts'

const directories: string[] = []

describe('invariant companion', () => {
  it('registers under the package name and asserts the coherence of every emitted record', async () => {
    const home = await mkdtemp(join(tmpdir(), 'peer-invariant-'))
    directories.push(home)
    await ensureInstanceIdentity(home)
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry, { enabled: true })
    await ctx.plugin(PeerHost, { dshHome: home })
    await expect(ctx.plugin(PeerHostInvariant).await()).resolves.toBeDefined()
    const identity = {
      instanceId: peerInstanceId('3f2a8f9e-1111-4222-8333-444455556666'),
      displayName: 'Laptop', platform: 'darwin', arch: 'arm64', version: '1.0.0-rc.3',
    }
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const signWith = (payload: string): string =>
      sign('sha256', Buffer.from(payload, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')
    const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
    const challenge = (await ctx.peerHost.challenge()).challenge
    await ctx.peerHost.hello({
      challenge, identity, proof: { publicKey: spki, signature: signWith(peerHelloMessage(identity.instanceId, challenge)) },
    })
    await ctx.peerHost.removePeer(peerInstanceId('3f2a8f9e-1111-4222-8333-444455556666'))
    // A pairing that proposes a link and the owner's revocation of it satisfy the companion as emitted.
    const linkId = newPeerLinkId()
    const self = (await ensureInstanceIdentity(home)).instanceId
    const consent = await consentToPeerLink(
      { publicKey: spki, sign: async payload => signWith(payload) }, linkId, identity.instanceId, self, identity.instanceId, Date.now())
    const again = (await ctx.peerHost.challenge()).challenge
    await ctx.peerHost.hello({
      challenge: again, identity, proof: { publicKey: spki, signature: signWith(peerHelloMessage(identity.instanceId, again)) },
      link: { linkId, consent },
    })
    const closed = await ctx.peerHost.revokePeer(peerInstanceId('3f2a8f9e-1111-4222-8333-444455556666'))
    const closedLink = closed.link
    if (closedLink === undefined) throw new Error('the revoked peer kept no link')
    // A violation throws InvariantError out of emit; each fail path is covered by one emission.
    expect(() => { ctx.emit('peer/paired', { instanceId: 'nope', displayName: 'x', platform: 'linux', arch: 'x64', version: '1',
      surface: { delegate: true, message: true, list: true, artifacts: true }, pairedVia: 'invitation', status: 'active',
      firstSeenAt: '2026-11-18T08:00:00.000Z', lastSeenAt: '2026-11-18T08:00:00.000Z' }) }).toThrow(/incoherent/)
    expect(() => { ctx.emit('peer/paired', { instanceId: peerInstanceId('3f2a8f9e-1111-4222-8333-444455556666'), displayName: 'x', platform: 'linux', arch: 'x64', version: '1',
      surface: { delegate: true, message: true, list: true, artifacts: true }, pairedVia: 'invitation', status: 'active',
      firstSeenAt: '2026-11-18T08:00:00.000Z', lastSeenAt: '2026-11-18T08:00:01.000Z' }) }).toThrow(/incoherent/)
    expect(() => { ctx.emit('peer/removed', { instanceId: 'nope', displayName: 'x', platform: 'linux', arch: 'x64', version: '1',
      surface: { delegate: true, message: true, list: true, artifacts: true }, pairedVia: 'invitation', status: 'active',
      firstSeenAt: '2026-11-18T08:00:00.000Z', lastSeenAt: '2026-11-18T08:00:00.000Z' }) }).toThrow(/canonical identity/)
    type Patch = { readonly [K in keyof PeerRecord]?: PeerRecord[K] | undefined }
    const tombstone = (patch: Patch): PeerRecord => ({ ...closed, ...patch } as PeerRecord)
    expect(() => { ctx.emit('peer/revoked', tombstone({ instanceId: 'nope' })) }).toThrow(/revoked holder/)
    expect(() => { ctx.emit('peer/revoked', tombstone({ status: 'active' })) }).toThrow(/revoked holder/)
    expect(() => {
      ctx.emit('peer/revoked', tombstone({ link: { ...closedLink, state: 'open' } }))
    }).toThrow(/revoked holder/)
    expect(() => { ctx.emit('peer/revoked', tombstone({ link: undefined })) }).toThrow(/revoked holder/)
    await ctx.fiber.dispose()
    await rm(home, { recursive: true, force: true })
  })
})
