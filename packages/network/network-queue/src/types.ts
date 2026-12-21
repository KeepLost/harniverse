/**
 * Wire, configuration, and durable-record vocabulary of the instance network queue: plain JSON shapes shared by the
 * service, its Remote callers, the link port, and the storage domain.
 * @module @deepseek-ai/dsh-network-queue/types
 */
import type { NetworkAdmissionId, NetworkId, NetworkNodeId, NetworkPermit, RuleBasis } from '@deepseek-ai/dsh-network-governance'

/** One queue as its broker registered it at the root. */
export interface QueueRef {
  readonly networkId: NetworkId
  /** The node that keeps the queue's log. */
  readonly brokerId: NetworkNodeId
  /** The queue's id inside its broker; it matches the governance queue id grammar. */
  readonly queueId: string
}

/** Whom one message is for: every subscriber at commit, or one named instance. */
export type QueueTarget = 'subscribers' | { readonly kind: 'instance'; readonly id: NetworkNodeId }

/** One message as it stands in the broker log and crosses the wire to a recipient. */
export interface QueueEnvelope {
  readonly queueRef: QueueRef
  /** The sender's id of the message, unique per sender inside its queue. */
  readonly messageId: string
  /** The instance that published the message; the broker takes it from a verified credential. */
  readonly sender: NetworkNodeId
  readonly target: QueueTarget
  /** The message text as UTF-8; a message carries nothing else. */
  readonly body: string
  /** Unix milliseconds; the message is not delivered at or after this time. */
  readonly deliverUntil: number
}

/** What a publisher hands over: the envelope without a deadline; the broker sets one from the queue's `deliverMs` when absent. */
export interface QueueEnvelopeInput {
  readonly queueRef: QueueRef
  readonly messageId: string
  readonly sender: NetworkNodeId
  readonly target: QueueTarget
  readonly body: string
  readonly deliverUntil?: number
}

/** The open admissions on two paths as the broker recorded them at commit. */
export interface QueueAdmissionPaths {
  /** The sender's path. */
  readonly sender: readonly NetworkAdmissionId[]
  /** The recipient's path. */
  readonly recipient: readonly NetworkAdmissionId[]
}

/** One message on its way to one recipient. */
export interface QueueDelivery {
  readonly envelope: QueueEnvelope
  readonly offset: number
  readonly paths: QueueAdmissionPaths
}

/** What became of a message in an instance's inbox. */
export type InboxState = 'pending' | 'injected'

/** Why a recipient did not take a message. */
export type QueueSkipReason = 'expired' | 'unsubscribed' | 'path-closed'

/** A record the recipient took, or refused with the reason. */
export type QueueOutcome = { readonly state: InboxState } | { readonly state: 'skipped'; readonly skipReason: QueueSkipReason }

/** The provenance a landed message declares to the session queue: what the delivered user message's source carries as `network`. */
export interface QueueNetworkProvenance {
  /** The instance that published the message. */
  readonly sender: NetworkNodeId
  /** The queue the message was published on. */
  readonly queueRef: QueueRef
  /** The sender's id of the message inside its queue. */
  readonly messageId: string
}

/** What every inbox entry carries. */
export interface InboxFields {
  /** Arrival number inside this instance; `readInbox` orders by it. */
  readonly seq: number
  readonly queueRef: QueueRef
  /** The message's offset in its queue. */
  readonly offset: number
  readonly messageId: string
  readonly sender: NetworkNodeId
  readonly body: string
  /** Unix milliseconds of the arrival. */
  readonly receivedAt: number
}

/** One message as it sits in an instance's inbox: `injected` once a session queue took it, or skipped with the reason. */
export type InboxEntry = InboxFields & QueueOutcome

/** What `publish` sends. */
export interface QueuePublishInput {
  readonly messageId: string
  /** Defaults to `subscribers`. */
  readonly target?: QueueTarget
  readonly body: string
  /** Defaults to the queue's delivery window from the moment the broker accepts the message. */
  readonly deliverUntil?: number
}

/** One message of an audit page. */
export interface QueueAuditEntry {
  readonly offset: number
  readonly sender: NetworkNodeId
  readonly messageId: string
  readonly target: QueueTarget
  readonly body: string
  /** Unix milliseconds of the commit. */
  readonly acceptedAt: number
  readonly deliverUntil: number
}

