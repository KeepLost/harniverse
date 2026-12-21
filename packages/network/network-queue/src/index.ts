/**
 * The instance network queue service (`ctx.networkQueue`): the broker log of the queues this instance keeps, the
 * instance inbox, queue registration at the network authority, audit reading, and the delivery loop between brokers
 * and recipients. Governance state is the authority's: the service reads its committed snapshot, asks it for a permit
 * before every gated operation, consumes that permit where the operation runs, and keeps no authorization of its own.
 * A sender, a subscriber, a reader, or an auditor is whoever the root's verified permit names, never a field a
 * caller wrote.
 * @module @deepseek-ai/dsh-network-queue
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { NetworkAuthority, NetworkLinks } from '@deepseek-ai/dsh-network-authority'
import type { QueueFigures, QueueOverview } from '@deepseek-ai/dsh-network-authority/types'
import {
  ancestorsOf,
  NetworkError,
  openAdmissionsOf,
  registrationOf,
  resourceDigestOf,
  retryOf,
  subtreeOf,
  type AuthorizationInput,
  type ConsumeExpectation,
  type NetworkAdmissionId,
  type NetworkNodeId,
  type NetworkPermit,
  type NetworkQueueRegistration,
  type NetworkState,
} from '@deepseek-ai/dsh-network-governance'
import type {} from '@deepseek-ai/dsh-queue'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import { QueueStore } from './store.ts'
import type {
  InboxEntry,
  InboxFields,
  NetworkQueueConfig,
  QueueAckAnswer,
  QueueAckParams,
  QueueAuditEntry,
  QueueAuditOptions,
  QueueAuditPage,
  QueueAuditParams,
  QueueAuditRecord,
  QueueCreateOptions,
  QueueDeliverAnswer,
  QueueDeliverParams,
  QueueDelivery,
  QueueDeliveryFields,
  QueueDeliveryRecord,
  QueueEnvelope,
  QueueEnvelopeInput,
  QueueInboxQuery,
  QueueMessageRecord,
  QueueNetworkProvenance,
  QueuePublishAnswer,
  QueuePublishInput,
  QueuePublishParams,
  QueuePullAnswer,
  QueuePullPage,
  QueuePullParams,
  QueueRecord,
  QueueRef,
  QueueSkipReason,
  QueueSubscribeOptions,
  QueueSubscribeParams,
  QueueSubscription,
  QueueUnsubscribeParams,
} from './types.ts'
import {
  ENVELOPE_MAX_BYTES,
  PULL_PAGE_MAX,
  ackResource,
  auditRange,
  auditResource,
  claimedActor,
  contentDigest,
  createResource,
  envelopeBytes,
  inboxKey,
  inboxResource,
  messageIdKey,
  messageKey,
  NETWORK_PROVENANCE_HEADER,
  outgoingEnvelope,
  parseAckAnswer,
  parseAckParams,
  parseAuditPage,
  parseAuditParams,
  parseBasis,
  parseCount,
  parseDeliverAnswer,
  parseDeliverParams,
  parseInboxQuery,
  parsePullAnswer,
  parsePullParams,
  parsePublishAnswer,
  parsePublishInput,
  parsePublishParams,
  parseQueueId,
  parseQueueRef,
  parseReason,
  parseSessionId,
  parseSubscribeParams,
  parseUnsubscribeParams,
  parseWindow,
  pullResource,
  publishResource,
  queueKey,
  queueTargets,
  queueTopic,
  readResource,
  samePath,
  subscriberKey,
  subscribeResource,
  unsubscribeResource,
} from './wire.ts'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The instance network queue; present where this package is mounted. */
    networkQueue: NetworkQueue
  }
}

/** What one data request binds: the actor, the action, and the resource the root judges. */
type Request = Pick<AuthorizationInput, 'actorId' | 'action' | 'resource'>

/** What an attempted delivery ended as at the broker; `undefined` leaves it pending. */
type Settled = { readonly state: 'delivered' } | { readonly state: 'skipped'; readonly skipReason: QueueSkipReason }

/** The authority of a governed home and this instance's node id. */
interface Governed {
  readonly authority: NetworkAuthority
  readonly self: NetworkNodeId
}

/** The queue and the subscriber one token-carrying Remote names. */
interface Tokened {
  readonly token: NetworkPermit
  readonly queueRef: QueueRef
}

/** What the exported Config schema fills in every Loader mount. */
type ResolvedConfig = NetworkQueueConfig & Required<Pick<NetworkQueueConfig, 'defaultDeliverMs' | 'diskBudgetBytes' | 'deliverIntervalMs'>>

/** The figure of one queue's skipped copies that each skip reason counts under. */
const SKIP_FIGURES = { expired: 'expired', unsubscribed: 'unsubscribed', 'path-closed': 'pathClosed' } as const satisfies Record<QueueSkipReason, keyof QueueFigures['skipped']>

/** The instance network queue; one storage domain holds its records and one chain orders every write of the broker. */
export class NetworkQueue extends TypertRemoteService {
  static inject = ['storageDomain']

  static Config: z<NetworkQueueConfig> = z.object({
    defaultDeliverMs: z.natural().default(86_400_000),
    retentionMs: z.natural(),
    diskBudgetBytes: z.natural().default(268_435_456),
    deliverIntervalMs: z.natural().default(5_000),
  })

  private readonly ownerCtx: Context
  private readonly defaultDeliverMs: number
  private readonly retentionMs: number | undefined
  private readonly diskBudgetBytes: number
  private readonly deliverIntervalMs: number
  private store: QueueStore | undefined
  /** Serializes every write of the broker: commits, delivery outcomes, cursors, and subscriptions. */
  private tail: Promise<unknown> = Promise.resolve()
  /** Serializes every inbox append, so two arrivals of one message are injected once. */
  private inboxTail: Promise<unknown> = Promise.resolve()
  /** One delivery pass at a time; `flush` queues a pass behind the one under way. */
  private passes: Promise<unknown> = Promise.resolve()

  constructor(ctx: Context, config: NetworkQueueConfig = {}) {
    super(ctx, 'networkQueue', { namespace: 'networkQueue' })
    this.ownerCtx = ctx
    // The exported Config schema fills the defaulted terms in every Loader mount; the assertion records that resolution.
    const resolved = config as ResolvedConfig
    this.defaultDeliverMs = resolved.defaultDeliverMs
    this.retentionMs = resolved.retentionMs
    this.diskBudgetBytes = resolved.diskBudgetBytes
    this.deliverIntervalMs = resolved.deliverIntervalMs
  }

  /** Current epoch milliseconds; one seam for tests. */
  protected now(): number {
    return Date.now()
  }

  protected async [Service.init](): Promise<void> {
    this.store = await QueueStore.open(this.ctx)
    this.armTimer()
    this.ownerCtx.effect(() => async () => {
      await this.tail
      await this.inboxTail
      await this.passes
      const store = this.store
      this.store = undefined
      await store?.close()
    }, 'network-queue lifecycle')
  }

