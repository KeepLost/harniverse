/**
 * The business channel: a node enrolls at another instance of its network with a proof of its key and reaches that
 * instance's network services on the Grant the enrollment minted. A root is reached on its control origin, any other
 * node on the address it registered; any registered live node of the network enrolls, siblings included.
 */
import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { brandString } from '@deepseek-ai/dsh-brand'
import { NetworkError, readRequestMessage, signMessage, type NetworkId, type NetworkNodeId } from '@deepseek-ai/dsh-network-governance'
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { identity, LATER, NOW, type Identity } from '../../network-governance/tests/harness.ts'
import { BusinessLink, BusinessEnrollment, businessGrantName, businessProof, enrollBusiness, type EnrollProof } from '../src/business.ts'
import { AuthorityStore } from '../src/store.ts'
import { boot, cleanup, granting, proofOf, temporary } from './harness.ts'
import { firstChild, freePort, nodeUnder, HostRig } from './support/tree.ts'

afterEach(cleanup)

/** One scripted HTTP peer: every request is answered as `answer` says, and kept for the test to read. */
async function scripted(
  answer: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ origin: string; calls: string[]; close(): Promise<void> }> {
  const calls: string[] = []
  const server: Server = createServer((req, res) => { calls.push(`${req.method ?? ''} ${req.url ?? ''}`); answer(req, res) })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address() as { port: number }
  return { origin: `http://127.0.0.1:${String(port)}`, calls, close: () => new Promise<void>((resolve) => { server.close(() => { resolve() }) }) }
}

/** The typed refusal one call raised; a call that answers is the test's own defect. */
async function raised(run: () => Promise<unknown>): Promise<NetworkError> {
  try {
    await run()
  } catch (error) {
    return error as NetworkError
  }
  throw new Error('the call did not refuse')
}

/** Answer with one JSON document. */
const json = (status: number, body: unknown) => (_req: IncomingMessage, res: ServerResponse): void => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

describe('the business channel', () => {
  it('links a root to a node over its registered origin and a node to its root, on Grants the enrollment minted', async () => {
    const host = new HostRig()
    const rig = await granting()
    const a = await firstChild(rig, host)
    const port = await freePort()
    const aHome = await nodeUnder(rig, host, a, port)
    const origin = `http://127.0.0.1:${String(port)}`
    // No address reaches the node until it registers one; the root itself is never a link's target from its own home.
    await expect(rig.ctx.networkLinks.link(a.who.nodeId)).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
    await expect(rig.ctx.networkLinks.link(rig.root.nodeId)).rejects.toMatchObject({ reason: 'DENIED' })
    await expect(rig.ctx.networkLinks.link(identity().nodeId)).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
    expect(await aHome.networkAuthority.command({ type: 'endpoint.register', endpointId: origin })).toMatchObject({ ok: true })
    await rig.ctx.networkAuthority.sync()
    const opId = randomUUID()
    const toNode = await rig.ctx.networkLinks.link(a.who.nodeId)
    expect(toNode.instanceId).toBe(a.who.nodeId)
    expect(await toNode.invoke('network/operation', { opId, proof: proofOf(rig.root, 'network/operation', { opId }) })).toEqual({ ok: true, status: 'absent' })
    // A typed refusal keeps its reason; a business route answers as any HTTP route would.
    expect(await toNode.invoke('network/operation', { opId, proof: { ...proofOf(rig.root, 'network/operation', { opId }), signature: 'AAAA' } }))
      .toMatchObject({ ok: false, rejection: { reason: 'INVALID_PROOF' } })
    const refused = await toNode.request('/network/network-enroll', { method: 'POST', body: Buffer.from('{}') })
    expect(refused.status).toBe(403)
    expect(await (await toNode.request('/network/network-enroll')).text()).toBe('method not allowed')
    // Two callers waiting on one link share it.
    const [one, two] = await Promise.all([rig.ctx.networkLinks.link(a.who.nodeId), rig.ctx.networkLinks.link(a.who.nodeId)])
    expect(one).toBe(two)
    // The node reaches its root on the control origin, with the same proof-of-key enrollment.
    const toRoot = await aHome.networkLinks.link(rig.root.nodeId)
    expect(await toRoot.invoke('network/operation', { opId, proof: proofOf(a.who, 'network/operation', { opId }) })).toMatchObject({ ok: true })
  })

  it('forgets a link whose enrollment failed, follows an instance that moves, and keeps a link that enrolled', async () => {
    const host = new HostRig()
    const rig = await granting()
    const a = await firstChild(rig, host)
    const refusing = await scripted(json(403, 'refused'))
    const serving = await scripted(json(200, { grantId: 'grant-1' }))
    try {
      const aHome = await nodeUnder(rig, host, a, await freePort())
      const enrollments = (peer: { calls: string[] }): number => peer.calls.filter(call => call.includes('network-enroll')).length
      expect(await aHome.networkAuthority.command({ type: 'endpoint.register', endpointId: refusing.origin })).toMatchObject({ ok: true })
      await rig.ctx.networkAuthority.sync()
      // A refused enrollment is not held: each call enrolls afresh.
      const refused = await raised(() => rig.ctx.networkLinks.link(a.who.nodeId))
      expect(refused).toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
      expect(refused.detail).toContain('HTTP 403')
      await expect(rig.ctx.networkLinks.link(a.who.nodeId)).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
      expect(enrollments(refusing)).toBe(2)
      // The instance moves to another address: the next call enrolls there, once.
      expect(await aHome.networkAuthority.command({ type: 'endpoint.release', endpointId: refusing.origin, reason: 'moving' })).toMatchObject({ ok: true })
      expect(await aHome.networkAuthority.command({ type: 'endpoint.register', endpointId: serving.origin })).toMatchObject({ ok: true })
      await rig.ctx.networkAuthority.sync()
      const [first, again] = await Promise.all([rig.ctx.networkLinks.link(a.who.nodeId), rig.ctx.networkLinks.link(a.who.nodeId)])
      expect(first).toBe(again)
      expect(enrollments(refusing)).toBe(2)
      expect(enrollments(serving)).toBe(1)
    } finally {
      await refusing.close()
      await serving.close()
    }
  })
})

