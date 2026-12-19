/** Authenticated peer Remote calls: the envelope behind the sending-side gate, proofs, and the delegation operations. */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { GrantAccess } from '@deepseek-ai/dsh-sdk-client'
import {
  PeerError,
  consentToPeerLink,
  isPeerUseMethod,
  newPeerLinkId,
  peerHelloMessage,
  peerRequestMessage,
  peerUseResource,
} from '@deepseek-ai/dsh-peer-protocol'
import type { PeerAdmission, PeerErrorReason, PeerEventFrame, PeerDownloadResult, PeerHello, PeerInstanceId, PeerLinkProposal, PeerRequestProof, PeerRunResult, PeerSessionSummary, PeerSubscribeResult, PeerSurface, PeerSurfaceResult, PeerTarget, PeerUploadAppendResult, PeerUploadBeginResult, PeerUploadRef, PeerUseMethod } from '@deepseek-ai/dsh-peer-protocol'
import { peerCallGateFor } from './gate.ts'
import { pinnedFetchFor } from './transport.ts'
import type { PeerKeyMaterial } from './keys.ts'

/** Inputs of one Remote call run; the caller owns transport establishment. */
export interface PeerCallOptions {
  /** The paired target record carrying the Grant identity. */
  target: PeerTarget
  /** Absolute initiator Harness home holding the identity key. */
  home: string
  /** Origin the target endpoint resolves to for this run: the direct origin, or `http://127.0.0.1:<forwardPort>` behind a tunnel. */
  origin: string
  /** Fetch implementation bound to the transport; defaults to the global fetch. */
  fetch?: typeof globalThis.fetch
  /** Request timeout applied to each Remote call. */
  timeoutMs?: number
}

/** The initiator's resolved call identity: home key plus its instance anchor. */
export interface PeerCallIdentity {
  instanceId: PeerInstanceId
  key: PeerKeyMaterial
}

/**
 * Flatten one {@link PeerError} into the shared non-secret failure wording
 * (`peer call failed (REASON)` plus the optional detail), for callers that
 * surface wire failures as ordinary errors.
 * @param error - the thrown peer failure.
 * @returns the human-readable one-line message.
 */
export function peerFailureMessage(error: PeerError): string {
  const detail = error.message.slice(`peer: ${error.reason}`.length).replace(/^ \(|\)$/g, '')
  return `peer call failed (${error.reason})${detail === '' ? '' : `: ${detail}`}`
}

/**
 * Mint one single-use nonce-bound request proof.
 * @param identity - the initiator's key and instance anchor.
 * @returns the signed proof for the next Remote call.
 */
export async function requestProofFor(identity: PeerCallIdentity): Promise<PeerRequestProof> {
  const timestamp = Date.now()
  const nonce = randomBytes(16).toString('base64url')
  const message = peerRequestMessage(identity.instanceId, timestamp, nonce)
  return { instanceId: identity.instanceId, timestamp, nonce, signature: await identity.key.signChallenge(message) }
}

/**
 * Build one Grant-backed transport for a stored target.
 * @param options - target, origin, and limits.
 * @param key - the initiator's signing identity.
 * @returns the authenticated transport.
 */
export function accessFor(options: PeerCallOptions, key: PeerKeyMaterial): GrantAccess {
  const timeout = options.timeoutMs ?? 30_000
  const fetchImpl = bounded(pinnedFetchFor(options.target.tlsFingerprint, options.origin,
    options.fetch ?? ((input, init) => globalThis.fetch(input, init))), timeout)
  return new GrantAccess({ origin: options.origin, grantId: options.target.grantId,
    signChallenge: payload => key.signChallenge(payload), fetch: fetchImpl })
}

