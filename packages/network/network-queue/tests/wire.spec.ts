/** The boundary parsers: every field is rebuilt from validated members only, and every malformed or unknown field is one typed refusal. */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { NetworkError, type NetworkNodeId, type NetworkPermit } from '@deepseek-ai/dsh-network-governance'
import type { InboxEntry, QueueDeliveryRecord, QueueEnvelope, QueueMessageRecord, QueueRef } from '../src/types.ts'
import * as wire from '../src/wire.ts'

const id = (): string => randomUUID()
const ref: QueueRef = { networkId: id() as QueueRef['networkId'], brokerId: id() as QueueRef['brokerId'], queueId: 'orders' }
const envelope: QueueEnvelope = { queueRef: ref, messageId: 'm1', sender: brandString<NetworkNodeId>(id()), target: 'subscribers', body: 'hello', deliverUntil: 10 }

/** The refusal one parser raises; throws naming anything else. */
function refusal(run: () => unknown): NetworkError {
  try {
    run()
  } catch (error) {
    if (error instanceof NetworkError) return error
    throw error
  }
  throw new Error('expected a refusal')
}

/** A permit-shaped token; the parsers judge its shape, never its signature. */
function permit(): NetworkPermit {
  return {
    permitId: id() as NetworkPermit['permitId'], actorId: id() as NetworkPermit['actorId'], audience: ref.networkId,
    executorId: ref.brokerId, action: 'queue.read', resourceDigest: 'AAAA', pathAdmissionIds: [], revision: 1, expiresAt: 20, signature: 'AAAA',
  }
}

describe('queue references, targets, and envelopes', () => {
  it('rebuild a reference, a target, and an envelope from their validated members only', () => {
    expect(refusal(() => wire.parseQueueRef({ ...ref, extra: 1 }))).toMatchObject({ reason: 'INVALID_COMMAND', detail: 'queueRef must carry exactly networkId, brokerId, queueId' })
    expect(wire.parseQueueRef(ref)).toEqual(ref)
    expect(wire.parseTarget('subscribers')).toBe('subscribers')
    expect(wire.parseTarget({ kind: 'instance', id: ref.brokerId })).toEqual({ kind: 'instance', id: ref.brokerId })
    expect(wire.parseEnvelopeInput(envelope)).toEqual(envelope)
    const { deliverUntil: _deadline, ...open } = envelope
    expect(wire.parseEnvelopeInput(open)).toEqual(open)
    expect(wire.parseEnvelope(envelope)).toEqual(envelope)
  })

  it.each([
    ['a primitive', 'x', 'queueRef must be an object'],
    ['null', null, 'queueRef must be an object'],
    ['an array', [], 'queueRef must be an object'],
    ['a missing member', { networkId: ref.networkId, brokerId: ref.brokerId }, 'queueRef must carry exactly networkId, brokerId, queueId'],
    ['an uppercase network id', { ...ref, networkId: ref.networkId.toUpperCase() }, 'queueRef.networkId must be a lowercase UUID'],
    ['a short network id', { ...ref, networkId: 'abc' }, 'queueRef.networkId must be a lowercase UUID'],
    ['a long network id', { ...ref, networkId: `${id()}${id()}` }, 'queueRef.networkId must be 1 to 36 characters without control characters'],
    ['a numeric broker', { ...ref, brokerId: 7 }, 'queueRef.brokerId must be 1 to 36 characters without control characters'],
    ['an empty queue id', { ...ref, queueId: '' }, 'queueRef.queueId must be 1 to 128 characters without control characters'],
    ['a long queue id', { ...ref, queueId: `a${'b'.repeat(128)}` }, 'queueRef.queueId must be 1 to 128 characters without control characters'],
    ['a queue id with a space', { ...ref, queueId: 'a b' }, 'queueRef.queueId must start with a letter or digit and continue with letters, digits, dot, underscore, colon, or dash'],
    ['a queue id starting with a dot', { ...ref, queueId: '.a' }, 'queueRef.queueId must start with a letter or digit and continue with letters, digits, dot, underscore, colon, or dash'],
  ])('refuse a reference that is %s', (_label, value, detail) => {
    expect(refusal(() => wire.parseQueueRef(value))).toMatchObject({ reason: 'INVALID_COMMAND', detail })
  })

  it.each([
    ['a broadcast to someone else', 'everyone', 'target must be an object'],
    ['another kind', { kind: 'host', id: ref.brokerId }, 'target.kind must be instance'],
    ['a bare string', 5, 'target must be an object'],
    ['a malformed id', { kind: 'instance', id: 'nope' }, 'target.id must be a lowercase UUID'],
    ['an unknown member', { kind: 'instance', id: ref.brokerId, extra: 1 }, 'target must carry exactly kind, id'],
  ])('refuse a target that is %s', (_label, value, detail) => {
    expect(refusal(() => wire.parseTarget(value))).toMatchObject({ reason: 'INVALID_COMMAND', detail })
  })

  it.each([
    ['a non-text body', { ...envelope, body: 1 }, 'envelope.body must be a string'],
    ['a member that is present but undefined', { ...envelope, sender: undefined }, 'envelope.sender must be 1 to 36 characters without control characters'],
    ['an unknown member', { ...envelope, extra: true }, 'envelope must carry exactly queueRef, messageId, sender, target, body, deliverUntil'],
    ['a zero deadline', { ...envelope, deliverUntil: 0 }, 'envelope.deliverUntil must be a safe integer of at least 1'],
    ['a fractional deadline', { ...envelope, deliverUntil: 1.5 }, 'envelope.deliverUntil must be a safe integer of at least 1'],
    ['a malformed sender', { ...envelope, sender: 'me' }, 'envelope.sender must be a lowercase UUID'],
    ['a bad message id', { ...envelope, messageId: '/m1' }, 'envelope.messageId must start with a letter or digit and continue with letters, digits, dot, underscore, colon, or dash'],
    ['a control character in the message id', { ...envelope, messageId: 'm\u0001' }, 'envelope.messageId must be 1 to 128 characters without control characters'],
    ['a bad target', { ...envelope, target: 'all' }, 'target must be an object'],
  ])('refuse an envelope with %s', (_label, value, detail) => {
    expect(refusal(() => wire.parseEnvelopeInput(value))).toMatchObject({ reason: 'INVALID_COMMAND', detail })
  })

  it('refuse an envelope that must carry a deadline but does not', () => {
    const { deliverUntil: _deadline, ...open } = envelope
    expect(refusal(() => wire.parseEnvelope(open))).toMatchObject({ reason: 'INVALID_COMMAND', detail: 'envelope.deliverUntil must be present' })
  })
})

