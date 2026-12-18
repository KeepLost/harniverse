/**
 * The node's side of the control channel: every call is one Connection RPC envelope over the control Grant, every read
 * carries a proof this home's identity key signs over its exact parameters, and every answer is rebuilt from the wire.
 * A typed refusal of the root keeps its reason; any other failure is `AUTHORITY_UNAVAILABLE`.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  CHANGE_PAGE_MAX,
  NetworkError,
  parseLease,
  parsePermit,
  readRequestMessage,
  type AuthorizationInput,
  type AuthorizationResult,
  type NetworkEnvelope,
  type NetworkErrorReason,
  type NetworkId,
  type NetworkNodeId,
  type NetworkOpId,
  type NetworkReadProof,
  type NetworkReceipt,
  type NetworkRejection,
  type NetworkRetry,
  type SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import type { IdentityKey } from '@deepseek-ai/dsh-peer-protocol'
import { GrantAccess } from '@deepseek-ai/dsh-sdk-client'
import { CONTROL_ENROLL_PATH, controlEnrollMessage } from './enroll.ts'
import { parseSignedDecision } from './spec.ts'
import type {
  LeaseAnswer,
  NetworkAckResult,
  NetworkApplyResult,
  NetworkChangePage,
  NetworkOperationResult,
  NetworkRefusal,
} from './types.ts'

/** Request timeout applied to each call of the control channel. */
const DEFAULT_TIMEOUT_MS = 30_000

/** The retries the governance vocabulary names; an answer carrying another one is not the root's typed refusal. */
const RETRIES: ReadonlySet<string> = new Set<NetworkRetry>(['never', 'refresh', 'reconnect', 'afterApproval'])

/** The single `input` argument of one `network/<method>` call. */
type Input = Record<string, unknown>

/** Rebuild one accepted answer from the wire; `undefined` names a shape the root never answers with. */
type Accept<T> = (value: Record<string, unknown>) => T | undefined

/** Options of one control link. */
export interface ControlLinkOptions {
  /** Normalized origin of the root's governance API. */
  readonly origin: string
  /** The root's control Grant for this node; absent where the root serves `bypass` mode. */
  readonly grantId?: string
  /** This home's identity key: it signs the Grant challenges and every read proof. */
  readonly key: IdentityKey
  /** This node's id in its network: the viewer every proof names. */
  readonly viewerId: NetworkNodeId
  /** The network the node belongs to; an answer of another network is not its root's. */
  readonly networkId: NetworkId
  /** The link's clock in Unix milliseconds. */
  readonly now: () => number
  /** Fetch implementation the channel dials through; defaults to the global fetch. */
  readonly fetch?: typeof globalThis.fetch
  /** Request timeout applied to each call; thirty seconds by default. */
  readonly timeoutMs?: number
}

/** A node's control channel to its root. */
export class ControlLink {
  /** Normalized origin of the root this channel dials. */
  readonly origin: string
  /** The control Grant the channel rides; `undefined` where the root serves `bypass` mode. */
  readonly grantId: string | undefined
  private readonly timeoutMs: number
  private readonly transport: typeof globalThis.fetch

  constructor(private readonly options: ControlLinkOptions) {
    this.origin = options.origin
    this.grantId = options.grantId
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    // One timeout bounds every request of the channel, the Grant's challenge and token exchanges included.
    const bounded: typeof globalThis.fetch = (input, init) =>
      fetchImpl(input, { ...init, signal: AbortSignal.timeout(this.timeoutMs) })
    if (options.grantId === undefined) {
      this.transport = bounded
      return
    }
    const access = new GrantAccess({
      origin: options.origin,
      grantId: options.grantId,
      signChallenge: payload => options.key.sign(payload),
      fetch: bounded,
    })
    this.transport = (input, init) => access.fetch(input, init)
  }

  /**
   * Cut one page of the root's history as this node may read it.
   * @param afterRevision - the cursor this node holds.
   * @returns the page, or the typed refusal.
   */
  async changes(afterRevision: number): Promise<NetworkChangePage | NetworkRefusal> {
    return await this.call('changes', { afterRevision, limit: CHANGE_PAGE_MAX }, value => changesPage(value, this.options.networkId))
  }