/**
 * Call one peer Remote method through the authenticated Connection RPC envelope.
 * A business use passes the sending-side funnel first; pairing (`challenge`, `hello`) is sent as it is given.
 * @param access - the target's Grant-backed transport.
 * @param options - the call's target record and home; the origin is read from here.
 * @param method - Remote method name in the `peer` namespace.
 * @param args - the method's single argument value.
 * @returns the method's response value.
 * @throws a {@link PeerError} carrying the server's closed reason, or `TRANSPORT_FAILED`/`HELLO_REJECTED` for transport faults;
 *   for a business use also {@link admitUse}'s `LINK_REQUIRED`, `PEER_LINK_CLOSED`, `GOVERNANCE_DENIED`, or
 *   `AUTHORITY_UNAVAILABLE`.
 */
export async function callPeerRemote(access: GrantAccess, options: PeerCallOptions, method: string, args: unknown): Promise<unknown> {
  const sent = isPeerUseMethod(method) ? await admitUse(options, method, args) : args
  return await sendPeerCall(access, options.origin, method, sent)
}

/**
 * The sending-side funnel of one business use, the one place a governed home decides it.
 * A target without a link passes an ungoverned home through unchanged and refuses a governed one; a closed link refuses
 * every home; a governed home obtains the root's permit for the use and attaches it to the request.
 * @param options - the call's target record and home.
 * @param method - the business method.
 * @param args - the method's single argument value, carrying the request under `request`.
 * @returns the argument value to send: unchanged, or the request carrying its permit.
 * @throws a {@link PeerError} with `LINK_REQUIRED` when a governed home holds no link for the target; with
 *   `PEER_LINK_CLOSED` when the stored link is closed; and the gate's own `GOVERNANCE_DENIED` or `AUTHORITY_UNAVAILABLE`.
 */
async function admitUse(options: PeerCallOptions, method: PeerUseMethod, args: unknown): Promise<unknown> {
  const { target } = options
  const gate = peerCallGateFor(options.home)
  if (target.link === undefined) {
    if (gate?.linkRequired === true) throw new PeerError('LINK_REQUIRED')
    return args
  }
  if (target.link.state === 'closed') throw new PeerError('PEER_LINK_CLOSED')
  if (gate === undefined) return args
  const { request } = args as { request: Record<string, unknown> }
  const { proof: _proof, permit: _permit, ...business } = request
  const permit = await gate.authorize({ target, method, resource: peerUseResource(method, business) })
  return { request: { ...request, permit } }
}

/**
 * Send one peer Remote method through the authenticated Connection RPC envelope.
 * @param access - the target's Grant-backed transport.
 * @param origin - exact target origin.
 * @param method - Remote method name in the `peer` namespace.
 * @param args - the method's single argument value.
 * @returns the method's response value.
 * @throws a {@link PeerError} carrying the server's closed reason, or `TRANSPORT_FAILED`/`HELLO_REJECTED` for transport faults.
 */
