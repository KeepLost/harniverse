/**
 * Inbound normalization of QQ gateway dispatches into the unified `ChatInbound` union.
 *
 * Three events become `message`s: `C2C_MESSAGE_CREATE` (单聊), `GROUP_AT_MESSAGE_CREATE`
 * (群聊, always addressed because it only arrives when the bot was mentioned), and
 * `GROUP_MESSAGE_CREATE`, which a bot with "receive every group message" switched on receives
 * instead and which is addressed only when its body mentions the bot. Mentions appear in the
 * body as `<@openid>` or `<@!openid>`; the rendered text keeps them as `@openid`, and the control
 * text drops the bot's own mention.
 *
 * Attachments reach the bridge only from the platform's own download hosts, over https: the
 * bridge fetches them through {@link ChatAdapter.fetchAttachment}, and an attachment id that
 * is an arbitrary URL would turn that fetch into a request to wherever the id points.
 *
 * Protocol per the QQ Bot open platform and `@satorijs/adapter-qq` (MIT License, Copyright (c)
 * 2019-present Shigma) as vendored upstream; see THIRD_PARTY_NOTICES.md.
 * @module @deepseek-ai/dsh-chat-adapter-qq/normalize
 */

import type { ChatAttachmentRef, ChatInbound, ChatRoute } from '@deepseek-ai/dsh-chat-adapter'
import type { Dispatch } from './gateway.ts'

/** The receiving bot. */
export interface BotIdentity {
  /** Every id a message body may use to mention the bot: account id, union openid, and AppID. */
  ids: readonly string[]
}

/** Host suffixes the platform serves attachments from. */
export const ATTACHMENT_HOST_SUFFIXES: readonly string[] = ['.qpic.cn', '.qq.com', '.qq.com.cn']

type Dict = Record<string, unknown>

/** The one event type normalization produces. */
export type QqMessage = Extract<ChatInbound, { type: 'message' }>

const MENTION = /<@!?([^>\s]+)>/g

function dict(value: unknown): Dict {
  return typeof value === 'object' && value !== null ? value as Dict : {}
}

/** A non-empty string, or undefined. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** A string as is; any other value as the empty string. */
function string(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Whether an attachment URL is one the adapter downloads from.
 * @param value - `url` or `voice_wav_url` of an attachment.
 * @returns true for an https URL without userinfo whose host ends with a platform suffix.
 */
export function isAdmittedAttachmentUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    // Not a URL at all; the attachment is dropped.
    return false
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return false
  return ATTACHMENT_HOST_SUFFIXES.some(suffix => url.hostname.endsWith(suffix) && url.hostname.length > suffix.length)
}

/** The platform timestamp of an event in epoch milliseconds: RFC 3339 text, epoch seconds, or epoch milliseconds. */
function platformTime(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 0 && value < 1e11 ? value * 1_000 : value
  if (typeof value !== 'string') return fallback
  let normalized = value.trim()
  if (normalized === '') return fallback
  // The reference implementation also sees a monotonic-clock suffix and a Windows zone name.
  const monotonic = normalized.indexOf('m=')
  if (monotonic > 0) normalized = normalized.slice(0, monotonic).trim()
  normalized = normalized.replace(/\s+CST$/i, '').replace(/([+-]\d{2})(\d{2})$/, '$1:$2').replace(/\s+([+-]\d{2}:\d{2})$/, '$1')
  if (normalized.length > 10 && normalized[10] === ' ') normalized = `${normalized.slice(0, 10)}T${normalized.slice(11)}`
  const time = Date.parse(normalized)
  return Number.isFinite(time) ? time : fallback
}

function attachments(value: unknown): ChatAttachmentRef[] {
  const refs: ChatAttachmentRef[] = []
  for (const entry of Array.isArray(value) ? value : []) {
    const item = dict(entry)
    const voice = item.content_type === 'voice'
    const url = text(voice ? (item.voice_wav_url ?? item.url) : item.url)
    if (url === undefined || !isAdmittedAttachmentUrl(url)) continue
    const name = text(item.filename)
    const mediaType = voice ? 'audio/wav' : string(item.content_type) || 'application/octet-stream'
    refs.push({
      attachmentId: url,
      ...name === undefined ? {} : { name },
      mediaType,
      ...(typeof item.size === 'number' && Number.isFinite(item.size) ? { bytes: item.size } : {}),
    })
  }
  return refs
}

function message(
  body: Dict, messageId: string, route: ChatRoute, author: Dict, userId: string,
  addressed: boolean, bot: BotIdentity, now: number,
): QqMessage {
  const raw = string(body.content)
  const self = new Set(bot.ids)
  let mentionsBot = false
  const controlText = raw.replace(MENTION, (_match, id: string) => {
    if (self.has(id)) {
      mentionsBot = true
      return ''
    }
    return `@${id}`
  }).replace(/\s{2,}/g, ' ').trim()
  const displayName = text(author.username)
  return {
    type: 'message',
    messageId,
    route,
    sender: { userId, isBot: author.bot === true, ...displayName === undefined ? {} : { displayName } },
    addressed: addressed || mentionsBot,
    text: raw.replace(MENTION, (_match, id: string) => `@${id}`),
    controlText,
    attachments: attachments(body.attachments),
    platformTime: platformTime(body.timestamp, now),
  }
}

/**
 * Normalize one gateway dispatch.
 * @param dispatch - the dispatch the gateway handed over.
 * @param bot - the receiving bot.
 * @param now - the moment the dispatch arrived, for a body without a usable timestamp.
 * @returns the normalized message, or undefined for events the bridge does not consume.
 */
export function normalizeDispatch(dispatch: Dispatch, bot: BotIdentity, now: number): QqMessage | undefined {
  const body = dict(dispatch.d)
  const messageId = text(body.id)
  if (messageId === undefined) return undefined
  const author = dict(body.author)
  switch (dispatch.t) {
    case 'C2C_MESSAGE_CREATE': {
      const userId = text(author.user_openid) ?? text(author.member_openid) ?? text(author.id)
      if (userId === undefined) return undefined
      const chatId = text(body.user_openid) ?? userId
      return message(body, messageId, { kind: 'direct', chatId }, author, userId, true, bot, now)
    }
    case 'GROUP_AT_MESSAGE_CREATE':
    case 'GROUP_MESSAGE_CREATE': {
      const groupId = text(body.group_openid)
      const memberId = text(author.member_openid) ?? text(author.user_openid) ?? text(author.id)
      if (groupId === undefined || memberId === undefined) return undefined
      const addressed = dispatch.t === 'GROUP_AT_MESSAGE_CREATE'
      return message(body, messageId, { kind: 'group', chatId: groupId }, author, memberId, addressed, bot, now)
    }
    default:
      return undefined
  }
}