  /**
   * Register one queue this instance brokers.
   * The root registers on its own basis; any other instance names the rule its registration rests on. The root
   * issues a `queue.create` permit first, the registration commits through the authority inside its consumption, and
   * the queue is usable once its local record is durable. A queue this instance already brokers under an open
   * registration is returned as it is.
   * @param queueId - the queue's id inside this broker.
   * @param options - the delivery window and the rule basis.
   * @returns the registered queue.
   * @throws a `NetworkError`: `INVALID_COMMAND` for a malformed id or the id of a closed queue, `DENIED` when the
   *   root refuses the permit or the registration, `AUTHORITY_UNAVAILABLE` where no network is registered.
   */
  async createQueue(queueId: string, options: QueueCreateOptions = {}): Promise<QueueRef> {
    const id = parseQueueId(queueId)
    const deliverMs = options.deliverMs === undefined ? this.defaultDeliverMs : parseWindow(options.deliverMs)
    const basis = parseBasis(options.basis ?? 'root')
    const { authority, self } = this.governed()
    const snapshot = this.snapshot()
    const ref: QueueRef = { networkId: snapshot.network.networkId, brokerId: self, queueId: id }
    const store = this.requireStore()
    const registration = registrationOf(snapshot, self, id)
    if (registration !== undefined) {
      if (registration.closedRevision !== undefined) throw new NetworkError('INVALID_COMMAND', 'the queue id names a closed queue whose log is kept')
      if (store.queue(ref) === undefined) await this.serialize(() => store.queues().put(queueKey(ref), this.freshQueue(ref, deliverMs)))
      return ref
    }
    const request: Request = { actorId: self, action: 'queue.create', resource: createResource(ref) }
    const token = await this.permit(authority, { ...request, targets: [{ kind: 'node', id: self }], approvals: [] }, self)
    await authority.consume(token, { expected: expectationOf(request, self) }, async () => {
      const answer = await authority.command({ type: 'queue.register', queueId: id, basis, approvals: [] })
      if (!answer.ok) throw new NetworkError(answer.rejection.reason, answer.rejection.detail)
    })
    if (!authority.isRoot) await authority.sync()
    await this.serialize(() => store.queues().put(queueKey(ref), this.freshQueue(ref, deliverMs)))
    return ref
  }

  /**
   * Close one queue this instance brokers: its registration closes at the root and publishing to it stops; the log and
   * every audit record stay. The `queue.close` operation names the queue id alone and the root resolves it under the
   * signing instance, so only the broker signs it here.
   * @param queueRef - the queue.
   * @param reason - why the queue closes; the root records it.
   * @throws a `NetworkError`: `DENIED` for an instance that is not the queue's broker or for a close the root already
   *   recorded, `NOT_FOUND` for a queue of another network, or the authority's own refusal of the close.
   */
  async closeQueue(queueRef: QueueRef, reason: string): Promise<void> {
    const ref = parseQueueRef(queueRef)
    const text = parseReason(reason)
    const { authority, self } = this.governed()
    if (ref.brokerId !== self) throw new NetworkError('DENIED', 'only the broker closes a queue')
    if (this.snapshot().network.networkId !== ref.networkId) throw new NetworkError('NOT_FOUND', 'the queue belongs to another network')
    const answer = await authority.command({ type: 'queue.close', queueId: ref.queueId, reason: text })
    if (!answer.ok) throw new NetworkError(answer.rejection.reason, answer.rejection.detail)
    if (!authority.isRoot) await authority.sync()
  }

  /**
   * Publish one message as this instance.
   * The sender is this instance whatever the caller wrote. A local broker commits in-process; a remote broker receives
   * the envelope under a `queue.publish` permit the root issued for this instance at that broker. Publishing the same
   * message id with the same content again answers the original offset; with different content it is a conflict.
   * @param queueRef - the queue.
   * @param message - the message; the broker sets its deadline from the queue's delivery window when absent.
   * @returns the offset the message was committed at.
   * @throws a `NetworkError`: `INVALID_COMMAND` for a malformed message or an envelope past the size bound, `NOT_FOUND`
   *   for an unregistered queue or target, `DENIED` for a closed queue or a refused permit, `OP_ID_CONFLICT` for a
   *   message id reused with other content, `BROKER_FULL` past the disk budget, `BROKER_UNAVAILABLE` when a remote
   *   broker cannot be reached.
   */
  async publish(queueRef: QueueRef, message: QueuePublishInput): Promise<QueuePublishAnswer> {
    const ref = parseQueueRef(queueRef)
    const input = parsePublishInput(message)
    const { authority, self } = this.governed()
    this.registration(ref)
    const envelope = outgoingEnvelope(ref, self, input)
    if (ref.brokerId === self) return await this.acceptPublish({ envelope })
    const resource = publishResource(envelope)
    const token = await this.permit(authority, { actorId: self, action: 'queue.publish', targets: queueTargets(ref.brokerId, self), resource, approvals: [] }, ref.brokerId)
    return await this.invokeRemote(ref.brokerId, 'networkQueue/publish', { token, envelope }, parsePublishAnswer)
  }

  /**
   * Subscribe this instance to one queue, durably on this home and at the broker.
   * The subscription records this instance's admission path as it is now. With a session, a message that lands in the
   * inbox is also handed to the local session queue.
   * @param queueRef - the queue.
   * @param options - the session that receives landed messages.
   * @throws a `NetworkError`: `INVALID_COMMAND` for a malformed session id, `NOT_FOUND` for an unregistered queue,
   *   `DENIED` for a closed queue or a refused permit, `BROKER_UNAVAILABLE` when a remote broker cannot be reached.
   */
  async subscribe(queueRef: QueueRef, options: QueueSubscribeOptions = {}): Promise<void> {
    const ref = parseQueueRef(queueRef)
    const sessionId = options.sessionId === undefined ? undefined : parseSessionId(options.sessionId)
    const { authority, self } = this.governed()
    this.registration(ref)
    const resource = subscribeResource(ref)
    const token = await this.permit(authority, { actorId: self, action: 'queue.subscribe', targets: queueTargets(ref.brokerId, self), resource, approvals: [] }, ref.brokerId)
    const params: QueueSubscribeParams = { token, queueRef: ref }
    if (ref.brokerId === self) {
      await this.registerSubscriber(params, sessionId)
      return
    }
    await this.invokeRemote(ref.brokerId, 'networkQueue/subscribe', params, ignore)
    await this.recordSubscription(ref, self, sessionId)
  }

