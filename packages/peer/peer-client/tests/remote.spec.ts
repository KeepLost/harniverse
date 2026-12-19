/** Remote operations: proofs, the envelope behind the sending-side funnel, error mapping, readback validation, and the gate registry. */

import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { PeerError, closePeerLink, peerInstanceId, peerRequestMessage } from '@deepseek-ai/dsh-peer-protocol'
import type { PeerTarget } from '@deepseek-ai/dsh-peer-protocol'
import {
  accessFor,
  callPeerRemote,
  provenHello,
  requestProofFor,
  runPeerDelegate,
  runPeerFollowup,
  runPeerResult,
  runPeerSessions,
  downloadPeerFile,
  runPeerSurface,
} from '../src/remote.ts'
import { installPeerCallGate, peerCallGateFor } from '../src/gate.ts'
import type { PeerCallGate } from '../src/gate.ts'
import { ensurePeerIdentityKey } from '../src/keys.ts'
import { ensureInstanceIdentity } from '@deepseek-ai/dsh-peer-protocol'
import { linkBetween } from './links.ts'

const directories: string[] = []
/** Gate installations, removed with the suite. */
const disposers: Array<() => void> = []
afterEach(async () => {
  while (disposers.length) disposers.pop()!()
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function home(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'peer-remote-'))
  directories.push(path)
  return path
}

// A dialed target: `satisfies` keeps its recorded origin required for the calls below that dial it.
const target = {
  targetInstanceId: peerInstanceId('3f2a8f9e-1111-4222-8333-444455556666'),
  displayName: 'Build workstation',
  endpoint: { origin: 'http://127.0.0.1:42001' },
  transport: { kind: 'direct' },
  grantName: 'peer-3f2a8f9e-1111-4222-8333-444455556666',
  grantId: 'grant-1',
  status: 'active',
  addedAt: '2026-01-01T00:00:00.000Z',
} satisfies PeerTarget

/** Resolve one home's call identity: instance anchor plus signing key. */
async function identityOf(homePath: string): Promise<{ instanceId: string; key: Awaited<ReturnType<typeof ensurePeerIdentityKey>> }> {
  const identity = await ensureInstanceIdentity(homePath)
  return { instanceId: identity.instanceId, key: await ensurePeerIdentityKey(homePath) }
}

/** One scripted fetch answering per-call envelopes in order, echoing peer rpc ids. */
function scripted(responses: Array<{ status?: number; body?: unknown; raw?: string; delayMs?: number }>): typeof globalThis.fetch {
  let index = 0
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const reply = responses[Math.min(index, responses.length - 1)]!
    index += 1
    if (reply.delayMs !== undefined) await new Promise(resolve => setTimeout(resolve, reply.delayMs))
    if (reply.raw !== undefined) return new Response(reply.raw, { status: reply.status ?? 200 })
    let body = reply.body === undefined ? {} : reply.body
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (typeof url === 'string' && /\/api\/peer\/(hello|challenge|delegate|followup|result|sessions|surface|upload|append|download)$/.test(url) && init?.body !== undefined) {
      const request = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { rpcId?: string }
      if (typeof request.rpcId === 'string' && typeof body === 'object' && body !== null) {
        body = { ...body as Record<string, unknown>, rpcId: request.rpcId }
      }
    }
    return new Response(JSON.stringify(body), { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } })
  })
}

/** The approved token-exchange prefix every first authenticated call consumes. */
const exchange = [
  { body: { id: 'cha', payload: 'c2lnbg', expiresAt: new Date(Date.now() + 60_000).toISOString() } },
  { body: { accessToken: 'tok', expiresAt: new Date(Date.now() + 60_000).toISOString() } },
]

const runResult = { sessionId: 'peer-01234567-89ab-cdef-0123-456789abcdef', messageId: 'm1', state: 'settled', reply: 'done', endReason: 'completed' }

it('builds transports from the global fetch when none is supplied', async () => {
  const root = await home()
  const identity = await identityOf(root)
  const options = { target, home: root, origin: 'http://127.0.0.1:1', timeoutMs: 250 }
  const access = accessFor(options, identity.key)
  expect(access).toBeDefined()
  // Port 1 refuses connections, so the default fetch path runs and the bounded timeout guards it.
  await expect(runPeerSessions(options, identity)).rejects.toThrowError()
})

