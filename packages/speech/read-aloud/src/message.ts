/** Windowed reads of one assistant message from a stored Session log. */
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import { deriveEventMessage, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session/surface'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { SessionRawEventPage, SessionRawEventPageRequest } from '@deepseek-ai/dsh-session-persistence'

/** Events read per storage call while searching for a message. */
export const WINDOW = 256

/** An assistant message's visible text and where its event sits in the log. */
export interface StoredReply {
  readonly seq: number
  /** The message's text blocks joined in order, as the copy action copies them. */
  readonly markdown: string
}

/** One read of a stored Session log: the latest `maxEvents` events below `beforeSeq`, newest page first when omitted. */
export interface ReplyPageReader {
  read(request: SessionRawEventPageRequest, signal: AbortSignal): Promise<SessionRawEventPage>
}

/**
 * The finalized append-origin assistant message with that identity among `events`, if any.
 * @param events - a page of stored Session events.
 * @param messageId - identity of the reply to find.
 * @returns the reply, or undefined when the page holds none.
 */
export function replyIn(events: readonly SessionEvent[], messageId: MessageId): StoredReply | undefined {
  for (const event of events) {
    if (event.type !== 'assistant/message' || !isAppendSurfaceEvent(event)) continue
    const message = deriveEventMessage(event)
    if (message?.role !== 'assistant' || message.id !== messageId) continue
    return {
      seq: event.seq,
      markdown: message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(''),
    }
  }
  return undefined
}

/**
 * Find an assistant message by identity. The search pages from the newest window backward, because the reply being read
 * is usually near the end, and stops at the first page with no earlier events.
 * @param reader - read access to the Session's stored log.
 * @param messageId - identity of the message.
 * @param signal - cancellation of the storage reads.
 * @returns the message, or undefined when the log holds no assistant message with that identity.
 */
export async function findReply(reader: ReplyPageReader, messageId: MessageId, signal: AbortSignal): Promise<StoredReply | undefined> {
  let beforeSeq: number | undefined
  for (;;) {
    signal.throwIfAborted()
    const page = await reader.read({ ...beforeSeq === undefined ? {} : { beforeSeq }, maxEvents: WINDOW }, signal)
    const found = replyIn(page.events, messageId)
    if (found !== undefined) return found
    if (!page.hasMore) return undefined
    const oldest = page.events[0]
    // A page that reports earlier events holds at least its own; without one the search could never advance.
    if (oldest === undefined) throw new Error('the Session log reported earlier events in a page that holds none')
    beforeSeq = oldest.seq
  }
}