const paths = { sender: [], recipient: [] }
const auditEntry = { offset: 0, sender: ref.brokerId, messageId: 'm', target: 'subscribers', body: 'b', acceptedAt: 1, deliverUntil: 2 }

describe('Remote parameters', () => {
  const token = permit()

  it('rebuild the parameters of every Remote', () => {
    expect(wire.parsePublishParams({ envelope })).toEqual({ envelope })
    expect(wire.parsePublishParams({ token, envelope })).toEqual({ token, envelope })
    expect(wire.parseDeliverParams({ token, envelope, offset: 3, paths })).toEqual({ token, envelope, offset: 3, paths })
    expect(wire.parseDelivery({ envelope, offset: 3, paths: { sender: [], recipient: [] } })).toEqual({ envelope, offset: 3, paths })
    expect(wire.parsePullParams({ token, queueRef: ref, after: 2 })).toEqual({ token, queueRef: ref, after: 2 })
    expect(wire.parseAckParams({ token, queueRef: ref, through: 2 })).toEqual({ token, queueRef: ref, through: 2 })
    expect(wire.parseSubscribeParams({ token, queueRef: ref })).toEqual({ token, queueRef: ref })
    expect(wire.parseUnsubscribeParams({ token, queueRef: ref })).toEqual({ token, queueRef: ref })
    const range = { fromOffset: 0, toOffset: 5, reason: 'review' }
    expect(wire.parseAuditParams({ token, queueRef: ref, ...range })).toEqual({ token, queueRef: ref, ...range })
    expect(wire.auditRange(range)).toEqual(range)
    expect(wire.auditRange({ fromOffset: 0, toOffset: 63, reason: 'r' })).toMatchObject({ toOffset: 63 })
    // A range that names no end spans one page from its start.
    expect(wire.auditRange({ fromOffset: 3, reason: 'r' })).toEqual({ fromOffset: 3, toOffset: 66, reason: 'r' })
  })

  it.each([
    ['publish without an envelope', () => wire.parsePublishParams({ token }), 'publish must carry exactly envelope, token'],
    ['publish with a malformed envelope', () => wire.parsePublishParams({ envelope: 1 }), 'envelope must be an object'],
    ['deliver without a token', () => wire.parseDeliverParams({ envelope, offset: 0, paths }), 'deliver must carry exactly token, envelope, offset, paths'],
    ['deliver with a token that is present but undefined', () => wire.parseDeliverParams({ token: undefined, envelope, offset: 0, paths }), 'deliver.token must be present'],
    ['deliver without a deadline', () => wire.parseDeliverParams({ token, envelope: { ...envelope, deliverUntil: undefined }, offset: 0, paths }), 'envelope.deliverUntil must be present'],
    ['deliver with a negative offset', () => wire.parseDeliverParams({ token, envelope, offset: -1, paths }), 'delivery.offset must be a safe integer of at least 0'],
    ['deliver with a malformed path', () => wire.parseDeliverParams({ token, envelope, offset: 0, paths: { sender: [], recipient: 'x' } }), 'paths.recipient must be an array of at most 1024 items'],
    ['deliver with a malformed path member', () => wire.parseDeliverParams({ token, envelope, offset: 0, paths: { sender: ['x'], recipient: [] } }), 'paths.sender[0] must be a lowercase UUID'],
    ['deliver with an unknown path', () => wire.parseDeliverParams({ token, envelope, offset: 0, paths: { sender: [], recipient: [], other: [] } }), 'paths must carry exactly sender, recipient'],
    ['deliver with too many admissions', () => wire.parseDeliverParams({ token, envelope, offset: 0, paths: { sender: new Array(1025).fill(ref.brokerId), recipient: [] } }), 'paths.sender must be an array of at most 1024 items'],
    ['pull without a token', () => wire.parsePullParams({ queueRef: ref, after: 0 }), 'pull must carry exactly token, queueRef, after'],
    ['pull with a token that is present but undefined', () => wire.parsePullParams({ token: undefined, queueRef: ref, after: 0 }), 'pull.token must be present'],
    ['pull with a negative offset', () => wire.parsePullParams({ token, queueRef: ref, after: -2 }), 'pull.after must be a safe integer of at least 0'],
    ['pull with an unknown member', () => wire.parsePullParams({ token, queueRef: ref, after: 0, more: 1 }), 'pull must carry exactly token, queueRef, after'],
    ['ack without a token', () => wire.parseAckParams({ queueRef: ref, through: 0 }), 'ack must carry exactly token, queueRef, through'],
    ['ack with a token that is present but undefined', () => wire.parseAckParams({ token: undefined, queueRef: ref, through: 0 }), 'ack.token must be present'],
    ['ack with a fractional cursor', () => wire.parseAckParams({ token, queueRef: ref, through: 0.5 }), 'ack.through must be a safe integer of at least 0'],
    ['ack with a malformed reference', () => wire.parseAckParams({ token, queueRef: {}, through: 0 }), 'queueRef must carry exactly networkId, brokerId, queueId'],
    ['subscribe without a token', () => wire.parseSubscribeParams({ queueRef: ref }), 'subscribe must carry exactly token, queueRef'],
    ['subscribe with a token that is present but undefined', () => wire.parseSubscribeParams({ token: undefined, queueRef: ref }), 'subscribe.token must be present'],
    ['unsubscribe with an unknown member', () => wire.parseUnsubscribeParams({ token, queueRef: ref, extra: 1 }), 'unsubscribe must carry exactly token, queueRef'],
    ['unsubscribe with a token that is present but undefined', () => wire.parseUnsubscribeParams({ token: undefined, queueRef: ref }), 'unsubscribe.token must be present'],
    ['audit without a token', () => wire.parseAuditParams({ queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'r' }), 'audit must carry exactly token, queueRef, fromOffset, toOffset, reason'],
    ['audit with a token that is present but undefined', () => wire.parseAuditParams({ token: undefined, queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'r' }), 'audit.token must be present'],
    ['audit with an unknown member', () => wire.parseAuditParams({ token, queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'r', extra: 1 }), 'audit must carry exactly token, queueRef, fromOffset, toOffset, reason'],
    ['audit out of order', () => wire.auditRange({ fromOffset: 2, toOffset: 1, reason: 'r' }), 'audit must span at most 64 offsets in order'],
    ['audit too wide', () => wire.auditRange({ fromOffset: 0, toOffset: 64, reason: 'r' }), 'audit must span at most 64 offsets in order'],
    ['audit with a fractional end', () => wire.auditRange({ fromOffset: 0, toOffset: 1.5, reason: 'r' }), 'audit.toOffset must be a safe integer of at least 0'],
    ['audit with an unknown member', () => wire.auditRange({ fromOffset: 0, toOffset: 5, reason: 'r', extra: 1 }), 'audit must carry exactly fromOffset, reason, toOffset'],
  ])('refuse %s', (_label, run, detail) => {
    expect(refusal(run)).toMatchObject({ reason: 'INVALID_COMMAND', detail })
  })

  it.each([
    ['an unknown member', { limit: 1, extra: 1 }, 'readInbox must carry exactly after, limit'],
    ['a zero limit', { limit: 0 }, 'readInbox.limit must be a safe integer of at least 1'],
    ['a limit past the bound', { limit: 501 }, 'readInbox.limit must be at most 500'],
    ['a negative cursor', { after: -1 }, 'readInbox.after must be a safe integer of at least 0'],
    ['a primitive', 3, 'readInbox must be an object'],
  ])('refuse an inbox query with %s', (_label, value, detail) => {
    expect(refusal(() => wire.parseInboxQuery(value))).toMatchObject({ reason: 'INVALID_COMMAND', detail })
  })

  it('apply the inbox query defaults and the bound', () => {
    expect(wire.parseInboxQuery({})).toEqual({ after: 0, limit: 50 })
    expect(wire.parseInboxQuery({ after: 4, limit: 500 })).toEqual({ after: 4, limit: 500 })
  })

  it.each([
    ['a non-text body', { messageId: 'm', body: [] }, 'message.body must be a string'],
    ['an unknown member', { messageId: 'm', body: 'b', extra: 1 }, 'message must carry exactly messageId, body, target, deliverUntil'],
    ['a zero deadline', { messageId: 'm', body: 'b', deliverUntil: 0 }, 'message.deliverUntil must be a safe integer of at least 1'],
    ['a malformed target', { messageId: 'm', body: 'b', target: { kind: 'instance', id: 'x' } }, 'target.id must be a lowercase UUID'],
    ['a malformed id', { messageId: '-m', body: 'b' }, 'message.messageId must start with a letter or digit and continue with letters, digits, dot, underscore, colon, or dash'],
  ])('refuse a publish input with %s', (_label, value, detail) => {
    expect(refusal(() => wire.parsePublishInput(value))).toMatchObject({ reason: 'INVALID_COMMAND', detail })
  })

  it('rebuild a publish input with and without a target and a deadline', () => {
    expect(wire.parsePublishInput({ messageId: 'm', body: 'b' })).toEqual({ messageId: 'm', body: 'b' })
    expect(wire.parsePublishInput({ messageId: 'm', body: 'b', target: 'subscribers', deliverUntil: 9 })).toEqual({ messageId: 'm', body: 'b', target: 'subscribers', deliverUntil: 9 })
  })
})