  /**
   * Record how far this node has read.
   * @param throughRevision - the last revision it holds.
   * @returns the cursor now recorded, or the typed refusal.
   */
  async ack(throughRevision: number): Promise<NetworkAckResult> {
    return await this.call('ack', { throughRevision }, ackAnswer)
  }

  /**
   * Report whether one operation id ever committed for this node.
   * @param opId - the operation id.
   * @returns the committed record beside its receipt, that nothing committed, or the typed refusal.
   */
  async operation(opId: NetworkOpId): Promise<NetworkOperationResult> {
    return await this.call('operation', { opId }, operationAnswer)
  }

  /**
   * Submit one signed envelope as this node.
   * The command carries its actor's own signature, so the call needs no read proof.
   * @param envelope - the signed envelope.
   * @returns the committed record beside its receipt, or the typed refusal.
   */
  async apply(envelope: NetworkEnvelope): Promise<NetworkApplyResult> {
    return settle(await this.send('apply', { envelope }), applied)
  }

  /**
   * Ask the root for a permit to run one data operation, on behalf of this node.
   * @param input - the request exactly as the root will judge it.
   * @param executorId - the node that will execute it; absent names this node.
   * @returns the permit, the typed rejection, or the refusal of a request that could not be judged.
   */
  async authorize(input: AuthorizationInput, executorId?: NetworkNodeId): Promise<AuthorizationResult | NetworkRefusal> {
    return await this.call('authorize', { input, ...optional('executorId', executorId), lease: false }, permitAnswer)
  }

  /**
   * Ask the root for an offline lease on a business action, on behalf of this node.
   * @param input - the request exactly as the root will judge it.
   * @param executorId - the node that will honor it; absent names this node.
   * @returns the lease, the typed rejection, or the typed refusal.
   */
  async lease(input: AuthorizationInput, executorId?: NetworkNodeId): Promise<LeaseAnswer | NetworkRefusal> {
    return await this.call('authorize', { input, ...optional('executorId', executorId), lease: true }, leaseAnswer)
  }

  private async call<T extends object>(method: string, params: Input, accept: Accept<T>): Promise<T | NetworkRefusal> {
    // The proof covers the Remote method as the root names it, `network/<method>`, and the exact parameters beside it.
    const proof = await this.proof(`network/${method}`, params)
    return settle(await this.send(method, { ...params, proof }), accept)
  }

