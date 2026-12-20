/**
 * The business channel: how one governed instance reaches another instance's network services. A caller enrolls at the
 * serving instance with a proof of its own pinned key, the server admits it only when it stands in its domain and on
 * an open path, and mints one Grant that carries nothing but the network capability. Every later call rides that Grant.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import {
  admissionPathOpen,
  ancestorsOf,
  NetworkError,
  READ_PROOF_SKEW_MS,
  readRequestMessage,
  subtreeOf,
  type NetworkId,
  type NetworkNodeId,
  type NetworkRetry,
} from '@deepseek-ai/dsh-network-governance'
import { verifyPeerSignature, type IdentityKey } from '@deepseek-ai/dsh-peer-protocol'
import { GrantAccess } from '@deepseek-ai/dsh-sdk-client'
import { EnrollNonces, mintNetworkGrant, trustedEnrollRequest } from './enroll.ts'
import type { AuthorityStore } from './store.ts'

/** Exact path of the business enrollment route on every governed instance's web server. */
export const BUSINESS_ENROLL_PATH = '/network/network-enroll'

/** The Remote method name the enrollment proof covers. */
const ENROLL_METHOD = 'network/network-enroll'

/** Request timeout applied to each call of one business link. */
const DEFAULT_TIMEOUT_MS = 30_000

/** The retries the governance vocabulary names; an answer carrying another one is not the peer's typed refusal. */
const RETRIES: ReadonlySet<string> = new Set<NetworkRetry>(['never', 'refresh', 'reconnect', 'afterApproval'])

/** How one instance reaches another instance's network services. */
export interface NetworkBusinessLink {
  /** The instance this link reaches. */
  readonly instanceId: NetworkNodeId
  /**
   * Call one Remote of that instance.
   * @param method - the full Remote name, such as `networkQueue/publish`.
   * @param params - the Remote's single `input` argument, exactly as the Remote rebuilds it.
   * @returns the Remote's answer.
   * @throws a {@link NetworkError} carrying the peer's typed reason, or `AUTHORITY_UNAVAILABLE` for a peer that could not be reached.
   */
  invoke(method: string, params: Record<string, unknown>): Promise<unknown>
  /**
   * Issue one authenticated request to that instance's business routes.
   * @param path - the absolute path on that instance's origin.
   * @param init - the method, the headers, the body, and the abort signal.
   * @returns the peer's response.
   */
  request(path: string, init?: BusinessRequest): Promise<Response>
}

/** The request members one business route call carries. */
export interface BusinessRequest {
  readonly method?: string
  readonly headers?: Record<string, string>
  readonly body?: Uint8Array | null
  readonly signal?: AbortSignal
}

/** How a process reaches other instances of its network. */
export interface NetworkLinks {
  /**
   * The link to one registered instance; it enrolls on first use.
   * @param instanceId - the instance to reach.
   * @returns the link.
   * @throws a `NetworkError` with `AUTHORITY_UNAVAILABLE` when no registered endpoint reaches that instance.
   */
  link(instanceId: NetworkNodeId): Promise<NetworkBusinessLink>
}

