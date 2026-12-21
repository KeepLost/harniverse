/**
 * Boundary parsers, storage keys, and canonical resource descriptions of the instance network queue. Every parser
 * rebuilds its value from validated fields only, so nothing a caller, a peer, or the medium adds crosses inward.
 * @module @deepseek-ai/dsh-network-queue/wire
 */
import { createHash } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  canonicalJson,
  NetworkError,
  parsePermit,
  QUEUE_ID,
  type CanonicalValue,
  type NetworkAdmissionId,
  type NetworkId,
  type NetworkNodeId,
  type NetworkPermit,
  type NetworkRuleId,
  type RuleBasis,
  type ScopeTarget,
} from '@deepseek-ai/dsh-network-governance'
import type {
  InboxEntry,
  QueueAckAnswer,
  QueueAckParams,
  QueueAuditOptions,
  QueueAuditPage,
  QueueAuditParams,
  QueueAuditRecord,
  QueueAuditSummary,
  QueueCursor,
  QueueDeliverAnswer,
  QueueDeliverParams,
  QueueDelivery,
  QueueEnvelope,
  QueueEnvelopeInput,
  QueueInboxQuery,
  QueueMessageId,
  QueueMessageRecord,
  QueuePublishAnswer,
  QueuePublishInput,
  QueuePublishParams,
  QueuePullAnswer,
  QueuePullParams,
  QueueRecord,
  QueueRef,
  QueueSkipReason,
  QueueSubscribeParams,
  QueueSubscription,
  QueueTarget,
  QueueUnsubscribeParams,
} from './types.ts'

/** Longest serialized envelope the broker accepts, in UTF-8 bytes. */
export const ENVELOPE_MAX_BYTES = 262_144
/** Most offsets one audit page spans. */
export const AUDIT_PAGE_MAX = 64
/** Most messages one pull page returns. */
export const PULL_PAGE_MAX = 64
/** Entries `readInbox` returns when it names no limit. */
export const INBOX_PAGE_DEFAULT = 50
/** Most entries `readInbox` returns. */
export const INBOX_PAGE_MAX = 500
/** Longest audit reason the broker records. */
export const REASON_MAX_CHARS = 1024

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const CONTROL = /[\u0000-\u001f\u007f]/u
const INBOX_TAKEN = ['pending', 'injected'] as const
const DELIVERY_TAKEN = ['pending', 'delivered'] as const
const SKIP_REASONS: readonly string[] = ['expired', 'unsubscribed', 'path-closed']
const AUDIT_OUTCOMES: readonly string[] = ['granted', 'denied', 'retention-gap']

function invalid(label: string, detail: string): never {
  throw new NetworkError('INVALID_COMMAND', `${label} ${detail}`)
}

function members(value: unknown, label: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid(label, 'must be an object')
  const keys = Object.keys(value)
  const allowed: readonly string[] = [...required, ...optional]
  if (required.some(key => !keys.includes(key)) || keys.some(key => !allowed.includes(key))) {
    return invalid(label, `must carry exactly ${allowed.join(', ')}`)
  }
  return value as Record<string, unknown>
}

function count(value: unknown, label: string, least = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < least) return invalid(label, `must be a safe integer of at least ${String(least)}`)
  return value as number
}

/**
 * Rebuild one non-negative safe integer a caller supplies.
 * @param value - the number as presented.
 * @param label - the field it belongs to.
 * @returns the validated number.
 * @throws a `NetworkError` with `INVALID_COMMAND` for anything else.
 */
export function parseCount(value: unknown, label: string): number {
  return count(value, label)
}

/**
 * Rebuild one queue id a caller supplies.
 * @param value - the id as presented.
 * @returns the validated id.
 * @throws a `NetworkError` with `INVALID_COMMAND` for anything the governance queue id grammar refuses.
 */
export function parseQueueId(value: unknown): string {
  return queueIdOf(value, 'queueId')
}

/**
 * Rebuild one delivery window a caller supplies.
 * @param value - the window in milliseconds as presented.
 * @returns the validated window.
 * @throws a `NetworkError` with `INVALID_COMMAND` for anything but a positive safe integer.
 */
