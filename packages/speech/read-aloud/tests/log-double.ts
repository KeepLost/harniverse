/** Stored Session log stand-ins for read-aloud specs: typed events and a paging reader over them. */
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { CallId, type MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { ContentBlock } from '@deepseek-ai/dsh-llm/types'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
import { paginateRawEventPage, type SessionRawEventPageRequest } from '@deepseek-ai/dsh-session-persistence'
import type { ReplyPageReader } from '../src/message.ts'

/**
 * Build a finalized append-origin assistant message event.
 * @param seq - sequence number.
 * @param id - message identity.
 * @param texts - text blocks; a tool call sits between them.
 * @returns the event as storage returns it.
 */
export function reply(seq: number, id: string, ...texts: readonly string[]): SessionEvent {
  const content: ContentBlock[] = texts.flatMap((text, index): ContentBlock[] => index === 0
    ? [{ type: 'text', text }]
    : [{ type: 'tool-call', id: `call-${String(index)}` as CallId, name: 'x', arguments: '{}' }, { type: 'text', text }])
  const message = createAssistantMessage({ content, source: { provider: 'test', model: 'test' } })
  return {
    seq, time: 0, type: 'assistant/message', surfaceOp: 'append', data: { turn: 0, step: 0, message: { ...message, id: id as MessageId } },
  }
}

/**
 * Build a user message event that carries an identity read-aloud must not match.
 * @param seq - sequence number.
 * @param id - message identity.
 * @returns the event as storage returns it.
 */
export function prompt(seq: number, id = `user-${String(seq)}`): SessionEvent {
  const message = createUserMessage({ content: [{ type: 'text', text: 'question' }], source: { kind: 'user' } })
  return { seq, time: 0, type: 'user/message', surfaceOp: 'append', data: { ...message, id: id as MessageId } }
}

/** One recorded page read. */
export interface ReadCall {
  readonly beforeSeq: number | undefined
  readonly maxEvents: number
}

/**
 * A page reader over a fixed event list that pages exactly as the persistence fallback does and records every read.
 * @param events - the stored log in sequence order.
 * @returns the reader and its observations.
 */
export function logPages(events: readonly SessionEvent[]): { reader: ReplyPageReader; reads: ReadCall[] } {
  const reads: ReadCall[] = []
  return {
    reads,
    reader: {
      read: async (request: SessionRawEventPageRequest) => {
        reads.push({ beforeSeq: request.beforeSeq, maxEvents: request.maxEvents })
        return paginateRawEventPage(events, request)
      },
    },
  }
}

/** The session id every double log is stored under. */
export const STORED = 'stored' as SessionId