/** The record of one audit read, returned beside its page. */
export interface QueueAuditSummary {
  /** The instance that read. */
  readonly caller: NetworkNodeId
  readonly reason: string
  /** Unix milliseconds of the read. */
  readonly at: number
  /** The first offset requested. */
  readonly fromOffset: number
  /** The last offset served: the requested end, cut at the end of the log. */
  readonly toOffset: number
  /** How many entries the page holds. */
  readonly count: number
}

/** One page of the broker log, with the record of the read. */
export interface QueueAuditPage {
  readonly entries: readonly QueueAuditEntry[]
  readonly audit: QueueAuditSummary
}

/** One page a pulling recipient receives, as the entries its inbox holds for it. */
export interface QueuePullPage {
  readonly entries: readonly InboxEntry[]
  /** The `after` the next pull passes. */
  readonly through: number
}

/** Options of `createQueue`. */
export interface QueueCreateOptions {
  /** The delivery window of the queue's messages; defaults to `defaultDeliverMs`. */
  readonly deliverMs?: number
  /** The rule the registration rests on; `root` for the root, a rule id covering `queue.create` for any other instance. */
  readonly basis?: RuleBasis
}

/** Options of `subscribe`. */
export interface QueueSubscribeOptions {
  /** The local session a landed message is handed to; absent keeps every message in the inbox. */
  readonly sessionId?: string
}

/** Options of `auditRead`. */
export interface QueueAuditOptions {
  /** The first offset to read, inclusive. */
  readonly fromOffset: number
  /** The last offset to read, inclusive; the broker cuts it at the end of the log. Absent, the range spans one page from `fromOffset`. */
  readonly toOffset?: number
  /** Why the log is read; the broker records it. */
  readonly reason: string
}

/** Options of `readInbox`. */
export interface QueueInboxQuery {
  /** Return entries whose `seq` is greater; defaults to `0`. */
  readonly after?: number
  /** At most this many entries; `50` by default, `500` at most. */
  readonly limit?: number
}

/** Parameters of `networkQueue/publish`, the commit point. */
export interface QueuePublishParams {
  /** The root's `queue.publish` permit for the sender at this broker; absent only when the sender is this broker. */
  readonly token?: NetworkPermit
  readonly envelope: QueueEnvelopeInput
}

/** The answer of `networkQueue/publish`. */
export interface QueuePublishAnswer {
  /** The offset the message was committed at, or the offset of the identical earlier message. */
  readonly offset: number
}

/** Parameters of `networkQueue/deliver`. */
export interface QueueDeliverParams extends QueueDelivery {
  /**
   * The root's `queue.read` permit the broker obtained for delivering this message to this recipient: its actor is
   * the broker, its executor the recipient, and the recipient consumes it here.
   */
  readonly token: NetworkPermit
}

/** The answer of `networkQueue/deliver`. */
export type QueueDeliverAnswer = QueueOutcome

/** Parameters of `networkQueue/pull`; the reader is the permit's actor. */
export interface QueuePullParams {
  /** The root's `queue.read` permit for the reader pulling this page. */
  readonly token: NetworkPermit
  readonly queueRef: QueueRef
  /** The first offset still wanted; a fresh reader passes `0`. */
  readonly after: number
}

/** One message of a `networkQueue/pull` page. */
export interface QueuePullEntry {
  readonly envelope: QueueEnvelope
  readonly offset: number
  readonly paths: QueueAdmissionPaths
}

/** The answer of `networkQueue/pull`. */
export interface QueuePullAnswer {
  readonly entries: readonly QueuePullEntry[]
  /** The `after` the next pull passes: past the last offset of the page, or unchanged when the page is empty. */
  readonly through: number
}

/** Parameters of `networkQueue/ack`; the reader is the permit's actor. */
export interface QueueAckParams {
  /** The root's `queue.read` permit for the reader acknowledging this cursor. */
  readonly token: NetworkPermit
  readonly queueRef: QueueRef
  /** The first offset the reader has not accounted for; everything below it is acknowledged. */
  readonly through: number
}

/** The answer of `networkQueue/ack`. */
export interface QueueAckAnswer {
  /** The cursor now in force. */
  readonly through: number
}

/** Parameters of `networkQueue/subscribe`; the subscriber is the permit's actor. */
export interface QueueSubscribeParams {
  /** The root's `queue.subscribe` permit for the subscriber at this broker. */
  readonly token: NetworkPermit
  readonly queueRef: QueueRef
}

