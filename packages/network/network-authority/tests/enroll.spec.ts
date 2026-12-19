/** The root's control enrollment route: a live node proves its admission and its key, and leaves with one control Grant. */
import { randomBytes } from 'node:crypto'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { revokeAuthenticationGrant } from '@deepseek-ai/dsh-authentication-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { NetworkNodeId, SignedDecision } from '@deepseek-ai/dsh-network-governance'
import { READ_PROOF_SKEW_MS, signMessage } from '@deepseek-ai/dsh-network-governance'
import * as WebServer from '@deepseek-ai/dsh-host-webserver'
import { afterEach, describe, expect, it } from 'vitest'
import { identity, withdraw, type Identity } from '../../network-governance/tests/harness.ts'
import { CONTROL_ENROLL_PATH, controlEnrollMessage, controlGrantName, EnrollNonces, trustedEnrollRequest } from '../src/enroll.ts'
import { accepted, admit, boot, cleanup, envelope, granting, grantsOf, registered, rooted, temporary, type Rig } from './harness.ts'

afterEach(cleanup)

/** A fresh proof nonce. */
function nonce(): string {
  return randomBytes(16).toString('base64url')
}

interface ProofInit {
  readonly timestamp?: number
  readonly nonce?: string
  readonly instanceId?: NetworkNodeId
  readonly signer?: Identity
}

/** One enrollment body as a node's authority builds it. */
function enrollment(rig: Rig, decision: SignedDecision, who: Identity, init: ProofInit = {}): { decision: SignedDecision; proof: object } {
  const timestamp = init.timestamp ?? Date.now()
  const instanceId = init.instanceId ?? who.nodeId
  const proof = { instanceId, timestamp, nonce: init.nonce ?? nonce() }
  return {
    decision,
    proof: {
      ...proof,
      signature: signMessage((init.signer ?? who).privateKeyPem, controlEnrollMessage(rig.networkId, instanceId, timestamp, proof.nonce)),
    },
  }
}

