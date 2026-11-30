/** Inbound normalization: C2C and group messages, mention handling, attachment admission, timestamps. */

import { describe, expect, it } from 'vitest'
import type { ChatInbound } from '@deepseek-ai/dsh-chat-adapter'
import type { Dispatch } from '../src/gateway.ts'
import { ATTACHMENT_HOST_SUFFIXES, isAdmittedAttachmentUrl, normalizeDispatch } from '../src/normalize.ts'

const NOW = Date.parse('2026-07-21T02:00:00.000Z')
const BOT = { ids: ['3404886050704567073', '9210BCC6199FD6F694EF11F55C88DF78', '102106848'] }

type Message = Extract<ChatInbound, { type: 'message' }>

function dispatch(t: string, d: unknown, extra: Partial<Dispatch> = {}): Dispatch {
  return { op: 0, t, d, ...extra }
}

/** Normalize one dispatch as the adapter does when it arrives at `NOW`. */
function normalize(frame: Dispatch): Message | undefined {
  return normalizeDispatch(frame, BOT, NOW)
}

/** A C2C message built from the base body with some fields replaced. */
function c2cWith(fields: Record<string, unknown>): Message | undefined {
  return normalize(dispatch('C2C_MESSAGE_CREATE', { ...C2C.d as object, ...fields }))
}

const C2C = dispatch('C2C_MESSAGE_CREATE', {
  id: 'ROBOT1.0_c2c',
  author: { id: 'DD8246C6', user_openid: 'DD8246C6', username: '', union_openid: '', bot: false },
  content: '你好，今天有什么推荐的活动吗？',
  timestamp: '2026-07-21T10:00:00+08:00',
})

const GROUP_AT = dispatch('GROUP_AT_MESSAGE_CREATE', {
  id: 'ROBOT1.0_group',
  author: { id: 'A1B2C3D4', member_openid: 'A1B2C3D4', username: '小明', member_role: 'member', bot: false },
  content: ' /今日天气 上海',
  group_openid: 'B2C3D4E5',
  timestamp: '2026-07-21T10:00:00+08:00',
})