describe('caller-supplied scalars', () => {
  it('rebuild a basis, a session id, a reason, a count, a queue id, and a window', () => {
    expect(wire.parseBasis('root')).toBe('root')
    expect(wire.parseBasis(ref.brokerId)).toBe(ref.brokerId)
    expect(wire.parseSessionId('session-1')).toBe('session-1')
    expect(wire.parseReason('because')).toBe('because')
    expect(wire.parseCount(3, 'n')).toBe(3)
    expect(wire.parseQueueId('q:1')).toBe('q:1')
    expect(wire.parseWindow(5)).toBe(5)
  })

  it.each([
    ['a basis that is neither root nor a rule id', () => wire.parseBasis('self'), 'basis must be a lowercase UUID'],
    ['a basis that is not text', () => wire.parseBasis(1), 'basis must be 1 to 36 characters without control characters'],
    ['an empty session id', () => wire.parseSessionId(''), 'sessionId must be 1 to 256 characters without control characters'],
    ['a long session id', () => wire.parseSessionId('s'.repeat(257)), 'sessionId must be 1 to 256 characters without control characters'],
    ['a multiline reason', () => wire.parseReason('two\nlines'), 'reason must be 1 to 1024 characters without control characters'],
    ['a long reason', () => wire.parseReason('r'.repeat(1025)), 'reason must be 1 to 1024 characters without control characters'],
    ['a fractional count', () => wire.parseCount(1.5, 'n'), 'n must be a safe integer of at least 0'],
    ['a negative count', () => wire.parseCount(-1, 'n'), 'n must be a safe integer of at least 0'],
    ['a queue id with a slash', () => wire.parseQueueId('a/b'), 'queueId must start with a letter or digit and continue with letters, digits, dot, underscore, colon, or dash'],
    ['a zero window', () => wire.parseWindow(0), 'deliverMs must be a safe integer of at least 1'],
    ['a non-numeric window', () => wire.parseWindow('ms'), 'deliverMs must be a safe integer of at least 1'],
  ])('refuse %s', (_label, run, detail) => {
    expect(refusal(run)).toMatchObject({ reason: 'INVALID_COMMAND', detail })
  })
})