export function parseWindow(value: unknown): number {
  return count(value, 'deliverMs', 1)
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string') return invalid(label, 'must be a string')
  return value
}

function line(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || CONTROL.test(value)) {
    return invalid(label, `must be 1 to ${String(max)} characters without control characters`)
  }
  return value
}

function queueIdOf(value: unknown, label: string): string {
  const candidate = line(value, label, 128)
  if (!QUEUE_ID.test(candidate)) return invalid(label, 'must start with a letter or digit and continue with letters, digits, dot, underscore, colon, or dash')
  return candidate
}

function identifier(value: unknown, label: string): string {
  const candidate = line(value, label, 36)
  if (!UUID.test(candidate)) return invalid(label, 'must be a lowercase UUID')
  return candidate
}

function list(value: unknown, label: string, max: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length > max) return invalid(label, `must be an array of at most ${String(max)} items`)
  return value
}

function oneOf(value: unknown, label: string, allowed: readonly string[]): string {
  if (typeof value !== 'string' || !allowed.includes(value)) return invalid(label, `must be one of ${allowed.join(', ')}`)
  return value
}

const networkIdOf = (value: unknown, label: string): NetworkId => brandString<NetworkId>(identifier(value, label))
const nodeIdOf = (value: unknown, label: string): NetworkNodeId => brandString<NetworkNodeId>(identifier(value, label))

function admissionsOf(value: unknown, label: string): readonly NetworkAdmissionId[] {
  return list(value, label, 1024).map((id, index) => brandString<NetworkAdmissionId>(identifier(id, `${label}[${String(index)}]`)))
}

/**
 * The outcome one record carries: a taken state of the given kinds, or a skip with its reason.
 * @param value - the record as presented.
 * @param label - the record's name in a refusal.
 * @param taken - the states that mean the record was not skipped.
 * @returns the validated outcome.
 * @throws a `NetworkError` with `INVALID_COMMAND` for an unknown state, a missing or stray reason.
 */
function outcomeOf<T extends string>(value: Record<string, unknown>, label: string, taken: readonly T[]): { readonly state: T } | { readonly state: 'skipped'; readonly skipReason: QueueSkipReason } {
  const state = oneOf(value.state, `${label}.state`, [...taken, 'skipped'])
  if (state === 'skipped') return { state, skipReason: oneOf(value.skipReason, `${label}.skipReason`, SKIP_REASONS) as QueueSkipReason }
  if (value.skipReason !== undefined) return invalid(`${label}.skipReason`, 'is present on a record that was not skipped')
  return { state: state as T }
}

/**
 * The token one token-carrying Remote presents, typed as the permit it claims to be. The parsers demand only that it
 * is present and judge the other fields first; {@link claimedActor} and the authority's consumption then verify the
 * token where the operation runs, refusing a token that is no permit with their own reason.
 */
function tokenOf(value: unknown, label: string): NetworkPermit {
  if (value === undefined) return invalid(`${label}.token`, 'must be present')
  return value as NetworkPermit
}

/**
 * Rebuild one queue reference.
 * @param value - the reference as presented.
 * @returns the validated reference.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseQueueRef(value: unknown): QueueRef {
  const ref = members(value, 'queueRef', ['networkId', 'brokerId', 'queueId'])
  return {
    networkId: networkIdOf(ref.networkId, 'queueRef.networkId'),
    brokerId: nodeIdOf(ref.brokerId, 'queueRef.brokerId'),
    queueId: queueIdOf(ref.queueId, 'queueRef.queueId'),
  }
}

/**
 * Rebuild one target.
 * @param value - the target as presented.
 * @returns `subscribers`, or one named instance.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any other value.
 */
export function parseTarget(value: unknown): QueueTarget {
  if (value === 'subscribers') return value
  const target = members(value, 'target', ['kind', 'id'])
  if (target.kind !== 'instance') return invalid('target.kind', 'must be instance')
  return { kind: 'instance', id: nodeIdOf(target.id, 'target.id') }
}