describe('normalizeDispatch', () => {
  it('maps a C2C message to an addressed direct message', () => {
    expect(normalize(C2C)).toEqual({
      type: 'message',
      messageId: 'ROBOT1.0_c2c',
      route: { kind: 'direct', chatId: 'DD8246C6' },
      sender: { userId: 'DD8246C6', isBot: false },
      addressed: true,
      text: '你好，今天有什么推荐的活动吗？',
      controlText: '你好，今天有什么推荐的活动吗？',
      attachments: [],
      platformTime: Date.parse('2026-07-21T10:00:00+08:00'),
    })
  })

  it('resolves the C2C chat and sender from the first openid the body carries, and keeps a display name', () => {
    const top = c2cWith({ user_openid: 'TOP' }) as Message
    expect(top.route).toEqual({ kind: 'direct', chatId: 'TOP' })
    expect(top.sender.userId).toBe('DD8246C6')
    const fallback = normalize(dispatch('C2C_MESSAGE_CREATE', {
      id: 'm', author: { id: 'ONLY_ID', username: '阿明' }, content: 'x', timestamp: 'bad',
    })) as Message
    expect(fallback.route).toEqual({ kind: 'direct', chatId: 'ONLY_ID' })
    expect(fallback.sender).toEqual({ userId: 'ONLY_ID', displayName: '阿明', isBot: false })
    expect(fallback.platformTime).toBe(NOW)
  })

  it('maps a group @-mention to an addressed group message from the member openid', () => {
    const event = normalize(GROUP_AT) as Message
    expect(event).toMatchObject({
      messageId: 'ROBOT1.0_group',
      route: { kind: 'group', chatId: 'B2C3D4E5' },
      sender: { userId: 'A1B2C3D4', displayName: '小明', isBot: false },
      addressed: true,
      text: ' /今日天气 上海',
      controlText: '/今日天气 上海',
    })
  })

  it('addresses a full-mode group message only when it mentions the bot, and strips that mention from the control text', () => {
    const full = (content: string): Message => normalize(dispatch('GROUP_MESSAGE_CREATE', { ...GROUP_AT.d as object, content })) as Message
    const mentioned = full('<@!9210BCC6199FD6F694EF11F55C88DF78> 帮我 <@!OTHER_USER> 看看  这个')
    expect(mentioned.addressed).toBe(true)
    expect(mentioned.text).toBe('@9210BCC6199FD6F694EF11F55C88DF78 帮我 @OTHER_USER 看看  这个')
    expect(mentioned.controlText).toBe('帮我 @OTHER_USER 看看 这个')
    const byAccount = full('<@3404886050704567073> hi')
    expect(byAccount.addressed).toBe(true)
    expect(byAccount.controlText).toBe('hi')
    const other = full('<@!SOMEBODY_ELSE> 天气怎么样')
    expect(other.addressed).toBe(false)
    expect(other.controlText).toBe('@SOMEBODY_ELSE 天气怎么样')
  })

  it('admits attachments only from https URLs under the platform hosts, and reads a voice attachment from its wav copy', () => {
    const event = c2cWith({
      attachments: [
        {
          content_type: 'image/jpeg', filename: 'photo.jpg',
          url: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=img-01&rkey=rk01&spec=0', size: 256000,
        },
        {
          content_type: 'voice', filename: 'voice.silk', url: 'https://multimedia.nt.qq.com.cn/download?fileid=voice-01',
          voice_wav_url: 'https://gchat.qpic.cn/voice-01.wav', size: 8192,
        },
        {
          content_type: 'file', filename: '季度报告.pdf',
          url: 'http://multimedia.nt.qq.com.cn/download?fileid=file-01', size: 2097152,
        },
        {
          content_type: 'file', filename: 'evil.pdf',
          url: 'https://multimedia.nt.qq.com.cn.evil.example/download?fileid=file-02', size: 2,
        },
        { content_type: 'image/png', filename: 'nourl.png' },
        'garbage',
      ],
    }) as Message
    expect(event.attachments).toEqual([
      {
        attachmentId: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=img-01&rkey=rk01&spec=0',
        name: 'photo.jpg', mediaType: 'image/jpeg', bytes: 256000,
      },
      { attachmentId: 'https://gchat.qpic.cn/voice-01.wav', name: 'voice.silk', mediaType: 'audio/wav', bytes: 8192 },
    ])
  })

  it('ignores events it does not consume and bodies it cannot place', () => {
    expect(normalize(dispatch('READY', { session_id: 's' }))).toBeUndefined()
    expect(normalize(dispatch('INTERACTION_CREATE', { id: 'i', type: 11 }))).toBeUndefined()
    expect(normalize(dispatch('FRIEND_ADD', { openid: 'o' }))).toBeUndefined()
    const noId = dispatch('C2C_MESSAGE_CREATE', { author: { user_openid: 'u' }, content: 'no id' })
    expect(normalize(noId)).toBeUndefined()
    expect(normalize(dispatch('GROUP_AT_MESSAGE_CREATE', { id: 'm', content: 'no group' }))).toBeUndefined()
    expect(normalize(dispatch('GROUP_AT_MESSAGE_CREATE', { id: 'm', group_openid: 'g', content: 'no author' }))).toBeUndefined()
    expect(normalize(dispatch('GROUP_AT_MESSAGE_CREATE', 'not an object'))).toBeUndefined()
  })

  it('reads an epoch timestamp in seconds and one already in milliseconds', () => {
    const seconds = c2cWith({ timestamp: 1_753_000_000 }) as Message
    expect(seconds.platformTime).toBe(1_753_000_000_000)
    const millis = c2cWith({ timestamp: 1_753_000_000_500 }) as Message
    expect(millis.platformTime).toBe(1_753_000_000_500)
    const suffixed = c2cWith({ timestamp: '2026-07-21T10:00:00.123 +0800 CST m=+1.234' }) as Message
    expect(suffixed.platformTime).toBe(Date.parse('2026-07-21T10:00:00.123+08:00'))
  })

  it('degrades gracefully on missing and mistyped fields', () => {
    const sparse = normalize(dispatch('C2C_MESSAGE_CREATE', {
      id: 'm', author: { user_openid: 'u' }, content: 123, timestamp: null,
      attachments: [
        { content_type: 'image/png', url: 'https://gchat.qpic.cn/a', size: '12' },
        { url: 'https://gchat.qpic.cn/b' },
        { content_type: 'voice', url: 'https://gchat.qpic.cn/c.silk' },
      ],
    })) as Message
    expect(sparse.text).toBe('')
    expect(sparse.controlText).toBe('')
    expect(sparse.platformTime).toBe(NOW)
    expect(sparse.attachments).toEqual([
      { attachmentId: 'https://gchat.qpic.cn/a', mediaType: 'image/png' },
      { attachmentId: 'https://gchat.qpic.cn/b', mediaType: 'application/octet-stream' },
      { attachmentId: 'https://gchat.qpic.cn/c.silk', mediaType: 'audio/wav' },
    ])
    for (const timestamp of ['', '   ', true]) {
      expect((c2cWith({ timestamp }) as Message).platformTime).toBe(NOW)
    }
    expect((c2cWith({ timestamp: '2026-07-21 10:00:00' }) as Message).platformTime).toBe(Date.parse('2026-07-21T10:00:00'))
    expect(normalize(dispatch('C2C_MESSAGE_CREATE', { id: 'm', content: 'no author' }))).toBeUndefined()
  })

  it('admits only https URLs whose host ends with a platform suffix', () => {
    expect(ATTACHMENT_HOST_SUFFIXES).toEqual(['.qpic.cn', '.qq.com', '.qq.com.cn'])
    for (const url of [
      'https://multimedia.nt.qq.com.cn/download', 'https://gchat.qpic.cn/x', 'https://c2cpicdw.qpic.cn/x', 'https://api.sgroup.qq.com/x',
    ]) {
      expect(isAdmittedAttachmentUrl(url)).toBe(true)
    }
    for (const url of [
      'http://multimedia.nt.qq.com.cn/download', 'https://multimedia.nt.qq.com.cn.evil.example/x',
      'https://evilqq.com/x', 'https://qpic.cn/x',
      'ftp://gchat.qpic.cn/x', 'not a url', 'https://user:pw@gchat.qpic.cn/x',
    ]) {
      expect(isAdmittedAttachmentUrl(url)).toBe(false)
    }
  })
})