  private async send(method: string, input: Input): Promise<unknown> {
    const rpcId = randomUUID()
    let response: Response
    try {
      response = await this.transport(`${this.options.origin}/api/network/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId, method: `network/${method}`, payload: { args: { input } } }),
      })
    } catch {
      // Swallows the transport's own error only: a root that cannot be reached is unavailable whatever it said.
      throw malformed(`the root at ${this.options.origin} could not be reached`)
    }
    if (!response.ok) throw malformed(`the root answered HTTP ${String(response.status)}`)
    let body: unknown
    try {
      body = await response.json()
    } catch {
      // Swallows the body parser's own error only: an answer that is not JSON carries nothing to act on.
      throw malformed('the root answered without the RPC envelope')
    }
    if (!isRecord(body) || body.type !== 'server-response' || body.rpcId !== rpcId || !isRecord(body.result)) {
      throw malformed('the root answered without the RPC envelope')
    }
    const { result } = body
    if (result.ok === true) return result.value
    const failure = isRecord(result.error) ? failureOf(result.error) : undefined
    if (failure !== undefined) throw failure
    throw malformed('the root refused the call without a typed reason')
  }

  private async proof(method: string, params: Input): Promise<NetworkReadProof> {
    const timestamp = this.options.now()
    const nonce = randomBytes(16).toString('base64url')
    const { viewerId, key } = this.options
    return {
      viewerId, timestamp, nonce,
      signature: await key.sign(readRequestMessage(viewerId, method, params, timestamp, nonce)),
    }
  }
}

/** Options of one enrollment at the root's control enrollment route. */
export interface EnrollOptions {
  /** Normalized origin of the root's governance API. */
  readonly origin: string
  readonly networkId: NetworkId
  /** The enrolling node. */
  readonly instanceId: NetworkNodeId
  /** The root-signed `admission.opened` decision that admitted the node. */
  readonly decision: SignedDecision
  /** This home's identity key: it signs the proof of possession. */
  readonly key: IdentityKey
  /** The enrollment's clock in Unix milliseconds. */
  readonly now: () => number
  /** Fetch implementation the enrollment dials through; defaults to the global fetch. */
  readonly fetch?: typeof globalThis.fetch
  /** Request timeout; thirty seconds by default. */
  readonly timeoutMs?: number
}

/**
 * Enroll one node at its root's control enrollment route.
 * The route is public: the node authenticates with the root-signed decision that admitted it and a fresh proof of its key.
 * @param options - the root, the node, its admission decision, its key, and the transport.
 * @returns the control Grant the root minted, or none where the root serves `bypass` mode.
 * @throws a {@link NetworkError} with `AUTHORITY_UNAVAILABLE` for a root that cannot be reached or that refuses.
 */
export async function enrollControl(options: EnrollOptions): Promise<{ readonly grantId?: string }> {
  const timestamp = options.now()
  const nonce = randomBytes(16).toString('base64url')
  const proof = {
    instanceId: options.instanceId, timestamp, nonce,
    signature: await options.key.sign(controlEnrollMessage(options.networkId, options.instanceId, timestamp, nonce)),
  }
  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  let response: Response
  try {
    response = await fetchImpl(`${options.origin}${CONTROL_ENROLL_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: options.decision, proof }),
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    })
  } catch {
    // Swallows the transport's own error only: a root that cannot be reached is unavailable whatever it said.
    throw malformed(`the root at ${options.origin} could not be reached for the control enrollment`)
  }
  if (!response.ok) throw malformed(`the root refused the control enrollment (HTTP ${String(response.status)})`)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    // Swallows the body parser's own error only: an answer that is not JSON carries no Grant to act on.
    throw malformed('the root answered the control enrollment without a Grant')
  }
  if (!isRecord(body) || Object.keys(body).some(key => key !== 'grantId')
    || (body.grantId !== undefined && (typeof body.grantId !== 'string' || body.grantId.length === 0))) {
    throw malformed('the root answered the control enrollment without a Grant')
  }
  return body.grantId === undefined ? {} : { grantId: body.grantId }
}

/** One optional member of a request: absent when its value is, exactly as the proof must cover it. */
function optional(name: string, value: unknown): Record<string, unknown> {
  return value === undefined ? {} : { [name]: value }
}

/** Rebuild one accepted answer, or map the root's in-band refusal; anything else is not the root's answer. */
function settle<T extends object>(value: unknown, accept: Accept<T>): T | NetworkRefusal {
  if (isRecord(value)) {
    if (value.ok === false) {
      const rejection = rejectionOf(value.rejection)
      if (rejection !== undefined) return { ok: false, rejection }
    } else {
      const accepted = accept(value)
      if (accepted !== undefined) return accepted
    }
  }
  throw malformed('the root answered with a shape that is not its own')
}

function applied(value: Record<string, unknown>): NetworkApplyResult | undefined {
  if (value.ok !== true || typeof value.replayed !== 'boolean') return undefined
  const receipt = receiptOf(value.receipt)
  const record = signedDecisionOf(value.record)
  return receipt === undefined || record === undefined ? undefined : { ok: true, replayed: value.replayed, receipt, record }
}

function operationAnswer(value: Record<string, unknown>): NetworkOperationResult | undefined {
  if (value.ok !== true) return undefined
  if (value.status === 'absent') return { ok: true, status: 'absent' }
  if (value.status !== 'committed') return undefined
  const receipt = receiptOf(value.receipt)
  const record = signedDecisionOf(value.record)
  return receipt === undefined || record === undefined ? undefined : { ok: true, status: 'committed', receipt, record }
}

function ackAnswer(value: Record<string, unknown>): NetworkAckResult | undefined {
  if (value.ok !== true || count(value.throughRevision) === undefined) return undefined
  return { ok: true, throughRevision: value.throughRevision as number }
}

