/**
 * The durable state behind one network queue: the typed tables of its storage domain, the arrival numbers its
 * records derive, and the reconciliation that removes what an interrupted publish left behind.
 * @module @deepseek-ai/dsh-network-queue/store
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Domain, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { networkQueueDomainSpec } from './spec.ts'
import type {
  InboxEntry,
  QueueAuditRecord,
  QueueCursor,
  QueueMessageId,
  QueueMessageRecord,
  QueueRecord,
  QueueRef,
  QueueSubscription,
} from './types.ts'
import { messageKey, queueKey } from './wire.ts'

/** One open network queue domain. */
type NetworkQueueDomain = Domain<typeof networkQueueDomainSpec>

/** The queue key of one message key: everything before the last `#`. */
function queueKeyOf(message: string): string {
  return message.slice(0, message.lastIndexOf('#'))
}

/** Order message records by offset. */
function byOffset(left: QueueMessageRecord, right: QueueMessageRecord): number {
  return left.offset - right.offset
}

/** Order inbox entries by arrival. */
function bySeq(left: InboxEntry, right: InboxEntry): number {
  return left.seq - right.seq
}

/**
 * The records of one network queue, rebuilt from the medium on every open.
 * Nothing here is authoritative in memory: a message exists once its queue record advanced past it, and every
 * arrival number is recovered from the records that carry it.
 */
export class QueueStore {
  /** The arrival number the next inbox entry takes. */
  nextInboxSeq = 1
  /** The arrival number the next audit record takes. */
  nextAuditSeq = 1
  private readonly domain: NetworkQueueDomain

  private constructor(domain: NetworkQueueDomain) {
    this.domain = domain
  }

  /**
   * Open the domain, recover the arrival numbers, and remove what an interrupted publish or sweep left behind.
   * @param ctx - a context carrying the storage domain facility.
   * @returns the reconciled store.
   */
  static async open(ctx: Context): Promise<QueueStore> {
    const store = new QueueStore(await ctx.storageDomain.open(networkQueueDomainSpec))
    store.recover()
    await store.reconcile()
    return store
  }

  /** Close the domain after every queued write landed; every later read fails until the next open. */
  async close(): Promise<void> {
    await this.domain.close()
  }

  /** The queues this instance brokers. */
  queues(): KvTable<string, QueueRecord> {
    return this.domain.table('queues')
  }

  /** Every message of every brokered queue. */
  messages(): KvTable<string, QueueMessageRecord> {
    return this.domain.table('messages')
  }

  /** Every committed sender message id. */
  messageIds(): KvTable<string, QueueMessageId> {
    return this.domain.table('message_ids')
  }

  /** The inbox of this instance. */
  inbox(): KvTable<string, InboxEntry> {
    return this.domain.table('inbox')
  }

  /** The subscriptions this instance keeps. */
  subscriptions(): KvTable<string, QueueSubscription> {
    return this.domain.table('subscriptions')
  }

  /** The acknowledgement cursors this instance's brokers advance. */
  cursors(): KvTable<string, QueueCursor> {
    return this.domain.table('cursors')
  }

  /** The audit reads this instance's brokers recorded. */
  audits(): KvTable<string, QueueAuditRecord> {
    return this.domain.table('audits')
  }

  /**
   * The record of one queue this instance brokers.
   * @param ref - the queue.
   * @returns the record, or `undefined` when this instance does not broker the queue.
   */
  queue(ref: QueueRef): QueueRecord | undefined {
    return this.queues().get(queueKey(ref))
  }

  /**
   * Every message the broker keeps, grouped by queue and ordered by offset.
   * @returns each queue's storage key with its log.
   */
  messagesByQueue(): Map<string, QueueMessageRecord[]> {
    const grouped = new Map<string, QueueMessageRecord[]>()
    for (const [key, message] of this.messages().entries()) {
      const queue = queueKeyOf(key)
      const log = grouped.get(queue) ?? []
      log.push(message)
      grouped.set(queue, log)
    }
    for (const log of grouped.values()) log.sort(byOffset)
    return grouped
  }

  /**
   * The log of one queue, oldest message first.
   * @param key - the queue's storage key.
   * @returns every message the broker still keeps for the queue, in offset order.
   */
  messagesOf(key: string): QueueMessageRecord[] {
    return this.messagesByQueue().get(key) ?? []
  }

  /**
   * The subscribers of one queue.
   * @param key - the queue's storage key.
   * @returns every subscription the broker keeps for the queue.
   */
  subscribersOf(key: string): QueueSubscription[] {
    const prefix = `${key}@`
    const members: QueueSubscription[] = []
    for (const [name, subscription] of this.subscriptions().entries()) {
      if (name.startsWith(prefix)) members.push(subscription)
    }
    return members
  }

  /**
   * The UTF-8 size of every message body the broker keeps.
   * @returns the sum over every brokered queue.
   */
  keptBytes(): number {
    let bytes = 0
    for (const [, queue] of this.queues().entries()) bytes += queue.bytes
    return bytes
  }

  /**
   * One page of the inbox.
   * @param after - return entries with a greater arrival number.
   * @param limit - at most this many entries.
   * @returns the entries in arrival order.
   */
  inboxAfter(after: number, limit: number): InboxEntry[] {
    const page: InboxEntry[] = []
    for (const [, entry] of this.inbox().entries()) {
      if (entry.seq > after) page.push(entry)
    }
    return page.sort(bySeq).slice(0, limit)
  }

  /** Recover the arrival numbers from the records that carry them. */
  private recover(): void {
    for (const [, entry] of this.inbox().entries()) this.nextInboxSeq = Math.max(this.nextInboxSeq, entry.seq + 1)
    for (const key of this.audits().keys()) this.nextAuditSeq = Math.max(this.nextAuditSeq, Number(key) + 1)
  }

  /**
   * Remove what an interrupted write left behind: a message at or beyond its queue's commit pointer was never
   * acknowledged, and a sender id entry that names such a message, or one a sweep already removed, resolves to nothing.
   */
  private async reconcile(): Promise<void> {
    for (const [key, queue] of this.queues().entries()) {
      for (const message of this.messagesOf(key)) {
        if (message.offset >= queue.nextOffset) await this.messages().delete(messageKey(key, message.offset))
      }
      const prefix = `${key}@`
      for (const [name, id] of this.messageIds().entries()) {
        const committed = id.offset < queue.nextOffset && this.messages().get(messageKey(key, id.offset)) !== undefined
        if (name.startsWith(prefix) && !committed) await this.messageIds().delete(name)
      }
    }
  }
}