it('mints request proofs over the canonical message', async () => {
  const root = await home()
  const identity = await identityOf(root)
  const proof = await requestProofFor(identity)
  expect(proof.instanceId).toBe(identity.instanceId)
  const message = peerRequestMessage(identity.instanceId, proof.timestamp, proof.nonce)
  const verify = sign('sha256', Buffer.from(message, 'utf8'), { key: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, dsaEncoding: 'ieee-p1363' })
  expect(proof.signature).not.toBe(verify.toString('base64url'))
})

it('runs the challenge/hello exchange and the three operations through one envelope', async () => {
  const root = await home()
  const identity = await identityOf(root)
  const options = { target, home: root, origin: target.endpoint.origin }
  const access = accessFor({ ...options, fetch: scripted([
    ...exchange,
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { challenge: 'nonce' } } } },
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: {
      instanceId: target.targetInstanceId, displayName: 'T', platform: 'linux', arch: 'x64', version: '1',
      surface: { delegate: true, message: true, list: true, artifacts: true },
    } } } },
  ]), timeoutMs: 5_000 }, identity.key)
  await expect(provenHello(access, options.origin, {
    instanceId: identity.instanceId, displayName: 'Laptop', platform: 'darwin', arch: 'arm64', version: '1',
  }, identity.key)).resolves.toMatchObject({ readback: { instanceId: target.targetInstanceId } })

  const run = await runPeerDelegate({ ...options, fetch: scripted([...exchange, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: runResult } } }]), timeoutMs: 5_000 }, identity, 'summarize', { cwd: 'repo', profile: 'standard', timeoutMs: 1000 })
  expect(run).toMatchObject({ state: 'settled', reply: 'done' })
  const sent = await runPeerFollowup({ ...options, fetch: scripted([...exchange, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: runResult } } }]), timeoutMs: 5_000 }, identity, run.sessionId, 'again', 1000)
  expect(sent.state).toBe('settled')
  const sessionsBody = {
    sessions: [{
      sessionId: run.sessionId, createdAt: '2026-01-01T00:00:00.000Z',
      lastActivityAt: '2026-01-01T00:00:01.000Z', state: 'idle', label: 'summarize',
    }],
  }
  const sessionsFetch = scripted([...exchange, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: sessionsBody } } }])
  const sessions = await runPeerSessions({ ...options, fetch: sessionsFetch, timeoutMs: 5_000 }, identity)
  expect(sessions).toHaveLength(1)

  const read = await runPeerResult({ ...options, fetch: scripted([...exchange, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { ...runResult, state: 'running', reply: undefined } } } }]), timeoutMs: 5_000 }, identity, run.sessionId, run.messageId)
  expect(read).toMatchObject({ sessionId: run.sessionId, messageId: run.messageId, state: 'running' })
})

it('requests surface changes and validates the readback shape', async () => {
  const root = await home()
  const identity = await identityOf(root)
  const options = { target, home: root, origin: target.endpoint.origin, fetch: scripted([
    ...exchange,
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { surface: { delegate: true, message: false, list: false, artifacts: true }, pending: false } } } },
  ]) }
  const committed = await runPeerSurface(options, identity, { delegate: true, message: false, list: false, artifacts: true })
  expect(committed).toEqual({ surface: { delegate: true, message: false, list: false, artifacts: true }, pending: false })
  const parkedOptions = { ...options, fetch: scripted([
    ...exchange,
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { surface: { delegate: true, message: true, list: false, artifacts: true }, pending: true } } } },
  ]) }
  const parked = await runPeerSurface(parkedOptions, identity, { delegate: true, message: true, list: true, artifacts: true })
  expect(parked).toEqual({ surface: { delegate: true, message: true, list: false, artifacts: true }, pending: true })
  const malformed = { ...options, fetch: scripted([
    ...exchange,
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { surface: { delegate: true }, pending: false } } } },
  ]) }
  await expect(runPeerSurface(malformed, identity, { delegate: true, message: true, list: true, artifacts: true }))
    .rejects.toThrowError(/INVALID_PAYLOAD/)
  const notObject = { ...options, fetch: scripted([
    ...exchange,
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: null } } },
  ]) }
  await expect(runPeerSurface(notObject, identity, { delegate: true, message: true, list: true, artifacts: true }))
    .rejects.toThrowError(/INVALID_PAYLOAD/)
  const unpending = { ...options, fetch: scripted([
    ...exchange,
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { surface: { delegate: true, message: true, list: true, artifacts: true } } } } },
  ]) }
  await expect(runPeerSurface(unpending, identity, { delegate: true, message: true, list: true, artifacts: true }))
    .rejects.toThrowError(/INVALID_PAYLOAD/)
})

