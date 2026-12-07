/**
 * Passive replies of the QQ official bot: the window and the budget the platform grants to
 * answer an inbound message.
 *
 * The platform accepts a reply without its active-message quota only while it carries the id
 * of the message it answers (`msg_id`), for a fixed window and a fixed number of replies —
 * five minutes and five replies in a group, sixty minutes and four replies in a direct chat —
 * and every reply must carry a `msg_seq` that is unique per `msg_id`, because the platform
 * deduplicates `(msg_id, msg_seq)`.
 *
 * The bridge names the answered message only on the first chunk of a group reply, so this
 * bookkeeping also remembers the latest inbound message of every chat: a send that names a
 * remembered message answers that one, and any other send answers the latest one. When
 * neither is inside its window or budget, {@link PassiveReplies.claim} answers undefined and
 * the adapter sends actively, under the platform's active-message quota instead; a chat that
 * grants no such quota refuses the send with `40034105`, which {@link PassiveReplies.explain}
 * names the case for.
 *
 * The window is closed {@link WINDOW_MARGIN_MS} early: the platform counts from the message's
 * own timestamp, this process from the moment it saw the message.
 *
 * Protocol per the QQ Bot open platform and `@satorijs/adapter-qq` (MIT License, Copyright (c)
 * 2019-present Shigma) as vendored upstream; see THIRD_PARTY_NOTICES.md.
 * @module @deepseek-ai/dsh-chat-adapter-qq/passive
 */

import type { ChatRoute } from '@deepseek-ai/dsh-chat-adapter'

/** Passive-reply window of a group message. */
export const GROUP_WINDOW_MS = 5 * 60_000
/** Passive-reply window of a direct message. */
export const DIRECT_WINDOW_MS = 60 * 60_000
/** Head start with which a window is closed. */
export const WINDOW_MARGIN_MS = 2_000
/** Replies the platform accepts per group message. */
export const GROUP_REPLIES = 5
/** Replies the platform accepts per direct message. */
export const DIRECT_REPLIES = 4
/** Chats whose latest message is remembered at once. */
export const MAX_REMEMBERED_CHATS = 256
/** Messages remembered per chat at once. */
export const MAX_REMEMBERED_MESSAGES = 16

/** One booked passive reply: the body fields the send fills in. */
export interface PassiveTicket {
  /** Inbound message id this reply answers. */
  msg_id: string
  /** Reply number inside that message's window. */
  msg_seq: number
}

/** Construction. */
export interface PassiveRepliesOptions {
  /** Clock; injected by tests. */
  now?: () => number
}

interface Entry {
  receivedAt: number
  used: number
}

interface Chat {
  /** Message id of the latest inbound message. */
  latest: string
  messages: Map<string, Entry>
}

function chatKey(route: ChatRoute): string {
  return `${route.kind}:${route.chatId}`
}

/** Passive-reply bookkeeping of one adapter. */
export class PassiveReplies {
  private readonly chats = new Map<string, Chat>()
  private readonly now: () => number

  constructor(options: PassiveRepliesOptions = {}) {
    this.now = options.now ?? Date.now
  }

  /**
   * Remember an inbound message as the latest one of its chat; a redelivery refreshes its window
   * and keeps the replies already booked.
   * @param route - chat the message belongs to.
   * @param messageId - platform message id.
   */
  remember(route: ChatRoute, messageId: string): void {
    this.prune()
    const key = chatKey(route)
    const chat = this.chats.get(key) ?? { latest: '', messages: new Map<string, Entry>() }
    this.chats.delete(key)
    this.chats.set(key, chat)
    const existing = chat.messages.get(messageId)
    chat.messages.delete(messageId)
    chat.messages.set(messageId, { used: existing?.used ?? 0, receivedAt: this.now() })
    for (const oldest of chat.messages.keys()) {
      if (chat.messages.size <= MAX_REMEMBERED_MESSAGES) break
      chat.messages.delete(oldest)
    }
    chat.latest = messageId
    for (const oldest of this.chats.keys()) {
      if (this.chats.size <= MAX_REMEMBERED_CHATS) break
      this.chats.delete(oldest)
    }
  }

  /**
   * Book the next passive reply of a chat, or answer that the adapter must send actively.
   * @param route - destination.
   * @param replyTo - the message the reply names, when the caller knows it.
   * @returns the ticket, or undefined when neither the named nor the latest message has a reply left inside its window.
   */
  claim(route: ChatRoute, replyTo?: string): PassiveTicket | undefined {
    this.prune()
    const chat = this.chats.get(chatKey(route))
    if (chat === undefined) return undefined
    const group = route.kind === 'group'
    const window = (group ? GROUP_WINDOW_MS : DIRECT_WINDOW_MS) - WINDOW_MARGIN_MS
    const budget = group ? GROUP_REPLIES : DIRECT_REPLIES
    const candidates = replyTo === undefined || replyTo === chat.latest ? [chat.latest] : [replyTo, chat.latest]
    for (const id of candidates) {
      const entry = chat.messages.get(id)
      if (entry === undefined || this.now() >= entry.receivedAt + window || entry.used >= budget) continue
      entry.used += 1
      return { msg_id: id, msg_seq: entry.used }
    }
    return undefined
  }

  /**
   * Why a send had to be active for one destination, in the words a refusal of that send is reported with.
   *
   * A publication without a passive ticket is an active message, which the platform accepts only where the chat
   * grants that permission. What an operator needs from the refusal is the reason the reply had to be active at all:
   * it answers no inbound event this chat saw, or the event's window or reply budget is spent. It reads the
   * bookkeeping as {@link PassiveReplies.claim} left it.
   *
   * @param route - destination of the send.
   * @param replyTo - the message the send names, when the caller knows it.
   * @returns the sentence naming that reason.
   */
  explain(route: ChatRoute, replyTo?: string): string {
    const chat = this.chats.get(chatKey(route))
    const candidates = replyTo === undefined || replyTo === chat?.latest ? [chat?.latest] : [replyTo, chat?.latest]
    const window = route.kind === 'group' ? 'five-minute / five-reply' : '60-minute / four-reply'
    for (const id of candidates) {
      const entry = id === undefined ? undefined : chat?.messages.get(id)
      if (entry === undefined) continue
      const span = (route.kind === 'group' ? GROUP_WINDOW_MS : DIRECT_WINDOW_MS) - WINDOW_MARGIN_MS
      return this.now() >= entry.receivedAt + span
        ? `the ${window} window of the event being answered is spent`
        : `the ${window} budget of the event being answered is spent`
    }
    return 'this reply answers no inbound event'
  }

  /** Drop messages whose window passed, and chats left without any. */
  private prune(): void {
    const horizon = this.now() - (DIRECT_WINDOW_MS - WINDOW_MARGIN_MS)
    for (const [key, chat] of this.chats) {
      for (const [id, entry] of chat.messages) {
        if (entry.receivedAt <= horizon) chat.messages.delete(id)
      }
      if (chat.messages.size === 0) this.chats.delete(key)
    }
  }
}