  /**
   * End this instance's subscription of one queue, here and at the broker. A queue this instance brokers and is not
   * subscribed to is left as it is.
   * @param queueRef - the queue.
   * @throws a `NetworkError`: `DENIED` for a refused permit, `BROKER_UNAVAILABLE` when a remote broker cannot be reached.
   */
  async unsubscribe(queueRef: QueueRef): Promise<void> {
    const ref = parseQueueRef(queueRef)
    const { authority, self } = this.governed()
    const store = this.requireStore()
    const local = subscriberKey(queueKey(ref), self)
    if (ref.brokerId === self && store.subscriptions().get(local) === undefined) return
    const resource = unsubscribeResource(ref)
    const token = await this.permit(authority, { actorId: self, action: 'queue.subscribe', targets: queueTargets(ref.brokerId, self), resource, approvals: [] }, ref.brokerId)
    const params: QueueUnsubscribeParams = { token, queueRef: ref }
    if (ref.brokerId === self) {
      await this.unregisterSubscriber(params)
      return
    }
    await this.invokeRemote(ref.brokerId, 'networkQueue/unsubscribe', params, ignore)
    await this.serialize(() => store.subscriptions().delete(local))
  }

  /**
   * Read this instance's inbox in arrival order. Reading marks nothing: an entry stays as it landed until retention
   * removes it. The root's `queue.read` permit is consumed here.
   * @param query - where to continue and how many entries to return.
   * @returns the entries after `after`, at most `limit` of them.
   * @throws a `NetworkError`: `INVALID_COMMAND` for a malformed bound, `DENIED` for a refused permit.
   */
  async readInbox(query: QueueInboxQuery = {}): Promise<InboxEntry[]> {
    const { after, limit } = parseInboxQuery(query)
    const { authority, self } = this.governed()
    const request: Request = { actorId: self, action: 'queue.read', resource: inboxResource(this.snapshot().network.networkId) }
    const token = await this.permit(authority, { ...request, targets: [{ kind: 'node', id: self }], approvals: [] }, self)
    const expected = expectationOf(request, self)
    return await authority.consume(token, { expected }, () => Promise.resolve(this.requireStore().inboxAfter(after, limit)))
  }

  /**
   * Read one page of a queue's log.
   * Only the broker and its ancestors may audit; the broker judges that against its own snapshot under a `queue.audit`
   * permit and records the read before it answers.
   * @param queueRef - the queue.
   * @param options - where the range starts and ends, both inclusive, and the reason; the range spans at most
   *   `AUDIT_PAGE_MAX` offsets, and an absent end is one page after the start.
   * @returns the page and the record of the read.
   * @throws a `NetworkError`: `INVALID_COMMAND` for a malformed or too wide range or a range past the end of the log,
   *   `NOT_FOUND` for an unregistered or closed queue, `DENIED` for a caller that is neither the broker nor one of its
   *   ancestors, `RETENTION_GAP` when the range reaches below what retention kept, `BROKER_UNAVAILABLE` when a remote
   *   broker cannot be reached.
   */
  async auditRead(queueRef: QueueRef, options: QueueAuditOptions): Promise<QueueAuditPage> {
    const ref = parseQueueRef(queueRef)
    const range = auditRange(options)
    const { authority, self } = this.governed()
    this.registration(ref, 'NOT_FOUND')
    const resource = auditResource(ref, range.fromOffset, range.toOffset)
    const token = await this.permit(authority, { actorId: self, action: 'queue.audit', targets: queueTargets(ref.brokerId, self), resource, approvals: [] }, ref.brokerId)
    const params: QueueAuditParams = { token, queueRef: ref, ...range }
    if (ref.brokerId === self) return await this.auditLog(params)
    return await this.invokeRemote(ref.brokerId, 'networkQueue/audit', params, parseAuditPage)
  }

  /**
   * Pull the messages waiting for this instance on one queue, for an instance a broker cannot reach.
   * Every message of the page lands in the inbox exactly as a pushed one does; the broker does not learn that it did,
   * so the reader acknowledges with `ack` what it accounted for.
   * @param queueRef - the queue.
   * @param after - the first offset still wanted; a fresh reader passes `0`, and the next pull passes the last `through`.
   * @returns the entries the inbox holds for the page, and the `after` the next pull passes.
   * @throws a `NetworkError`: `INVALID_COMMAND` for a malformed offset, `NOT_FOUND` for an unregistered queue, `DENIED`
   *   for a closed queue or a refused permit, `BROKER_UNAVAILABLE` when a remote broker cannot be reached.
   */
  async pull(queueRef: QueueRef, after: number): Promise<QueuePullPage> {
    const ref = parseQueueRef(queueRef)
    const from = parseCount(after, 'after')
    const { authority, self } = this.governed()
    this.registration(ref)
    const resource = pullResource(ref, from)
    const token = await this.permit(authority, { actorId: self, action: 'queue.read', targets: queueTargets(ref.brokerId, self), resource, approvals: [] }, ref.brokerId)
    const params: QueuePullParams = { token, queueRef: ref, after: from }
    const page = ref.brokerId === self ? await this.pullPage(params) : await this.invokeRemote(ref.brokerId, 'networkQueue/pull', params, parsePullAnswer)
    const entries: InboxEntry[] = []
    for (const entry of page.entries) entries.push(await this.accept(entry))
    return { entries, through: page.through }
  }

  /**
   * Advance this instance's acknowledgement cursor on one queue: the broker stops delivering anything at or below it.
   * @param queueRef - the queue.
   * @param through - the first offset this instance has not accounted for; everything below it is acknowledged.
   * @returns the cursor now in force.
   * @throws a `NetworkError`: `INVALID_COMMAND` for an offset the queue never accepted, `NOT_FOUND` for an unregistered
   *   queue, `DENIED` for a closed queue or a refused permit, `BROKER_UNAVAILABLE` when a remote broker cannot be reached.
   */
  async ack(queueRef: QueueRef, through: number): Promise<number> {
    const ref = parseQueueRef(queueRef)
    const cursor = parseCount(through, 'through')
    const { authority, self } = this.governed()
    this.registration(ref)
    const resource = ackResource(ref, cursor)
    const token = await this.permit(authority, { actorId: self, action: 'queue.read', targets: queueTargets(ref.brokerId, self), resource, approvals: [] }, ref.brokerId)
    const params: QueueAckParams = { token, queueRef: ref, through: cursor }
    const answer = ref.brokerId === self ? await this.advance(params) : await this.invokeRemote(ref.brokerId, 'networkQueue/ack', params, parseAckAnswer)
    return answer.through
  }

  /**
   * Run one delivery pass now: retention first, then every pending delivery.
   * A pass runs behind any pass under way; the timer runs the same pass.
   * @throws any failure of the authority or the medium that is not one of their own refusals.
   */
  async flush(): Promise<void> {
    const pass = this.passes.then(() => this.runPass())
    this.passes = pass.then(settled, settled)
    await pass
  }

