import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { acceptPeerLink, peerLinkMessage } from '@deepseek-ai/dsh-peer-protocol'
import type { PeerLink, PeerLinkConsent, PeerRecord } from '@deepseek-ai/dsh-peer-protocol'
import { closeStoredPeerLink, parsePeerRecord, peerStorePath, readPeerStore, revokeStoredPeer, writePeerStore } from '../src/store.ts'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

async function home(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'peer-store-'))
  directories.push(path)
  return path
}

const record: PeerRecord = {
  instanceId: '3f2a8f9e-1111-4222-8333-444455556666',
  displayName: 'Laptop',
  platform: 'darwin',
  arch: 'arm64',
  version: '1.0.0-rc.3',
  surface: { delegate: true, message: true, list: true, artifacts: true },
  pairedVia: 'invitation',
  status: 'active',
  firstSeenAt: '2026-11-18T08:00:00.000Z',
  lastSeenAt: '2026-11-18T08:00:00.000Z',
}

/** The accepting endpoint of every link the store holds. */
const acceptor = '0f0e0d0c-0b0a-4908-8706-050403020100'

/** One moment the store closes links at. */
const CLOSED_AT = new Date('2026-12-18T10:00:00.000Z')

/** One throwaway P-256 signing identity with the asynchronous signer the link protocol expects. */
function linkKey(): { publicKey: string; sign(payload: string): Promise<string> } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: async payload => sign('sha256', Buffer.from(payload, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  }
}

/** One open link between the stored peer and the accepting home: each consent covers the link message they share. */
async function openLink(): Promise<PeerLink> {
  const proposer = linkKey()
  const holder = linkKey()
  const linkId = randomUUID()
  const expiresAt = Date.now() + 60_000
  const message = peerLinkMessage(linkId, record.instanceId, acceptor, expiresAt)
  const consent = async (instanceId: string, key: ReturnType<typeof linkKey>): Promise<PeerLinkConsent> =>
    ({ instanceId, publicKey: key.publicKey, expiresAt, signature: await key.sign(message) })
  return acceptPeerLink(
    linkId,
    { instanceId: record.instanceId, consent: await consent(record.instanceId, proposer) },
    { instanceId: acceptor, consent: await consent(acceptor, holder) },
    new Date(),
  )
}

it('treats an absent and a blank store file as empty', async () => {
  const root = await home()
  expect(await readPeerStore(root)).toEqual([])
  await writeFile(peerStorePath(root), '  ')
  expect(await readPeerStore(root)).toEqual([])
})

it('round-trips one record through the store file', async () => {
  const root = await home()
  await writePeerStore(root, [record])
  expect(await readPeerStore(root)).toEqual([record])
})

it('rejects malformed store documents with the closed corrupt reason', async () => {
  const root = await home()
  for (const body of ['not json', '[]', '{}', '{"version":2,"peers":[]}', '{"version":1,"peers":{}}']) {
    await writeFile(peerStorePath(root), body)
    await expect(readPeerStore(root)).rejects.toThrowError(/CORRUPT_INSTANCE/)
  }
})

it('validates every record field through the parser', () => {
  expect(() => parsePeerRecord('x')).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => parsePeerRecord([])).toThrowError(/CORRUPT_INSTANCE/)
  const bad = (patch: Record<string, unknown>): unknown =>
    parsePeerRecord({ ...record as unknown as Record<string, unknown>, ...patch })
  expect(() => bad({ instanceId: 'nope' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ displayName: '' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ displayName: 'x'.repeat(65) })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ platform: '' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ platform: 'x'.repeat(33) })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ arch: '' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ arch: 'x'.repeat(17) })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ version: '' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ version: 'x'.repeat(33) })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ surface: 'x' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ surface: [] })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ surface: { delegate: true } })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ surface: { delegate: true, message: true, list: 'yes' } })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ surface: { delegate: true, message: true, list: true, artifacts: 'yes' } })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ surface: { delegate: true, message: true, list: true, extra: true } })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ pairedVia: 'manual' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ status: 'other' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ firstSeenAt: 'nope' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ lastSeenAt: 'nope' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ extra: 1 })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ pendingSurface: 'x' })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ pendingSurface: [] })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ pendingSurface: { delegate: true } })).toThrowError(/CORRUPT_INSTANCE/)
  expect(() => bad({ pendingSurface: { delegate: true, message: true, list: 'yes' } })).toThrowError(/CORRUPT_INSTANCE/)
})