/** Parameters of `networkQueue/unsubscribe`; the subscriber is the permit's actor. */
export interface QueueUnsubscribeParams {
  /** The root's `queue.subscribe` permit for the subscriber leaving this broker. */
  readonly token: NetworkPermit
  readonly queueRef: QueueRef
}

/** Parameters of `networkQueue/audit`; the caller is the permit's actor. */
export interface QueueAuditParams {
  /** The root's `queue.audit` permit for the caller reading this range at this broker. */
  readonly token: NetworkPermit
  readonly queueRef: QueueRef
  readonly fromOffset: number
  readonly toOffset: number
  readonly reason: string
}

/** Configuration of the network queue. */
export interface NetworkQueueConfig {
  /** The delivery window a queue gets when `createQueue` names none; `86400000` by default. */
  readonly defaultDeliverMs?: number
  /** How long the broker keeps a message after it was accepted, in milliseconds; absent keeps messages forever. */
  readonly retentionMs?: number
  /** The total UTF-8 size of the message bodies the broker keeps; `268435456` by default. Publishing beyond it is refused. */
  readonly diskBudgetBytes?: number
  /** How often pending deliveries are retried, in milliseconds; `5000` by default, `0` disables the timer. */
  readonly deliverIntervalMs?: number
}

/** One queue this instance brokers. */
export interface QueueRecord {
  readonly queueRef: QueueRef
  readonly deliverMs: number
  /** Unix milliseconds of the commit that registered the queue locally. */
  readonly createdAt: number
  /** The commit pointer: a message at offset `n` is accepted exactly while `n` is below it. */
  readonly nextOffset: number
  /** UTF-8 bytes of the bodies still kept; stored because deriving it reads every body on every publish. */
  readonly bytes: number
}

/** What every one of a message's recipient copies carries. */
export interface QueueDeliveryFields {
  readonly recipientId: NetworkNodeId
  /** The recipient's open admissions at commit. */
  readonly path: readonly NetworkAdmissionId[]
  /** Unix milliseconds of the last state change. */
  readonly at: number
  /** Delivery attempts that did not settle; absent while none failed. */
  readonly failures?: number
}

/** One recipient's copy of a message, as the broker keeps it inside the message: pending or delivered, or skipped with the reason. */
export type QueueDeliveryRecord = QueueDeliveryFields & ({ readonly state: 'pending' | 'delivered' } | { readonly state: 'skipped'; readonly skipReason: QueueSkipReason })

/** One message of the broker log. */
export interface QueueMessageRecord {
  readonly offset: number
  readonly messageId: string
  readonly sender: NetworkNodeId
  /** The sender's open admissions at commit. */
  readonly senderPath: readonly NetworkAdmissionId[]
  readonly target: QueueTarget
  readonly body: string
  /** Unix milliseconds of the commit. */
  readonly acceptedAt: number
  readonly deliverUntil: number
  /** One record per recipient, frozen at commit. */
  readonly deliveries: readonly QueueDeliveryRecord[]
}

/** Where a sender's message id was committed, and the digest of what it carried. */
export interface QueueMessageId {
  readonly offset: number
  readonly digest: string
}

/** One subscription as the subscriber's broker and home keep it. */
export interface QueueSubscription {
  readonly queueRef: QueueRef
  readonly subscriberId: NetworkNodeId
  /** The subscriber's open admissions when it subscribed. */
  readonly path: readonly NetworkAdmissionId[]
  /** Unix milliseconds of the subscription. */
  readonly subscribedAt: number
  /** The local session a landed message is handed to; only the subscriber's own home records it. */
  readonly sessionId?: string
}

/** One recipient's acknowledgement cursor on one queue. */
export interface QueueCursor {
  /** The first offset the recipient has not accounted for; everything below it is acknowledged. */
  readonly through: number
  /** Unix milliseconds of the last advance. */
  readonly at: number
}

/** How one audit read ended. */
export type QueueAuditOutcome = 'granted' | 'denied' | 'retention-gap'

/** The durable record of one audit read. */
export interface QueueAuditRecord {
  /** Arrival number inside this broker. */
  readonly seq: number
  readonly caller: NetworkNodeId
  readonly queueRef: QueueRef
  /** The first offset requested. */
  readonly fromOffset: number
  /** The last offset served, or requested when nothing was served. */
  readonly toOffset: number
  readonly reason: string
  /** Unix milliseconds of the read. */
  readonly at: number
  readonly outcome: QueueAuditOutcome
  /** How many entries the page holds. */
  readonly count: number
}