/** Post one raw body to an enrollment route, as a client outside every trust fence would. */
async function post(path: string, body: unknown, headers: Record<string, string> = {}, method = 'POST'): Promise<{ status: number; text: string }> {
  const init: RequestInit = { method, headers: { 'content-type': 'application/json', ...headers }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) }
  const response = await fetch(path, init)
  return { status: response.status, text: await response.text() }
}

/** One node's proof of possession for the enrollment route, signed fresh. */
function enrollProofOf(who: Pick<Identity, 'nodeId' | 'privateKeyPem'>, networkId: NetworkId, timestamp = Date.now()): EnrollProof {
  const nonce = randomUUID()
  return { instanceId: who.nodeId, timestamp, nonce, signature: signMessage(who.privateKeyPem, readRequestMessage(who.nodeId, 'network/network-enroll', { networkId }, timestamp, nonce)) }
}

describe('the business enrollment route', () => {
  it('admits a registered node inside the serving home\'s domain and refuses everyone else', async () => {
    const host = new HostRig()
    const rig = await granting()
    const a = await firstChild(rig, host)
    const b = await firstChild(rig, host)
    const port = await freePort()
    const aHome = await nodeUnder(rig, host, a, port)
    await aHome.networkAuthority.sync()
    const route = `http://127.0.0.1:${String(port)}/network/network-enroll`
    const networkId = rig.networkId
    const proof = (who: Identity = rig.root, timestamp = Date.now()): EnrollProof => enrollProofOf(who, networkId, timestamp)
    // The root stands above the node and is admitted; in authenticated mode the answer names the Grant the node minted.
    const rootAnswer = await post(route, { networkId, proof: proof() })
    expect(rootAnswer.status).toBe(200)
    expect(rootAnswer.text).toContain('grantId')
    expect(await post(route, { networkId, proof: proof() }, {}, 'GET')).toMatchObject({ status: 403, text: 'method not allowed' })
    expect(await post(route, { networkId, proof: proof() }, { origin: 'http://evil.example' })).toMatchObject({ status: 403, text: 'forbidden' })
    expect(await post(route, [networkId, proof()])).toMatchObject({ status: 403, text: 'the enrollment request is malformed' })
    expect(await post(route, { networkId: 'nope', proof: proof() })).toMatchObject({ status: 403, text: 'the enrollment request is malformed' })
    expect(await post(route, { networkId, proof: { ...proof(), extra: 1 } })).toMatchObject({ status: 403, text: 'the enrollment request is malformed' })
    const malformed: readonly unknown[] = [
      { ...proof(), instanceId: 'not-a-uuid' }, { ...proof(), nonce: '' }, { ...proof(), signature: 'A'.repeat(513) }, { ...proof(), timestamp: -1 },
    ]
    for (const bad of malformed) expect(await post(route, { networkId, proof: bad })).toMatchObject({ status: 403, text: 'the enrollment request is malformed' })
    expect(await post(route, { networkId: '11111111-2222-4333-8444-555555555555', proof: proof() }))
      .toMatchObject({ status: 403, text: 'this home is bound to no such network' })
    expect(await post(route, { networkId, proof: proof(identity()) })).toMatchObject({ status: 403, text: 'the node is not live on an open path' })
    // A sibling enrolls too: endpoints exchange directly, and each business Remote judges the permit its caller carries.
    const sibling = await post(route, { networkId, proof: proof(b.who) })
    expect(sibling.status).toBe(200)
    expect(sibling.text).toContain('grantId')
    expect(await post(route, { networkId, proof: proof(rig.root, NOW) })).toMatchObject({ status: 403, text: 'the proof is stale' })
    const stranger = identity()
    const forged = { ...proof(), signature: signMessage(stranger.privateKeyPem, readRequestMessage(a.who.nodeId, 'network/network-enroll', { networkId }, LATER, 'nonce')) }
    expect(await post(route, { networkId, proof: forged })).toMatchObject({ status: 403, text: 'the proof is not the node\'s signature' })
    const once = proof()
    const first = await post(route, { networkId, proof: once })
    expect([first.status, first.text]).toEqual([200, expect.stringContaining('grantId')])
    expect(await post(route, { networkId, proof: once })).toMatchObject({ status: 403, text: 'the proof was replayed' })
    // The node's own reads answer over the link as well, once the node registered its address.
    expect(await aHome.networkAuthority.command({ type: 'endpoint.register', endpointId: `http://127.0.0.1:${String(port)}` })).toMatchObject({ ok: true })
    await rig.ctx.networkAuthority.sync()
    const link = await rig.ctx.networkLinks.link(a.who.nodeId)
    const opId = randomUUID()
    expect(await link.invoke('network/operation', { opId, proof: proofOf(rig.root, 'network/operation', { opId }) })).toMatchObject({ ok: true, status: 'absent' })
  })

  it('answers a home bound to no network and a body that is not one bounded document', async () => {
    const loose = await boot(await temporary(), { serving: 'bypass' })
    const route = `http://127.0.0.1:${String((loose.get('webServer') as { port: number }).port)}/network/network-enroll`
    const other = brandString<NetworkId>('11111111-2222-4333-8444-555555555555')
    expect(await post(route, { networkId: other, proof: enrollProofOf(identity(), other) })).toMatchObject({ status: 403, text: 'this home is bound to no such network' })
    expect(await post(route, { networkId: 'x'.repeat(70_000), proof: {} })).toMatchObject({ status: 403, text: 'the enrollment request is malformed' })
    const raw = await fetch(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' })
    expect([raw.status, await raw.text()]).toEqual([403, 'the enrollment request is malformed'])
  })
})

/** A fresh identity with the signing interface the link and the enrollment take. */
function key(): { nodeId: string; publicKey: string; sign(message: string): Promise<string> } {
  const who = identity()
  return { nodeId: who.nodeId, publicKey: who.publicKey, sign: async message => signMessage(who.privateKeyPem, message) }
}

describe('the business enrollment client', () => {
  const networkId = brandString<NetworkId>('11111111-2222-4333-8444-555555555555')
  const options = (origin: string, who = key()) => ({
    origin, networkId, instanceId: brandString<NetworkNodeId>(who.nodeId), key: who, now: () => NOW,
  })

  it('signs a proof of the node\'s key over the exact request and names the Grant after the node', async () => {
    const minted = identity()
    const who = {
      nodeId: minted.nodeId, publicKey: minted.publicKey, sign: async (message: string) => signMessage(minted.privateKeyPem, message),
    }
    const proof = await businessProof(networkId, brandString(who.nodeId), who, () => NOW)
    expect(proof).toMatchObject({ instanceId: who.nodeId, timestamp: NOW })
    const message = readRequestMessage(brandString(who.nodeId), 'network/network-enroll', { networkId }, NOW, proof.nonce)
    expect(verifyPeerSignature(minted.publicKey, message, proof.signature)).toBe(true)
    expect(verifyPeerSignature(minted.publicKey, readRequestMessage(brandString(who.nodeId), 'network/operation', { networkId }, NOW, proof.nonce), proof.signature)).toBe(false)
    expect(businessGrantName(brandString(who.nodeId))).toBe(`network-business-${who.nodeId}`)
  })

  it('takes the Grant a reachable instance mints, none in bypass mode, and nothing from an answer that names no Grant', async () => {
    const minted = await scripted(json(200, { grantId: 'grant-1' }))
    expect(await enrollBusiness(options(minted.origin))).toEqual({ grantId: 'grant-1' })
    expect(minted.calls).toEqual(['POST /network/network-enroll'])
    const bypass = await scripted(json(200, {}))
    expect(await enrollBusiness(options(bypass.origin))).toEqual({})
    const wrong: readonly unknown[] = [[], { grantId: 'g', extra: 1 }, { grantId: 5 }, { grantId: '' }]
    for (const body of wrong) {
      const peer = await scripted(json(200, body))
      await expect(enrollBusiness(options(peer.origin))).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'the instance answered the business enrollment without a Grant' })
      await peer.close()
    }
    const text = await scripted((_req, res) => { res.writeHead(200); res.end('not json') })
    await expect(enrollBusiness(options(text.origin))).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'the instance answered the business enrollment without a Grant' })
    const refused = await scripted((_req, res) => { res.writeHead(500); res.end() })
    await expect(enrollBusiness(options(refused.origin))).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'the instance refused the business enrollment (HTTP 500)' })
    const own = await enrollBusiness({ ...options('http://127.0.0.1:1', key()), fetch: async () => new Response('{}', { status: 200 }) })
    expect(own).toEqual({})
    await expect(enrollBusiness({ ...options('http://127.0.0.1:1'), timeoutMs: 500 })).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'the instance at http://127.0.0.1:1 could not be reached for the business enrollment' })
    await Promise.all([minted, bypass, text, refused].map(peer => peer.close()))
  })
})