it('round-trips parked pending surfaces and keeps them optional', () => {
  expect(parsePeerRecord(record)).toEqual(record)
  const parked = parsePeerRecord({ ...record, pendingSurface: { delegate: true, message: false, list: true, artifacts: false } })
  expect(parked.pendingSurface).toEqual({ delegate: true, message: false, list: true, artifacts: false })
  expect('pendingSurface' in parked).toBe(true)
})

it('reads pre-artifact three-field surfaces back with artifacts defaulted off', () => {
  const legacy = { ...record as unknown as Record<string, unknown>, surface: { delegate: true, message: true, list: false } }
  const parsed = parsePeerRecord(legacy)
  expect(parsed.surface).toEqual({ delegate: true, message: true, list: false, artifacts: false })
})

it('maps store write failures onto the closed reason', async () => {
  const root = await home()
  const block = join(root, 'block')
  await writeFile(block, 'a plain file blocks recursive directory creation')
  await expect(writePeerStore(join(block, 'under'), [])).rejects.toThrowError(/STORE_FAILED/)
})

it('round-trips an optional link and refuses a malformed one with the closed corrupt reason', async () => {
  const link = await openLink()
  const stored = { ...record as unknown as Record<string, unknown>, link }
  expect(parsePeerRecord(stored)).toEqual({ ...record, link })
  for (const broken of [
    'link', null, {}, { ...link, linkId: 'not-a-link-id' }, { ...link, right: 'not-an-instance' }, { ...link, consents: [link.consents[0]] },
    { ...link, state: 'half' }, { ...link, openedAt: 'nope' }, { ...link, closedAt: '2026-12-18T10:00:00.000Z' }, { ...link, extra: true },
  ]) {
    expect(() => parsePeerRecord({ ...stored, link: broken })).toThrowError(/CORRUPT_INSTANCE/)
  }
})

it('closes a link from the store alone, as the accepting endpoint or as the observer of a root decision', async () => {
  const root = await home()
  const link = await openLink()
  await writePeerStore(root, [record])
  await expect(revokeStoredPeer(root, record.instanceId, CLOSED_AT)).rejects.toThrowError(/PEER_LINK_REQUIRED/)
  expect(await closeStoredPeerLink(root, link.linkId, CLOSED_AT)).toBeUndefined()
  await writePeerStore(root, [record, { ...record, instanceId: acceptor, displayName: 'Tower', link }])

  // Revoking from the accepting endpoint names it as the closer and keeps every other record as read.
  const revoked = await revokeStoredPeer(root, acceptor, CLOSED_AT)
  expect(revoked).toEqual({ ...record, instanceId: acceptor, displayName: 'Tower', status: 'revoked',
    link: { ...link, state: 'closed', closedAt: '2026-12-18T10:00:00.000Z', closedBy: acceptor } })
  expect(await readPeerStore(root)).toEqual([record, revoked])
  await expect(revokeStoredPeer(root, acceptor, CLOSED_AT)).rejects.toThrowError(/PEER_LINK_CLOSED/)

  // A root decision's closure names no closing endpoint and is answered again as stored.
  const other = await openLink()
  await writePeerStore(root, [record, { ...record, instanceId: acceptor, displayName: 'Tower', link: other }])
  const observed = await closeStoredPeerLink(root, other.linkId, CLOSED_AT)
  expect(observed).toEqual({ closed: true, record: { ...record, instanceId: acceptor, displayName: 'Tower', status: 'revoked',
    link: { ...other, state: 'closed', closedAt: '2026-12-18T10:00:00.000Z' } } })
  expect('closedBy' in observed!.record.link).toBe(false)
  expect(await closeStoredPeerLink(root, other.linkId, new Date('2026-12-19T10:00:00.000Z'))).toEqual({ closed: false, record: observed!.record })
})