function envelopeFields(value: unknown): Omit<QueueEnvelope, 'deliverUntil'> & { readonly deliverUntil?: number } {
  const envelope = members(value, 'envelope', ['queueRef', 'messageId', 'sender', 'target', 'body'], ['deliverUntil'])
  return {
    queueRef: parseQueueRef(envelope.queueRef),
    messageId: queueIdOf(envelope.messageId, 'envelope.messageId'),
    sender: nodeIdOf(envelope.sender, 'envelope.sender'),
    target: parseTarget(envelope.target),
    body: text(envelope.body, 'envelope.body'),
    ...(envelope.deliverUntil === undefined ? {} : { deliverUntil: count(envelope.deliverUntil, 'envelope.deliverUntil', 1) }),
  }
}

/**
 * Rebuild one envelope a publisher hands over.
 * @param value - the envelope as presented.
 * @returns the validated envelope; its deadline is present only when the publisher set one.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseEnvelopeInput(value: unknown): QueueEnvelopeInput {
  return envelopeFields(value)
}

/**
 * Rebuild one envelope that must carry its deadline.
 * @param value - the envelope as presented.
 * @returns the validated envelope.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseEnvelope(value: unknown): QueueEnvelope {
  const envelope = envelopeFields(value)
  if (envelope.deliverUntil === undefined) return invalid('envelope.deliverUntil', 'must be present')
  return { ...envelope, deliverUntil: envelope.deliverUntil }
}

/**
 * Rebuild one message on its way to a recipient.
 * @param value - the delivery as presented.
 * @returns the validated delivery.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseDelivery(value: unknown): QueueDelivery {
  const delivery = members(value, 'delivery', ['envelope', 'offset', 'paths'])
  return { envelope: parseEnvelope(delivery.envelope), offset: count(delivery.offset, 'delivery.offset'), paths: parsePaths(delivery.paths) }
}

/**
 * Rebuild the admission paths a broker recorded at commit.
 * @param value - the paths as presented.
 * @returns the validated paths.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
function parsePaths(value: unknown): QueueDelivery['paths'] {
  const paths = members(value, 'paths', ['sender', 'recipient'])
  return { sender: admissionsOf(paths.sender, 'paths.sender'), recipient: admissionsOf(paths.recipient, 'paths.recipient') }
}

/**
 * Rebuild the parameters of `networkQueue/publish`.
 * @param value - the parameters as presented.
 * @returns the validated parameters.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parsePublishParams(value: unknown): QueuePublishParams {
  const params = members(value, 'publish', ['envelope'], ['token'])
  return { envelope: parseEnvelopeInput(params.envelope), ...(params.token === undefined ? {} : { token: tokenOf(params.token, 'publish') }) }
}

/**
 * Rebuild the parameters of `networkQueue/deliver`.
 * @param value - the parameters as presented.
 * @returns the validated parameters.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseDeliverParams(value: unknown): QueueDeliverParams {
  const params = members(value, 'deliver', ['token', 'envelope', 'offset', 'paths'])
  const token = tokenOf(params.token, 'deliver')
  const delivery = parseDelivery({ envelope: params.envelope, offset: params.offset, paths: params.paths })
  return { token, ...delivery }
}

/**
 * Rebuild the parameters of `networkQueue/pull`.
 * @param value - the parameters as presented.
 * @returns the validated parameters.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parsePullParams(value: unknown): QueuePullParams {
  const params = members(value, 'pull', ['token', 'queueRef', 'after'])
  return { token: tokenOf(params.token, 'pull'), queueRef: parseQueueRef(params.queueRef), after: count(params.after, 'pull.after') }
}

/**
 * Rebuild the parameters of `networkQueue/ack`.
 * @param value - the parameters as presented.
 * @returns the validated parameters.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseAckParams(value: unknown): QueueAckParams {
  const params = members(value, 'ack', ['token', 'queueRef', 'through'])
  return { token: tokenOf(params.token, 'ack'), queueRef: parseQueueRef(params.queueRef), through: count(params.through, 'ack.through') }
}

/**
 * Rebuild the parameters of `networkQueue/subscribe`.
 * @param value - the parameters as presented.
 * @returns the validated parameters.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseSubscribeParams(value: unknown): QueueSubscribeParams {
  const params = members(value, 'subscribe', ['token', 'queueRef'])
  return { token: tokenOf(params.token, 'subscribe'), queueRef: parseQueueRef(params.queueRef) }
}

/**
 * Rebuild the parameters of `networkQueue/unsubscribe`.
 * @param value - the parameters as presented.
 * @returns the validated parameters.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseUnsubscribeParams(value: unknown): QueueUnsubscribeParams {
  const params = members(value, 'unsubscribe', ['token', 'queueRef'])
  return { token: tokenOf(params.token, 'unsubscribe'), queueRef: parseQueueRef(params.queueRef) }
}

/**
 * Rebuild the parameters of `networkQueue/audit`.
 * @param value - the parameters as presented.
 * @returns the validated parameters.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parseAuditParams(value: unknown): QueueAuditParams {
  const params = members(value, 'audit', ['token', 'queueRef', 'fromOffset', 'toOffset', 'reason'])
  const token = tokenOf(params.token, 'audit')
  const queueRef = parseQueueRef(params.queueRef)
  return { token, queueRef, ...auditRange({ fromOffset: params.fromOffset, toOffset: params.toOffset, reason: params.reason }) }
}

/**
 * Rebuild the range of one audit read: its end, or one page from its start where the caller named none.
 * @param value - the offsets and the reason as presented.
 * @returns the validated range.
 * @throws a `NetworkError` with `INVALID_COMMAND` for offsets out of order, too wide a range, or a malformed reason.
 */