describe('the business link transport', () => {
  const base = { origin: 'http://node.example', instanceId: brandString<NetworkNodeId>('node'), key: key() }

  it('wraps one call in one RPC envelope and answers its value, a typed refusal, or an authority it could not make sense of', async () => {
    type Envelope = { rpcId: string; method: string; payload: unknown }
    type Reply = Record<string, unknown> | readonly unknown[] | string | null | ((envelope: Envelope) => unknown)
    const answer = (body: Reply, status = 200) => async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const raw = init?.body
      if (typeof raw !== 'string') throw new Error('the link did not send one JSON document')
      const envelope = JSON.parse(raw) as Envelope
      return new Response(JSON.stringify(typeof body === 'function' ? body(envelope) : body), { status })
    }
    const ok = new BusinessLink({ ...base, fetch: answer(envelope => ({ type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { answer: 1 } } })) })
    expect(await ok.invoke('networkQueue/publish', { envelope: { messageId: 'm' } })).toEqual({ answer: 1 })
    const refused = new BusinessLink({ ...base, fetch: answer(envelope => ({
      type: 'server-response', rpcId: envelope.rpcId,
      result: { ok: false, error: { code: 'network-failed', message: 'network: DENIED (not yours)', details: { reason: 'DENIED', retry: 'never' } } },
    })) })
    await expect(refused.invoke('network/operation', {})).rejects.toMatchObject({ reason: 'DENIED', detail: 'not yours' })
    const untold = new BusinessLink({ ...base, fetch: answer(envelope => ({
      type: 'server-response', rpcId: envelope.rpcId, result: { ok: false, error: { code: 'other', message: 'nope' } },
    })) })
    await expect(untold.invoke('network/operation', {})).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'the instance refused network/operation without a typed reason' })
    const malformed: readonly Reply[] = [
      () => 'text', () => [], () => ({ type: 'server-response', rpcId: 'other', result: {} }), () => ({ type: 'server-response', rpcId: 'x', result: 1 }),
      (envelope: { rpcId: string }) => ({ type: 'other', rpcId: envelope.rpcId, result: {} }),
    ]
    for (const body of malformed) {
      const link = new BusinessLink({ ...base, fetch: answer(body) })
      await expect(link.invoke('network/operation', {})).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'the instance answered without the RPC envelope' })
    }
    const failed = new BusinessLink({ ...base, fetch: answer({}, 500) })
    await expect(failed.invoke('network/operation', {})).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'the instance answered HTTP 500' })
    const offline = new BusinessLink({ ...base, fetch: async () => { throw new Error('reset') } })
    await expect(offline.invoke('network/operation', {})).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'the instance at http://node.example could not be reached' })
  })

  it('issues the request members as given and reports a peer it cannot reach', async () => {
    const seen: { url: string; method?: string; headers?: Record<string, string>; body?: BodyInit | null }[] = []
    const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      seen.push({
        url: input instanceof Request ? input.url : String(input),
        ...(init?.method === undefined ? {} : { method: init.method }),
        ...(init?.headers === undefined ? {} : { headers: init.headers as Record<string, string> }),
        ...(init?.body === undefined ? {} : { body: init.body }),
      })
      return new Response(null, { status: 204 })
    }
    const link = new BusinessLink({ ...base, fetch })
    expect((await link.request('/network/transfer/t/chunk?offset=0')).status).toBe(204)
    expect((await link.request('/x', { method: 'PUT', headers: { a: 'b' }, body: new Uint8Array([1]) })).status).toBe(204)
    expect(seen[0]?.method).toBe('GET')
    expect(seen[1]).toMatchObject({ method: 'PUT', body: new Uint8Array([1]) })
    expect(seen[1]?.headers?.a).toBe('b')
    const failing = new BusinessLink({ ...base, fetch: async () => { throw new NetworkError('EXPIRED', 'the ticket is old') } })
    await expect(failing.request('/x')).rejects.toMatchObject({ reason: 'EXPIRED' })
    const reset = new BusinessLink({ ...base, fetch: async () => { throw new Error('reset') } })
    await expect(reset.request('/x')).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE', detail: 'the instance at http://node.example could not be reached' })
  })
})

