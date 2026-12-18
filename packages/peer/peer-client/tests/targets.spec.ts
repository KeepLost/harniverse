import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { PeerError, closePeerLink } from '@deepseek-ai/dsh-peer-protocol'
import type { PeerTarget } from '@deepseek-ai/dsh-peer-protocol'
import { closePeerTargetLink, findPeerTarget, findPeerTargetBySelector, parsePeerTarget, peerTargetsPath, readPeerTargets, writePeerTargets } from '../src/index.ts'
import { linkBetween } from './links.ts'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

async function home(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'peer-targets-'))
  directories.push(path)
  return path
}

const target: PeerTarget = {
  targetInstanceId: '3f2a8f9e-1111-4222-8333-444455556666',
  displayName: 'Build workstation',
  endpoint: { origin: 'https://build.example.org:8443' },
  transport: { kind: 'direct' },
  grantName: 'peer-3f2a8f9e-1111-4222-8333-444455556666',
  grantId: 'ZAmaIsTHXZPHHDnV',
  status: 'active',
  addedAt: '2026-11-18T08:00:00.000Z',
}

it('round-trips the target store through an empty-file and fresh-home read', async () => {
  const root = await home()
  expect(await readPeerTargets(root)).toEqual([])
  await writeFile(peerTargetsPath(root), '   ')
  expect(await readPeerTargets(root)).toEqual([])
  await writePeerTargets(root, [target])
  expect(await readPeerTargets(root)).toEqual([target])
  expect(findPeerTarget(await readPeerTargets(root), target.targetInstanceId)).toEqual(target)
  expect(findPeerTarget(await readPeerTargets(root), '99999999-1111-4222-8333-444455556666')).toBeUndefined()
})

it('rejects malformed store documents with the closed corrupt reason', async () => {
  const root = await home()
  for (const body of ['not json', '[]', '{}', '{"version":2,"targets":[]}', '{"version":1,"targets":{}}']) {
    await writeFile(peerTargetsPath(root), body)
    await expect(readPeerTargets(root)).rejects.toThrowError(/CORRUPT_INSTANCE/)
  }
})

it('validates every target field through the parser', () => {
  expect(() => parsePeerTarget('x')).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => parsePeerTarget([])).toThrowError(/CORRUPT_INSTANCE/)
  const bad = (patch: Record<string, unknown>): unknown => parsePeerTarget({ ...target as unknown as Record<string, unknown>, ...patch })
  expect(() => bad({ targetInstanceId: 'nope' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ displayName: '' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ displayName: 'x'.repeat(65) })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ grantName: '' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ grantName: 'x'.repeat(65) })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ grantId: '' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ grantId: 'x'.repeat(65) })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ status: 'other' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ addedAt: 'nope' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ endpoint: 'x' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ endpoint: { host: 'x' } })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ endpoint: { origin: '' } })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ transport: 'x' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ transport: { kind: 'vpn' } })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ transport: { kind: 'ssh' } })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ transport: { kind: 'ssh', host: '' } })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ transport: { kind: 'ssh', host: 'box', extra: 1 } })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ tlsFingerprint: 'short' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ missing: true })).toThrowError(/CORRUPT_INSTANCE/)
})

it('accepts an ssh transport and an optional TLS fingerprint with exact fields', () => {
  const ssh: PeerTarget = { ...target, transport: { kind: 'ssh', host: 'box' } }
  expect(parsePeerTarget({ ...ssh as unknown as Record<string, unknown> })).toEqual(ssh)
  const pinned: PeerTarget = { ...target, tlsFingerprint: 'A'.repeat(43) }
  expect(parsePeerTarget({ ...pinned as unknown as Record<string, unknown> })).toEqual(pinned)
})

/** One remote-hosts record identity, as the coordinator registry brands it. */
const REMOTE_HOST = '84fbdabb-7814-4d13-a19a-5afeb7b1eb50'

const coordinatorTarget: PeerTarget = {
  targetInstanceId: target.targetInstanceId, displayName: 'Build workstation',
  transport: { kind: 'remote-host', host: REMOTE_HOST },
  grantName: target.grantName, grantId: target.grantId, status: 'active', addedAt: target.addedAt,
}

it('round-trips a remote-host target that records no origin', async () => {
  const root = await home()
  await writePeerTargets(root, [coordinatorTarget])
  expect(await readPeerTargets(root)).toEqual([coordinatorTarget])
})