export function auditRange(value: unknown): Required<QueueAuditOptions> {
  const range = members(value, 'audit', ['fromOffset', 'reason'], ['toOffset'])
  const fromOffset = count(range.fromOffset, 'audit.fromOffset')
  const toOffset = range.toOffset === undefined ? fromOffset + AUDIT_PAGE_MAX - 1 : count(range.toOffset, 'audit.toOffset')
  if (toOffset < fromOffset || toOffset - fromOffset >= AUDIT_PAGE_MAX) return invalid('audit', `must span at most ${String(AUDIT_PAGE_MAX)} offsets in order`)
  return { fromOffset, toOffset, reason: parseReason(range.reason) }
}

/**
 * Rebuild the query of one inbox read.
 * @param value - the query as presented.
 * @returns the validated query.
 * @throws a `NetworkError` with `INVALID_COMMAND` for a malformed bound.
 */
export function parseInboxQuery(value: unknown): Required<QueueInboxQuery> {
  const query = members(value, 'readInbox', [], ['after', 'limit'])
  const limit = query.limit === undefined ? INBOX_PAGE_DEFAULT : count(query.limit, 'readInbox.limit', 1)
  if (limit > INBOX_PAGE_MAX) return invalid('readInbox.limit', `must be at most ${String(INBOX_PAGE_MAX)}`)
  return { after: query.after === undefined ? 0 : count(query.after, 'readInbox.after'), limit }
}

/**
 * Rebuild what `publish` sends.
 * @param value - the message as presented.
 * @returns the validated message.
 * @throws a `NetworkError` with `INVALID_COMMAND` for any malformed or unknown field.
 */
export function parsePublishInput(value: unknown): QueuePublishInput {
  const message = members(value, 'message', ['messageId', 'body'], ['target', 'deliverUntil'])
  return {
    messageId: queueIdOf(message.messageId, 'message.messageId'),
    ...(message.target === undefined ? {} : { target: parseTarget(message.target) }),
    body: text(message.body, 'message.body'),
    ...(message.deliverUntil === undefined ? {} : { deliverUntil: count(message.deliverUntil, 'message.deliverUntil', 1) }),
  }
}

/**
 * The envelope one publish sends: the caller's message with this instance as its sender and a broadcast target
 * unless the caller named one.
 * @param ref - the queue.
 * @param sender - this instance's node id.
 * @param input - the validated message.
 * @returns the envelope a broker commits.
 */
export function outgoingEnvelope(ref: QueueRef, sender: NetworkNodeId, input: QueuePublishInput): QueueEnvelopeInput {
  const envelope: QueueEnvelopeInput = { queueRef: ref, messageId: input.messageId, sender, target: input.target ?? 'subscribers', body: input.body }
  return input.deliverUntil === undefined ? envelope : { ...envelope, deliverUntil: input.deliverUntil }
}