function permitAnswer(value: Record<string, unknown>): AuthorizationResult | undefined {
  if (value.kind === 'rejected') {
    const rejection = rejectionOf(value.rejection)
    return rejection === undefined ? undefined : { kind: 'rejected', rejection }
  }
  try {
    return value.kind === 'permit' ? { kind: 'permit', permit: parsePermit(value.permit) } : undefined
  } catch {
    // Swallows the parser's own error only: a token the governance parser refuses is not the root's answer.
    return undefined
  }
}

function leaseAnswer(value: Record<string, unknown>): LeaseAnswer | undefined {
  if (value.kind === 'rejected') {
    const rejection = rejectionOf(value.rejection)
    return rejection === undefined ? undefined : { rejection }
  }
  try {
    return value.kind === 'lease' ? { lease: parseLease(value.lease) } : undefined
  } catch {
    // Swallows the parser's own error only: a token the governance parser refuses is not the root's answer.
    return undefined
  }
}

function changesPage(value: Record<string, unknown>, networkId: NetworkId): NetworkChangePage | undefined {
  const asOfRevision = count(value.asOfRevision)
  const throughRevision = count(value.throughRevision)
  if (value.networkId !== networkId || asOfRevision === undefined || throughRevision === undefined
    || throughRevision > asOfRevision || !Array.isArray(value.decisions)) {
    return undefined
  }
  const decisions: SignedDecision[] = []
  for (const stored of value.decisions) {
    const record = signedDecisionOf(stored)
    if (record === undefined || record.decision.networkId !== networkId) return undefined
    decisions.push(record)
  }
  const page = { networkId, asOfRevision, throughRevision, decisions }
  const { recovery } = value
  if (recovery === undefined) return page
  if (!isRecord(recovery) || (recovery.reason !== 'STATE_CORRUPT' && recovery.reason !== 'WATERMARK_BEHIND')
    || typeof recovery.detail !== 'string') {
    return undefined
  }
  return { ...page, recovery: { reason: recovery.reason, detail: recovery.detail } }
}

function receiptOf(value: unknown): NetworkReceipt | undefined {
  if (!isRecord(value) || typeof value.opId !== 'string' || count(value.revision) === undefined
    || !Array.isArray(value.affectedIds) || value.affectedIds.some(id => typeof id !== 'string')) {
    return undefined
  }
  return {
    opId: brandString<NetworkOpId>(value.opId), revision: value.revision as number, affectedIds: value.affectedIds as string[],
  }
}

function signedDecisionOf(value: unknown): SignedDecision | undefined {
  try {
    return parseSignedDecision(value)
  } catch {
    // Swallows the parser's own error only: a record the governance parser refuses is not the root's record.
    return undefined
  }
}

function rejectionOf(value: unknown): NetworkRejection | undefined {
  if (!isRecord(value) || typeof value.reason !== 'string' || !/^[A-Z_]+$/u.test(value.reason)
    || typeof value.retry !== 'string' || !RETRIES.has(value.retry) || typeof value.detail !== 'string') {
    return undefined
  }
  return {
    reason: value.reason as NetworkErrorReason,
    retry: value.retry as NetworkRetry,
    detail: value.detail,
    ...optional('opId', typeof value.opId === 'string' ? brandString<NetworkOpId>(value.opId) : undefined),
    ...optional('observedRevision', count(value.observedRevision)),
  }
}

/** The typed failure one RPC envelope carried: `network-failed` with a reason of the closed vocabulary. */
function failureOf(error: Record<string, unknown>): NetworkError | undefined {
  const { details } = error
  if (error.code !== 'network-failed' || !isRecord(details) || typeof details.reason !== 'string' || !/^[A-Z_]+$/u.test(details.reason)) {
    return undefined
  }
  const reason = details.reason as NetworkErrorReason
  const prefix = `network: ${reason} (`
  // The root's guard writes its detail inside its message; a message of another shape is kept as it came.
  const detail = typeof error.message === 'string' && error.message.startsWith(prefix) && error.message.endsWith(')')
    ? error.message.slice(prefix.length, -1)
    : String(error.message)
  return new NetworkError(reason, detail)
}

function count(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function malformed(detail: string): NetworkError {
  return new NetworkError('AUTHORITY_UNAVAILABLE', detail)
}