  /**
   * The operational facts of this instance's queues, read from the store as it stands: nothing is authorized and
   * nothing is written. Each queue this instance keeps a log for answers its commit pointer, the copies its log still
   * holds as pending, the delivery attempts that did not settle summed over its copies, and the copies skipped by
   * reason; beside them stand the inbox counts, the audit reads answered below what retention kept, and the body bytes
   * kept against the budget.
   * @returns the figures of each queue, by queue id, the inbox, the audit trail, and the disk budget.
   */
  // oxlint-disable-next-line typescript/require-await -- async answers the closed-store guard as a rejection, as all reads here do
  async overview(): Promise<QueueOverview> {
    const store = this.requireStore()
    const logs = store.messagesByQueue()
    const queues: QueueFigures[] = []
    for (const [key, queue] of store.queues().entries()) {
      const skipped = { expired: 0, unsubscribed: 0, pathClosed: 0 }
      let pendingDeliveries = 0
      let redeliveries = 0
      for (const message of logs.get(key) ?? []) {
        for (const delivery of message.deliveries) {
          if (delivery.state === 'pending') pendingDeliveries += 1
          else if (delivery.state === 'skipped') skipped[SKIP_FIGURES[delivery.skipReason]] += 1
          redeliveries += delivery.failures ?? 0
        }
      }
      queues.push({ queueId: queue.queueRef.queueId, nextOffset: queue.nextOffset, pendingDeliveries, redeliveries, skipped })
    }
    queues.sort((left, right) => left.queueId.localeCompare(right.queueId))
    let inboxPending = 0
    let inboxEntries = 0
    for (const [, entry] of store.inbox().entries()) {
      inboxEntries += 1
      if (entry.state === 'pending') inboxPending += 1
    }
    let retentionGaps = 0
    for (const [, audit] of store.audits().entries()) {
      if (audit.outcome === 'retention-gap') retentionGaps += 1
    }
    return { queues, inboxPending, inboxEntries, retentionGaps, keptBytes: store.keptBytes(), diskBudgetBytes: this.diskBudgetBytes }
  }

  // ---- The Remote surface: every parameter object is untrusted and rebuilt field by field ----

  /**
   * Commit one message: the commit point of the broker.
   * The sender is the permit's actor, never a field of the envelope: a sender that is this broker authorizes itself
   * here, any other sender presents the root's `queue.publish` permit for exactly this message. The message is
   * accepted once its queue record advanced past its offset, and the answer comes only after that.
   * @param input - the untrusted parameters.
   * @returns the offset the message was committed at.
   * @throws a `RemoteError` whose details carry the `NetworkError` reason of the refusal.
   */
  @Remote({ requiredCapability: 'harniverse.network', exportName: 'publish' })
  publishOverLink(input: QueuePublishParams): Promise<QueuePublishAnswer> {
    return this.guard(async () => await this.acceptPublish(parsePublishParams(input)))
  }

  /**
   * Take one message into this instance's inbox: the recipient side of a push.
   * The recipient consumes the `queue.read` permit the broker obtained for delivering this message to it, a token
   * whose actor is the broker and whose executor is this instance, so the same token presented again answers what the
   * first presentation recorded. The inbox append is keyed by queue, offset, and recipient, so a repeated delivery
   * under a fresh token is a no-op. A message is skipped with a reason when it expired, when this instance is not
   * subscribed to a broadcast, or when the admission path of the recipient or the sender differs from what the broker
   * recorded at commit.
   * @param input - the untrusted parameters.
   * @returns what became of the message in the inbox.
   * @throws a `RemoteError` whose details carry the `NetworkError` reason of the refusal.
   */
  @Remote({ requiredCapability: 'harniverse.network', exportName: 'deliver' })
  deliver(input: QueueDeliverParams): Promise<QueueDeliverAnswer> {
    return this.guard(() => this.take(input))
  }

  /**
   * Return the messages waiting for one reader after an offset, for an instance a broker cannot push to.
   * The reader is the permit's actor. Expired and skipped messages are left out, and so is everything the reader
   * acknowledged; `through` is the `after` the next pull passes.
   * @param input - the untrusted parameters.
   * @returns the page and the offset to continue from.
   * @throws a `RemoteError` whose details carry the `NetworkError` reason of the refusal.
   */
  @Remote({ requiredCapability: 'harniverse.network', exportName: 'pull' })
  pullOverLink(input: QueuePullParams): Promise<QueuePullAnswer> {
    return this.guard(async () => await this.pullPage(parsePullParams(input)))
  }

  /**
   * Advance one reader's acknowledgement cursor; the broker delivers nothing below it again.
   * The reader is the permit's actor, and the cursor never moves backwards.
   * @param input - the untrusted parameters.
   * @returns the cursor now in force.
   * @throws a `RemoteError` whose details carry the `NetworkError` reason of the refusal.
   */
  @Remote({ requiredCapability: 'harniverse.network', exportName: 'ack' })
  ackOverLink(input: QueueAckParams): Promise<QueueAckAnswer> {
    return this.guard(async () => await this.advance(parseAckParams(input)))
  }

  /**
   * Record one subscriber at this broker; the subscriber is the permit's actor.
   * Its admission path as this broker's snapshot holds it now is what a later publish freezes for it.
   * @param input - the untrusted parameters.
   * @throws a `RemoteError` whose details carry the `NetworkError` reason of the refusal.
   */
  @Remote({ requiredCapability: 'harniverse.network', exportName: 'subscribe' })
  subscribeOverLink(input: QueueSubscribeParams): Promise<void> {
    return this.guard(async () => {
      await this.registerSubscriber(parseSubscribeParams(input), undefined)
    })
  }

  /**
   * Remove one subscriber from this broker; the subscriber is the permit's actor.
   * @param input - the untrusted parameters.
   * @throws a `RemoteError` whose details carry the `NetworkError` reason of the refusal.
   */
  @Remote({ requiredCapability: 'harniverse.network', exportName: 'unsubscribe' })
  unsubscribeOverLink(input: QueueUnsubscribeParams): Promise<void> {
    return this.guard(async () => {
      await this.unregisterSubscriber(parseUnsubscribeParams(input))
    })
  }

  /**
   * Read one page of this broker's log; the caller is the permit's actor.
   * Only the broker and its ancestors may read. Every read is recorded before the page is returned or the refusal
   * raised: a caller without the right is `DENIED`, a range that reaches below what retention kept is `RETENTION_GAP`.
   * @param input - the untrusted parameters.
   * @returns the page and the record of the read.
   * @throws a `RemoteError` whose details carry the `NetworkError` reason of the refusal.
   */
  @Remote({ requiredCapability: 'harniverse.network', exportName: 'audit' })
  auditOverLink(input: QueueAuditParams): Promise<QueueAuditPage> {
    return this.guard(async () => await this.auditLog(parseAuditParams(input)))
  }

  // ---- The broker ----

  /** Authorize a sender that is this broker, then commit inside the token's consumption. */
  private async acceptPublish(params: QueuePublishParams): Promise<QueuePublishAnswer> {
    const { authority, self } = this.governed()
    const resource = publishResource(params.envelope)
    const own = params.envelope.sender === self
    const token = params.token ?? (own
      ? await this.permit(authority, { actorId: self, action: 'queue.publish', targets: queueTargets(self, self), resource, approvals: [] }, self)
      : undefined)
    const request: Request = { actorId: params.envelope.sender, action: 'queue.publish', resource }
    const commit = (): Promise<number> => this.serialize(() => this.commit(params.envelope))
    const offset = await authority.consume(token, { expected: expectationOf(request, self) }, commit)
    return { offset }
  }