/**
 * Rebuild the rule basis of one registration.
 * @param value - the basis as presented.
 * @returns `root`, or the validated rule id.
 * @throws a `NetworkError` with `INVALID_COMMAND` for anything else.
 */
export function parseBasis(value: unknown): RuleBasis {
  return value === 'root' ? value : brandString<NetworkRuleId>(identifier(value, 'basis'))
}

/**
 * Rebuild a session id.
 * @param value - the session id as presented.
 * @returns the validated session id.
 * @throws a `NetworkError` with `INVALID_COMMAND` for anything but a short single-line string.
 */
export function parseSessionId(value: unknown): string {
  return line(value, 'sessionId', 256)
}

/**
 * Rebuild one free-text reason a caller supplies.
 * @param value - the reason as presented.
 * @returns the validated reason.
 * @throws a `NetworkError` with `INVALID_COMMAND` for anything but a single line within the bound.
 */
export function parseReason(value: unknown): string {
  return line(value, 'reason', REASON_MAX_CHARS)
}

/**
 * Rebuild the answer of `networkQueue/publish` as a peer gave it.
 * @param value - the answer as received.
 * @returns the validated answer.
 * @throws a `NetworkError` with `INVALID_COMMAND` for a malformed answer.
 */
export function parsePublishAnswer(value: unknown): QueuePublishAnswer {
  const answer = members(value, 'publish answer', ['offset'])
  return { offset: count(answer.offset, 'publish answer offset') }
}

/**
 * Rebuild the answer of `networkQueue/ack` as a peer gave it.
 * @param value - the answer as received.
 * @returns the validated answer.
 * @throws a `NetworkError` with `INVALID_COMMAND` for a malformed answer.
 */
export function parseAckAnswer(value: unknown): QueueAckAnswer {
  const answer = members(value, 'ack answer', ['through'])
  return { through: count(answer.through, 'ack answer through') }
}

/**
 * Rebuild the answer of `networkQueue/deliver` as a recipient gave it.
 * @param value - the answer as received.
 * @returns the validated answer.
 * @throws a `NetworkError` with `INVALID_COMMAND` for a malformed answer.
 */
export function parseDeliverAnswer(value: unknown): QueueDeliverAnswer {
  return outcomeOf(members(value, 'deliver answer', ['state'], ['skipReason']), 'deliver answer', INBOX_TAKEN)
}

/**
 * Rebuild the answer of `networkQueue/pull` as a peer gave it.
 * @param value - the answer as received.
 * @returns the validated page.
 * @throws a `NetworkError` with `INVALID_COMMAND` for a malformed page.
 */
export function parsePullAnswer(value: unknown): QueuePullAnswer {
  const answer = members(value, 'pull answer', ['entries', 'through'])
  const entries = list(answer.entries, 'pull answer entries', PULL_PAGE_MAX).map((entry, index) => {
    const label = `pull answer entry ${String(index)}`
    const item = members(entry, label, ['envelope', 'offset', 'paths'])
    return { envelope: parseEnvelope(item.envelope), offset: count(item.offset, `${label} offset`), paths: parsePaths(item.paths) }
  })
  return { entries, through: count(answer.through, 'pull answer through') }
}

/**
 * Rebuild the answer of `networkQueue/audit` as a peer gave it.
 * @param value - the answer as received.
 * @returns the validated page.
 * @throws a `NetworkError` with `INVALID_COMMAND` for a malformed page.
 */
export function parseAuditPage(value: unknown): QueueAuditPage {
  const page = members(value, 'audit page', ['entries', 'audit'])
  const entries = list(page.entries, 'audit page entries', AUDIT_PAGE_MAX).map((entry, index) => {
    const label = `audit entry ${String(index)}`
    const item = members(entry, label, ['offset', 'sender', 'messageId', 'target', 'body', 'acceptedAt', 'deliverUntil'])
    return {
      offset: count(item.offset, `${label} offset`),
      sender: nodeIdOf(item.sender, `${label} sender`),
      messageId: queueIdOf(item.messageId, `${label} messageId`),
      target: parseTarget(item.target),
      body: text(item.body, `${label} body`),
      acceptedAt: count(item.acceptedAt, `${label} acceptedAt`),
      deliverUntil: count(item.deliverUntil, `${label} deliverUntil`, 1),
    }
  })
  const summary = members(page.audit, 'audit', ['caller', 'reason', 'at', 'fromOffset', 'toOffset', 'count'])
  const audit: QueueAuditSummary = {
    caller: nodeIdOf(summary.caller, 'audit.caller'),
    reason: parseReason(summary.reason),
    at: count(summary.at, 'audit.at'),
    fromOffset: count(summary.fromOffset, 'audit.fromOffset'),
    toOffset: count(summary.toOffset, 'audit.toOffset'),
    count: count(summary.count, 'audit.count'),
  }
  return { entries, audit }
}