/** One node's proof of possession at the business enrollment route. */
export interface EnrollProof {
  readonly instanceId: NetworkNodeId
  /** Unix milliseconds; the proof is stale outside {@link READ_PROOF_SKEW_MS}. */
  readonly timestamp: number
  /** Random nonce distinguishing two enrollments in the same millisecond; consumed once. */
  readonly nonce: string
  /** Base64url IEEE-P1363 signature over {@link readRequestMessage} of method `network/network-enroll`. */
  readonly signature: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/**
 * The name of the business Grant one node holds at another instance, so a later enrollment finds and revokes the earlier one.
 * @param instanceId - the enrolled node.
 * @returns the Grant name.
 */
export function businessGrantName(instanceId: NetworkNodeId): string {
  return `network-business-${instanceId}`
}

/**
 * Build the proof one node signs to enroll at another instance of its network.
 * @param networkId - the network both instances belong to.
 * @param instanceId - the enrolling node.
 * @param key - the node's identity key.
 * @param now - the enrollment's clock, in Unix milliseconds.
 * @returns the proof.
 */
export async function businessProof(
  networkId: NetworkId, instanceId: NetworkNodeId, key: IdentityKey, now: () => number,
): Promise<EnrollProof> {
  const timestamp = now()
  const nonce = randomBytes(16).toString('base64url')
  return { instanceId, timestamp, nonce, signature: await key.sign(enrollMessage(networkId, instanceId, timestamp, nonce)) }
}

function enrollMessage(networkId: NetworkId, instanceId: NetworkNodeId, timestamp: number, nonce: string): string {
  return readRequestMessage(instanceId, ENROLL_METHOD, { networkId }, timestamp, nonce)
}

/**
 * Enroll one node at another governed instance.
 * @param options - the serving instance's origin, the network, the enrolling node, its key, and the transport.
 * @returns the Grant the server minted, or none where it serves `bypass` mode.
 * @throws a {@link NetworkError} with `AUTHORITY_UNAVAILABLE` for a server that cannot be reached or that refuses.
 */
export async function enrollBusiness(options: {
  readonly origin: string
  readonly networkId: NetworkId
  readonly instanceId: NetworkNodeId
  readonly key: IdentityKey
  readonly now: () => number
  readonly fetch?: typeof globalThis.fetch
  readonly timeoutMs?: number
}): Promise<{ readonly grantId?: string }> {
  const proof = await businessProof(options.networkId, options.instanceId, options.key, options.now)
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  let response: Response
  try {
    response = await fetchImpl(`${options.origin}${BUSINESS_ENROLL_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ networkId: options.networkId, proof }),
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    })
  } catch {
    // Swallows the transport's own error only: a peer that cannot be reached is unavailable whatever it said.
    throw new NetworkError('AUTHORITY_UNAVAILABLE', `the instance at ${options.origin} could not be reached for the business enrollment`)
  }
  if (!response.ok) throw new NetworkError('AUTHORITY_UNAVAILABLE', `the instance refused the business enrollment (HTTP ${String(response.status)})`)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    // Swallows the body parser's own error only: an answer that is not JSON carries no Grant to act on.
    throw new NetworkError('AUTHORITY_UNAVAILABLE', 'the instance answered the business enrollment without a Grant')
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw grantMissing()
  const { grantId } = body as Record<string, unknown>
  if (Object.keys(body).length > 1 || (grantId !== undefined && (typeof grantId !== 'string' || grantId.length === 0))) throw grantMissing()
  return grantId === undefined ? {} : { grantId }
}

function grantMissing(): NetworkError {
  return new NetworkError('AUTHORITY_UNAVAILABLE', 'the instance answered the business enrollment without a Grant')
}

/** A business link over one enrolled channel. */
export class BusinessLink implements NetworkBusinessLink {
  readonly instanceId: NetworkNodeId
  private readonly transport: typeof globalThis.fetch

  /**
   * @param options - the peer's origin and id, the Grant its enrollment minted, this home's key, and the transport.
   */
  constructor(private readonly options: {
    readonly origin: string
    readonly instanceId: NetworkNodeId
    readonly grantId?: string
    readonly key: IdentityKey
    readonly fetch?: typeof globalThis.fetch
    readonly timeoutMs?: number
  }) {
    this.instanceId = options.instanceId
    this.transport = authenticated(options)
  }

  async invoke(method: string, params: Record<string, unknown>): Promise<unknown> {
    const rpcId = randomUUID()
    let response: Response
    try {
      response = await this.transport(`${this.options.origin}/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: { input: params } } }),
      })
    } catch {
      // Swallows the transport's own error only: a peer that cannot be reached is unavailable whatever it said.
      throw new NetworkError('AUTHORITY_UNAVAILABLE', `the instance at ${this.options.origin} could not be reached`)
    }
    if (!response.ok) throw new NetworkError('AUTHORITY_UNAVAILABLE', `the instance answered HTTP ${String(response.status)}`)
    return answerOf(await jsonOf(response), rpcId, method)
  }

  async request(path: string, init: BusinessRequest = {}): Promise<Response> {
    try {
      return await this.transport(`${this.options.origin}${path}`, {
        method: init.method ?? (init.body === undefined || init.body === null ? 'GET' : 'POST'),
        ...(init.headers === undefined ? {} : { headers: init.headers }),
        ...(init.body === undefined ? {} : { body: init.body as Uint8Array<ArrayBuffer> }),
        ...(init.signal === undefined ? {} : { signal: init.signal }),
      })
    } catch (error) {
      if (error instanceof NetworkError) throw error
      // Swallows the transport's own error only: a peer that cannot be reached is unavailable whatever it said.
      throw new NetworkError('AUTHORITY_UNAVAILABLE', `the instance at ${this.options.origin} could not be reached`)
    }
  }
}

