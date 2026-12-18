/**
 * The control channel against a root that answers off its contract: every malformed answer is an unavailable authority,
 * and a typed refusal keeps its reason.
 */
import { brandString } from '@deepseek-ai/dsh-brand'
import { readRequestMessage, type NetworkId, type NetworkNodeId, type NetworkOpId } from '@deepseek-ai/dsh-network-governance'
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { fullTree } from '../../network-governance/tests/harness.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { ensureIdentityKey } from '../src/keys.ts'
import { ControlLink, enrollControl, type ControlLinkOptions } from '../src/link.ts'
import { cleanup, temporary } from './harness.ts'

afterEach(cleanup)

const NOW = 1_800_000_000_000
const ID = '11111111-2222-4333-8444-555555555555'
const OTHER = '99999999-8888-4777-8666-555544443333'
const ORIGIN = 'https://root.example'
/** One committed tree of the governance fixtures: its network and its first record. */
const TREE = fullTree()
/** The network the records belong to: a page of another network is not the root's. */
const NETWORK = TREE.network.networkId
const UNAVAILABLE = { reason: 'AUTHORITY_UNAVAILABLE' }

const permit = { permitId: ID, actorId: ID, audience: ID, executorId: OTHER, action: 'rest.call', resourceDigest: 'AAAA', pathAdmissionIds: [], revision: 1, expiresAt: 2, signature: 'AAAA' }
const lease = { leaseId: ID, holder: ID, audience: ID, executorId: OTHER, action: 'rest.call', resourceDigest: 'AAAA', pathAdmissionIds: [], revision: 1, issuedAt: 1, expiresAt: 2, signature: 'AAAA' }
const opId = brandString<NetworkOpId>(ID)
const executor = brandString<NetworkNodeId>(OTHER)
const receipt = { opId, revision: 1, affectedIds: [ID] }
const decision = TREE.decisions[0] as (typeof TREE)['decisions'][number]
const record = { decision, signature: 'AAAA' }
const refusal = { ok: false, rejection: { reason: 'DENIED', retry: 'never', detail: 'no rule allows this action' } }
const rest = { actorId: ID, action: 'rest.call', targets: [{ kind: 'node', id: ID }], resource: { origin: 'https://orders.example', method: 'GET', path: '/orders/1' }, approvals: [] }

interface Sent {
  readonly url: string
  readonly init: RequestInit
}

/** One link whose every request reaches `respond`, and the requests it sent. */
function channel(respond: (sent: Sent) => Response, options: Partial<ControlLinkOptions> = {}): { link: ControlLink; sent: Sent[] } {
  const sent: Sent[] = []
  const link = new ControlLink({
    origin: ORIGIN,
    key: { publicKey: 'AAAA', sign: message => Promise.resolve(`signed:${message}`) },
    viewerId: brandString<NetworkNodeId>(ID),
    networkId: NETWORK,
    now: () => NOW,
    fetch: async (input, init) => {
      const request: Sent = { url: urlOf(input), init: init ?? {} }
      sent.push(request)
      return respond(request)
    },
    ...options,
  })
  return { link, sent }
}

/** One JSON response of the given status. */
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

/** The RPC envelope the link sent, with the body parsed. */
function envelopeOf(sent: Sent): { rpcId: string; method: string; input: Record<string, unknown> } {
  const body = JSON.parse(textOf(sent)) as {
    rpcId: string
    method: string
    payload: { args: { input: Record<string, unknown> } }
  }
  return { rpcId: body.rpcId, method: body.method, input: body.payload.args.input }
}

/** The URL one fetch input names. */
function urlOf(input: string | URL | Request): string {
  return input instanceof Request ? input.url : input instanceof URL ? input.href : input
}

/** The JSON text one sent request carried. */
function textOf(sent: Sent): string {
  return sent.init.body as string
}

/** The result envelope answering the request the link sent. */
function answering(sent: Sent, result: unknown): Response {
  const { rpcId } = envelopeOf(sent)
  return json({ type: 'server-response', rpcId, result: { ok: true, value: result } })
}

