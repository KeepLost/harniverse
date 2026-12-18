/** Pairing orchestration: enroll, redeem the invitation, exchange, and verify `peer/hello` with its link proposal. */

import { createRequire } from 'node:module'
import { GrantAccess } from '@deepseek-ai/dsh-sdk-client'
import {
  PEER_ENROLLMENT_KIND,
  PeerError,
  acceptPeerLink,
  ensureInstanceIdentity,
  newPeerLinkId,
  peerGrantName,
  verifyPeerLinkConsent,
} from '@deepseek-ai/dsh-peer-protocol'
import type { PeerAdmission, PeerErrorReason, PeerHello, PeerInstanceId, PeerInvitePayload, PeerLink, PeerLinkConsent, PeerLinkProposal, PeerTarget } from '@deepseek-ai/dsh-peer-protocol'
import { peerCallGateFor } from './gate.ts'
import { ensurePeerIdentityKey } from './keys.ts'
import { provenHello, validatePeerHello, type ProvenHello } from './remote.ts'
import { pinnedFetchFor } from './transport.ts'
import { closePeerTargetLink, findPeerTarget, readPeerTargets, writePeerTargets } from './targets.ts'
import type { PeerPairingResult } from './types.ts'

const { version: CLIENT_VERSION } = createRequire(import.meta.url)('../package.json') as { version: string }

/** Inputs of one hello run against a target whose peer Grant already exists; the caller owns transport establishment. */
export interface AdmitOptions {
  /** Target identity the hello readback must confirm once an earlier pairing pinned it; a first pairing records whichever answers. */
  instanceId?: PeerInstanceId
  /** Display name recorded on the persisted target. */
  displayName: string
  /** Name of the target-side Grant the challenge exchange authenticates with. */
  grantName: string
  grantId: string
  /** Absolute initiator Harness home holding the identity, key, and target store. */
  home: string
  /** Origin the target resolves to for this run. */
  origin: string
  /** Fetch implementation bound to the transport; defaults to the global fetch. */
  fetch?: typeof globalThis.fetch
  /** Request timeout applied to each pairing call. */
  timeoutMs?: number
  /** Transport recorded on the persisted target. */
  transport: PeerTarget['transport']
}

/** One hello run's settled inputs, shared by the invitation and Grant-admitted pairings. */
interface HelloRun {
  /** Target identity the hello readback must confirm; absent when the run records whichever identity answers. */
  instanceId?: PeerInstanceId
  /** Display name chosen for the persisted target. */
  displayName: string
  /** Name of the target-side Grant the challenge exchange authenticates with. */
  grantName: string
  grantId: string
  /** Absolute initiator Harness home holding the identity, key, and target store. */
  home: string
  /** Origin the target resolves to for this run. */
  origin: string
  /** Bounded fetch implementation carrying every call of the exchange. */
  fetch: typeof globalThis.fetch
  /** Transport recorded on the persisted target. */
  transport: PeerTarget['transport']
  /** Creation time kept from the target's earlier record. */
  addedAt: string
  /** Origin recorded for a dialed transport; a remote-host transport records none and ignores it. */
  endpointOrigin: string
  /** Optional TLS certificate pin recorded on the persisted target. */
  tlsFingerprint?: string
  /** Declared admission channel of a first hello; absent means the invitation token. */
  pairedVia?: Extract<PeerAdmission, 'coordinator'>
  /** The target's owner invited this pairing: a stored closed link is then replaced by a new link both endpoints sign. */
  invited: boolean
}

/** Inputs of one pairing run; the caller owns transport establishment. */
export interface PairOptions {
  /** Decoded invitation payload from the pasted URI. */
  invite: PeerInvitePayload
  /** Absolute initiator Harness home holding the identity, key, and target store. */
  home: string
  /** Origin the invitation endpoint resolves to for this run: the direct origin, or `http://127.0.0.1:<forwardPort>` behind a tunnel. */
  origin: string
  /** Fetch implementation bound to the transport; defaults to the global fetch. */
  fetch?: typeof globalThis.fetch
  /** Request timeout applied to each pairing call. */
  timeoutMs?: number
  /** Transport recorded on the persisted target; defaults to a direct dial. */
  transport?: PeerTarget['transport']
}