  /**
   * Append one message on the broker's chain. The message record, its sender id entry, and the queue record are
   * written in that order; the queue record's `nextOffset` is the commit pointer, so an interrupted append leaves
   * nothing an acknowledged answer depended on.
   */
  private async commit(input: QueueEnvelopeInput): Promise<number> {
    const store = this.requireStore()
    const now = this.now()
    const ref = input.queueRef
    const queue = this.brokered(ref)
    const key = queueKey(ref)
    const deliverUntil = input.deliverUntil ?? now + queue.deliverMs
    if (deliverUntil <= now) throw new NetworkError('INVALID_COMMAND', 'deliverUntil lies at or before the time of the commit')
    const envelope: QueueEnvelope = { ...input, deliverUntil }
    if (envelopeBytes(envelope) > ENVELOPE_MAX_BYTES) throw new NetworkError('INVALID_COMMAND', `the envelope exceeds ${String(ENVELOPE_MAX_BYTES)} serialized bytes`)
    const snapshot = this.snapshot()
    const unregistered = envelope.target !== 'subscribers' && !subtreeOf(snapshot, snapshot.network.rootId).includes(envelope.target.id)
    if (unregistered) throw new NetworkError('NOT_FOUND', 'the target instance is not a registered node')
    const digest = contentDigest(envelope)
    const id = messageIdKey(key, envelope.sender, envelope.messageId)
    const prior = store.messageIds().get(id)
    if (prior !== undefined) {
      if (prior.digest === digest) return prior.offset
      throw new NetworkError('OP_ID_CONFLICT', 'the message id was published with other content')
    }
    const bytes = Buffer.byteLength(envelope.body, 'utf8')
    if (store.keptBytes() + bytes > this.diskBudgetBytes) throw new NetworkError('BROKER_FULL', 'the message bodies the broker keeps would exceed the disk budget')
    const recipients = envelope.target === 'subscribers'
      ? store.subscribersOf(key).map(subscription => ({ recipientId: subscription.subscriberId, path: subscription.path }))
      : [{ recipientId: envelope.target.id, path: openAdmissionsOf(snapshot, envelope.target.id) }]
    const message: QueueMessageRecord = {
      offset: queue.nextOffset,
      messageId: envelope.messageId,
      sender: envelope.sender,
      senderPath: openAdmissionsOf(snapshot, envelope.sender),
      target: envelope.target,
      body: envelope.body,
      acceptedAt: now,
      deliverUntil,
      deliveries: recipients.map(recipient => ({ ...recipient, state: 'pending', at: now })),
    }
    await store.messages().put(messageKey(key, message.offset), message)
    await store.messageIds().put(id, { offset: message.offset, digest })
    await store.queues().put(key, { ...queue, nextOffset: message.offset + 1, bytes: queue.bytes + bytes })
    return message.offset
  }

  /** Cut one pull page for the permit's reader. */
  private async pullPage(params: QueuePullParams): Promise<QueuePullAnswer> {
    const { authority, self } = this.governed()
    const reader = claimedActor(params.token)
    const request: Request = { actorId: reader, action: 'queue.read', resource: pullResource(params.queueRef, params.after) }
    return await authority.consume(params.token, { expected: expectationOf(request, self) }, async () => {
      const store = this.requireStore()
      const queue = this.brokered(params.queueRef)
      return await this.serialize(() => Promise.resolve(this.cutPage(store, queue, reader, params.after)))
    })
  }

  /** The page one reader pulls after a cursor: what is addressed to it, unacknowledged, and unexpired, lowest offsets first. */
  private cutPage(store: QueueStore, queue: QueueRecord, reader: NetworkNodeId, after: number): QueuePullAnswer {
    const key = queueKey(queue.queueRef)
    const now = this.now()
    const acknowledged = store.cursors().get(subscriberKey(key, reader))?.through ?? 0
    const entries = store.messagesOf(key).flatMap((message) => {
      const mine = message.deliveries.find(delivery => delivery.recipientId === reader && delivery.state !== 'skipped')
      if (mine === undefined || message.offset < after || message.offset < acknowledged || message.deliverUntil <= now) return []
      const paths = { sender: message.senderPath, recipient: mine.path }
      return [{ envelope: envelopeOf(queue.queueRef, message), offset: message.offset, paths }]
    }).slice(0, PULL_PAGE_MAX)
    const last = entries.at(-1)
    return { entries, through: last === undefined ? after : last.offset + 1 }
  }

  /** Advance the permit's reader's cursor on the broker's chain; a lower cursor changes nothing. */
  private async advance(params: QueueAckParams): Promise<QueueAckAnswer> {
    const { authority, self } = this.governed()
    const reader = claimedActor(params.token)
    const request: Request = { actorId: reader, action: 'queue.read', resource: ackResource(params.queueRef, params.through) }
    return await authority.consume(params.token, { expected: expectationOf(request, self) }, async () => {
      return await this.serialize(async () => {
        const store = this.requireStore()
        const queue = this.brokered(params.queueRef)
        const key = queueKey(params.queueRef)
        if (params.through > queue.nextOffset) throw new NetworkError('INVALID_COMMAND', 'through names an offset the queue never accepted')
        const cursor = subscriberKey(key, reader)
        const through = Math.max(params.through, store.cursors().get(cursor)?.through ?? 0)
        if (store.cursors().get(cursor)?.through !== through) await store.cursors().put(cursor, { through, at: this.now() })
        return { through }
      })
    })
  }

  /** Record the permit's subscriber at this broker. */
  private async registerSubscriber(params: Tokened, sessionId: string | undefined): Promise<void> {
    const { authority, self } = this.governed()
    const subscriber = claimedActor(params.token)
    const request: Request = { actorId: subscriber, action: 'queue.subscribe', resource: subscribeResource(params.queueRef) }
    await authority.consume(params.token, { expected: expectationOf(request, self) }, async () => {
      this.brokered(params.queueRef)
      await this.recordSubscription(params.queueRef, subscriber, sessionId)
    })
  }

  /** Remove the permit's subscriber from this broker; a closed queue still releases its subscribers. */
  private async unregisterSubscriber(params: Tokened): Promise<void> {
    const { authority, self } = this.governed()
    const subscriber = claimedActor(params.token)
    const request: Request = { actorId: subscriber, action: 'queue.subscribe', resource: unsubscribeResource(params.queueRef) }
    await authority.consume(params.token, { expected: expectationOf(request, self) }, async () => {
      if (this.snapshot().network.networkId !== params.queueRef.networkId) throw new NetworkError('NOT_FOUND', 'the queue belongs to another network')
      await this.serialize(() => this.requireStore().subscriptions().delete(subscriberKey(queueKey(params.queueRef), subscriber)))
    })
  }