describe('the business enrollment route without a provider', () => {
  const networkId = brandString<NetworkId>('11111111-2222-4333-8444-555555555555')

  /** Serve one enrollment route over whatever authentication the context hands it; the store is a root holding one node: itself. */
  async function serving(authentication: unknown): Promise<{ origin: string; who: Identity; close(): Promise<void> }> {
    const who = identity()
    const record = { kind: 'root', networkId, rootId: who.nodeId, rootKey: who.publicKey, hostAccountId: 'uid:1', createdAt: 0, hosts: [] }
    const state = {
      network: { networkId, rootId: who.nodeId, rootKey: who.publicKey, hosts: [] },
      nodes: [{ nodeId: who.nodeId, identityKey: who.publicKey, hostAccountId: 'uid:1', life: 'live' }],
      edges: [], admissions: [], rules: [], hosts: [], peerLinks: [], endpoints: [], registrations: [], decisions: [],
    }
    const store = { record, state } as unknown as AuthorityStore
    const logger = { warn: () => undefined }
    const ctx = { get: (name: string) => name === 'connection' ? { isTrustedWebOrigin: () => true } : name === 'authentication' ? authentication : undefined, logger }
    const server = createServer((req, res) => { void new BusinessEnrollment(ctx as never, store, () => NOW).route.handler(req, res) })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    const { port } = server.address() as { port: number }
    return { origin: `http://127.0.0.1:${String(port)}`, who, close: () => new Promise<void>((resolve) => { server.close(() => { resolve() }) }) }
  }

  it('answers no Grant without an authentication service, none in bypass mode, and a refusal when it cannot mint', async () => {
    const missing = await serving(undefined)
    const proof = (who: Identity) => enrollProofOf(who, networkId, NOW)
    const absent = await post(`${missing.origin}/network/network-enroll`, { networkId, proof: proof(missing.who) })
    expect([absent.status, absent.text]).toEqual([403, 'authentication unavailable'])
    const bypass = await serving({ mode: 'bypass' })
    expect(await post(`${bypass.origin}/network/network-enroll`, { networkId, proof: proof(bypass.who) })).toMatchObject({ status: 200, text: '{}' })
    const broken = await serving({
      mode: 'authenticated', listGrants: async () => { throw new Error('medium down') }, requestEnrollment: async () => ({ kind: 'rejected', reason: 'x' }),
    })
    expect(await post(`${broken.origin}/network/network-enroll`, { networkId, proof: proof(broken.who) }))
      .toMatchObject({ status: 403, text: 'enrollment unavailable' })
    await Promise.all([missing, bypass, broken].map(peer => peer.close()))
  })
})