/**
 * Run one complete pairing against the invitation's target.
 * @param options - invitation, home, transport, and limits.
 * @returns the verified readback, Grant id, and persisted target record.
 * @throws a {@link PeerError} with a closed reason at each failed stage.
 */
export async function pairWithPeer(options: PairOptions): Promise<PeerPairingResult> {
  const { invite, home } = options
  const timeout = options.timeoutMs ?? 30_000
  const origin = options.origin
  const fetchImpl = bounded(pinnedFetchFor(invite.tlsFingerprint, origin,
    options.fetch ?? ((input, init) => globalThis.fetch(input, init))), timeout)
  const identity = await ensureInstanceIdentity(home)
  const key = await ensurePeerIdentityKey(home)
  const grantName = peerGrantName(identity.instanceId)

  const paired = findPeerTarget(await readPeerTargets(home), invite.instanceId)
  const addedAt = paired?.addedAt ?? new Date().toISOString()
  let grantId: string
  if (paired?.status === 'active') {
    grantId = paired.grantId
  } else {
    const enrollment = await postJson(fetchImpl, origin, '/auth/enrollment', {
      name: grantName,
      kind: PEER_ENROLLMENT_KIND,
      publicKey: key.publicKey,
    }, 'ENROLLMENT_REJECTED') as { id?: string; state?: string }
    if (typeof enrollment.id !== 'string' || enrollment.state !== 'pending') throw new PeerError('ENROLLMENT_REJECTED')
    const redemption = await postJson(fetchImpl, origin, '/auth/enrollment/redeem', {
      id: enrollment.id,
      invitation: invite.token,
    }, 'REDEEM_REJECTED') as { state?: string; grantId?: string }
    if (redemption.state !== 'approved' || typeof redemption.grantId !== 'string') throw new PeerError('REDEEM_REJECTED')
    grantId = redemption.grantId
  }

  return await helloAndRecord({
    instanceId: invite.instanceId,
    displayName: invite.displayName,
    grantName,
    grantId,
    home,
    origin,
    fetch: fetchImpl,
    transport: options.transport ?? { kind: 'direct' },
    addedAt,
    // The invitation's origin stays the recorded endpoint even when this run dialed a tunnel to reach it.
    endpointOrigin: invite.endpoint.origin,
    ...(invite.tlsFingerprint !== undefined && { tlsFingerprint: invite.tlsFingerprint }),
    invited: true,
  })
}

/**
 * Complete one pairing against a target whose peer Grant was admitted out of band,
 * declaring that admission on the first hello and persisting the target record.
 * @param options - pinned identity when one exists, Grant, home, transport, and limits.
 * @returns the verified readback, Grant id, and persisted target record.
 * @throws a {@link PeerError} with a closed reason at each failed stage.
 */
export async function pairWithGrant(options: AdmitOptions): Promise<PeerPairingResult> {
  const home = options.home
  const paired = options.instanceId === undefined ? undefined : findPeerTarget(await readPeerTargets(home), options.instanceId)
  return await helloAndRecord({
    ...options,
    pairedVia: 'coordinator',
    addedAt: paired?.addedAt ?? new Date().toISOString(),
    endpointOrigin: options.origin,
    fetch: bounded(pinnedFetchFor(undefined, options.origin,
      options.fetch ?? ((input, init) => globalThis.fetch(input, init))), options.timeoutMs ?? 30_000),
    invited: false,
  })
}