/**
 * Rebuild one queue record from the medium.
 * @param value - the stored record.
 * @returns the validated record.
 * @throws a `NetworkError` with `INVALID_COMMAND` naming the first malformed field.
 */
export function parseQueueRecord(value: unknown): QueueRecord {
  const record = members(value, 'queue record', ['queueRef', 'deliverMs', 'createdAt', 'nextOffset', 'bytes'])
  return {
    queueRef: parseQueueRef(record.queueRef),
    deliverMs: count(record.deliverMs, 'queue record deliverMs', 1),
    createdAt: count(record.createdAt, 'queue record createdAt'),
    nextOffset: count(record.nextOffset, 'queue record nextOffset'),
    bytes: count(record.bytes, 'queue record bytes'),
  }
}

/**
 * Rebuild one message record from the medium.
 * @param value - the stored record.
 * @returns the validated record.
 * @throws a `NetworkError` with `INVALID_COMMAND` naming the first malformed field.
 */
export function parseMessageRecord(value: unknown): QueueMessageRecord {
  const record = members(value, 'message record', ['offset', 'messageId', 'sender', 'senderPath', 'target', 'body', 'acceptedAt', 'deliverUntil', 'deliveries'])
  const deliveries = list(record.deliveries, 'message record deliveries', 4096).map((delivery, index) => {
    const label = `message record delivery ${String(index)}`
    const item = members(delivery, label, ['recipientId', 'path', 'state', 'at'], ['skipReason', 'failures'])
    return {
      recipientId: nodeIdOf(item.recipientId, `${label} recipientId`),
      path: admissionsOf(item.path, `${label} path`),
      ...outcomeOf(item, label, DELIVERY_TAKEN),
      at: count(item.at, `${label} at`),
      ...(item.failures === undefined ? {} : { failures: count(item.failures, `${label} failures`) }),
    }
  })
  return {
    offset: count(record.offset, 'message record offset'),
    messageId: queueIdOf(record.messageId, 'message record messageId'),
    sender: nodeIdOf(record.sender, 'message record sender'),
    senderPath: admissionsOf(record.senderPath, 'message record senderPath'),
    target: parseTarget(record.target),
    body: text(record.body, 'message record body'),
    acceptedAt: count(record.acceptedAt, 'message record acceptedAt'),
    deliverUntil: count(record.deliverUntil, 'message record deliverUntil', 1),
    deliveries,
  }
}

/**
 * Rebuild one sender message id entry from the medium.
 * @param value - the stored entry.
 * @returns the validated entry.
 * @throws a `NetworkError` with `INVALID_COMMAND` naming the first malformed field.
 */
export function parseMessageId(value: unknown): QueueMessageId {
  const record = members(value, 'message id', ['offset', 'digest'])
  return { offset: count(record.offset, 'message id offset'), digest: line(record.digest, 'message id digest', 128) }
}

/**
 * Rebuild one inbox entry from the medium.
 * @param value - the stored entry.
 * @returns the validated entry.
 * @throws a `NetworkError` with `INVALID_COMMAND` naming the first malformed field.
 */
export function parseInboxEntry(value: unknown): InboxEntry {
  const record = members(value, 'inbox entry', ['seq', 'queueRef', 'offset', 'messageId', 'sender', 'body', 'receivedAt', 'state'], ['skipReason'])
  return {
    seq: count(record.seq, 'inbox entry seq'),
    queueRef: parseQueueRef(record.queueRef),
    offset: count(record.offset, 'inbox entry offset'),
    messageId: queueIdOf(record.messageId, 'inbox entry messageId'),
    sender: nodeIdOf(record.sender, 'inbox entry sender'),
    body: text(record.body, 'inbox entry body'),
    receivedAt: count(record.receivedAt, 'inbox entry receivedAt'),
    ...outcomeOf(record, 'inbox entry', INBOX_TAKEN),
  }
}