describe('the business link transport, continued', () => {
  const base = { origin: 'http://node.example', instanceId: brandString<NetworkNodeId>('node'), key: key() }
  const answer = (body: (envelope: { rpcId: string }) => unknown) =>
    async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const raw = init?.body
      if (typeof raw !== 'string') throw new Error('the link did not send one JSON document')
      const envelope = JSON.parse(raw) as { rpcId: string }
      return new Response(JSON.stringify(body(envelope)), { status: 200 })
    }

  it('refuses every malformed envelope and every refusal that carries no reason of the closed vocabulary', async () => {
    const nullBody = new BusinessLink({ ...base, fetch: async () => new Response('null', { status: 200 }) })
    await expect(nullBody.invoke('network/operation', {})).rejects.toMatchObject({ detail: 'the instance answered without the RPC envelope' })
    const notJson = new BusinessLink({ ...base, fetch: async () => new Response('{not json', { status: 200 }) })
    await expect(notJson.invoke('network/operation', {})).rejects.toMatchObject({ detail: 'the instance answered without the RPC envelope' })
    const bare = new BusinessLink({ ...base, fetch: answer(envelope => ({ type: 'server-response', rpcId: envelope.rpcId, result: { ok: false } })) })
    await expect(bare.invoke('network/operation', {})).rejects.toMatchObject({ detail: 'the instance refused network/operation without a typed reason' })
    const refusals: readonly (readonly [unknown, string])[] = [
      [{ code: 'network-failed', message: 'network: DENIED (x)', details: ['DENIED', 'never'] }, 'AUTHORITY_UNAVAILABLE'],
      [{ code: 'network-failed', message: 'network: DENIED (x)', details: { reason: 'lower', retry: 'never' } }, 'AUTHORITY_UNAVAILABLE'],
      [{ code: 'network-failed', message: 'network: DENIED (x)', details: { reason: 'DENIED', retry: 'later' } }, 'AUTHORITY_UNAVAILABLE'],
      [{ code: 'network-failed', message: { odd: true }, details: { reason: 'DENIED', retry: 'never' } }, 'DENIED'],
      [{ code: 'network-failed', message: 'kept as it came', details: { reason: 'DENIED', retry: 'never' } }, 'DENIED'],
    ]
    for (const [error, reason] of refusals) {
      const link = new BusinessLink({ ...base, fetch: answer(envelope => ({ type: 'server-response', rpcId: envelope.rpcId, result: { ok: false, error } })) })
      await expect(link.invoke('network/operation', {}), JSON.stringify(error)).rejects.toMatchObject({ reason })
    }
  })

  it('passes an abort signal and a null body through', async () => {
    const seen: RequestInit[] = []
    const fetch = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      seen.push(init ?? {})
      return new Response(null, { status: 204 })
    }
    const controller = new AbortController()
    const link = new BusinessLink({ ...base, fetch })
    await link.request('/y', { body: null })
    await link.request('/z', { body: new Uint8Array([1]) })
    await link.request('/x', { body: null, signal: controller.signal })
    expect(seen[0]?.body).toBeNull()
    expect(seen[1]).toMatchObject({ method: 'POST', body: new Uint8Array([1]) })
    expect(seen[2]?.body).toBeNull()
    expect(seen[2]?.signal).toBeDefined()
  })
})