describe('peer answers', () => {
  it('rebuild the answers of publish, ack, deliver, pull, and audit', () => {
    expect(wire.parsePublishAnswer({ offset: 2 })).toEqual({ offset: 2 })
    expect(wire.parseAckAnswer({ through: 2 })).toEqual({ through: 2 })
    expect(wire.parseDeliverAnswer({ state: 'injected' })).toEqual({ state: 'injected' })
    expect(wire.parseDeliverAnswer({ state: 'skipped', skipReason: 'expired' })).toEqual({ state: 'skipped', skipReason: 'expired' })
    const audit = { caller: ref.brokerId, reason: 'r', at: 1, fromOffset: 0, toOffset: 0, count: 1 }
    expect(wire.parseAuditPage({ entries: [auditEntry], audit })).toEqual({ entries: [auditEntry], audit })
    const delivered = { ...envelope, sender: ref.brokerId }
    expect(wire.parsePullAnswer({ entries: [{ envelope: delivered, offset: 0, paths }], through: 0 })).toEqual({
      entries: [{ envelope: delivered, offset: 0, paths }], through: 0,
    })
  })

  it.each([
    ['a publish answer without an offset', () => wire.parsePublishAnswer({}), 'publish answer must carry exactly offset'],
    ['a publish answer with a negative offset', () => wire.parsePublishAnswer({ offset: -1 }), 'publish answer offset must be a safe integer of at least 0'],
    ['an ack answer with an unknown member', () => wire.parseAckAnswer({ through: 0, more: 1 }), 'ack answer must carry exactly through'],
    ['a deliver answer in an unknown state', () => wire.parseDeliverAnswer({ state: 'lost' }), 'deliver answer.state must be one of pending, injected, skipped'],
    ['a skipped deliver answer without a reason', () => wire.parseDeliverAnswer({ state: 'skipped' }), 'deliver answer.skipReason must be one of expired, unsubscribed, path-closed'],
    ['a taken deliver answer with a stray reason', () => wire.parseDeliverAnswer({ state: 'pending', skipReason: 'expired' }), 'deliver answer.skipReason is present on a record that was not skipped'],
    ['a pull answer whose entries are not a list', () => wire.parsePullAnswer({ entries: {}, through: 0 }), 'pull answer entries must be an array of at most 64 items'],
    ['a pull answer with too many entries', () => wire.parsePullAnswer({ entries: new Array(65).fill({ envelope, offset: 0, paths }), through: 0 }), 'pull answer entries must be an array of at most 64 items'],
    ['a malformed pull entry', () => wire.parsePullAnswer({ entries: [{ envelope, offset: -1, paths }], through: 0 }), 'pull answer entry 0 offset must be a safe integer of at least 0'],
    ['a pull entry with an unknown member', () => wire.parsePullAnswer({ entries: [{ envelope, offset: 0, paths, more: 1 }], through: 0 }), 'pull answer entry 0 must carry exactly envelope, offset, paths'],
    ['a pull answer without a cursor', () => wire.parsePullAnswer({ entries: [] }), 'pull answer must carry exactly entries, through'],
    ['an audit page whose entries are not a list', () => wire.parseAuditPage({ entries: 1, audit: {} }), 'audit page entries must be an array of at most 64 items'],
    ['an audit entry with a non-text body', () => wire.parseAuditPage({ entries: [{ ...auditEntry, body: 1 }], audit: {} }), 'audit entry 0 body must be a string'],
    ['an audit entry with an unknown member', () => wire.parseAuditPage({ entries: [{ ...auditEntry, extra: 1 }], audit: {} }), 'audit entry 0 must carry exactly offset, sender, messageId, target, body, acceptedAt, deliverUntil'],
    ['an audit entry with a bad sender', () => wire.parseAuditPage({ entries: [{ ...auditEntry, sender: 'x' }], audit: {} }), 'audit entry 0 sender must be a lowercase UUID'],
    ['an audit entry with a bad message id', () => wire.parseAuditPage({ entries: [{ ...auditEntry, messageId: '-a' }], audit: {} }), 'audit entry 0 messageId must start with a letter or digit and continue with letters, digits, dot, underscore, colon, or dash'],
    ['an audit entry with a bad target', () => wire.parseAuditPage({ entries: [{ ...auditEntry, target: 4 }], audit: {} }), 'target must be an object'],
    ['an audit entry with a bad deadline', () => wire.parseAuditPage({ entries: [{ ...auditEntry, deliverUntil: 0 }], audit: {} }), 'audit entry 0 deliverUntil must be a safe integer of at least 1'],
    ['an audit entry with a bad offset', () => wire.parseAuditPage({ entries: [{ ...auditEntry, offset: -1 }], audit: {} }), 'audit entry 0 offset must be a safe integer of at least 0'],
    ['an audit entry with a bad time', () => wire.parseAuditPage({ entries: [{ ...auditEntry, acceptedAt: 'x' }], audit: {} }), 'audit entry 0 acceptedAt must be a safe integer of at least 0'],
    ['an audit page with an unknown member', () => wire.parseAuditPage({ entries: [], audit: {}, more: 1 }), 'audit page must carry exactly entries, audit'],
    ['an audit summary with an unknown member', () => wire.parseAuditPage({ entries: [], audit: { caller: ref.brokerId, reason: 'r', at: 1, fromOffset: 0, toOffset: 0, count: 0, more: 1 } }), 'audit must carry exactly caller, reason, at, fromOffset, toOffset, count'],
    ['an audit summary with a bad caller', () => wire.parseAuditPage({ entries: [], audit: { caller: 'x', reason: 'r', at: 1, fromOffset: 0, toOffset: 0, count: 0 } }), 'audit.caller must be a lowercase UUID'],
    ['an audit summary with a bad reason', () => wire.parseAuditPage({ entries: [], audit: { caller: ref.brokerId, reason: '', at: 1, fromOffset: 0, toOffset: 0, count: 0 } }), 'reason must be 1 to 1024 characters without control characters'],
    ['an audit summary with a bad time', () => wire.parseAuditPage({ entries: [], audit: { caller: ref.brokerId, reason: 'r', at: -1, fromOffset: 0, toOffset: 0, count: 0 } }), 'audit.at must be a safe integer of at least 0'],
    ['an audit summary with a bad range', () => wire.parseAuditPage({ entries: [], audit: { caller: ref.brokerId, reason: 'r', at: 1, fromOffset: 0.5, toOffset: 0, count: 0 } }), 'audit.fromOffset must be a safe integer of at least 0'],
    ['an audit summary with a bad end', () => wire.parseAuditPage({ entries: [], audit: { caller: ref.brokerId, reason: 'r', at: 1, fromOffset: 0, toOffset: -1, count: 0 } }), 'audit.toOffset must be a safe integer of at least 0'],
    ['an audit summary with a bad count', () => wire.parseAuditPage({ entries: [], audit: { caller: ref.brokerId, reason: 'r', at: 1, fromOffset: 0, toOffset: 0, count: 'n' } }), 'audit.count must be a safe integer of at least 0'],
  ])('refuse %s', (_label, run, detail) => {
    expect(refusal(run)).toMatchObject({ reason: 'INVALID_COMMAND', detail })
  })
})