it('rejects a remote-host transport that pins an origin, a certificate, or a non-identity host', () => {
  const remote = coordinatorTarget as unknown as Record<string, unknown>
  expect(() => parsePeerTarget({ ...remote, endpoint: { origin: 'http://127.0.0.1:1' } })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => parsePeerTarget({ ...remote, tlsFingerprint: 'A'.repeat(43) })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => parsePeerTarget({ ...remote, transport: { kind: 'remote-host', host: 'box' } })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => parsePeerTarget({ ...remote, transport: { kind: 'remote-host' } })).toThrowError(/CORRUPT_INSTANCE/)
  const originless = { ...target } as Record<string, unknown>
  delete originless.endpoint
  expect(() => parsePeerTarget(originless)).toThrowError(/CORRUPT_INSTANCE/)
  const forwarded = { ...originless, transport: { kind: 'ssh', host: 'box' } }
  expect(() => parsePeerTarget(forwarded)).toThrowError(/CORRUPT_INSTANCE/)
})

it('looks a target up by exact id first, then by a unique exact name, and reports every other case as a miss', () => {
  const other: PeerTarget = { ...target, targetInstanceId: '7c1d2e3f-4444-5555-8666-777788889999', displayName: 'Named alike' }
  const alike: PeerTarget = { ...other, targetInstanceId: '99999999-1111-4222-8333-444455556666' }
  const revoked: PeerTarget = { ...target, status: 'revoked' }
  const stored = [target, other, alike, revoked]
  expect(findPeerTargetBySelector(stored, target.targetInstanceId)).toBe(target)
  expect(findPeerTargetBySelector(stored, 'Build workstation')).toBe(target)
  // An ambiguous name and an unknown selector are misses, and so is a name only a revoked record carries.
  expect(findPeerTargetBySelector(stored, 'Named alike')).toBeUndefined()
  expect(findPeerTargetBySelector(stored, 'nobody')).toBeUndefined()
  expect(findPeerTargetBySelector([revoked], 'Build workstation')).toBeUndefined()
})

it('maps store write failures onto the closed reason', async () => {
  const root = await home()
  const block = join(root, 'block')
  await writeFile(block, 'a plain file blocks recursive directory creation')
  await expect(writePeerTargets(join(block, 'under'), [])).rejects.toThrowError(PeerError)
})

/** The initiating endpoint of the links the target records below carry. */
const INITIATOR = '7c1d2e3f-4444-5555-8666-777788889999'

it('round-trips a target with its open or closed link and refuses a malformed one', async () => {
  const link = await linkBetween(INITIATOR, target.targetInstanceId, '11111111-1111-4111-8111-111111111111')
  const linked: PeerTarget = { ...target, link }
  expect(parsePeerTarget({ ...linked as unknown as Record<string, unknown> })).toEqual(linked)
  const closed: PeerTarget = { ...linked, link: closePeerLink(link, INITIATOR, new Date('2026-12-02T00:00:00.000Z')) }
  const root = await home()
  await writePeerTargets(root, [linked])
  expect(await readPeerTargets(root)).toEqual([linked])
  await writePeerTargets(root, [closed])
  expect(await readPeerTargets(root)).toEqual([closed])
  const record = { ...linked as unknown as Record<string, unknown> }
  for (const bad of ['not a link', { ...link, extra: 1 }, { ...link, consents: [link.consents[0]] }, { ...link, state: 'half' }]) {
    expect(() => parsePeerTarget({ ...record, link: bad })).toThrowError(/CORRUPT_INSTANCE/)
  }
})

it('closes the stored target link from the initiating side once, and names an unknown target and a closed link', async () => {
  const root = await home()
  await expect(closePeerTargetLink(root, target.targetInstanceId, INITIATOR, new Date())).rejects.toThrowError(/RECORD_NOT_FOUND/)
  // A record that holds no link has nothing to close and stays as stored.
  await writePeerTargets(root, [target])
  expect(await closePeerTargetLink(root, target.targetInstanceId, INITIATOR, new Date())).toEqual(target)
  expect(await readPeerTargets(root)).toEqual([target])
  const link = await linkBetween(INITIATOR, target.targetInstanceId, '22222222-2222-4222-8222-222222222222')
  const other: PeerTarget = { ...target, targetInstanceId: '99999999-1111-4222-8333-444455556666', displayName: 'Another endpoint' }
  await writePeerTargets(root, [other, { ...target, link }])
  const closed = await closePeerTargetLink(root, target.targetInstanceId, INITIATOR, new Date('2026-12-02T00:00:00.000Z'))
  expect(closed.link).toEqual({ ...link, state: 'closed', closedAt: '2026-12-02T00:00:00.000Z', closedBy: INITIATOR })
  expect(await readPeerTargets(root)).toEqual([other, closed])
  await expect(closePeerTargetLink(root, target.targetInstanceId, INITIATOR, new Date())).rejects.toThrowError(/PEER_LINK_CLOSED/)
  expect(await readPeerTargets(root)).toEqual([other, closed])
})