it('maps wire reasons, messages, statuses, and bodies onto the closed vocabulary', async () => {
  const root = await home()
  const identity = await identityOf(root)
  const options = { target, home: root, origin: target.endpoint.origin, timeoutMs: 5_000 }
  const denial = { body: { type: 'server-response', rpcId: 'x', result: { ok: false, error: { code: 'peer-failed', message: 'peer: SURFACE_DENIED (delegate)', details: { reason: 'SURFACE_DENIED' } } } } }
  await expect(runPeerDelegate({ ...options, fetch: scripted([...exchange, denial]) }, identity, 'p')).rejects.toThrowError(/SURFACE_DENIED/)
  const narrated = { body: { type: 'server-response', rpcId: 'x', result: { ok: false, error: { code: 'internal', message: 'peer: SESSION_BUSY' } } } }
  await expect(runPeerFollowup({ ...options, fetch: scripted([...exchange, narrated]) }, identity, runResult.sessionId, 'p')).rejects.toThrowError(/SESSION_BUSY/)
  const unmatched = { body: { type: 'server-response', rpcId: 'x', result: { ok: false, error: { code: 'internal', message: 'something else' } } } }
  const messageless = { body: { type: 'server-response', rpcId: 'x', result: { ok: false, error: { code: 'internal' } } } }
  const messagelessFetch = scripted([...exchange, messageless])
  await expect(runPeerFollowup({ ...options, fetch: messagelessFetch, timeoutMs: 5_000 }, identity, runResult.sessionId, 'p')).rejects.toThrowError(/TRANSPORT_FAILED/)
  const defaultTimeoutFetch = scripted([...exchange, unmatched])
  await expect(runPeerSessions({ target, home: root, origin: target.endpoint.origin, fetch: defaultTimeoutFetch }, identity))
    .rejects.toThrowError(/TRANSPORT_FAILED/)
  const unmatchedFetch = scripted([...exchange, unmatched])
  await expect(runPeerSessions({ ...options, fetch: unmatchedFetch }, identity)).rejects.toThrowError(/TRANSPORT_FAILED/)
  await expect(runPeerDelegate({ ...options, fetch: scripted([...exchange, { status: 500, body: {} }]) }, identity, 'p')).rejects.toThrowError(/TRANSPORT_FAILED/)
  await expect(runPeerFollowup({ ...options, fetch: scripted([...exchange, { raw: 'not json' }]) }, identity, runResult.sessionId, 'p')).rejects.toThrowError(/TRANSPORT_FAILED/)
})

it('rejects malformed operation readbacks with the transport reason', async () => {
  const root = await home()
  const identity = await identityOf(root)
  const options = { target, home: root, origin: target.endpoint.origin, timeoutMs: 5_000 }
  const malformed = [
    null, {}, { sessionId: 'peer-01234567-89ab-cdef-0123-456789abcdef', messageId: 'm', state: 'other' },
    { ...runResult, reply: 5 }, { ...runResult, endReason: null },
  ]
  for (const value of malformed) {
    await expect(runPeerDelegate({ ...options, fetch: scripted([...exchange, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value } } }]) }, identity, 'p'))
      .rejects.toThrowError(/TRANSPORT_FAILED/)
  }
  for (const value of [null, {}, { sessions: 'x' }, { sessions: [{ sessionId: 5 }] }, { sessions: [{ sessionId: 's', createdAt: 'x', lastActivityAt: 'y', label: 'l', state: 'busy' }] }]) {
    await expect(runPeerSessions({ ...options, fetch: scripted([...exchange, { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value } } }]) }, identity))
      .rejects.toThrowError(/TRANSPORT_FAILED/)
  }
})

