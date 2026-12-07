/** Passive replies: the per-message window and budget, the chat's latest message, and the bounded bookkeeping. */

import { describe, expect, it } from 'vitest'
import type { ChatRoute } from '@deepseek-ai/dsh-chat-adapter'
import {
  DIRECT_REPLIES, GROUP_REPLIES, MAX_REMEMBERED_CHATS, MAX_REMEMBERED_MESSAGES, PassiveReplies, WINDOW_MARGIN_MS,
} from '../src/passive.ts'

const GROUP: ChatRoute = { kind: 'group', chatId: 'group-1' }
const DIRECT: ChatRoute = { kind: 'direct', chatId: 'user-1' }

function replies(start = 1_000_000): { book: PassiveReplies; clock: (ms: number) => void } {
  let now = start
  return { book: new PassiveReplies({ now: () => now }), clock: (ms) => { now += ms } }
}

describe('PassiveReplies', () => {
  it('numbers successive replies to one message and stops at the budget of the chat kind', () => {
    const { book } = replies()
    book.remember(GROUP, 'g1')
    book.remember(DIRECT, 'd1')
    const group = Array.from({ length: GROUP_REPLIES }, () => book.claim(GROUP))
    const direct = Array.from({ length: DIRECT_REPLIES }, () => book.claim(DIRECT))
    expect(group).toEqual([1, 2, 3, 4, 5].map(msg_seq => ({ msg_id: 'g1', msg_seq })))
    expect(direct).toEqual([1, 2, 3, 4].map(msg_seq => ({ msg_id: 'd1', msg_seq })))
    expect(book.claim(GROUP)).toBeUndefined()
    expect(book.claim(DIRECT)).toBeUndefined()
  })

  it('names the case a refused active send was in', () => {
    const { book, clock } = replies()
    expect(book.explain(GROUP)).toBe('this reply answers no inbound event')
    // An open window whose budget is spent says so, and closing the window changes the sentence, not the fact.
    book.remember(GROUP, 'g')
    for (let index = 0; index < GROUP_REPLIES; index++) book.claim(GROUP)
    expect(book.explain(GROUP)).toBe('the five-minute / five-reply budget of the event being answered is spent')
    clock(5 * 60_000)
    expect(book.explain(GROUP)).toBe('the five-minute / five-reply window of the event being answered is spent')
    // A direct chat keeps its own budget, and a message this chat never saw answers no event.
    book.remember(DIRECT, 'd')
    for (let index = 0; index < DIRECT_REPLIES; index++) book.claim(DIRECT)
    expect(book.explain(DIRECT)).toBe('the 60-minute / four-reply budget of the event being answered is spent')
    expect(book.explain(GROUP, 'from-another-chat')).toBe('the five-minute / five-reply window of the event being answered is spent')
    expect(book.explain({ kind: 'direct', chatId: 'nobody' })).toBe('this reply answers no inbound event')
  })

  it('prefers the message the reply names and falls back to the latest message of the chat', () => {
    const { book } = replies()
    expect(book.claim(GROUP, 'unknown')).toBeUndefined()
    book.remember(GROUP, 'old')
    book.remember(GROUP, 'new')
    expect(book.claim(GROUP, 'old')).toEqual({ msg_id: 'old', msg_seq: 1 })
    expect(book.claim(GROUP)).toEqual({ msg_id: 'new', msg_seq: 1 })
    expect(book.claim(GROUP, 'from-another-chat')).toEqual({ msg_id: 'new', msg_seq: 2 })
  })

  it('closes the window early enough that the platform has not forgotten the message', () => {
    const { book, clock } = replies()
    book.remember(GROUP, 'g')
    book.remember(DIRECT, 'd')
    clock(5 * 60_000 - WINDOW_MARGIN_MS - 1)
    expect(book.claim(GROUP)).toEqual({ msg_id: 'g', msg_seq: 1 })
    clock(1)
    expect(book.claim(GROUP)).toBeUndefined()
    expect(book.claim(DIRECT)).toEqual({ msg_id: 'd', msg_seq: 1 })
    clock(55 * 60_000)
    expect(book.claim(DIRECT)).toBeUndefined()
  })

  it('moves on to the newer message when the named one is spent, and refreshes a redelivered message', () => {
    const { book } = replies()
    book.remember(GROUP, 'first')
    for (let i = 0; i < GROUP_REPLIES; i++) expect(book.claim(GROUP, 'first')).toBeDefined()
    book.remember(GROUP, 'second')
    expect(book.claim(GROUP, 'first')).toEqual({ msg_id: 'second', msg_seq: 1 })
    const { book: redelivered, clock } = replies()
    redelivered.remember(GROUP, 'same')
    expect(redelivered.claim(GROUP)).toEqual({ msg_id: 'same', msg_seq: 1 })
    clock(4 * 60_000)
    redelivered.remember(GROUP, 'same')
    clock(90_000)
    expect(redelivered.claim(GROUP)).toEqual({ msg_id: 'same', msg_seq: 2 })
  })

  it('bounds the messages it remembers per chat, keeping the newest', () => {
    const { book } = replies()
    for (let i = 0; i <= MAX_REMEMBERED_MESSAGES; i++) book.remember(GROUP, `m-${String(i)}`)
    expect(book.claim(GROUP, 'm-0')).toEqual({ msg_id: `m-${String(MAX_REMEMBERED_MESSAGES)}`, msg_seq: 1 })
    expect(book.claim(GROUP, 'm-1')).toEqual({ msg_id: 'm-1', msg_seq: 1 })
  })

  it('forgets messages whose window passed and bounds the chats it remembers', () => {
    const { book, clock } = replies()
    book.remember(GROUP, 'g')
    clock(60 * 60_000)
    expect(book.claim(GROUP)).toBeUndefined()
    for (let i = 0; i <= MAX_REMEMBERED_CHATS; i++) book.remember({ kind: 'direct', chatId: `chat-${String(i)}` }, `m-${String(i)}`)
    expect(book.claim({ kind: 'direct', chatId: 'chat-0' })).toBeUndefined()
    const newest = `chat-${String(MAX_REMEMBERED_CHATS)}`
    expect(book.claim({ kind: 'direct', chatId: newest })).toEqual({ msg_id: `m-${String(MAX_REMEMBERED_CHATS)}`, msg_seq: 1 })
  })
})