/** The authenticated transport of one link: every call bounded by one timeout, the Grant's exchanges included. */
function authenticated(options: ConstructorParameters<typeof BusinessLink>[0]): typeof globalThis.fetch {
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const bounded: typeof globalThis.fetch = (input, init) =>
    fetchImpl(input, { ...init, signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS) })
  if (options.grantId === undefined) return bounded
  const access = new GrantAccess({
    origin: options.origin, grantId: options.grantId, signChallenge: payload => options.key.sign(payload), fetch: bounded,
  })
  return (input, init) => access.fetch(input, init)
}

async function jsonOf(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    // Swallows the body parser's own error only: an answer that is not JSON carries nothing to act on.
    throw new NetworkError('AUTHORITY_UNAVAILABLE', 'the instance answered without the RPC envelope')
  }
}

/** The value of one RPC answer, or the peer's typed refusal. */
function answerOf(body: unknown, rpcId: string, method: string): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw malformed()
  const envelope = body as Record<string, unknown>
  if (envelope.type !== 'server-response' || envelope.rpcId !== rpcId || typeof envelope.result !== 'object' || envelope.result === null) throw malformed()
  const result = envelope.result as Record<string, unknown>
  if (result.ok === true) return result.value
  const error = result.error
  if (typeof error === 'object' && error !== null) {
    const failure = failureOf(error as Record<string, unknown>)
    if (failure !== undefined) throw failure
  }
  throw new NetworkError('AUTHORITY_UNAVAILABLE', `the instance refused ${method} without a typed reason`)
}

function malformed(): NetworkError {
  return new NetworkError('AUTHORITY_UNAVAILABLE', 'the instance answered without the RPC envelope')
}

/** The typed failure one RPC envelope carried: `network-failed` with a reason of the closed vocabulary. */
function failureOf(error: Record<string, unknown>): NetworkError | undefined {
  const { details } = error
  if (error.code !== 'network-failed' || typeof details !== 'object' || details === null || Array.isArray(details)) return undefined
  const { reason, retry } = details as Record<string, unknown>
  if (typeof reason !== 'string' || !/^[A-Z_]+$/u.test(reason) || typeof retry !== 'string' || !RETRIES.has(retry)) return undefined
  const prefix = `network: ${reason} (`
  // The peer's guard writes its detail inside its message; a message of another shape is kept as it came.
  const detail = typeof error.message === 'string' && error.message.startsWith(prefix) && error.message.endsWith(')')
    ? error.message.slice(prefix.length, -1)
    : String(error.message)
  return new NetworkError(reason as NetworkError['reason'], detail)
}

/** The business enrollment route of one governed instance. */
export class BusinessEnrollment {
  private readonly nonces = new EnrollNonces()

  /**
   * @param ctx - the instance's context; the route reads its optional authentication and connection services.
   * @param store - the instance's records.
   * @param now - the verifier's clock in Unix milliseconds.
   */
  constructor(
    private readonly ctx: Context,
    private readonly store: AuthorityStore,
    private readonly now: () => number,
  ) {}

  /** The route registration; the caller owns its lifetime. */
  get route(): WebRoute {
    return { kind: 'exact', path: BUSINESS_ENROLL_PATH, handler: (req, res) => { void this.serve(req, res) } }
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await bodyOf(req)
    const outcome = req.method === 'POST' ? await this.enroll(req, body) : 'method not allowed'
    if (typeof outcome === 'string') {
      reply(res, 403, outcome)
      return
    }
    reply(res, 200, JSON.stringify(outcome), 'application/json')
  }