  /** Write one subscription with the subscriber's admission path as this snapshot holds it now. */
  private recordSubscription(ref: QueueRef, subscriber: NetworkNodeId, sessionId: string | undefined): Promise<void> {
    return this.serialize(async () => {
      const record: QueueSubscription = {
        queueRef: ref,
        subscriberId: subscriber,
        path: openAdmissionsOf(this.snapshot(), subscriber),
        subscribedAt: this.now(),
        ...(sessionId === undefined ? {} : { sessionId }),
      }
      await this.requireStore().subscriptions().put(subscriberKey(queueKey(ref), subscriber), record)
    })
  }

  /** Bind the permit's caller to the audit permit, then read under it. */
  private async auditLog(params: QueueAuditParams): Promise<QueueAuditPage> {
    const { authority, self } = this.governed()
    const caller = claimedActor(params.token)
    const request: Request = { actorId: caller, action: 'queue.audit', resource: auditResource(params.queueRef, params.fromOffset, params.toOffset) }
    return await authority.consume(params.token, { expected: expectationOf(request, self) }, async () => {
      this.registration(params.queueRef, 'NOT_FOUND')
      return await this.serialize(() => this.auditQueue(params, caller))
    })
  }

  /** Read one range on the broker's chain; the audit record is durable before the page or the refusal leaves. */
  private async auditQueue(params: QueueAuditParams, caller: NetworkNodeId): Promise<QueueAuditPage> {
    const store = this.requireStore()
    const ref = params.queueRef
    const queue = this.brokered(ref, 'NOT_FOUND')
    const served = Math.min(params.toOffset, queue.nextOffset - 1)
    if (caller !== ref.brokerId && !ancestorsOf(this.snapshot(), ref.brokerId).includes(caller)) {
      await this.recordAudit(store, { seq: store.nextAuditSeq, caller, queueRef: ref, fromOffset: params.fromOffset, toOffset: params.toOffset, reason: params.reason, at: this.now(), outcome: 'denied', count: 0 })
      throw new NetworkError('DENIED', 'only the broker and its ancestors audit a queue')
    }
    if (params.fromOffset >= queue.nextOffset) throw new NetworkError('INVALID_COMMAND', 'the range starts past the end of the log')
    const entries = store.messagesOf(queueKey(ref))
      .filter(message => message.offset >= params.fromOffset && message.offset <= served)
      .map(message => entryOf(message))
    if (entries.length !== served - params.fromOffset + 1) {
      await this.recordAudit(store, { seq: store.nextAuditSeq, caller, queueRef: ref, fromOffset: params.fromOffset, toOffset: served, reason: params.reason, at: this.now(), outcome: 'retention-gap', count: 0 })
      throw new NetworkError('RETENTION_GAP', 'retention removed messages of the requested range')
    }
    const at = this.now()
    await this.recordAudit(store, { seq: store.nextAuditSeq, caller, queueRef: ref, fromOffset: params.fromOffset, toOffset: served, reason: params.reason, at, outcome: 'granted', count: entries.length })
    return { entries, audit: { caller, reason: params.reason, at, fromOffset: params.fromOffset, toOffset: served, count: entries.length } }
  }

  /** Make one audit read durable and take the next arrival number only once it is. */
  private async recordAudit(store: QueueStore, record: QueueAuditRecord): Promise<void> {
    await store.audits().put(String(record.seq), record)
    store.nextAuditSeq += 1
  }

  // ---- The recipient ----

  /**
   * Validate one delivery, consume the `queue.read` permit the broker obtained for this recipient, and append the
   * message to the inbox: the token names the broker as its actor and this instance as its executor.
   */
  private async take(input: QueueDeliverParams): Promise<QueueDeliverAnswer> {
    const params = parseDeliverParams(input)
    const { authority, self } = this.governed()
    const request: Request = { actorId: params.envelope.queueRef.brokerId, action: 'queue.read', resource: readResource(params.envelope.queueRef, params.offset, self) }
    const entry = await authority.consume(params.token, { expected: expectationOf(request, self) }, () => this.accept(params))
    return answerOf(entry)
  }

  /**
   * Append one message to the inbox on the inbox chain. The entry is durable before the answer, and a message that
   * already has its entry answers that entry whatever its state, so a delivery the broker repeats after a lost
   * answer changes nothing.
   */
  private accept(delivery: QueueDelivery): Promise<InboxEntry> {
    const run = async (): Promise<InboxEntry> => {
      const store = this.requireStore()
      const { envelope, offset } = delivery
      const { self } = this.governed()
      const key = inboxKey(queueKey(envelope.queueRef), offset, self)
      const held = store.inbox().get(key)
      if (held !== undefined) return held
      const skipReason = this.skipReason(delivery, self)
      const arrived: InboxFields = {
        seq: store.nextInboxSeq,
        queueRef: envelope.queueRef,
        offset,
        messageId: envelope.messageId,
        sender: envelope.sender,
        body: envelope.body,
        receivedAt: this.now(),
      }
      let entry: InboxEntry
      if (skipReason === undefined) entry = await this.inject(envelope, arrived, self)
      else entry = { ...arrived, state: 'skipped', skipReason }
      await store.inbox().put(key, entry)
      store.nextInboxSeq += 1
      return entry
    }
    const result = this.inboxTail.then(run)
    this.inboxTail = result.then(settled, settled)
    return result
  }

  /**
   * Hand one landed message to the session its subscriber named; without a session or without the session queue
   * service the message stays in the inbox. The delivery declares the message's provenance, so the user message the
   * session receives carries it as `network` on its source and the session log names the external message.
   */
  private async inject(envelope: QueueEnvelope, arrived: InboxFields, self: NetworkNodeId): Promise<InboxEntry> {
    const key = queueKey(envelope.queueRef)
    const subscription = this.requireStore().subscriptions().get(subscriberKey(key, self))
    const queue = this.ctx.get('queue')
    if (subscription?.sessionId === undefined || queue === undefined) return { ...arrived, state: 'pending' }
    const network: QueueNetworkProvenance = { sender: arrived.sender, queueRef: { ...envelope.queueRef }, messageId: arrived.messageId }
    await queue.publish(
      queueTopic(envelope.queueRef),
      { text: arrived.body, sender: arrived.sender, messageId: arrived.messageId, queueRef: { ...envelope.queueRef } },
      { [NETWORK_PROVENANCE_HEADER]: JSON.stringify(network) },
      envelope.deliverUntil - arrived.receivedAt,
      'network-queue',
    )
    return { ...arrived, state: 'injected' }
  }

  /** Why this instance refuses a message, or `undefined` when it takes it. */
  private skipReason(delivery: QueueDelivery, self: NetworkNodeId): QueueSkipReason | undefined {
    const { envelope, paths } = delivery
    if (this.now() >= envelope.deliverUntil) return 'expired'
    const subscription = this.requireStore().subscriptions().get(subscriberKey(queueKey(envelope.queueRef), self))
    if (envelope.target === 'subscribers' && subscription === undefined) return 'unsubscribed'
    const snapshot = this.snapshot()
    const moved = (node: NetworkNodeId, recorded: readonly NetworkAdmissionId[]): boolean => {
      return !samePath(openAdmissionsOf(snapshot, node), recorded)
    }
    if (moved(self, paths.recipient) || moved(envelope.sender, paths.sender)) return 'path-closed'
    return undefined
  }

