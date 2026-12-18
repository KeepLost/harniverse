/** Link fixtures of the peer-client suites: consenting keys and one scripted accepting endpoint that countersigns over loopback HTTP. */

import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { PEER_LINK_CONSENT_TTL_MS, acceptPeerLink, peerLinkMessage } from '@deepseek-ai/dsh-peer-protocol'
import type { IdentityKey, PeerHelloRequest, PeerInstanceId, PeerLink, PeerLinkConsent, PeerLinkProposal } from '@deepseek-ai/dsh-peer-protocol'

/** Canonical lowercase UUID, as every link and instance id is spelled. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/** One freshly generated P-256 identity key, in the shape the shared protocol signs and verifies with. */
export function linkKey(): IdentityKey {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return {
    publicKey: createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: async message => sign('sha256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  }
}

/**
 * One endpoint's consent to one link: both endpoints sign the same message, which names the proposing endpoint first.
 * @param key - the consenting endpoint's identity key.
 * @param linkId - the relation id both endpoints sign.
 * @param left - the endpoint that proposed the link.
 * @param right - the endpoint that accepted it.
 * @param signer - the endpoint consenting here, `left` or `right`.
 * @param now - the consenting clock, in epoch milliseconds.
 * @returns the consent, valid for the protocol's consent lifetime.
 */
export async function consentOf(
  key: IdentityKey, linkId: string, left: PeerInstanceId, right: PeerInstanceId, signer: PeerInstanceId, now: number,
): Promise<PeerLinkConsent> {
  const expiresAt = now + PEER_LINK_CONSENT_TTL_MS
  return {
    instanceId: signer, publicKey: key.publicKey, expiresAt,
    signature: await key.sign(peerLinkMessage(linkId, left, right, expiresAt)),
  }
}

/**
 * Build one open link both endpoints consented to.
 * @param left - the endpoint that proposed the link.
 * @param right - the endpoint that accepted it.
 * @param linkId - the relation id both signed.
 * @param now - the consenting clock, in epoch milliseconds.
 * @returns the open link.
 */
export async function linkBetween(left: PeerInstanceId, right: PeerInstanceId, linkId: string, now = Date.now()): Promise<PeerLink> {
  return acceptPeerLink(linkId,
    { instanceId: left, consent: await consentOf(linkKey(), linkId, left, right, left, now) },
    { instanceId: right, consent: await consentOf(linkKey(), linkId, left, right, right, now) }, new Date(now))
}

/** The countersignature answering one hello that carried a link; `undefined` answers without one. */
export type Countersign = (proposal: PeerLinkProposal, initiator: PeerInstanceId) => Promise<PeerLinkConsent | undefined>

/** One scripted accepting endpoint: the Grant exchange, `peer/challenge`, and a countersigning `peer/hello`. */
export class LinkTarget {
  readonly instanceId: PeerInstanceId
  readonly key = linkKey()
  /** Every request path received, in order. */
  readonly requests: string[] = []
  /** Every hello request received, in order. */
  readonly hellos: PeerHelloRequest[] = []
  /** Every `peer/challenge` nonce minted, in order. */
  readonly challenges: string[] = []
  /** Every countersignature returned, in order. */
  readonly counters: PeerLinkConsent[] = []
  /** Refuse a hello that carries no link with `PEER_LINK_REQUIRED`. */
  requireLink = false
  /** Refuse every hello with `PEER_LINK_REQUIRED`, whatever it carries. */
  refuseAlways = false
  /** Refuse a hello that resumes this link id with `PEER_LINK_CLOSED`, as an endpoint that revoked it does. */
  closedLink: string | undefined
  /** How a hello carrying a link is answered; the default countersigns it as given. */
  countersign: Countersign
  private readonly server: Server

  constructor(instanceId: PeerInstanceId) {
    this.instanceId = instanceId
    this.countersign = async (proposal, initiator) => await this.consent(proposal.linkId, initiator)
    this.server = createServer((req, response) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk) => { chunks.push(chunk as Buffer) })
      req.on('end', () => { void this.receive(req.url ?? '', Buffer.concat(chunks).toString(), response) })
    })
  }

  /** Start listening and return the reachable origin. */
  async start(): Promise<string> {
    await new Promise<void>((resolve) => { this.server.listen(0, '127.0.0.1', () => { resolve() }) })
    const address = this.server.address()
    if (address === null || typeof address === 'string') throw new Error('link target: no listen address')
    return `http://127.0.0.1:${String(address.port)}`
  }

  /** Stop the server. */
  async stop(): Promise<void> {
    await new Promise<void>((resolve) => { this.server.close(() => { resolve() }) })
  }

  /** The accepting endpoint's countersignature: the same message the initiator signed, which names the initiator first. */
  consent(linkId: string, initiator: PeerInstanceId): Promise<PeerLinkConsent> {
    return consentOf(this.key, linkId, initiator, this.instanceId, this.instanceId, Date.now())
  }

  private async receive(path: string, raw: string, response: ServerResponse): Promise<void> {
    this.requests.push(path)
    const json = (value: unknown): void => {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(value))
    }
    const iso = new Date(Date.now() + 60_000).toISOString()
    if (path === '/auth/enrollment') { json({ id: 'enr', state: 'pending' }); return }
    if (path === '/auth/enrollment/redeem') { json({ state: 'approved', grantId: 'grant-link' }); return }
    if (path === '/auth/challenge') { json({ id: 'cha', payload: 'c2lnbg', expiresAt: iso }); return }
    if (path === '/auth/token') { json({ accessToken: 'tok', expiresAt: iso }); return }
    const body = JSON.parse(raw || '{}') as { rpcId?: string; method?: string; payload?: { args?: { request?: unknown } } }
    if (body.method === 'peer/challenge') {
      const challenge = `nonce-${String(this.challenges.length + 1)}`
      this.challenges.push(challenge)
      json({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { challenge } } })
      return
    }
    if (body.method === 'peer/hello') {
      const request = body.payload?.args?.request as PeerHelloRequest
      this.hellos.push(request)
      const refuse = (reason: 'PEER_LINK_REQUIRED' | 'PEER_LINK_CLOSED'): void => {
        json({ type: 'server-response', rpcId: body.rpcId, result: { ok: false, error: {
          code: 'peer-failed', message: `peer: ${reason}`, details: { reason },
        } } })
      }
      // An endpoint that revoked a link refuses its own id, whatever else it would say.
      if (this.closedLink !== undefined && request.link?.linkId === this.closedLink) {
        refuse('PEER_LINK_CLOSED')
        return
      }
      if (this.refuseAlways || (this.requireLink && request.link === undefined)) {
        refuse('PEER_LINK_REQUIRED')
        return
      }
      const link = request.link === undefined ? undefined : await this.countersign(request.link, request.identity.instanceId)
      if (link !== undefined) this.counters.push(link)
      json({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: {
        instanceId: this.instanceId, displayName: 'Link target', platform: 'linux', arch: 'x64', version: '1',
        surface: { delegate: true, message: true, list: true, artifacts: true }, ...(link === undefined ? {} : { link }),
      } } })
    }
  }
}