async function sendPeerCall(access: GrantAccess, origin: string, method: string, args: unknown): Promise<unknown> {
  const rpcId = randomUUID()
  let response: Response
  try {
    response = await access.fetch(`${origin}/api/peer/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: `peer/${method}`, payload: { args } }),
    })
  } catch (error) {
    // The Grant's challenge/token exchange rejects revoked grants with a raw
    // sdk-client Error; surface the closed re-pair guidance instead.
    if (error instanceof Error && error.message.startsWith('GrantAccess:')) {
      throw new PeerError('EXCHANGE_FAILED', 'grant rejected; remove the stale target record and re-pair with a fresh invitation')
    }
    // A transport-level throw (refused connection, DNS, abort) names the same
    // family as an HTTP-level fault so callers classify reachability once.
    const detail = error instanceof Error ? error.message : String(error)
    throw method === 'hello' ? new PeerError('HELLO_REJECTED', detail) : new PeerError('TRANSPORT_FAILED', detail)
  }
  const transportFault = (detail: string): PeerError =>
    method === 'hello' ? new PeerError('HELLO_REJECTED', detail) : new PeerError('TRANSPORT_FAILED', detail)
  if (!response.ok) throw transportFault(`HTTP ${String(response.status)}`)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw transportFault('non-JSON response')
  }
  const record = body as { type?: unknown; rpcId?: unknown; result?: { ok?: unknown; value?: unknown; error?: { message?: unknown } } }
  if (record.type !== 'server-response' || record.rpcId !== rpcId || record.result?.ok !== true) {
    throw peerErrorOf(record.result?.error, method)
  }
  return record.result.value
}

/**
 * Classify one wire error into the closed peer reason.
 * @param error - the envelope's error diagnostic, when present.
 * @param method - the called method, for the fallback reason.
 * @returns the matching {@link PeerError}, or a generic rejection for the method family.
 */
function peerErrorOf(error: unknown, method: string): PeerError {
  if (typeof error === 'object' && error !== null) {
    const record = error as { code?: unknown; details?: { reason?: unknown }; message?: unknown }
    if (record.code === 'peer-failed' && typeof record.details?.reason === 'string'
      && /^([A-Z_]+)$/.test(record.details.reason)) {
      return new PeerError(record.details.reason as PeerErrorReason)
    }
    if (typeof record.message === 'string') {
      const match = /^peer: ([A-Z_]+)/.exec(record.message)
      if (match !== null) return new PeerError(match[1] as PeerErrorReason)
    }
  }
  return method === 'hello' ? new PeerError('HELLO_REJECTED') : new PeerError('TRANSPORT_FAILED', 'call rejected')
}

/** What one hello run may propose as a bilateral link. */
export interface PeerHelloLink {
  /** The instance a proposed link binds as its accepting endpoint; a hello that expects no identity cannot bind a consent. */
  readonly targetInstanceId: PeerInstanceId
  /** The link id to propose now: a stored link's own, or a freshly minted one; absent for a legacy first hello. */
  readonly linkId?: string
}

/** Inputs of one hello run beyond the identity it asserts. */
export interface PeerHelloOptions {
  /** Declared admission channel of a first hello; omitted for the invitation flow. */
  readonly pairedVia?: Extract<PeerAdmission, 'coordinator'>
  /** The link this hello may propose; absent when the run records whichever identity answers. */
  readonly link?: PeerHelloLink
}

/** Outcome of one hello exchange: the target's readback beside the link proposal the accepted hello carried. */
export interface ProvenHello {
  /** The target's untrusted readback. */
  readonly readback: unknown
  /** The link proposal the accepted hello carried; absent for an accepted legacy hello. */
  readonly proposal?: PeerLinkProposal
}

/** Build one link proposal: the link id under this endpoint's fresh consent.
 * @param key - this endpoint's identity key.
 * @param self - this endpoint, the one that proposes.
 * @param other - the endpoint that accepts.
 * @param linkId - the relation id both endpoints sign.
 * @returns the proposal the hello carries.
 */
async function proposalOf(key: PeerKeyMaterial, self: PeerInstanceId, other: PeerInstanceId, linkId: string): Promise<PeerLinkProposal> {
  return { linkId, consent: await consentToPeerLink(key, linkId, self, other, self, Date.now()) }
}

/**
 * Run the challenge/hello proof exchange against one paired target.
 * A hello given a link id proposes it at once. A legacy hello refused with `PEER_LINK_REQUIRED` is retried once behind a
 * fresh challenge with a minted link id, so one run performs at most two challenge/hello exchanges; a run that expects no
 * particular identity cannot bind a consent and surfaces the refusal as it came.
 * @param access - the target's Grant-backed transport.
 * @param origin - exact target origin.
 * @param identity - the initiator's self-asserted identity.
 * @param key - the initiator's signing identity.
 * @param options - the declared admission channel and the link this hello may propose.
 * @returns the target's readback beside the link proposal the accepted hello carried.
 */
export async function provenHello(
  access: GrantAccess,
  origin: string,
  identity: Record<string, string>,
  key: PeerKeyMaterial,
  options: PeerHelloOptions = {},
): Promise<ProvenHello> {
  const self = identity.instanceId as PeerInstanceId
  const hello = async (link: PeerHelloLink | undefined): Promise<ProvenHello> => {
    const { challenge } = await sendPeerCall(access, origin, 'challenge', {}) as { challenge: string }
    let proposal: PeerLinkProposal | undefined
    if (link !== undefined && link.linkId !== undefined) proposal = await proposalOf(key, self, link.targetInstanceId, link.linkId)
    const readback = await sendPeerCall(access, origin, 'hello', { request: {
      challenge,
      identity,
      proof: { publicKey: key.publicKey, signature: await key.signChallenge(peerHelloMessage(self, challenge)) },
      ...(options.pairedVia === undefined ? {} : { pairedVia: options.pairedVia }),
      ...(proposal === undefined ? {} : { link: proposal }),
    } })
    return proposal === undefined ? { readback } : { readback, proposal }
  }
  const link = options.link
  if (link !== undefined && link.linkId !== undefined) return await hello(link)
  try {
    return await hello(undefined)
  } catch (error) {
    if (!(error instanceof PeerError) || error.reason !== 'PEER_LINK_REQUIRED' || link === undefined) throw error
    return await hello({ targetInstanceId: link.targetInstanceId, linkId: newPeerLinkId() })
  }
}

/**
 * Validate one hello readback value.
 * @param value - untrusted wire value.
 * @returns the validated readback.
 * @throws a {@link PeerError} with `HELLO_REJECTED` for a malformed readback.
 */
export function validatePeerHello(value: unknown): PeerHello {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new PeerError('HELLO_REJECTED')
  const record = value as Record<string, unknown>
  if (typeof record.instanceId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(record.instanceId)
    || typeof record.displayName !== 'string' || record.displayName.length === 0 || record.displayName.length > 64
    || typeof record.platform !== 'string' || typeof record.arch !== 'string' || typeof record.version !== 'string') {
    throw new PeerError('HELLO_REJECTED')
  }
  const surface = record.surface
  if (typeof surface !== 'object' || surface === null || Array.isArray(surface)) throw new PeerError('HELLO_REJECTED')
  const surfaceRecord = surface as Record<string, unknown>
  if (typeof surfaceRecord.delegate !== 'boolean' || typeof surfaceRecord.message !== 'boolean'
    || typeof surfaceRecord.list !== 'boolean') {
    throw new PeerError('HELLO_REJECTED')
  }
  return record as unknown as PeerHello
}

/**
 * Validate one run-result readback value.
 * @param value - untrusted wire value.
 * @returns the validated run result.
 * @throws a {@link PeerError} with `TRANSPORT_FAILED` for malformed readbacks.
 */
export function validateRunResult(value: unknown): PeerRunResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new PeerError('TRANSPORT_FAILED', 'malformed run result')
  const record = value as Record<string, unknown>
  if (typeof record.sessionId !== 'string' || record.sessionId.length === 0 || record.sessionId.length > 80
    || typeof record.messageId !== 'string' || record.messageId.length === 0
    || (record.state !== 'settled' && record.state !== 'running')) {
    throw new PeerError('TRANSPORT_FAILED', 'malformed run result')
  }
  if ((record.reply !== undefined && typeof record.reply !== 'string')
    || (record.endReason !== undefined && typeof record.endReason !== 'string')) {
    throw new PeerError('TRANSPORT_FAILED', 'malformed run result')
  }
  return value as unknown as PeerRunResult
}

/**
 * Validate one sessions readback value.
 * @param value - untrusted wire value.
 * @returns the validated summaries.
 * @throws a {@link PeerError} with `TRANSPORT_FAILED` for malformed readbacks.
 */
export function validateSessionSummaries(value: unknown): PeerSessionSummary[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || !Array.isArray((value as { sessions?: unknown }).sessions)) {
    throw new PeerError('TRANSPORT_FAILED', 'malformed sessions result')
  }
  for (const entry of (value as { sessions: unknown[] }).sessions) {
    const record = entry as Record<string, unknown>
    if (typeof record.sessionId !== 'string' || typeof record.createdAt !== 'string' || typeof record.lastActivityAt !== 'string'
      || typeof record.label !== 'string' || (record.state !== 'running' && record.state !== 'idle' && record.state !== 'ended')) {
      throw new PeerError('TRANSPORT_FAILED', 'malformed sessions result')
    }
  }
  return (value as { sessions: PeerSessionSummary[] }).sessions
}

/**
 * Start one delegated session on a paired target and await its first settlement.
 * @param options - target, home, origin, and limits.
 * @param identity - the initiator's resolved call identity.
 * @param prompt - initial user prompt.
 * @param extras - optional working directory, agent profile, settlement budget, and local artifacts.
 * @returns the run result naming the minted session.
 */
export async function runPeerDelegate(
  options: PeerCallOptions,
  identity: PeerCallIdentity,
  prompt: string,
  extras: { cwd?: string; profile?: string; timeoutMs?: number; files?: readonly PeerLocalFile[] } = {},
): Promise<PeerRunResult> {
  const access = accessFor(options, identity.key)
  const uploads = await stagePeerFiles(options, identity, access, extras.files)
  const proof = await requestProofFor(identity)
  const value = await callPeerRemote(access, options, 'delegate', { request: { proof, prompt,
    ...extras.cwd === undefined ? {} : { cwd: extras.cwd },
    ...extras.profile === undefined ? {} : { profile: extras.profile },
    ...extras.timeoutMs === undefined ? {} : { timeoutMs: extras.timeoutMs },
    ...uploads === undefined ? {} : { uploads } } })
  return validateRunResult(value)
}

/**
 * Deliver the next turn into one session the initiator owns on the target.
 * @param options - target, home, origin, and limits.
 * @param identity - the initiator's resolved call identity.
 * @param sessionId - the initiator's own delegated session.
 * @param prompt - user prompt for the next turn.
 * @param timeoutMs - optional settlement budget.
 * @param files - optional local artifacts to deliver with the prompt.
 * @returns the run result of the delivered turn.
 */
export async function runPeerFollowup(
  options: PeerCallOptions,
  identity: PeerCallIdentity,
  sessionId: string,
  prompt: string,
  timeoutMs?: number,
  files?: readonly PeerLocalFile[],
): Promise<PeerRunResult> {
  const access = accessFor(options, identity.key)
  const uploads = await stagePeerFiles(options, identity, access, files)
  const proof = await requestProofFor(identity)
  const value = await callPeerRemote(access, options, 'followup', { request: { proof, sessionId, prompt,
    ...timeoutMs === undefined ? {} : { timeoutMs },
    ...uploads === undefined ? {} : { uploads } } })
  return validateRunResult(value)
}

/** Stage local artifacts when a call carries any; `undefined` keeps the payload artifact-free.
 * @param options - target, home, origin, and limits.
 * @param identity - the initiator's resolved call identity.
 * @param access - the already-built transport for staging calls.
 * @param files - the call's local artifacts, if any.
 * @returns upload references in delivery order, or `undefined` when none.
 */
async function stagePeerFiles(
  options: PeerCallOptions,
  identity: PeerCallIdentity,
  access: GrantAccess,
  files: readonly PeerLocalFile[] | undefined,
): Promise<PeerUploadRef[] | undefined> {
  if (files === undefined || files.length === 0) return undefined
  const uploads: PeerUploadRef[] = []
  for (const file of files) {
    const sha256 = createHash('sha256').update(file.data).digest('base64url')
    const proof = await requestProofFor(identity)
    const begin = await callPeerRemote(access, options, 'upload', { request: { proof, manifest: {
      name: file.name,
      ...file.mediaType === undefined ? {} : { mediaType: file.mediaType },
      bytes: file.data.byteLength,
      sha256,
    } } }) as PeerUploadBeginResult
    if (typeof begin.uploadId !== 'string' || !Number.isInteger(begin.maxChunkBytes) || begin.maxChunkBytes < 1) {
      throw new PeerError('TRANSPORT_FAILED', 'malformed upload begin result')
    }
    const chunkBytes = Math.min(PEER_UPLOAD_CHUNK_BYTES, begin.maxChunkBytes)
    for (let offset = 0; offset < file.data.byteLength; offset += chunkBytes) {
      const chunk = file.data.subarray(offset, Math.min(offset + chunkBytes, file.data.byteLength))
      const appendProof = await requestProofFor(identity)
      const outcome = await callPeerRemote(access, options, 'append', { request: {
        proof: appendProof,
        uploadId: begin.uploadId,
        offset,
        dataBase64: Buffer.from(chunk).toString('base64'),
      } }) as PeerUploadAppendResult
      if (outcome.received !== Math.min(offset + chunkBytes, file.data.byteLength)) {
        throw new PeerError('TRANSPORT_FAILED', 'append lost bytes')
      }
    }
    uploads.push({ uploadId: begin.uploadId, sha256 })
  }
  return uploads
}

/**
 * Read one owned turn's settlement on a paired target without a new prompt.
 * @param options - target, home, origin, and limits.
 * @param identity - the initiator's resolved call identity.
 * @param sessionId - the initiator's own delegated session.
 * @param messageId - the accepted turn whose settlement is read.
 * @returns the observed run result.
 */
export async function runPeerResult(
  options: PeerCallOptions,
  identity: PeerCallIdentity,
  sessionId: string,
  messageId: string,
): Promise<PeerRunResult> {
  const access = accessFor(options, identity.key)
  const proof = await requestProofFor(identity)
  const value = await callPeerRemote(access, options, 'result', { request: { proof, sessionId, messageId } })
  return validateRunResult(value)
}

/**
 * Enumerate the initiator's own delegated sessions on a paired target.
 * @param options - target, home, origin, and limits.
 * @param identity - the initiator's resolved call identity.
 * @returns the caller's session summaries, newest activity first.
 */
export async function runPeerSessions(options: PeerCallOptions, identity: PeerCallIdentity): Promise<PeerSessionSummary[]> {
  const access = accessFor(options, identity.key)
  const proof = await requestProofFor(identity)
  const value = await callPeerRemote(access, options, 'sessions', { request: { proof } })
  return validateSessionSummaries(value)
}

/**
 * Cancel the current turn of one session the initiator owns on a paired target.
 * @param options - target, home, origin, and limits.
 * @param identity - the initiator's resolved call identity.
 * @param sessionId - the initiator's own delegated session.
 * @returns the cancelled turn's terminal state.
 */
export async function runPeerCancel(options: PeerCallOptions, identity: PeerCallIdentity, sessionId: string): Promise<PeerRunResult> {
  const access = accessFor(options, identity.key)
  const proof = await requestProofFor(identity)
  const value = await callPeerRemote(access, options, 'cancel', { request: { proof, sessionId } })
  return validateRunResult(value)
}

/**
 * Request one surface change on a paired target.
 * @param options - target, home, origin, and limits.
 * @param identity - the initiator's resolved call identity.
 * @param surface - complete desired surface; a pure narrowing commits immediately, any widening awaits owner approval.
 * @returns the surface in force and whether the desire is pending owner approval.
 */
export async function runPeerSurface(
  options: PeerCallOptions,
  identity: PeerCallIdentity,
  surface: PeerSurface,
): Promise<PeerSurfaceResult> {
  const access = accessFor(options, identity.key)
  const proof = await requestProofFor(identity)
  const value = await callPeerRemote(access, options, 'surface', { request: { proof, surface } })
  return validateSurfaceResult(value)
}

/** One local artifact to deliver with a peer message. */
export interface PeerLocalFile {
  /** Display name recorded on the target; never a path there. */
  name: string
  /** Caller-declared media type recorded as given. */
  mediaType?: string
  /** Complete file bytes. */
  data: Uint8Array
}

/** Chunk size one upload loop carries per append call. */
const PEER_UPLOAD_CHUNK_BYTES = 512 * 1024

/**
 * Read one bounded workspace file from the caller's peer root on the target.
 * @param options - target, home, origin, and limits.
 * @param identity - the initiator's resolved call identity.
 * @param path - file path relative to the caller's peer root on the target.
 * @returns the file's name, digest, and complete bytes.
 */
export async function downloadPeerFile(
  options: PeerCallOptions,
  identity: PeerCallIdentity,
  path: string,
): Promise<PeerDownloadResult & { data: Uint8Array }> {
  const access = accessFor(options, identity.key)
  const proof = await requestProofFor(identity)
  const value = await callPeerRemote(access, options, 'download', { request: { proof, path } })
  return validatePeerDownloadResult(value)
}

/** Validate one workspace download readback and decode its bytes.
 * @param value - untrusted wire value.
 * @returns the file's name, digest, and decoded bytes.
 * @throws a {@link PeerError} with `TRANSPORT_FAILED` for malformed readbacks or a digest mismatch.
 */
function validatePeerDownloadResult(value: unknown): PeerDownloadResult & { data: Uint8Array } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PeerError('TRANSPORT_FAILED', 'malformed download result')
  }
  const record = value as Record<string, unknown>
  if (typeof record.name !== 'string' || record.name.length === 0 || record.name.length > 255
    || !Number.isInteger(record.bytes) || (record.bytes as number) < 0
    || typeof record.sha256 !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(record.sha256)
    || typeof record.dataBase64 !== 'string') {
    throw new PeerError('TRANSPORT_FAILED', 'malformed download result')
  }
  const decoded = Buffer.from(record.dataBase64, 'base64')
  if (decoded.toString('base64') !== record.dataBase64 || decoded.byteLength !== record.bytes) {
    throw new PeerError('TRANSPORT_FAILED', 'malformed download result')
  }
  const data = new Uint8Array(decoded)
  if (createHash('sha256').update(data).digest('base64url') !== record.sha256) {
    throw new PeerError('DIGEST_MISMATCH')
  }
  return { name: record.name, bytes: record.bytes, sha256: record.sha256, dataBase64: record.dataBase64, data }
}

/**
 * Mint one single-use event-stream token on a paired target.
 * @param options - target, home, origin, and limits.
 * @param identity - the initiator's resolved call identity.
 * @returns the stream token and the heartbeat cadence.
 */
export async function runPeerSubscribe(options: PeerCallOptions, identity: PeerCallIdentity): Promise<PeerSubscribeResult> {
  const access = accessFor(options, identity.key)
  const proof = await requestProofFor(identity)
  const value = await callPeerRemote(access, options, 'subscribe', { request: { proof } })
  return validateSubscribeResult(value)
}

/** Inputs of one event-stream run; the caller owns transport establishment. */
export interface PeerStreamOptions {
  /** The paired target record carrying the Grant identity and TLS pin. */
  target: PeerTarget
  /** Absolute initiator Harness home holding the identity key. */
  home: string
  /** Origin the target endpoint resolves to for this run. */
  origin: string
  /** Fetch implementation bound to the transport; defaults to the global fetch. */
  fetch?: typeof globalThis.fetch
  /** Abort ending the stream; the returned promise then resolves. */
  signal: AbortSignal
}

/**
 * Read one subscribed event stream until it ends or aborts. Frames are wake-up
 * signals only; settlements are confirmed through `peer/result`.
 * @param options - target, origin, fetch, and abort.
 * @param streamToken - the single-use token minted by `runPeerSubscribe`.
 * @param onFrame - sink for every validated push frame.
 * @throws a {@link PeerError} with `TRANSPORT_FAILED` for a refused stream or malformed frames.
 */
export async function openPeerEventStream(
  options: PeerStreamOptions,
  streamToken: string,
  onFrame: (frame: PeerEventFrame) => void,
): Promise<void> {
  const fetchImpl = pinnedFetchFor(options.target.tlsFingerprint, options.origin, options.fetch)
  let response: Response
  try {
    response = await fetchImpl(`${options.origin}/api/peer/events?token=${encodeURIComponent(streamToken)}`, {
      signal: options.signal,
      headers: { accept: 'text/event-stream' },
    })
  } catch (error) {
    if (options.signal.aborted) return
    throw new PeerError('TRANSPORT_FAILED', error instanceof Error ? error.message : String(error))
  }
  if (!response.ok || response.body === null) {
    throw new PeerError('TRANSPORT_FAILED', `event stream HTTP ${String(response.status)}`)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const chunk = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        boundary = buffer.indexOf('\n\n')
        const line = chunk.split('\n').find(candidate => candidate.startsWith('data: '))
        if (line === undefined) continue
        onFrame(parsePeerEventFrame(line.slice('data: '.length)))
      }
    }
  } catch (error) {
    if (options.signal.aborted) {
      try {
        await reader.cancel()
      } catch {
        // The abort already tore the stream down; cancelling a dead reader has no one left to tell.
      }
      return
    }
    throw error
  }
}

/**
 * Validate one subscribe readback value.
 * @param value - untrusted wire value.
 * @returns the validated subscribe result.
 * @throws a {@link PeerError} with `TRANSPORT_FAILED` for malformed readbacks.
 */
/** Validate one surface-change response from the wire.
 * @param value - untrusted wire value.
 * @returns the validated surface outcome.
 */
function validateSurfaceResult(value: unknown): PeerSurfaceResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new PeerError('INVALID_PAYLOAD')
  const record = value as Record<string, unknown>
  if (typeof record.pending !== 'boolean') throw new PeerError('INVALID_PAYLOAD')
  const surface = record.surface
  if (typeof surface !== 'object' || surface === null || Array.isArray(surface)
    || typeof (surface as Record<string, unknown>).delegate !== 'boolean'
    || typeof (surface as Record<string, unknown>).message !== 'boolean'
    || typeof (surface as Record<string, unknown>).list !== 'boolean'
    || typeof (surface as Record<string, unknown>).artifacts !== 'boolean') {
    throw new PeerError('INVALID_PAYLOAD')
  }
  return { surface: surface as PeerSurface, pending: record.pending }
}

function validateSubscribeResult(value: unknown): PeerSubscribeResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new PeerError('TRANSPORT_FAILED', 'malformed subscribe result')
  const record = value as Record<string, unknown>
  if (typeof record.streamToken !== 'string' || record.streamToken.length === 0 || record.streamToken.length > 128
    || typeof record.heartbeatMs !== 'number' || !Number.isFinite(record.heartbeatMs) || record.heartbeatMs < 1) {
    throw new PeerError('TRANSPORT_FAILED', 'malformed subscribe result')
  }
  return value as PeerSubscribeResult
}

/**
 * Parse and validate one event-stream `data:` payload.
 * @param line - the raw JSON text after the `data:` prefix.
 * @returns the validated frame.
 * @throws a {@link PeerError} with `TRANSPORT_FAILED` for malformed frames.
 */
export function parsePeerEventFrame(line: string): PeerEventFrame {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    throw new PeerError('TRANSPORT_FAILED', 'malformed event frame')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new PeerError('TRANSPORT_FAILED', 'malformed event frame')
  const record = value as Record<string, unknown>
  if (record.kind !== 'settled' || typeof record.sessionId !== 'string' || record.sessionId.length === 0 || record.sessionId.length > 80) {
    throw new PeerError('TRANSPORT_FAILED', 'malformed event frame')
  }
  return record as PeerEventFrame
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