describe('durable records', () => {
  const queue = { queueRef: ref, deliverMs: 5, createdAt: 1, nextOffset: 1, bytes: 5 }
  const delivery: QueueDeliveryRecord = { recipientId: ref.brokerId, path: [], state: 'pending', at: 1 }
  const message: QueueMessageRecord = { offset: 0, messageId: 'm1', sender: ref.brokerId, senderPath: [], target: 'subscribers', body: 'hello', acceptedAt: 1, deliverUntil: 10, deliveries: [delivery] }
  const entry: InboxEntry = { seq: 1, queueRef: ref, offset: 0, messageId: 'm1', sender: ref.brokerId, body: 'hello', receivedAt: 1, state: 'pending' }

  it('rebuild every record', () => {
    expect(wire.parseQueueRecord(queue)).toEqual(queue)
    expect(wire.parseMessageRecord(message)).toEqual(message)
    expect(wire.parseMessageRecord({ ...message, deliveries: [{ ...delivery, state: 'skipped' as const, skipReason: 'expired' as const }] })).toMatchObject({ deliveries: [{ state: 'skipped', skipReason: 'expired' }] })
    // A copy keeps the count of its failed attempts once it settles.
    const failed: QueueDeliveryRecord = { ...delivery, failures: 2 }
    expect(wire.parseMessageRecord({ ...message, deliveries: [failed] })).toEqual({ ...message, deliveries: [failed] })
    expect(wire.parseMessageRecord({ ...message, deliveries: [{ ...failed, state: 'delivered' }] })).toEqual({ ...message, deliveries: [{ ...failed, state: 'delivered' }] })
    expect(wire.parseMessageId({ offset: 0, digest: 'AAAA' })).toEqual({ offset: 0, digest: 'AAAA' })
    expect(wire.parseInboxEntry(entry)).toEqual(entry)
    expect(wire.parseInboxEntry({ ...entry, state: 'skipped', skipReason: 'unsubscribed' })).toEqual({ ...entry, state: 'skipped', skipReason: 'unsubscribed' })
    expect(wire.parseInboxEntry({ ...entry, state: 'injected' })).toEqual({ ...entry, state: 'injected' })
    const subscription = { queueRef: ref, subscriberId: ref.brokerId, path: [], subscribedAt: 1 }
    expect(wire.parseSubscription(subscription)).toEqual(subscription)
    expect(wire.parseSubscription({ queueRef: ref, subscriberId: ref.brokerId, path: [], subscribedAt: 1, sessionId: 's' })).toMatchObject({ sessionId: 's' })
    expect(wire.parseCursor({ through: 1, at: 2 })).toEqual({ through: 1, at: 2 })
    const audit = { seq: 1, caller: ref.brokerId, queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'r', at: 1, outcome: 'granted', count: 1 }
    expect(wire.parseAuditRecord(audit)).toEqual(audit)
  })

  it.each([
    ['a queue record with an unknown member', () => wire.parseQueueRecord({ ...queue, extra: 1 }), 'queue record must carry exactly queueRef, deliverMs, createdAt, nextOffset, bytes'],
    ['a queue record with a zero window', () => wire.parseQueueRecord({ ...queue, deliverMs: 0 }), 'queue record deliverMs must be a safe integer of at least 1'],
    ['a queue record with a bad creation time', () => wire.parseQueueRecord({ ...queue, createdAt: 'x' }), 'queue record createdAt must be a safe integer of at least 0'],
    ['a queue record with a bad pointer', () => wire.parseQueueRecord({ ...queue, nextOffset: -1 }), 'queue record nextOffset must be a safe integer of at least 0'],
    ['a queue record with bad bytes', () => wire.parseQueueRecord({ ...queue, bytes: 1.5 }), 'queue record bytes must be a safe integer of at least 0'],
    ['a queue record with a bad reference', () => wire.parseQueueRecord({ ...queue, queueRef: null }), 'queueRef must be an object'],
    ['a message whose deliveries are not a list', () => wire.parseMessageRecord({ ...message, deliveries: {} }), 'message record deliveries must be an array of at most 4096 items'],
    ['a message with too many deliveries', () => wire.parseMessageRecord({ ...message, deliveries: new Array(4097).fill(delivery) }), 'message record deliveries must be an array of at most 4096 items'],
    ['a message with a bad delivery offset', () => wire.parseMessageRecord({ ...message, offset: -1 }), 'message record offset must be a safe integer of at least 0'],
    ['a message with a bad sender path', () => wire.parseMessageRecord({ ...message, senderPath: ['x'] }), 'message record senderPath[0] must be a lowercase UUID'],
    ['a message with a bad acceptance time', () => wire.parseMessageRecord({ ...message, acceptedAt: null }), 'message record acceptedAt must be a safe integer of at least 0'],
    ['a delivery that is not an object', () => wire.parseMessageRecord({ ...message, deliveries: [1] }), 'message record delivery 0 must be an object'],
    ['a delivery with an unknown member', () => wire.parseMessageRecord({ ...message, deliveries: [{ ...delivery, extra: 1 }] }), 'message record delivery 0 must carry exactly recipientId, path, state, at, skipReason, failures'],
    ['a delivery with a negative count of failed attempts', () => wire.parseMessageRecord({ ...message, deliveries: [{ ...delivery, failures: -1 }] }), 'message record delivery 0 failures must be a safe integer of at least 0'],
    ['a delivery with a fractional count of failed attempts', () => wire.parseMessageRecord({ ...message, deliveries: [{ ...delivery, failures: 1.5 }] }), 'message record delivery 0 failures must be a safe integer of at least 0'],
    ['a delivery in an unknown state', () => wire.parseMessageRecord({ ...message, deliveries: [{ ...delivery, state: 'injected' }] }), 'message record delivery 0.state must be one of pending, delivered, skipped'],
    ['a skipped delivery without a reason', () => wire.parseMessageRecord({ ...message, deliveries: [{ ...delivery, state: 'skipped' }] }), 'message record delivery 0.skipReason must be one of expired, unsubscribed, path-closed'],
    ['a delivered delivery with a stray reason', () => wire.parseMessageRecord({ ...message, deliveries: [{ ...delivery, state: 'delivered', skipReason: 'expired' }] }), 'message record delivery 0.skipReason is present on a record that was not skipped'],
    ['a delivery with a bad recipient', () => wire.parseMessageRecord({ ...message, deliveries: [{ ...delivery, recipientId: '' }] }), 'message record delivery 0 recipientId must be 1 to 36 characters without control characters'],
    ['a delivery with a bad path', () => wire.parseMessageRecord({ ...message, deliveries: [{ ...delivery, path: null }] }), 'message record delivery 0 path must be an array of at most 1024 items'],
    ['a delivery with a bad time', () => wire.parseMessageRecord({ ...message, deliveries: [{ ...delivery, at: 'x' }] }), 'message record delivery 0 at must be a safe integer of at least 0'],
    ['a message id with an unknown member', () => wire.parseMessageId({ offset: 0, digest: 'A', extra: 1 }), 'message id must carry exactly offset, digest'],
    ['a message id with a bad digest', () => wire.parseMessageId({ offset: 0, digest: '' }), 'message id digest must be 1 to 128 characters without control characters'],
    ['a message id with a bad offset', () => wire.parseMessageId({ offset: 'x', digest: 'A' }), 'message id offset must be a safe integer of at least 0'],
    ['an inbox entry with an unknown member', () => wire.parseInboxEntry({ ...entry, extra: 1 }), 'inbox entry must carry exactly seq, queueRef, offset, messageId, sender, body, receivedAt, state, skipReason'],
    ['an inbox entry with a bad arrival number', () => wire.parseInboxEntry({ ...entry, seq: 0.5 }), 'inbox entry seq must be a safe integer of at least 0'],
    ['an inbox entry with a bad offset', () => wire.parseInboxEntry({ ...entry, offset: -1 }), 'inbox entry offset must be a safe integer of at least 0'],
    ['an inbox entry with a bad message id', () => wire.parseInboxEntry({ ...entry, messageId: '#m' }), 'inbox entry messageId must start with a letter or digit and continue with letters, digits, dot, underscore, colon, or dash'],
    ['an inbox entry with a bad sender', () => wire.parseInboxEntry({ ...entry, sender: 1 }), 'inbox entry sender must be 1 to 36 characters without control characters'],
    ['an inbox entry with a non-text body', () => wire.parseInboxEntry({ ...entry, body: null }), 'inbox entry body must be a string'],
    ['an inbox entry with a bad arrival time', () => wire.parseInboxEntry({ ...entry, receivedAt: -1 }), 'inbox entry receivedAt must be a safe integer of at least 0'],
    ['an inbox entry in an unknown state', () => wire.parseInboxEntry({ ...entry, state: 'delivered' }), 'inbox entry.state must be one of pending, injected, skipped'],
    ['a taken inbox entry with a stray reason', () => wire.parseInboxEntry({ ...entry, skipReason: 'expired' }), 'inbox entry.skipReason is present on a record that was not skipped'],
    ['a subscription with an unknown member', () => wire.parseSubscription({ queueRef: ref, subscriberId: ref.brokerId, path: [], subscribedAt: 1, extra: 1 }), 'subscription must carry exactly queueRef, subscriberId, path, subscribedAt, sessionId'],
    ['a subscription with a bad subscriber', () => wire.parseSubscription({ queueRef: ref, subscriberId: 'x', path: [], subscribedAt: 1 }), 'subscription.subscriberId must be a lowercase UUID'],
    ['a subscription with a bad path', () => wire.parseSubscription({ queueRef: ref, subscriberId: ref.brokerId, path: {}, subscribedAt: 1 }), 'subscription.path must be an array of at most 1024 items'],
    ['a subscription with a bad time', () => wire.parseSubscription({ queueRef: ref, subscriberId: ref.brokerId, path: [], subscribedAt: 'x' }), 'subscription.subscribedAt must be a safe integer of at least 0'],
    ['a subscription with a bad session', () => wire.parseSubscription({ queueRef: ref, subscriberId: ref.brokerId, path: [], subscribedAt: 1, sessionId: '' }), 'sessionId must be 1 to 256 characters without control characters'],
    ['a cursor with an unknown member', () => wire.parseCursor({ through: 0, at: 0, extra: 1 }), 'cursor must carry exactly through, at'],
    ['a cursor with a bad time', () => wire.parseCursor({ through: 0, at: 'x' }), 'cursor at must be a safe integer of at least 0'],
    ['an audit record with an unknown member', () => wire.parseAuditRecord({ seq: 1, caller: ref.brokerId, queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'r', at: 1, outcome: 'granted', count: 1, extra: 1 }), 'audit record must carry exactly seq, caller, queueRef, fromOffset, toOffset, reason, at, outcome, count'],
    ['an audit record with a bad arrival number', () => wire.parseAuditRecord({ seq: -1, caller: ref.brokerId, queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'r', at: 1, outcome: 'granted', count: 1 }), 'audit record seq must be a safe integer of at least 0'],
    ['an audit record with a bad caller', () => wire.parseAuditRecord({ seq: 1, caller: 'x', queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'r', at: 1, outcome: 'granted', count: 1 }), 'audit record caller must be a lowercase UUID'],
    ['an audit record with a bad start', () => wire.parseAuditRecord({ seq: 1, caller: ref.brokerId, queueRef: ref, fromOffset: 'x', toOffset: 0, reason: 'r', at: 1, outcome: 'granted', count: 1 }), 'audit record fromOffset must be a safe integer of at least 0'],
    ['an audit record with a bad end', () => wire.parseAuditRecord({ seq: 1, caller: ref.brokerId, queueRef: ref, fromOffset: 0, toOffset: 'x', reason: 'r', at: 1, outcome: 'granted', count: 1 }), 'audit record toOffset must be a safe integer of at least 0'],
    ['an audit record with a bad reason', () => wire.parseAuditRecord({ seq: 1, caller: ref.brokerId, queueRef: ref, fromOffset: 0, toOffset: 0, reason: 5, at: 1, outcome: 'granted', count: 1 }), 'reason must be 1 to 1024 characters without control characters'],
    ['an audit record with a bad time', () => wire.parseAuditRecord({ seq: 1, caller: ref.brokerId, queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'r', at: 'x', outcome: 'granted', count: 1 }), 'audit record at must be a safe integer of at least 0'],
    ['an audit record with an unknown outcome', () => wire.parseAuditRecord({ seq: 1, caller: ref.brokerId, queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'r', at: 1, outcome: 'lost', count: 1 }), 'audit record outcome must be one of granted, denied, retention-gap'],
    ['an audit record with a bad count', () => wire.parseAuditRecord({ seq: 1, caller: ref.brokerId, queueRef: ref, fromOffset: 0, toOffset: 0, reason: 'r', at: 1, outcome: 'granted', count: 'x' }), 'audit record count must be a safe integer of at least 0'],
  ])('refuse %s', (_label, run, detail) => {
    expect(refusal(run)).toMatchObject({ reason: 'INVALID_COMMAND', detail })
  })
})