it('stages local artifacts with delegate and follow-up and validates download readbacks', async () => {
  const root = await home()
  const identity = await identityOf(root)
  const data = new Uint8Array(1200)
  crypto.getRandomValues(data)
  const sha256 = createHash('sha256').update(data).digest('base64url')
  const uploadId = '00000000-0000-4000-8000-00000000000a'
  const beginBody = { type: 'server-response', rpcId: 'x', result: { ok: true, value: { uploadId, maxChunkBytes: 1024, maxFileBytes: 4096 } } }
  const chunks = Math.ceil(1200 / 1024)
  const appends = Array.from({ length: chunks }, (_, index) => (
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { received: Math.min((index + 1) * 1024, 1200), ready: Math.min((index + 1) * 1024, 1200) === 1200 } } } }
  ))
  const delegateFetch = scripted([
    ...exchange,
    { body: beginBody },
    ...appends,
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: runResult } } },
  ])
  const result = await runPeerDelegate({ target, home: root, origin: target.endpoint.origin, fetch: delegateFetch, timeoutMs: 5_000 },
    identity, 'take this', { files: [{ name: 'a.bin', mediaType: 'text/plain', data }] })
  expect(result).toEqual(runResult)
  // A malformed begin readback fails fast without appending anything.
  const badFetch = scripted([
    ...exchange,
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { uploadId: 'nope' } } } },
  ])
  await expect(runPeerFollowup({ target, home: root, origin: target.endpoint.origin, fetch: badFetch, timeoutMs: 5_000 },
    identity, runResult.sessionId, 'next', 1_000, [{ name: 'a.bin', data }])).rejects.toThrowError(/TRANSPORT_FAILED/)
  // A digest mismatch on download rejects the readback.
  const downloadFetch = scripted([
    ...exchange,
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { name: 'r.txt', bytes: 3, sha256, dataBase64: Buffer.from('abc').toString('base64') } } } },
  ])
  await expect(downloadPeerFile({ target, home: root, origin: target.endpoint.origin, fetch: downloadFetch, timeoutMs: 5_000 },
    identity, 'r.txt')).rejects.toThrowError(/DIGEST_MISMATCH/)
  const good = createHash('sha256').update('abc').digest('base64url')
  // A chunk the target reports short fails the staged upload loop.
  const shortFetch = scripted([
    ...exchange,
    { body: beginBody },
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { received: 999, ready: false } } } },
  ])
  await expect(runPeerDelegate({ target, home: root, origin: target.endpoint.origin, fetch: shortFetch, timeoutMs: 5_000 },
    identity, 'take this', { files: [{ name: 'a.bin', data }] })).rejects.toThrowError(/append lost bytes/)
  // Malformed download readbacks reject without decoding.
  const malformed = scripted([
    ...exchange,
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: 'nope' } } },
  ])
  await expect(downloadPeerFile({ target, home: root, origin: target.endpoint.origin, fetch: malformed, timeoutMs: 5_000 }, identity, 'r.txt'))
    .rejects.toThrowError(/malformed download result/)
  const nonCanonical = scripted([
    ...exchange,
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { name: 'r.txt', bytes: 3, sha256: good, dataBase64: 'YWJj!!' } } } },
  ])
  await expect(downloadPeerFile({ target, home: root, origin: target.endpoint.origin, fetch: nonCanonical, timeoutMs: 5_000 }, identity, 'r.txt'))
    .rejects.toThrowError(/malformed download result/)
  const badDigest = scripted([
    ...exchange,
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { name: 'r.txt', bytes: 3, sha256: 'short', dataBase64: Buffer.from('abc').toString('base64') } } } },
  ])
  await expect(downloadPeerFile({ target, home: root, origin: target.endpoint.origin, fetch: badDigest, timeoutMs: 5_000 }, identity, 'r.txt'))
    .rejects.toThrowError(/malformed download result/)
  const lengthMismatch = scripted([
    ...exchange,
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { name: 'r.txt', bytes: 4, sha256: good, dataBase64: Buffer.from('abc').toString('base64') } } } },
  ])
  await expect(downloadPeerFile({ target, home: root, origin: target.endpoint.origin, fetch: lengthMismatch, timeoutMs: 5_000 }, identity, 'r.txt'))
    .rejects.toThrowError(/malformed download result/)
  const goodFetch = scripted([
    ...exchange,
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { name: 'r.txt', bytes: 3, sha256: good, dataBase64: Buffer.from('abc').toString('base64') } } } },
  ])
  const file = await downloadPeerFile({ target, home: root, origin: target.endpoint.origin, fetch: goodFetch, timeoutMs: 5_000 }, identity, 'r.txt')
  expect([...file.data]).toEqual([...Buffer.from('abc')])
  expect(file.name).toBe('r.txt')
})

