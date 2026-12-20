/**
 * Storage domain of the instance network queue: the queues this instance brokers with their logs and sender id
 * index, the inbox, the subscriptions, the acknowledgement cursors, and the audit trail. Every record is rebuilt
 * through its boundary parser, so the medium never yields a shape the service did not write.
 * @module @deepseek-ai/dsh-network-queue/spec
 */
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type {
  InboxEntry,
  QueueAuditRecord,
  QueueCursor,
  QueueMessageId,
  QueueMessageRecord,
  QueueRecord,
  QueueSubscription,
} from './types.ts'
import {
  parseAuditRecord,
  parseCursor,
  parseInboxEntry,
  parseMessageId,
  parseMessageRecord,
  parseQueueRecord,
  parseSubscription,
} from './wire.ts'

/** One record schema over a throwing parser: the durable boundary answers and never throws. */
function records<T>(parse: (value: unknown) => T): z.ZodType<T> {
  return z.custom<T>((value) => {
    try {
      parse(value)
      return true
    } catch {
      // Swallows the parser's own refusal only: the boundary reports the record as invalid with the cause attached.
      return false
    }
  })
}

/** The domain name; it doubles as the backend unit name. */
export const NETWORK_QUEUE_DOMAIN = 'network_queue'

/**
 * Durable layout of one network queue; version 1 is the initial layout and no earlier version exists.
 * A publish writes its message, then its sender id entry, then the queue record whose `nextOffset` is the commit
 * pointer, so a write that did not finish leaves at most one message at or beyond the pointer, which the next open
 * removes before anything reads the log.
 */
export const networkQueueDomainSpec = defineDomain({
  name: NETWORK_QUEUE_DOMAIN,
  version: 1,
  tables: {
    /** The queues this instance brokers, keyed `<networkId>/<brokerId>/<queueId>`. */
    queues: domainTable<string, QueueRecord>(records(parseQueueRecord)),
    /** The broker logs, keyed `<queue key>#<offset>`. */
    messages: domainTable<string, QueueMessageRecord>(records(parseMessageRecord)),
    /** Where each sender's message id was committed, keyed `<queue key>@<sender>@<messageId>`. */
    message_ids: domainTable<string, QueueMessageId>(records(parseMessageId)),
    /** The instance inbox, keyed `<queue key>#<offset>@<recipient>`. */
    inbox: domainTable<string, InboxEntry>(records(parseInboxEntry)),
    /** The subscriptions a broker keeps for its queues and a home keeps for its own session, keyed `<queue key>@<subscriber>`. */
    subscriptions: domainTable<string, QueueSubscription>(records(parseSubscription)),
    /** Each recipient's acknowledgement cursor, keyed like its subscription. */
    cursors: domainTable<string, QueueCursor>(records(parseCursor)),
    /** Every audit read this broker served or refused, keyed by its arrival number. */
    audits: domainTable<string, QueueAuditRecord>(records(parseAuditRecord)),
  },
})