describe('the control channel', () => {
  it('sends every call as one Connection RPC envelope, and signs every read over its exact parameters', async () => {
    const page = { networkId: NETWORK, asOfRevision: 3, throughRevision: 3, decisions: [record] }
    const { link, sent } = channel((request) => {
      const { method, input } = envelopeOf(request)
      return answering(request, method === 'network/changes' ? page
        : method === 'network/ack' ? { ok: true, throughRevision: 3 }
          : method === 'network/operation' ? { ok: true, status: 'committed', receipt, record }
            : method === 'network/apply' ? { ok: true, replayed: false, receipt, record }
              : input.lease === true ? { kind: 'lease', lease } : { kind: 'permit', permit })
    })
    expect(await link.changes(2)).toEqual({ ...page, decisions: [record] })
    expect(await link.ack(3)).toEqual({ ok: true, throughRevision: 3 })
    expect(await link.operation(opId)).toEqual({ ok: true, status: 'committed', receipt: { ...receipt, opId }, record })
    expect(await link.apply({ command: {}, proof: { signature: 's' } } as never)).toEqual({ ok: true, replayed: false, receipt, record })
    expect(await link.authorize(rest as never)).toEqual({ kind: 'permit', permit })
    expect(await link.lease(rest as never, executor)).toEqual({ lease })
    expect(sent.map(request => envelopeOf(request).method)).toEqual([
      'network/changes', 'network/ack', 'network/operation', 'network/apply', 'network/authorize', 'network/authorize',
    ])
    for (const request of sent) {
      expect(request.url).toMatch(/^https:\/\/root\.example\/api\/network\//u)
      expect(request.init.method).toBe('POST')
    }
    const changes = envelopeOf(sent[0] as Sent).input
    expect(Object.keys(changes)).toEqual(['afterRevision', 'limit', 'proof'])
    expect(changes.afterRevision).toBe(2)
    expect(changes.limit).toBe(256)
    // The proof names the viewer, the clock, and a nonce, and signs the exact `{ afterRevision, limit }` beside them.
    const proof = changes.proof as Record<string, unknown>
    expect(proof.viewerId).toBe(ID)
    expect(proof.timestamp).toBe(NOW)
    expect(proof.signature).toBe(`signed:${readRequestMessage(brandString<NetworkNodeId>(ID), 'network/changes', { afterRevision: 2, limit: 256 }, NOW, proof.nonce as string)}`)
    // An absent executor is omitted from the request and from what the proof covers; the lease flag is always named.
    const asks = sent.slice(4).map(request => envelopeOf(request).input)
    expect(Object.keys(asks[0] as object)).toEqual(['input', 'lease', 'proof'])
    expect(Object.keys(asks[1] as object)).toEqual(['input', 'executorId', 'lease', 'proof'])
  })

  it('rides the control Grant through its challenge exchange', async () => {
    let token = ''
    const { link, sent } = channel((request) => {
      if (request.url.endsWith('/auth/challenge')) return json({ id: 'c1', payload: 'challenge', expiresAt: new Date(NOW).toISOString() })
      if (request.url.endsWith('/auth/token')) return json({ accessToken: 'token-1', expiresAt: new Date(NOW + 60_000).toISOString() })
      token = new Headers(request.init.headers).get('authorization') ?? ''
      return answering(request, { ok: true, replayed: true, receipt, record })
    }, { grantId: 'grant-1' })
    expect(await link.apply({ command: {}, proof: { signature: 's' } } as never)).toEqual({ ok: true, replayed: true, receipt, record })
    expect(token).toBe('Bearer token-1')
    expect(sent.map(request => request.url.slice(ORIGIN.length))).toEqual(['/auth/challenge', '/auth/token', '/api/network/apply'])
    // One exchange serves the whole channel: the next call reuses the token it obtained.
    await link.apply({ command: {}, proof: { signature: 's' } } as never)
    expect(sent).toHaveLength(4)
  })

  it('reports a root it cannot reach, or one that answers without the envelope, as an unavailable authority', async () => {
    const failures: Array<(sent: Sent) => Response> = [
      () => { throw new TypeError('fetch failed') },
      () => new Response('nope', { status: 503 }),
      () => new Response('not json'),
      () => json([]),
      () => json({ type: 'client-request', rpcId: 'x', result: { ok: true, value: 1 } }),
      () => json({ type: 'server-response', rpcId: 'another', result: { ok: true, value: 1 } }),
      () => json({ type: 'server-response', rpcId: 'x', result: 'nope' }),
    ]
    for (const fail of failures) {
      const { link } = channel(fail)
      await expect(link.changes(0)).rejects.toMatchObject(UNAVAILABLE)
    }
    const { link: wrongRpc } = channel(_sent => json({
      type: 'server-response', rpcId: 'not the one sent', result: { ok: true, value: 1 },
    }))
    await expect(wrongRpc.changes(0)).rejects.toMatchObject({ detail: 'the root answered without the RPC envelope' })
  })

  it('maps the root\'s typed failure back to its reason, and nothing else to a reason of its own', async () => {
    const failure = (error: unknown) => channel((sent) => {
      const { rpcId } = envelopeOf(sent)
      return json({ type: 'server-response', rpcId, result: { ok: false, error } })
    }).link
    await expect(failure({ code: 'network-failed', message: 'network: STALE_REVISION (the author read an older revision)', details: { reason: 'STALE_REVISION', retry: 'refresh' } }).changes(9))
      .rejects.toMatchObject({ reason: 'STALE_REVISION', detail: 'the author read an older revision' })
    await expect(failure({ code: 'network-failed', message: 'kept as it came', details: { reason: 'DENIED' } }).changes(9))
      .rejects.toMatchObject({ reason: 'DENIED', detail: 'kept as it came' })
    for (const error of [
      { code: 'internal', message: 'boom', details: {} },
      { code: 'network-failed', message: 'network: made up', details: {} },
      { code: 'network-failed', message: 'network: made up', details: { reason: 'not a reason' } },
      { code: 'network-failed', message: 'network: made up', details: 'not a record' },
      { message: 'no code' },
      'not an error record',
      undefined,
    ]) {
      await expect(failure(error).changes(9)).rejects.toMatchObject(UNAVAILABLE)
    }
  })

  it('keeps an in-band refusal as it came, down to the operation and the revision it names', async () => {
    const answer = (value: unknown) => channel(sent => answering(sent, value)).link
    expect(await answer(refusal).changes(0)).toEqual(refusal)
    const stale = { ok: false, rejection: { reason: 'STALE_REVISION', retry: 'refresh', detail: '', opId, observedRevision: 4 } }
    expect(await answer(stale).changes(9)).toEqual(stale)
  })

  it('refuses an answer that is not one of the root\'s shapes', async () => {
    const answer = (value: unknown) => channel(sent => answering(sent, value)).link
    await expect(answer('not a record').changes(0)).rejects.toMatchObject({ detail: 'the root answered with a shape that is not its own' })
    for (const value of [{ ...refusal, rejection: { reason: 'nope', retry: 'never', detail: '' } },
      { ...refusal, rejection: { reason: 'DENIED', retry: 'sometimes', detail: '' } }, { ...refusal, rejection: { reason: 'DENIED', retry: 'never' } },
      { ok: false }, 'none']) {
      await expect(answer(value).changes(0)).rejects.toMatchObject(UNAVAILABLE)
      await expect(answer(value).ack(1)).rejects.toMatchObject(UNAVAILABLE)
    }
  })

  it('rebuilds a history page, an acknowledgement, an operation, and a submission, or refuses them', async () => {
    const answer = (value: unknown) => channel(sent => answering(sent, value)).link
    const page = { networkId: NETWORK, asOfRevision: 4, throughRevision: 3, decisions: [record] }
    expect(await answer(page).changes(0)).toEqual(page)
    expect(await answer({ ...page, recovery: { reason: 'STATE_CORRUPT', detail: 'damaged' } }).changes(0))
      .toEqual({ ...page, recovery: { reason: 'STATE_CORRUPT', detail: 'damaged' } })
    for (const value of [
      { ...page, networkId: ID }, { ...page, asOfRevision: 'x' }, { ...page, throughRevision: -1 }, { ...page, throughRevision: 5 },
      { ...page, decisions: 'none' }, { ...page, decisions: [record, 'none'] }, { ...page, decisions: [{ decision: {}, signature: 'AAAA' }] },
      { ...page, decisions: [{ decision: { ...decision, networkId: ID }, signature: 'AAAA' }] },
      { ...page, recovery: 'read-only' }, { ...page, recovery: { reason: 'OTHER', detail: '' } },
    ]) {
      await expect(answer(value).changes(0)).rejects.toMatchObject(UNAVAILABLE)
    }
    expect(await answer({ ok: true, throughRevision: 3 }).ack(3)).toEqual({ ok: true, throughRevision: 3 })
    for (const value of [{ ok: true }, { throughRevision: 3 }, { ok: true, throughRevision: 1.5 }]) {
      await expect(answer(value).ack(3)).rejects.toMatchObject(UNAVAILABLE)
    }
    expect(await answer({ ok: true, status: 'absent' }).operation(opId)).toEqual({ ok: true, status: 'absent' })
    for (const value of [{ status: 'absent' }, { ok: true, status: 'sealed' }, { ok: true, status: 'committed', receipt }, { ok: true, status: 'committed', record }]) {
      await expect(answer(value).operation(opId)).rejects.toMatchObject(UNAVAILABLE)
    }
    // A submission answers with the committed record beside its receipt; an answer without a record is not the root's.
    const accepted = { ok: true, replayed: true, receipt, record }
    expect(await answer(accepted).apply({} as never)).toEqual(accepted)
    for (const value of [{ replayed: true, receipt, record }, { ok: true, replayed: 'yes', receipt, record }, { ok: true, replayed: true },
      { ok: true, replayed: true, receipt }, { ...accepted, record: { decision: {}, signature: 'AAAA' } },
      { ...accepted, receipt: { ...receipt, revision: -1 } }, { ...accepted, receipt: { ...receipt, affectedIds: [1] } }]) {
      await expect(answer(value).apply({} as never)).rejects.toMatchObject(UNAVAILABLE)
    }
  })

  it('rebuilds a permit or a lease, and refuses a token the governance parser refuses or one that was not asked for', async () => {
    const answer = (value: unknown) => channel(sent => answering(sent, value)).link
    expect(await answer({ kind: 'permit', permit }).authorize(rest as never)).toEqual({ kind: 'permit', permit })
    expect(await answer({ kind: 'rejected', rejection: refusal.rejection }).authorize(rest as never)).toEqual({ kind: 'rejected', rejection: refusal.rejection })
    expect(await answer(refusal).authorize(rest as never)).toEqual(refusal)
    expect(await answer({ kind: 'lease', lease }).lease(rest as never)).toEqual({ lease })
    expect(await answer({ kind: 'rejected', rejection: refusal.rejection }).lease(rest as never)).toEqual({ rejection: refusal.rejection })
    expect(await answer(refusal).lease(rest as never)).toEqual(refusal)
    for (const value of [{ kind: 'permit' }, { kind: 'permit', permit: { ...permit, signature: 'not base64!' } },
      { kind: 'rejected', rejection: { reason: 'DENIED' } }, { kind: 'lease', lease }, { kind: 'other' }, refusal.rejection]) {
      await expect(answer(value).authorize(rest as never)).rejects.toMatchObject(UNAVAILABLE)
    }
    for (const value of [{ kind: 'lease' }, { kind: 'lease', lease: { ...lease, extra: 1 } }, { kind: 'lease', lease: { ...lease, holder: 1 } },
      { kind: 'rejected', rejection: { reason: 'DENIED' } }, { kind: 'permit', permit }, { kind: 'other' }, refusal.rejection]) {
      await expect(answer(value).lease(rest as never)).rejects.toMatchObject(UNAVAILABLE)
    }
  })
})

describe('the control enrollment', () => {
  const options = () => ({
    origin: ORIGIN,
    networkId: brandString<NetworkId>(OTHER),
    instanceId: brandString<NetworkNodeId>(ID),
    decision: record,
    key: { publicKey: 'AAAA', sign: (message: string) => Promise.resolve(`signed:${message}`) },
    now: () => NOW,
  })

  it('posts the admission decision and a fresh proof of the node\'s key, and takes the Grant the root minted', async () => {
    const sent: Sent[] = []
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      sent.push({ url: urlOf(input), init: init ?? {} })
      return json({ grantId: 'grant-1' })
    }
    expect(await enrollControl({ ...options(), fetch: fetchImpl })).toEqual({ grantId: 'grant-1' })
    expect(sent[0]?.url).toBe(`${ORIGIN}/network/control-enroll`)
    const body = JSON.parse(textOf(sent[0] as Sent)) as { decision: unknown; proof: Record<string, unknown> }
    expect(body.decision).toEqual(record)
    expect(body.proof.instanceId).toBe(ID)
    expect(body.proof.timestamp).toBe(NOW)
    expect(body.proof.signature).toBe(`signed:dsh-network-enroll/1:${OTHER}:${ID}:${String(NOW)}:${body.proof.nonce as string}`)
    const bypass: typeof globalThis.fetch = async () => json({})
    expect(await enrollControl({ ...options(), fetch: bypass })).toEqual({})
  })

  it('reports a root it cannot reach or that refuses, and an answer that names no Grant', async () => {
    for (const respond of [
      () => { throw new TypeError('fetch failed') },
      () => new Response('forbidden', { status: 403 }),
      () => new Response('not json'),
      () => json({ grantId: 'g', extra: 1 }),
      () => json({ grantId: '' }),
      () => json({ grantId: 7 }),
      () => json('none'),
    ]) {
      await expect(enrollControl({ ...options(), fetch: async () => respond() })).rejects.toMatchObject(UNAVAILABLE)
    }
    const refused = channel(() => json({})).link
    expect(refused.origin).toBe(ORIGIN)
    expect(refused.grantId).toBeUndefined()
  })

  it('signs with the home\'s identity key by default', async () => {
    const home = await temporary()
    const key = await ensureIdentityKey(home)
    const sent: Sent[] = []
    const recording: typeof globalThis.fetch = async (input, init) => {
      sent.push({ url: urlOf(input), init: init ?? {} })
      return json({})
    }
    await enrollControl({ ...options(), key, fetch: recording })
    const body = JSON.parse(textOf(sent[0] as Sent)) as { proof: { signature: string; nonce: string } }
    expect(verifyPeerSignature(key.publicKey, `dsh-network-enroll/1:${OTHER}:${ID}:${String(NOW)}:${body.proof.nonce}`, body.proof.signature)).toBe(true)
  })
})