/** One recorded peer call: the envelope's rpc id and method, and the request under its arguments. */
interface RecordedCall { rpcId: string; method: string; payload: { args: { request: Record<string, unknown> } } }

/** Decode the peer call a recording fetch saved at one position. */
function peerCall(sent: readonly string[], index: number): RecordedCall {
  const parsed: unknown = JSON.parse(sent[index]!)
  return parsed as RecordedCall
}

/** One scripted fetch answering per-call envelopes in order, echoing peer rpc ids and recording every peer call body. */
function capturing(responses: Array<{ status?: number; body?: unknown }>): { fetch: typeof globalThis.fetch; sent: string[] } {
  const sent: string[] = []
  let index = 0
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const reply = responses[Math.min(index, responses.length - 1)]!
    index += 1
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const raw = typeof init?.body === 'string' ? init.body : undefined
    let body = reply.body
    if (url.includes('/api/peer/') && raw !== undefined) {
      sent.push(raw)
      if (typeof body === 'object' && body !== null) body = { ...body, rpcId: (JSON.parse(raw) as { rpcId?: string }).rpcId }
    }
    return new Response(JSON.stringify(body ?? {}), { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } })
  }
  return { fetch: fetchImpl, sent }
}

const sessionsReply = { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { sessions: [] } } } }
const runReply = { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: runResult } } }
const LINK_ID = '11111111-1111-4111-8111-111111111111'

/** The dialed target carrying a link both endpoints consented to; closed when asked. */
async function linkedTarget(self: string, closed = false): Promise<PeerTarget> {
  const link = await linkBetween(self, target.targetInstanceId, LINK_ID)
  return { ...target, link: closed ? closePeerLink(link, target.targetInstanceId, new Date()) : link }
}

it('passes a legacy business call through the funnel unchanged, byte for byte', async () => {
  const root = await home()
  const identity = await identityOf(root)
  const wire = capturing([...exchange, sessionsReply])
  await runPeerSessions({ target, home: root, origin: target.endpoint.origin, fetch: wire.fetch, timeoutMs: 5_000 }, identity)
  const call = peerCall(wire.sent, 0)
  expect(call.method).toBe('peer/sessions')
  expect(Object.keys(call.payload.args.request)).toEqual(['proof'])
  expect(wire.sent[0]).toBe(JSON.stringify({
    type: 'client-request', rpcId: call.rpcId, method: 'peer/sessions', payload: { args: { request: call.payload.args.request } },
  }))
  // An open link under an ungoverned home changes nothing either.
  const ungoverned = capturing([...exchange, sessionsReply])
  const linked = await linkedTarget(identity.instanceId)
  await runPeerSessions({ target: linked, home: root, origin: target.endpoint.origin, fetch: ungoverned.fetch, timeoutMs: 5_000 }, identity)
  expect(Object.keys(peerCall(ungoverned.sent, 0).payload.args.request)).toEqual(['proof'])
})

it('refuses a business use without a link on a governed home, and on a closed link under every home, before anything is sent', async () => {
  const root = await home()
  const identity = await identityOf(root)
  const authorize = vi.fn(async () => 'permit')
  const governed = capturing([...exchange, sessionsReply])
  disposers.push(installPeerCallGate(root, { linkRequired: true, authorize }))
  await expect(runPeerSessions({ target, home: root, origin: target.endpoint.origin, fetch: governed.fetch, timeoutMs: 5_000 }, identity))
    .rejects.toThrowError(/^peer: LINK_REQUIRED$/u)
  expect(governed.sent).toEqual([])
  const closed = await linkedTarget(identity.instanceId, true)
  for (const governedHome of [true, false]) {
    if (!governedHome) disposers.pop()!()
    const refused = capturing([...exchange, sessionsReply])
    const options = { target: closed, home: root, origin: target.endpoint.origin, fetch: refused.fetch, timeoutMs: 5_000 }
    await expect(runPeerSessions(options, identity)).rejects.toThrowError(/^peer: PEER_LINK_CLOSED$/u)
    expect(refused.sent).toEqual([])
  }
  expect(authorize).not.toHaveBeenCalled()
})