  // ---- The delivery loop ----

  /** Arm the delivery timer; its passes run through `flush`, and the effect clears it with the service. */
  private armTimer(): void {
    if (!(this.deliverIntervalMs > 0)) return
    this.ownerCtx.effect(() => {
      const timer = setInterval(() => {
        void this.flush().catch((error: unknown) => {
          this.ctx.logger.warn(`network-queue: a delivery pass failed (${failureOf(error)})`)
        })
      }, this.deliverIntervalMs)
      timer.unref()
      return () => {
        clearInterval(timer)
      }
    }, 'network-queue: delivery timer')
  }

  /** One pass: retention first, then every delivery still pending. */
  private async runPass(): Promise<void> {
    const store = this.requireStore()
    const now = this.now()
    const retentionMs = this.retentionMs
    if (retentionMs !== undefined) await this.sweep(store, now - retentionMs)
    await this.deliverPending(store, now)
  }

  /** Delete what retention expired: each queue's messages with their sender id entries, then the inbox entries. */
  private async sweep(store: QueueStore, horizon: number): Promise<void> {
    for (const [key, queue] of store.queues().entries()) {
      await this.serialize(() => this.expireQueue(store, key, queue, horizon))
    }
    for (const [key, entry] of store.inbox().entries()) {
      if (entry.receivedAt <= horizon) await this.dropInbox(store, key)
    }
  }

  /** Remove the messages one queue no longer keeps and recount the bodies it does. */
  private async expireQueue(store: QueueStore, key: string, queue: QueueRecord, horizon: number): Promise<void> {
    const kept = store.messagesOf(key)
    const expired = kept.filter(message => message.acceptedAt <= horizon)
    if (expired.length === 0) return
    for (const message of expired) {
      await store.messages().delete(messageKey(key, message.offset))
      await store.messageIds().delete(messageIdKey(key, message.sender, message.messageId))
    }
    const remaining = kept.filter(message => message.acceptedAt > horizon)
    const bytes = remaining.reduce((sum, message) => sum + Buffer.byteLength(message.body, 'utf8'), 0)
    await store.queues().put(key, { ...queue, bytes })
  }

  /** Delete one inbox entry on the inbox chain. */
  private dropInbox(store: QueueStore, key: string): Promise<void> {
    const run = async (): Promise<void> => {
      await store.inbox().delete(key)
    }
    const result = this.inboxTail.then(run)
    this.inboxTail = result.then(settled, settled)
    return result
  }

  /** Try every delivery that is pending and not expired; an expired message's pending deliveries are skipped for good. */
  private async deliverPending(store: QueueStore, now: number): Promise<void> {
    for (const [key, log] of store.messagesByQueue()) {
      const queue = store.queues().get(key)
      if (queue === undefined) continue
      for (const message of log) {
        if (!message.deliveries.some(delivery => delivery.state === 'pending')) continue
        if (now >= message.deliverUntil) {
          await this.rewrite(store, key, message.offset, deliveries => deliveries.map(delivery => delivery.state === 'pending' ? { ...delivery, state: 'skipped', skipReason: 'expired', at: now } : delivery))
          continue
        }
        for (const delivery of message.deliveries) {
          if (delivery.state !== 'pending') continue
          const acknowledged = (store.cursors().get(subscriberKey(key, delivery.recipientId))?.through ?? 0) > message.offset
          if (acknowledged) continue
          const outcome = await this.attempt(queue.queueRef, message, delivery)
          const recipient = delivery.recipientId
          if (outcome !== undefined) {
            const settle = (members: readonly QueueDeliveryRecord[]): readonly QueueDeliveryRecord[] => {
              return members.map(member => member.recipientId === recipient ? settledDelivery(member, outcome, this.now()) : member)
            }
            await this.rewrite(store, key, message.offset, settle)
          } else {
            const failed = (members: readonly QueueDeliveryRecord[]): readonly QueueDeliveryRecord[] => {
              return members.map(member => member.recipientId === recipient ? { ...member, failures: (member.failures ?? 0) + 1 } : member)
            }
            await this.rewrite(store, key, message.offset, failed)
          }
        }
      }
    }
  }

  /**
   * Try one delivery under a `queue.read` permit the root issues to this broker for the recipient. The broker is the
   * permit's actor, because a permit is issued only to the instance that asks for it; the recipient is the executor,
   * which consumes the carried token at its own commit point. A home with no network, a refused permit, an
   * unreachable recipient, and a recipient's refusal all leave the delivery pending, its count of failed attempts
   * one higher.
   */
  private async attempt(ref: QueueRef, message: QueueMessageRecord, delivery: QueueDeliveryFields): Promise<Settled | undefined> {
    const recipient = delivery.recipientId
    const request: Request = { actorId: ref.brokerId, action: 'queue.read', resource: readResource(ref, message.offset, recipient) }
    try {
      const { authority, self } = this.governed()
      const token = await this.permit(authority, { ...request, targets: queueTargets(ref.brokerId, recipient), approvals: [] }, recipient)
      const paths = { sender: message.senderPath, recipient: delivery.path }
      const params: QueueDeliverParams = { token, envelope: envelopeOf(ref, message), offset: message.offset, paths }
      const answer = recipient === self ? await this.take(params) : await this.dial(this.requireLinks(), recipient, 'networkQueue/deliver', params)
      return settledOf(parseDeliverAnswer(answer))
    } catch (error) {
      // Swallows the network's own refusals only: a defect or a failing medium fails the pass and is reported there.
      if (!(error instanceof NetworkError)) throw error
      return undefined
    }
  }

  /** Rewrite one message's deliveries on the broker's chain; a message a concurrent sweep removed stays gone. */
  private rewrite(
    store: QueueStore, key: string, offset: number, change: (deliveries: readonly QueueDeliveryRecord[]) => readonly QueueDeliveryRecord[],
  ): Promise<void> {
    const run = async (): Promise<void> => {
      const message = store.messages().get(messageKey(key, offset))
      if (message === undefined) return
      await store.messages().put(messageKey(key, offset), { ...message, deliveries: change(message.deliveries) })
    }
    return this.serialize(run)
  }

  // ---- The authority and the link port ----

  /** The authority of a governed home and this instance's node id; a home with no network registered can neither broker nor receive. */
  private governed(): Governed {
    const authority = this.ctx.get('networkAuthority')
    const self = authority?.self
    if (authority === undefined || !authority.governed || self === undefined) throw new NetworkError('AUTHORITY_UNAVAILABLE', 'no network is registered here')
    return { authority, self }
  }

  /** The committed tree this home holds, read only. */
  private snapshot(): NetworkState {
    const snapshot = this.governed().authority.snapshot()
    /* v8 ignore next -- a governed authority holds its committed projection for as long as its service is mounted */
    if (snapshot === undefined) throw new NetworkError('AUTHORITY_UNAVAILABLE', 'no network is registered here')
    return snapshot
  }