/** Post one enrollment body to the root. */
async function enroll(rig: Rig, body: unknown): Promise<{ status: number; text: string }> {
  const response = await fetch(`${rig.origin as string}${CONTROL_ENROLL_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  return { status: response.status, text: await response.text() }
}

/** One raw HTTP request to the route, for the headers `fetch` does not let its caller set. */
function raw(origin: string, method: string, headers: Record<string, string>, body?: string): Promise<{ status: number; text: string }> {
  const { port } = new URL(origin)
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port: Number(port), path: CONTROL_ENROLL_PATH, method, headers }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      response.on('end', () => { resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }) })
    })
    request.on('error', reject)
    request.end(body)
  })
}

const JSON_HEADERS = { 'content-type': 'application/json' }
const ID = '11111111-2222-4333-8444-555555555555'
const OTHER = '99999999-8888-4777-8666-555544443333'

/** A root that serves a web server and nothing above it: no trust fence, no authentication. */
const WEBSERVER_ONLY = {
  rows: ['- { id: webserver, name: webserver, config: { host: 127.0.0.1, port: 0 } }'],
  modules: { webserver: WebServer },
}

describe('the enrollment nonce ledger', () => {
  it('consumes a nonce once, forgets it after two skew windows, and keeps one bounded bucket per node', () => {
    const nonces = new EnrollNonces()
    const node = brandString<NetworkNodeId>(ID)
    const other = brandString<NetworkNodeId>(OTHER)
    const window = READ_PROOF_SKEW_MS * 2
    expect(nonces.consume(node, 'n0', 0)).toBe(true)
    expect(nonces.consume(node, 'n0', 1)).toBe(false)
    // The same text is another node's own nonce.
    expect(nonces.consume(other, 'n0', 1)).toBe(true)
    expect(nonces.consume(node, 'n0', window)).toBe(true)
    for (let index = 1; index <= 256; index += 1) expect(nonces.consume(node, `n${String(index)}`, window + 1)).toBe(true)
    // The bucket holds the newest 256 nonces: `n0` gave way to them, and a nonce consumed now gives up the oldest.
    expect(nonces.consume(node, 'n0', window + 2)).toBe(true)
    expect(nonces.consume(node, 'n256', window + 2)).toBe(false)
    expect(nonces.consume(node, 'n2', window + 2)).toBe(false)
    expect(nonces.consume(node, 'n1', window + 2)).toBe(true)
    expect(nonces.consume(node, 'n1', window + 2)).toBe(false)
  })
})

describe('the control enrollment route', () => {
  it('mints one control Grant for a live node, and keeps one live Grant when the node enrolls again', async () => {
    const rig = await granting({ authority: { controlOrigin: 'HTTPS://Root.Example:443' } })
    expect(await rig.status()).toMatchObject({ controlOrigin: 'https://root.example', rootKey: rig.root.publicKey })
    const { child, decision } = await admit(rig)
    const first = await enroll(rig, enrollment(rig, decision, child))
    expect(first.status).toBe(200)
    const { grantId } = JSON.parse(first.text) as { grantId: string }
    const minted = (await grantsOf(rig.home)).filter(grant => grant.name === controlGrantName(child.nodeId))
    // The Grant is a paired peer's shape: an API client of the node's pinned key, the one network capability, and no lifetime bound.
    expect(minted).toHaveLength(1)
    expect(minted[0]).toMatchObject({ id: grantId, kind: 'api-client', publicKey: child.publicKey, capabilities: ['harniverse.network'] })
    expect(minted[0]?.expiresAt).toBeUndefined()
    expect(minted[0]?.idleTimeoutMs).toBeUndefined()
    const again = await enroll(rig, enrollment(rig, decision, child))
    expect(again.status).toBe(200)
    const second = (JSON.parse(again.text) as { grantId: string }).grantId
    expect(second).not.toBe(grantId)
    const live = (await grantsOf(rig.home)).filter(grant => grant.name === controlGrantName(child.nodeId))
    expect(live.map(grant => grant.id)).toEqual([second])
  })

  it('refuses a decision that is not this root\'s, one that names another child, and one that is malformed', async () => {
    const rig = await granting()
    const { child, decision } = await admit(rig)
    const foreign = await admit(await rooted())
    expect(await enroll(rig, enrollment(rig, foreign.decision, foreign.child))).toMatchObject({
      status: 403, text: 'the decision is not this root\'s admission of the node',
    })
    expect((await enroll(rig, enrollment(rig, { ...decision, signature: 'AAAA' }, child))).status).toBe(403)
    const sibling = await admit(rig)
    const othersName = enrollment(rig, decision, child, { instanceId: sibling.child.nodeId, signer: sibling.child })
    expect((await enroll(rig, othersName)).status).toBe(403)
    expect(await enroll(rig, enrollment(rig, { hello: 1 } as unknown as SignedDecision, child))).toMatchObject({ status: 403, text: 'the decision is malformed' })
    expect(await enroll(rig, { proof: enrollment(rig, decision, child).proof })).toMatchObject({ status: 403, text: 'the enrollment request is malformed' })
    expect((await enroll(rig, { ...enrollment(rig, decision, child), extra: 1 })).status).toBe(403)
    const { signature: _signature, ...partial } = enrollment(rig, decision, child).proof as { signature: string }
    expect((await enroll(rig, { decision, proof: partial })).status).toBe(403)
    expect((await enroll(rig, { decision, proof: { ...enrollment(rig, decision, child).proof, instanceId: 'not-a-node' } })).status).toBe(403)
    expect((await enroll(rig, { decision, proof: { ...enrollment(rig, decision, child).proof, timestamp: -1 } })).status).toBe(403)
    expect((await enroll(rig, { decision, proof: { ...enrollment(rig, decision, child).proof, nonce: 'x'.repeat(129) } })).status).toBe(403)
    expect(await grantsOf(rig.home)).toHaveLength(1)
  })

  it('refuses a body that is not one bounded JSON document', async () => {
    const rig = await granting()
    const { child, decision } = await admit(rig)
    const origin = rig.origin as string
    expect(await raw(origin, 'POST', JSON_HEADERS, 'not json')).toMatchObject({ status: 403, text: 'the enrollment request is malformed' })
    const padding = JSON.stringify({ ...enrollment(rig, decision, child), padding: 'x'.repeat(70_000) })
    expect(await raw(origin, 'POST', JSON_HEADERS, padding)).toMatchObject({ status: 403, text: 'the enrollment request is malformed' })
    expect(await grantsOf(rig.home)).toHaveLength(1)
  })

  it('refuses a stale proof, a replayed proof, and a proof that is not the node\'s signature', async () => {
    const rig = await granting()
    const { child, decision } = await admit(rig)
    const now = Date.now()
    expect(await enroll(rig, enrollment(rig, decision, child, { timestamp: now - READ_PROOF_SKEW_MS - 1 }))).toMatchObject({ status: 403, text: 'the proof is stale' })
    expect(await enroll(rig, enrollment(rig, decision, child, { timestamp: now + READ_PROOF_SKEW_MS + 1_000 }))).toMatchObject({ status: 403, text: 'the proof is stale' })
    expect(await enroll(rig, enrollment(rig, decision, child, { signer: identity() }))).toMatchObject({ status: 403, text: 'the proof is not the node\'s signature' })
    const once = enrollment(rig, decision, child)
    expect((await enroll(rig, once)).status).toBe(200)
    expect(await enroll(rig, once)).toMatchObject({ status: 403, text: 'the proof was replayed' })
    // Another node's nonce of the same text is its own proof: the replay guard is one bucket per node.
    const sibling = await admit(rig)
    const sameText = enrollment(rig, sibling.decision, sibling.child, { nonce: (once.proof as { nonce: string }).nonce })
    expect((await enroll(rig, sameText)).status).toBe(200)
  })

  it('refuses a node that is not live on an open path', async () => {
    const rig = await granting()
    const { child, decision } = await admit(rig)
    const { delta } = decision.decision
    if (delta.kind !== 'admission.opened') throw new Error('the birth opened no admission')
    accepted(await rig.ctx.networkAuthority.apply({
      envelope: envelope(rig.networkId, (await rig.status()).revision, rig.root, withdraw(delta.admission.admissionId)),
    }))
    expect(await enroll(rig, enrollment(rig, decision, child))).toMatchObject({ status: 403, text: 'the node is not live on an open path' })
    expect(await grantsOf(rig.home)).toHaveLength(1)
  })

  it('answers an empty object in bypass mode and mints nothing', async () => {
    const rig = await granting({ serving: 'bypass' })
    const { child, decision } = await admit(rig)
    expect(await enroll(rig, enrollment(rig, decision, child))).toMatchObject({ status: 200, text: '{}' })
    expect(await grantsOf(rig.home)).toEqual([])
  })

  it('refuses what the request trust fence refuses, and admits the authorities the deployment declares', async () => {
    const rig = await granting({ connection: { trustedHosts: ['root.internal:8443'] } })
    const { child, decision } = await admit(rig)
    const origin = rig.origin as string
    const body = JSON.stringify(enrollment(rig, decision, child))
    expect(await raw(origin, 'POST', { ...JSON_HEADERS, host: 'evil.example' }, body)).toMatchObject({ status: 403, text: 'forbidden' })
    expect(await raw(origin, 'POST', { ...JSON_HEADERS, origin: 'http://evil.example' }, body)).toMatchObject({ status: 403, text: 'forbidden' })
    expect(await raw(origin, 'POST', { ...JSON_HEADERS, 'sec-fetch-site': 'same-origin' }, body)).toMatchObject({ status: 403, text: 'forbidden' })
    expect(await raw(origin, 'GET', JSON_HEADERS)).toMatchObject({ status: 403, text: 'method not allowed' })
    expect(await raw(origin, 'POST', { 'content-type': 'application/json' }, '')).toMatchObject({ status: 403, text: 'the enrollment request is malformed' })
    expect((await raw(origin, 'POST', { ...JSON_HEADERS, host: 'root.internal:8443' }, body)).status).toBe(200)
    // A Host that names no parsable authority is refused before any trust is consulted.
    const unparsable = { headers: { host: ':' } } as unknown as IncomingMessage
    expect(trustedEnrollRequest(unparsable, { isTrustedWebOrigin: () => true })).toBe(false)
    expect(trustedEnrollRequest({ headers: { host: '127.0.0.1:1' } } as unknown as IncomingMessage, undefined)).toBe(false)
  })

  it('serves nobody where the deployment mounts no trust fence, and none where it mounts no authentication', async () => {
    const bareHome = await temporary()
    const bare = await registered(bareHome, await boot(bareHome, { extra: WEBSERVER_ONLY, authority: { hostAccountId: 'uid:1000' } }))
    const { child, decision } = await admit(bare)
    const body = JSON.stringify(enrollment(bare, decision, child))
    // Without a connection service the deployment names no request trust fence, so the bootstrap route serves nobody.
    expect(await raw(bare.origin as string, 'POST', JSON_HEADERS, body)).toMatchObject({ status: 403, text: 'forbidden' })
    const fencedHome = await temporary()
    const fenced = await registered(fencedHome, await boot(fencedHome, {
      extra: WEBSERVER_ONLY,
      authority: { hostAccountId: 'uid:1000' },
      bind: (ctx) => { ctx.provide('connection', { isTrustedWebOrigin: () => true }) },
    }))
    const admitted = await admit(fenced)
    expect(await raw(fenced.origin as string, 'POST', JSON_HEADERS, JSON.stringify(enrollment(fenced, admitted.decision, admitted.child)))).toMatchObject({
      status: 403, text: 'authentication unavailable',
    })
    // A home that registered no network enrolls nobody, whatever it is asked.
    const unbound = await boot(await temporary(), { serving: 'bypass' })
    expect(await raw(`http://127.0.0.1:${String(unbound.webServer.port)}`, 'POST', JSON_HEADERS, body)).toMatchObject({
      status: 403, text: 'no root is registered here',
    })
  })

  it('answers a provider that cannot approve the Grant with a refusal, and mints nothing', async () => {
    const rig = await granting()
    const { child, decision } = await admit(rig)
    // A sealed provider approves no Grant that does not authorize: its first active Grant must be an owner's.
    const owner = (await grantsOf(rig.home)).find(grant => grant.name === 'owner')
    if (owner === undefined) throw new Error('the owner Grant is missing')
    await revokeAuthenticationGrant(owner.id, { dshHome: rig.home })
    expect(await enroll(rig, enrollment(rig, decision, child))).toMatchObject({ status: 403, text: 'enrollment unavailable' })
    expect(await grantsOf(rig.home)).toEqual([])
  })

  it('answers a provider that refuses the enrollment with a refusal, and mints nothing', async () => {
    const rig = await granting()
    const { child, decision } = await admit(rig)
    // A pending enrollment of the Grant's name under another key is a conflict the provider refuses; the route carries it no further.
    const pending = await rig.ctx.get('authentication')?.requestEnrollment({ name: controlGrantName(child.nodeId), kind: 'peer', publicKey: identity().publicKey })
    expect(pending).toMatchObject({ kind: 'accepted', value: { state: 'pending' } })
    expect(await enroll(rig, enrollment(rig, decision, child))).toMatchObject({ status: 403, text: 'enrollment unavailable' })
    const live = (await grantsOf(rig.home)).filter(grant => grant.name === controlGrantName(child.nodeId))
    expect(live).toEqual([])
  })

  it('is one effect of the authority: the route leaves with it', async () => {
    const rig = await granting()
    const { child, decision } = await admit(rig)
    const body = JSON.stringify(enrollment(rig, decision, child))
    expect((await raw(rig.origin as string, 'POST', JSON_HEADERS, body)).status).toBe(200)
    const row = [...rig.ctx.loader.entries()].find(entry => entry.options.name === '@deepseek-ai/dsh-network-authority')
    if (row?.fiber === undefined) throw new Error('the authority row has no fiber')
    await row.fiber.dispose()
    expect(rig.ctx.get('networkAuthority')).toBeUndefined()
    expect((await raw(rig.origin as string, 'POST', JSON_HEADERS, body)).status).toBe(404)
  })
})
