/**
 * The delivery envelope: one queue message rendered as the model-visible
 * user message the subscribed session receives. Mirrors the scheduler's
 * scheduled-delivery envelope — provenance rides both the text and the
 * source record so replay never depends on the queue's own storage.
 * A publisher that delivers a message on behalf of the instance network
 * declares where the message came from in one header, and that declaration
 * rides the source as `network`.
 * @module @deepseek-ai/dsh-queue/envelope
 */

import { createUserMessage, type MessageSource, type UserMessage } from '@deepseek-ai/dsh-llm'

/** The header whose JSON text is the {@link QueueNetworkProvenance} of the message it rides. */
export const NETWORK_PROVENANCE_HEADER = 'dsh-queue-network'

/** Where a message that reached this session over the instance network came from. */
export interface QueueNetworkProvenance {
  /** The instance that published the message. */
  readonly sender: string
  /** The queue the message was published on. */
  readonly queueRef: { readonly networkId: string; readonly brokerId: string; readonly queueId: string }
  /** The sender's id of the message inside its queue. */
  readonly messageId: string
}

/** The source of one queue delivery: the plugin source with the delivery's facts and the provenance of a network message. */
export interface QueueDeliverySource {
  readonly kind: 'plugin'
  readonly plugin: 'queue'
  readonly topic: string
  readonly offset: number
  readonly publishedAt: number
  readonly expiresAt: number
  /** Present for a message the publisher declared as a network message. */
  readonly network?: QueueNetworkProvenance
}

/** Envelope input: the facts one delivery carries. */
export interface QueueDeliveryFacts {
  readonly topicName: string
  readonly offset: number
  readonly payloadText: string
  readonly publisher: string
  readonly publishedAt: number
  readonly expiresAt: number
  /** The provenance the publisher declared; absent for a message published on the publisher's own behalf. */
  readonly network?: QueueNetworkProvenance
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0

/** Rebuild one provenance from an untrusted value; `undefined` for any other shape. */
function provenanceOf(value: unknown): QueueNetworkProvenance | undefined {
  if (!isRecord(value) || !isId(value.sender) || !isId(value.messageId) || !isRecord(value.queueRef)) return undefined
  const { networkId, brokerId, queueId } = value.queueRef
  if (!isId(networkId) || !isId(brokerId) || !isId(queueId)) return undefined
  return { sender: value.sender, queueRef: { networkId, brokerId, queueId }, messageId: value.messageId }
}

/**
 * Read the network provenance a publisher declared in a message's headers.
 * @param headers - the stored headers of one message.
 * @returns the provenance, or `undefined` when the publisher declared none or what it declared is no provenance.
 */
export function declaredNetworkProvenance(headers: Readonly<Record<string, string>>): QueueNetworkProvenance | undefined {
  const declared = headers[NETWORK_PROVENANCE_HEADER]
  if (declared === undefined) return undefined
  let value: unknown
  try {
    value = JSON.parse(declared)
  } catch {
    // Swallows the parser's own error only: a declaration that is not JSON names no provenance.
    return undefined
  }
  return provenanceOf(value)
}

/**
 * Read the network provenance of one delivered message from its source, as a session log holds it.
 * @param source - the source of a `user/message` event.
 * @returns the provenance, or `undefined` for any other source or one whose provenance does not read back.
 */
export function networkProvenanceOf(source: MessageSource): QueueNetworkProvenance | undefined {
  if (source.kind !== 'plugin' || source.plugin !== 'queue') return undefined
  // The generic plugin source carries no such field; a queue delivery's own facts ride beside it untyped.
  const { network } = source as { readonly network?: unknown }
  return network === undefined ? undefined : provenanceOf(network)
}

/**
 * Build the delivery message for one queue item.
 * @param facts - topic name, offset, serialized payload, provenance, and the network message it carries, if any.
 * @returns an identified user message whose plugin source projects as a
 * context-injection row labelled `queue`.
 */
export function queueDeliveryMessage(facts: QueueDeliveryFacts): UserMessage {
  const text = [
    `Queue topic "${facts.topicName}" delivered message #${facts.offset}.`,
    `Published ${new Date(facts.publishedAt).toISOString()} by ${facts.publisher}; expires ${new Date(facts.expiresAt).toISOString()}.`,
    '',
    facts.payloadText,
  ].join('\n')
  const source: QueueDeliverySource = {
    kind: 'plugin',
    plugin: 'queue',
    topic: facts.topicName,
    offset: facts.offset,
    publishedAt: facts.publishedAt,
    expiresAt: facts.expiresAt,
    ...(facts.network === undefined ? {} : { network: facts.network }),
  }
  return createUserMessage({ content: [{ type: 'text', text }], source })
}