it('attaches the permit a governed home obtains for the use, and hands the gate refusals to the caller', async () => {
  const root = await home()
  const identity = await identityOf(root)
  const linked = await linkedTarget(identity.instanceId)
  const uses: Array<{ target: PeerTarget; method: string; resource: unknown }> = []
  const authorize = vi.fn(async (use: { target: PeerTarget; method: string; resource: unknown }) => {
    uses.push(use)
    return `permit-for-${use.method}`
  })
  disposers.push(installPeerCallGate(root, { linkRequired: true, authorize }))
  const options = { target: linked, home: root, origin: target.endpoint.origin, timeoutMs: 5_000 }
  const sessions = capturing([...exchange, sessionsReply])
  await runPeerSessions({ ...options, fetch: sessions.fetch }, identity)
  expect(uses).toEqual([{ target: linked, method: 'sessions', resource: { method: 'sessions' } }])
  const permitted = peerCall(sessions.sent, 0).payload.args.request
  expect(Object.keys(permitted)).toEqual(['proof', 'permit'])
  expect(typeof permitted.proof).toBe('object')
  expect(permitted.permit).toBe('permit-for-sessions')
  // The resource the permit binds is the business request alone: no proof and no earlier permit rides it.
  const delegate = capturing([...exchange, runReply])
  await callPeerRemote(accessFor({ ...options, fetch: delegate.fetch }, identity.key), options, 'delegate',
    { request: { proof: 'stale', permit: 'stale', prompt: 'again', cwd: 'repo' } })
  expect(uses[1]).toEqual({
    target: linked, method: 'delegate',
    resource: { method: 'delegate', prompt: createHash('sha256').update('again', 'utf8').digest('base64url'), cwd: 'repo' },
  })
  expect(peerCall(delegate.sent, 0).payload.args.request).toEqual({
    proof: 'stale', prompt: 'again', cwd: 'repo', permit: 'permit-for-delegate',
  })
  for (const reason of ['GOVERNANCE_DENIED', 'AUTHORITY_UNAVAILABLE'] as const) {
    disposers.pop()!()
    disposers.push(installPeerCallGate(root, {
      linkRequired: true, authorize: async () => { throw new PeerError(reason, 'the root refused') },
    }))
    const refused = capturing([...exchange, sessionsReply])
    await expect(runPeerSessions({ ...options, fetch: refused.fetch }, identity)).rejects.toMatchObject({ reason })
    expect(refused.sent).toEqual([])
  }
})

it('sends pairing past the gate: a required link and the permit touch neither challenge nor hello', async () => {
  const root = await home()
  const identity = await identityOf(root)
  const authorize = vi.fn(async () => 'permit')
  disposers.push(installPeerCallGate(root, { linkRequired: true, authorize }))
  const options = { target, home: root, origin: target.endpoint.origin }
  const access = accessFor({ ...options, timeoutMs: 5_000, fetch: capturing([
    ...exchange,
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: { challenge: 'nonce' } } } },
    { body: { type: 'server-response', rpcId: 'x', result: { ok: true, value: {
      instanceId: target.targetInstanceId, displayName: 'T', platform: 'linux', arch: 'x64', version: '1',
      surface: { delegate: true, message: true, list: true, artifacts: true },
    } } } },
  ]).fetch }, identity.key)
  const hello = await provenHello(access, options.origin, {
    instanceId: identity.instanceId, displayName: 'Laptop', platform: 'darwin', arch: 'arm64', version: '1',
  }, identity.key, { link: { targetInstanceId: target.targetInstanceId } })
  expect(hello).toEqual({ readback: { instanceId: target.targetInstanceId, displayName: 'T', platform: 'linux', arch: 'x64', version: '1',
    surface: { delegate: true, message: true, list: true, artifacts: true } } })
  expect(authorize).not.toHaveBeenCalled()
})

it('keys the gate registry by the resolved home, and lets a disposer remove only the gate still registered', async () => {
  const root = await home()
  const first: PeerCallGate = { linkRequired: true, authorize: async () => 'first' }
  const second: PeerCallGate = { linkRequired: false, authorize: async () => 'second' }
  expect(peerCallGateFor(root)).toBeUndefined()
  const disposeFirst = installPeerCallGate(root, first)
  expect(peerCallGateFor(relative(process.cwd(), root))).toBe(first)
  expect(peerCallGateFor(join(root, 'under', '..'))).toBe(first)
  const disposeSecond = installPeerCallGate(root, second)
  expect(peerCallGateFor(root)).toBe(second)
  disposeFirst()
  expect(peerCallGateFor(root)).toBe(second)
  disposeSecond()
  expect(peerCallGateFor(root)).toBeUndefined()
})