/**
 * Run one challenge/hello exchange and persist the confirmed target record.
 * The link follows the hello handshake: a stored link resumes under its own id with a fresh consent of this end, a governed
 * home without one mints the link it proposes, and every other hello is legacy. A new link is handed to the home's gate
 * once it is stored.
 * @param run - Grant, identity, transport, and limits of the exchange.
 * @returns the verified readback, Grant id, and persisted target record.
 * @throws a {@link PeerError} with `IDENTITY_MISMATCH` when the readback names another instance; with `PEER_LINK_CLOSED`
 *   when the stored link is closed; with `HELLO_REJECTED` when the target does not countersign a proposed link.
 */
async function helloAndRecord(run: HelloRun): Promise<PeerPairingResult> {
  const { home, origin, grantId } = run
  const identity = await ensureInstanceIdentity(home)
  const key = await ensurePeerIdentityKey(home)
  const targets = await readPeerTargets(home)
  const stored = run.instanceId === undefined ? undefined : findPeerTarget(targets, run.instanceId)
  const storedLink = stored?.link
  // An owner-invited pairing of a revoked link proposes a new link both endpoints sign again; nothing else reopens one.
  if (storedLink?.state === 'closed' && !run.invited) throw new PeerError('PEER_LINK_CLOSED')
  const access = new GrantAccess({ origin, grantId,
    signChallenge: payload => key.signChallenge(payload), fetch: run.fetch })
  let exchange: ProvenHello
  try {
    exchange = await provenHello(access, origin, {
      instanceId: identity.instanceId,
      displayName: identity.displayName,
      platform: identity.platform,
      arch: identity.arch,
      version: CLIENT_VERSION,
    }, key, {
      ...(run.pairedVia === undefined ? {} : { pairedVia: run.pairedVia }),
      ...(run.instanceId === undefined ? {} : { link: { targetInstanceId: run.instanceId, ...linkIdOf(home, stored, run.invited) } }),
    })
  } catch (error) {
    if (!(error instanceof PeerError) || error.reason !== 'PEER_LINK_CLOSED' || stored === undefined || storedLink?.state !== 'open') throw error
    try {
      // The accepting endpoint closed the link this end still held open; its refusal is the only notice there is.
      await closePeerTargetLink(home, stored.targetInstanceId, storedLink.right, new Date())
    } catch {
      // The stored link then stays as it is: the refusal itself already keeps every later call from being sent.
    }
    throw error
  }
  const { readback, proposal } = exchange
  const hello = validatePeerHello(readback)
  if (run.instanceId !== undefined && hello.instanceId !== run.instanceId) throw new PeerError('IDENTITY_MISMATCH')

  const established = linkOf(identity.instanceId, hello, proposal)
  const target: PeerTarget = {
    targetInstanceId: hello.instanceId,
    // An invitation pairing records the name the target reports now; a Grant-admitted pairing records the name its provisioner chose.
    displayName: run.pairedVia === undefined ? hello.displayName : run.displayName,
    ...(run.transport.kind === 'remote-host' ? {} : { endpoint: { origin: run.endpointOrigin } }),
    transport: run.transport,
    grantName: run.grantName,
    grantId,
    ...(run.tlsFingerprint === undefined ? {} : { tlsFingerprint: run.tlsFingerprint }),
    status: 'active',
    addedAt: run.addedAt,
    ...(established === undefined ? {} : { link: established.link }),
  }
  await writePeerTargets(home, [...targets.filter(entry => entry.targetInstanceId !== hello.instanceId), target])
  if (established !== undefined && stored?.link?.linkId !== established.link.linkId) {
    try {
      await peerCallGateFor(home)?.linkOpened?.(established.link, established.counter)
    } catch {
      // The link is durable on both sides; only its registration at the root failed, which the gate records itself.
    }
  }
  return { hello, grantId, target }
}

/**
 * Decide which link id one hello proposes.
 * @param home - the initiating Harness home, whose gate decides whether a link is required.
 * @param stored - the target record already stored for the instance the hello expects, when it holds one.
 * @param invited - whether the target's owner invited this pairing, the only way a closed link is replaced.
 * @returns the stored open link's own id, a minted id for an invited replacement or a governed home that holds none,
 *   or no id for a legacy hello.
 */