/**
 * Rebuild one subscription from the medium.
 * @param value - the stored record.
 * @returns the validated record.
 * @throws a `NetworkError` with `INVALID_COMMAND` naming the first malformed field.
 */
export function parseSubscription(value: unknown): QueueSubscription {
  const record = members(value, 'subscription', ['queueRef', 'subscriberId', 'path', 'subscribedAt'], ['sessionId'])
  return {
    queueRef: parseQueueRef(record.queueRef),
    subscriberId: nodeIdOf(record.subscriberId, 'subscription.subscriberId'),
    path: admissionsOf(record.path, 'subscription.path'),
    subscribedAt: count(record.subscribedAt, 'subscription.subscribedAt'),
    ...(record.sessionId === undefined ? {} : { sessionId: parseSessionId(record.sessionId) }),
  }
}

/**
 * Rebuild one acknowledgement cursor from the medium.
 * @param value - the stored record.
 * @returns the validated record.
 * @throws a `NetworkError` with `INVALID_COMMAND` naming the first malformed field.
 */
export function parseCursor(value: unknown): QueueCursor {
  const record = members(value, 'cursor', ['through', 'at'])
  return { through: count(record.through, 'cursor through'), at: count(record.at, 'cursor at') }
}

/**
 * Rebuild one audit record from the medium.
 * @param value - the stored record.
 * @returns the validated record.
 * @throws a `NetworkError` with `INVALID_COMMAND` naming the first malformed field.
 */
export function parseAuditRecord(value: unknown): QueueAuditRecord {
  const record = members(value, 'audit record', ['seq', 'caller', 'queueRef', 'fromOffset', 'toOffset', 'reason', 'at', 'outcome', 'count'])
  return {
    seq: count(record.seq, 'audit record seq'),
    caller: nodeIdOf(record.caller, 'audit record caller'),
    queueRef: parseQueueRef(record.queueRef),
    fromOffset: count(record.fromOffset, 'audit record fromOffset'),
    toOffset: count(record.toOffset, 'audit record toOffset'),
    reason: parseReason(record.reason),
    at: count(record.at, 'audit record at'),
    outcome: oneOf(record.outcome, 'audit record outcome', AUDIT_OUTCOMES) as QueueAuditRecord['outcome'],
    count: count(record.count, 'audit record count'),
  }
}

/**
 * The actor one presented token claims. The claim is untrusted until the authority verifies the root's signature over
 * the whole token; the claimed value is what the executor binds that verification to.
 * @param token - the token as presented.
 * @returns the claimed actor.
 * @throws a `NetworkError` with `INVALID_PROOF` for a token that is not a permit.
 */
export function claimedActor(token: unknown): NetworkNodeId {
  try {
    return parsePermit(token).actorId
  } catch {
    // Swallows the governance parser's own refusal only: a token that does not parse as a permit is no proof.
    throw new NetworkError('INVALID_PROOF', 'the token is not a permit')
  }
}

/**
 * The size of one serialized envelope.
 * @param envelope - the envelope as the wire carries it.
 * @returns its JSON text length in UTF-8 bytes.
 */
export function envelopeBytes(envelope: QueueEnvelope): number {
  return Buffer.byteLength(JSON.stringify(envelope), 'utf8')
}

/**
 * The digest that decides whether two publishes carry the same content: the message id, the sender, the target, and
 * the body. The deadline is left out, so a retried publish whose default deadline moved is still the same message.
 * @param envelope - the committed envelope.
 * @returns unpadded base64url SHA-256 of the canonical content.
 */
export function contentDigest(envelope: QueueEnvelope): string {
  return digestOf(canonicalJson({ messageId: envelope.messageId, sender: envelope.sender, target: envelope.target, body: envelope.body }))
}

/**
 * Whether two admission paths are the same path.
 * @param left - one path, the root first.
 * @param right - the other path.
 * @returns whether both list the same admissions in the same order.
 */