  /**
   * Judge one enrollment request: a registered node of this network, live on an open path, standing in this home's
   * read domain, with a fresh proof of its pinned key.
   * @param req - the request, for the trust fence and the socket peer the provider rate-limits by.
   * @param body - the parsed request body.
   * @returns the refusal the request earned, or the Grant the instance minted.
   */
  private async enroll(req: IncomingMessage, body: unknown): Promise<string | { readonly grantId?: string }> {
    const connection = this.ctx.get('connection') as { isTrustedWebOrigin(origin: string): boolean } | undefined
    if (!trustedEnrollRequest(req, connection)) return 'forbidden'
    if (typeof body !== 'object' || body === null || Array.isArray(body) || Object.keys(body).length !== 2) return 'the enrollment request is malformed'
    const { networkId, proof } = body as Record<string, unknown>
    if (typeof networkId !== 'string' || !UUID.test(networkId)) return 'the enrollment request is malformed'
    const parsed = enrollProof(proof)
    if (parsed === undefined) return 'the enrollment request is malformed'
    const { record, state } = this.store
    if (record.kind === 'none' || state === undefined || networkId !== record.networkId) return 'this home is bound to no such network'
    const node = state.nodes.find(entry => entry.nodeId === parsed.instanceId)
    if (node === undefined || node.life !== 'live' || !admissionPathOpen(state, parsed.instanceId)) return 'the node is not live on an open path'
    const self = record.kind === 'root' ? record.rootId : record.nodeId
    if (parsed.instanceId !== self && !ancestorsOf(state, self).includes(parsed.instanceId)
      && !subtreeOf(state, self).includes(parsed.instanceId)) {
      return 'the node does not stand in this home\'s domain'
    }
    const now = this.now()
    if (Math.abs(now - parsed.timestamp) > READ_PROOF_SKEW_MS) return 'the proof is stale'
    const message = enrollMessage(brandString<NetworkId>(networkId), parsed.instanceId, parsed.timestamp, parsed.nonce)
    if (!verifyPeerSignature(node.identityKey, message, parsed.signature)) {
      return 'the proof is not the node\'s signature'
    }
    if (!this.nonces.consume(parsed.instanceId, parsed.nonce, now)) return 'the proof was replayed'
    const authentication = this.ctx.get('authentication')
    if (authentication === undefined) return 'authentication unavailable'
    if (authentication.mode === 'bypass') return {}
    try {
      return {
        grantId: await mintNetworkGrant(authentication, businessGrantName(parsed.instanceId), node.identityKey, req.socket.remoteAddress),
      }
    } catch {
      // Swallows the provider's own error only: no key, Grant, or proof content reaches a log from this route.
      this.ctx.logger.warn('network-authority: a business enrollment could not mint its Grant')
      return 'enrollment unavailable'
    }
  }
}

/** Rebuild the proof of one enrollment request; `undefined` for any other shape. */
function enrollProof(value: unknown): EnrollProof | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length !== 4) return undefined
  const { instanceId, timestamp, nonce, signature } = value as Record<string, unknown>
  if (typeof instanceId !== 'string' || !UUID.test(instanceId) || !Number.isSafeInteger(timestamp) || (timestamp as number) < 0
    || typeof nonce !== 'string' || nonce.length === 0 || nonce.length > 128
    || typeof signature !== 'string' || signature.length === 0 || signature.length > 512) {
    return undefined
  }
  return { instanceId: brandString<NetworkNodeId>(instanceId), timestamp: timestamp as number, nonce, signature }
}

/** Largest enrollment body the route reads; a proof stays far below it. */
const BODY_LIMIT_BYTES = 64 * 1024

/** Read one request body up to the limit; `undefined` when it is larger or is not one JSON document. */
async function bodyOf(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size <= BODY_LIMIT_BYTES) chunks.push(chunk as Buffer)
  }
  if (size > BODY_LIMIT_BYTES) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    // Swallows the parser's own error only: a body that is not JSON carries nothing to act on.
    return undefined
  }
}

function reply(res: ServerResponse, status: number, body: string, type = 'text/plain'): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
  res.end(body)
}