function linkIdOf(home: string, stored: PeerTarget | undefined, invited: boolean): { readonly linkId?: string } {
  if (stored?.link !== undefined) return stored.link.state === 'open' ? { linkId: stored.link.linkId } : invited ? { linkId: newPeerLinkId() } : {}
  return peerCallGateFor(home)?.linkRequired === true ? { linkId: newPeerLinkId() } : {}
}

/**
 * Complete the link the accepted hello proposed, verifying the target's countersignature against the proposed link id,
 * the expected instance, and the same endpoints.
 * @param self - this endpoint, the one that proposed.
 * @param hello - the validated readback naming the accepting endpoint.
 * @param proposal - the link proposal the accepted hello carried.
 * @returns the open link both endpoints consented to, beside the target's countersignature; `undefined` for a legacy hello.
 * @throws a {@link PeerError} with `HELLO_REJECTED` when the readback countersigns nothing or anything but the proposal.
 */
function linkOf(
  self: PeerInstanceId,
  hello: PeerHello,
  proposal: PeerLinkProposal | undefined,
): { readonly link: PeerLink; readonly counter: PeerLinkConsent } | undefined {
  if (proposal === undefined) return undefined
  let counter: PeerLinkConsent
  try {
    counter = verifyPeerLinkConsent(hello.link, {
      linkId: proposal.linkId, left: self, right: hello.instanceId, instanceId: hello.instanceId,
    }, Date.now())
  } catch {
    // A missing, malformed, foreign, or stale countersignature is the only throw this catches; nothing of it is stored.
    throw new PeerError('HELLO_REJECTED', 'the target did not countersign the proposed link')
  }
  return {
    link: acceptPeerLink(proposal.linkId,
      { instanceId: self, consent: proposal.consent }, { instanceId: hello.instanceId, consent: counter }, new Date()),
    counter,
  }
}

/** Post one JSON body and decode a JSON response, mapping rejection statuses to one closed reason.
 * @param fetchImpl - transport fetch.
 * @param origin - exact target origin.
 * @param path - absolute API path.
 * @param body - JSON request body value.
 * @param rejection - closed reason reported when the endpoint answers with a non-2xx status.
 * @returns the decoded response body.
 */
async function postJson(
  fetchImpl: typeof globalThis.fetch,
  origin: string,
  path: string,
  body: unknown,
  rejection: PeerErrorReason,
): Promise<unknown> {
  let response: Response
  try {
    response = await fetchImpl(`${origin}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  } catch (error) {
    throw new PeerError('TRANSPORT_FAILED', failureName(error, 'request failed'))
  }
  if (!response.ok) throw new PeerError(rejection, `HTTP ${String(response.status)}`)
  try {
    return await response.json()
  } catch {
    throw new PeerError('TRANSPORT_FAILED', 'non-JSON response')
  }
}

/** Non-secret failure classification for a transport throw.
 * @param error - the thrown failure.
 * @param label - fixed label for non-Error throws.
 * @returns the error's constructor name, or the fixed label.
 */
/** Non-secret failure classification for a transport throw.
 * @param error - the thrown failure.
 * @param label - fixed label for non-Error throws.
 * @returns the error's constructor name, or the fixed label.
 */
function failureName(error: unknown, label: string): string {
  // fetch failures are Error instances; the label names the impossible throw.
  /* v8 ignore next -- non-Error transport throws are unreachable through Node fetch */
  return error instanceof Error ? error.name : label
}

/** Wrap one fetch with a per-call timeout.
 * @param fetchImpl - transport fetch.
 * @param timeoutMs - per-call timeout.
 * @returns the wrapped fetch.
 */
function bounded(fetchImpl: typeof globalThis.fetch, timeoutMs: number): typeof globalThis.fetch {
  return (input, init) => fetchImpl(input, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  })
}