export function samePath(left: readonly NetworkAdmissionId[], right: readonly NetworkAdmissionId[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

/** The storage key of one queue. */
export const queueKey = (ref: QueueRef): string => `${ref.networkId}/${ref.brokerId}/${ref.queueId}`
/** The session queue topic the messages of one queue are handed to. */
export const queueTopic = (ref: QueueRef): string => `network:${ref.brokerId}:${ref.queueId}`
/**
 * The session queue header that declares a landed message as a network message: its value is the JSON provenance the
 * delivery's user-message source then carries as `network` (the contract of `@deepseek-ai/dsh-queue`).
 */
export const NETWORK_PROVENANCE_HEADER = 'dsh-queue-network'
/** The storage key of one message. */
export const messageKey = (key: string, offset: number): string => `${key}#${String(offset)}`
/** The storage key of one sender's message id on one queue. */
export const messageIdKey = (key: string, sender: NetworkNodeId, messageId: string): string => `${key}@${sender}@${messageId}`
/** The storage key of one inbox entry: the queue, the offset, and the recipient. */
export const inboxKey = (key: string, offset: number, recipient: NetworkNodeId): string => `${key}#${String(offset)}@${recipient}`
/** The storage key of one subscriber on one queue, and of that subscriber's acknowledgement cursor. */
export const subscriberKey = (key: string, subscriber: NetworkNodeId): string => `${key}@${subscriber}`

const queueOf = (ref: QueueRef): CanonicalValue => ({ networkId: ref.networkId, brokerId: ref.brokerId, queueId: ref.queueId })

/** The resource of one queue registration. */
export const createResource = (ref: QueueRef): CanonicalValue => ({ via: 'network-queue', action: 'create', queue: queueOf(ref) })
/** Unpadded base64url SHA-256 of one UTF-8 text. */
function digestOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('base64url')
}

/** The resource of one publish: the queue, the message id, the digest of the body, and the target. */
export const publishResource = (envelope: QueueEnvelopeInput): CanonicalValue => ({
  via: 'network-queue', action: 'publish', queue: queueOf(envelope.queueRef), messageId: envelope.messageId,
  digest: digestOf(envelope.body), target: envelope.target,
})
/** The resource of one subscription. */
export const subscribeResource = (ref: QueueRef): CanonicalValue => ({ via: 'network-queue', action: 'subscribe', queue: queueOf(ref) })
/** The resource of one ended subscription. */
export const unsubscribeResource = (ref: QueueRef): CanonicalValue => ({ via: 'network-queue', action: 'unsubscribe', queue: queueOf(ref) })
/** The resource of one recipient reading one message. */
export const readResource = (ref: QueueRef, offset: number, recipient: NetworkNodeId): CanonicalValue => ({
  via: 'network-queue', action: 'read', queue: queueOf(ref), offset, recipient,
})
/** The resource of one pull page. */
export const pullResource = (ref: QueueRef, after: number): CanonicalValue => ({ via: 'network-queue', action: 'pull', queue: queueOf(ref), after })
/** The resource of one acknowledgement. */
export const ackResource = (ref: QueueRef, through: number): CanonicalValue => ({ via: 'network-queue', action: 'ack', queue: queueOf(ref), through })
/** The resource of one audit read: the queue and the exact requested range. */
export const auditResource = (ref: QueueRef, fromOffset: number, toOffset: number): CanonicalValue => ({
  via: 'network-queue', action: 'audit', queue: queueOf(ref), fromOffset, toOffset,
})
/** The resource of one inbox read. */
export const inboxResource = (networkId: NetworkId): CanonicalValue => ({ via: 'network-queue', action: 'inbox', networkId })

/**
 * The objects a data operation on one queue touches: the broker and the acting instance, named once when they coincide.
 * @param brokerId - the node that keeps the queue.
 * @param actorId - the instance that acts.
 * @returns both as node targets.
 */
export function queueTargets(brokerId: NetworkNodeId, actorId: NetworkNodeId): readonly ScopeTarget[] {
  const broker: ScopeTarget = { kind: 'node', id: brokerId }
  return brokerId === actorId ? [broker] : [broker, { kind: 'node', id: actorId }]
}