describe('tokens, digests, keys, and resources', () => {
  it('name the actor a permit claims and refuse anything that is not a permit', () => {
    const token = permit()
    expect(wire.claimedActor(token)).toBe(token.actorId)
    expect(refusal(() => wire.claimedActor({ ...token, extra: 1 }))).toMatchObject({ reason: 'INVALID_PROOF', detail: 'the token is not a permit' })
    expect(refusal(() => wire.claimedActor(undefined))).toMatchObject({ reason: 'INVALID_PROOF' })
  })

  it('measure an envelope in UTF-8 bytes and digest the content a retry repeats', () => {
    const ascii = { ...envelope, body: 'a'.repeat(10) }
    expect(wire.envelopeBytes(ascii)).toBe(Buffer.byteLength(JSON.stringify(ascii), 'utf8'))
    const multibyte = { ...envelope, body: 'é'.repeat(10) }
    expect(wire.envelopeBytes(multibyte)).toBe(wire.envelopeBytes(ascii) + 10)
    expect(wire.contentDigest(envelope)).toBe(wire.contentDigest({ ...envelope, deliverUntil: 99 }))
    expect(wire.contentDigest(envelope)).not.toBe(wire.contentDigest({ ...envelope, body: 'hellp' }))
    expect(wire.samePath([], [])).toBe(true)
    expect(wire.samePath([ref.brokerId as never], [ref.brokerId as never])).toBe(true)
    expect(wire.samePath([ref.brokerId as never], [])).toBe(false)
    expect(wire.samePath([ref.brokerId as never], [ref.networkId as never])).toBe(false)
  })

  it('derive every storage key, topic, and resource from the fields they bind', () => {
    const key = `${ref.networkId}/${ref.brokerId}/orders`
    expect(wire.queueKey(ref)).toBe(key)
    expect(wire.queueTopic(ref)).toBe(`network:${ref.brokerId}:orders`)
    expect(wire.messageKey(key, 3)).toBe(`${key}#3`)
    expect(wire.messageIdKey(key, ref.brokerId, 'm1')).toBe(`${key}@${ref.brokerId}@m1`)
    expect(wire.inboxKey(key, 3, ref.brokerId)).toBe(`${key}#3@${ref.brokerId}`)
    expect(wire.subscriberKey(key, ref.brokerId)).toBe(`${key}@${ref.brokerId}`)
    const queue = { networkId: ref.networkId, brokerId: ref.brokerId, queueId: 'orders' }
    expect(wire.createResource(ref)).toEqual({ via: 'network-queue', action: 'create', queue })
    const digest = expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u) as string
    expect(wire.publishResource(envelope)).toEqual({ via: 'network-queue', action: 'publish', queue, messageId: 'm1', digest, target: 'subscribers' })
    expect(wire.subscribeResource(ref)).toEqual({ via: 'network-queue', action: 'subscribe', queue })
    expect(wire.unsubscribeResource(ref)).toEqual({ via: 'network-queue', action: 'unsubscribe', queue })
    expect(wire.readResource(ref, 3, ref.brokerId)).toEqual({ via: 'network-queue', action: 'read', queue, offset: 3, recipient: ref.brokerId })
    expect(wire.pullResource(ref, 3)).toEqual({ via: 'network-queue', action: 'pull', queue, after: 3 })
    expect(wire.ackResource(ref, 3)).toEqual({ via: 'network-queue', action: 'ack', queue, through: 3 })
    expect(wire.auditResource(ref, 1, 3)).toEqual({ via: 'network-queue', action: 'audit', queue, fromOffset: 1, toOffset: 3 })
    expect(wire.inboxResource(ref.networkId)).toEqual({ via: 'network-queue', action: 'inbox', networkId: ref.networkId })
    expect(wire.queueTargets(ref.brokerId, ref.brokerId)).toEqual([{ kind: 'node', id: ref.brokerId }])
    expect(wire.queueTargets(ref.brokerId, ref.networkId as never)).toEqual([{ kind: 'node', id: ref.brokerId }, { kind: 'node', id: ref.networkId }])
  })

  it('address the envelope a publish sends to a broadcast unless the caller named a target', () => {
    const sender = ref.networkId as never
    expect(wire.outgoingEnvelope(ref, sender, { messageId: 'm', body: 'b' })).toEqual({ queueRef: ref, messageId: 'm', sender, target: 'subscribers', body: 'b' })
    expect(wire.outgoingEnvelope(ref, sender, { messageId: 'm', body: 'b', target: 'subscribers', deliverUntil: 4 })).toEqual({ queueRef: ref, messageId: 'm', sender, target: 'subscribers', body: 'b', deliverUntil: 4 })
  })

  it('bound the wire', () => {
    expect(wire.ENVELOPE_MAX_BYTES).toBe(262_144)
    const bounds = [wire.AUDIT_PAGE_MAX, wire.PULL_PAGE_MAX, wire.INBOX_PAGE_DEFAULT, wire.INBOX_PAGE_MAX, wire.REASON_MAX_CHARS]
    expect(bounds).toEqual([64, 64, 50, 500, 1024])
  })
})