  /**
   * The registration of one queue in this network; the root's registry is what publish and audit resolve.
   * @param ref - the queue.
   * @param closed - what a closed registration answers: `DENIED` where nothing may enter, `NOT_FOUND` where a log is read.
   */
  private registration(ref: QueueRef, closed: 'DENIED' | 'NOT_FOUND' = 'DENIED'): NetworkQueueRegistration {
    const snapshot = this.snapshot()
    if (snapshot.network.networkId !== ref.networkId) throw new NetworkError('NOT_FOUND', 'the queue belongs to another network')
    const registration = registrationOf(snapshot, ref.brokerId, ref.queueId)
    if (registration === undefined) throw new NetworkError('NOT_FOUND', 'unknown queue')
    if (registration.closedRevision !== undefined) throw new NetworkError(closed, 'the queue is closed')
    return registration
  }

  /** The record of one queue this instance brokers under an open registration. */
  private brokered(ref: QueueRef, closed: 'DENIED' | 'NOT_FOUND' = 'DENIED'): QueueRecord {
    this.registration(ref, closed)
    const queue = this.requireStore().queue(ref)
    if (queue === undefined) throw new NetworkError('NOT_FOUND', 'this instance does not broker the queue')
    return queue
  }

  /** Ask the root for a permit; a refusal is the network's own typed answer. */
  private async permit(authority: NetworkAuthority, input: AuthorizationInput, executorId: NetworkNodeId): Promise<NetworkPermit> {
    const answer = await authority.authorize(input, { executorId })
    if (answer.kind === 'rejected') throw new NetworkError(answer.rejection.reason, answer.rejection.detail)
    return answer.permit
  }

  /**
   * Invoke one Remote of another instance through the authority's business link.
   * A peer's refusal keeps its reason; a link that cannot be made, a peer that cannot be reached or that answers
   * without a typed reason, and any other error mean the broker or recipient is unavailable.
   * @param instanceId - the instance that serves the Remote.
   * @param method - the full Remote name.
   * @param params - the method's parameter object.
   * @param parse - rebuilds the answer; absent ignores it.
   * @returns the rebuilt answer.
   * @throws a `NetworkError`: the peer's own reason, or `BROKER_UNAVAILABLE`.
   */
  private async invokeRemote<T>(instanceId: NetworkNodeId, method: string, params: object, parse: (value: unknown) => T): Promise<T> {
    return parse(await this.dial(this.requireLinks(), instanceId, method, params))
  }

  /** The link port of this process, which the authority provides wherever it is mounted; without it no other instance is reached. */
  private requireLinks(): NetworkLinks {
    const links = this.ctx.get('networkLinks')
    if (links === undefined) throw new NetworkError('BROKER_UNAVAILABLE', 'no link service reaches other instances')
    return links
  }

  /**
   * Call one Remote through one link. The link port reports an instance it cannot enroll at or reach as
   * `AUTHORITY_UNAVAILABLE`; for the caller that instance is a broker or a recipient that is unavailable.
   * @param links - the link port.
   * @param instanceId - the instance that serves the Remote.
   * @param method - the full Remote name.
   * @param params - the method's parameter object.
   * @returns the Remote's answer.
   * @throws a `NetworkError`: the peer's typed refusal as it came, `BROKER_UNAVAILABLE` for an unreachable instance
   *   and for a failure that is no typed refusal.
   */
  private async dial(links: NetworkLinks, instanceId: NetworkNodeId, method: string, params: object): Promise<unknown> {
    try {
      return await (await links.link(instanceId)).invoke(method, { ...params })
    } catch (error) {
      if (error instanceof NetworkError) throw unavailable(error)
      throw new NetworkError('BROKER_UNAVAILABLE', failureOf(error))
    }
  }

  // ---- Lifecycle ----

  /** The open store; a call before the service is ready or after it closed is a lifecycle defect. */
  private requireStore(): QueueStore {
    if (this.store === undefined) throw new Error('network-queue: the store is not open')
    return this.store
  }

  /** Run one job after every earlier write of the broker landed; the chain itself never rejects. */
  private serialize<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job)
    this.tail = result.then(settled, settled)
    return result
  }

  /** Carry a typed refusal onto the wire as a Remote failure; anything else is a defect and propagates. */
  private async guard<T>(body: () => Promise<T>): Promise<T> {
    try {
      return await body()
    } catch (error) {
      if (!(error instanceof NetworkError)) throw error
      throw new RemoteError('network-failed', error.message, { reason: error.reason, retry: retryOf(error.reason) })
    }
  }

  /** A queue record before its first publish. */
  private freshQueue(ref: QueueRef, deliverMs: number): QueueRecord {
    return { queueRef: ref, deliverMs, createdAt: this.now(), nextOffset: 0, bytes: 0 }
  }
}

/** The expectation an executor binds a token to. */
function expectationOf(request: Request, executorId: NetworkNodeId): ConsumeExpectation {
  return { executorId, actorId: request.actorId, action: request.action, resourceDigest: resourceDigestOf(request.resource) }
}

/** The inbox state of one entry as the recipient answers its broker. */
function answerOf(entry: InboxEntry): QueueDeliverAnswer {
  return entry.state === 'skipped' ? { state: 'skipped', skipReason: entry.skipReason } : { state: entry.state }
}

/** One recipient's copy once its delivery settled, with the time of the settlement and the failed attempts it keeps. */
function settledDelivery(member: QueueDeliveryFields, outcome: Settled, at: number): QueueDeliveryRecord {
  return {
    recipientId: member.recipientId, path: member.path, ...outcome, at,
    ...(member.failures === undefined ? {} : { failures: member.failures }),
  }
}

/** What the broker records for one delivery answer. */
function settledOf(answer: QueueDeliverAnswer): Settled {
  return answer.state === 'skipped' ? answer : { state: 'delivered' }
}

/** The wire form of one message record. */
function envelopeOf(ref: QueueRef, message: QueueMessageRecord): QueueEnvelope {
  return {
    queueRef: ref, messageId: message.messageId, sender: message.sender, target: message.target, body: message.body,
    deliverUntil: message.deliverUntil,
  }
}

/** The audit form of one message record. */
function entryOf(message: QueueMessageRecord): QueueAuditEntry {
  return {
    offset: message.offset, sender: message.sender, messageId: message.messageId, target: message.target, body: message.body,
    acceptedAt: message.acceptedAt, deliverUntil: message.deliverUntil,
  }
}

/** The answer of a Remote that returns nothing. */
function ignore(): undefined {
  return undefined
}

/** How every chain remembers a finished job: settled either way, so the next job runs after it whatever it did. */
function settled(): undefined {
  return undefined
}

/** The message of one failure, or its value when it carries none. */
function failureOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** One refusal of a link call as the caller sees it: an instance the link could not reach is an unavailable broker. */
function unavailable(error: NetworkError): NetworkError {
  return error.reason === 'AUTHORITY_UNAVAILABLE' ? new NetworkError('BROKER_UNAVAILABLE', error.detail) : error
}

export default NetworkQueue
