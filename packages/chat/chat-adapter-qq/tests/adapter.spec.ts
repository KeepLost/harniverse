/** The QQ adapter: capabilities, the run loop, passive and active sends, files, attachments, and classification. */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatAdapterError, type ChatInbound } from '@deepseek-ai/dsh-chat-adapter'
import { MAX_FILE_BYTES, QQ_CAPABILITIES, QqAdapter, classify } from '../src/adapter.ts'
import { QqApiError } from '../src/error.ts'
import { INTENT_GROUP_AND_C2C } from '../src/gateway.ts'
import { APP_ID, FakeQq, HELLO, READY, SECRET, c2cText, connect, groupAt } from './fixtures/qq.ts'

const DIRECT = { kind: 'direct', chatId: 'DD8246C68EC19CAF8D2AA76941180EA4' } as const
const GROUP = { kind: 'group', chatId: 'B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5' } as const
const GROUP_MESSAGES = '/v2/groups/B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5/messages'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function failure(promise: Promise<unknown>): Promise<ChatAdapterError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ChatAdapterError)
  return error as ChatAdapterError
}

/** Start the adapter, complete the gateway handshake, and hand over the sink's events and the run promise. */
interface Online {
  adapter: QqAdapter
  events: ChatInbound[]
  warnings: string[]
  running: Promise<void>
  controller: AbortController
}

interface OnlineOptions {
  accept?: (event: ChatInbound) => Promise<void>
  adapter?: QqAdapter
}

async function online(fake: FakeQq, options: OnlineOptions = {}): Promise<Online> {
  const wired = connect(fake)
  const adapter = options.adapter ?? wired.adapter
  const events: ChatInbound[] = []
  const controller = new AbortController()
  const sockets = fake.sockets.length
  const accept = (event: ChatInbound): Promise<void> => {
    events.push(event)
    return options.accept?.(event) ?? Promise.resolve()
  }
  const running = adapter.run({ accept }, controller.signal)
  await vi.waitFor(() => { expect(fake.sockets).toHaveLength(sockets + 1) })
  await vi.waitFor(() => { expect(fake.socket.listenerCount('message')).toBe(1) })
  fake.socket.emit('open')
  fake.socket.receive(HELLO)
  await vi.waitFor(() => { expect(fake.socket.sent).toHaveLength(1) })
  fake.socket.receive(READY)
  return { adapter, events, warnings: wired.warnings, running, controller }
}

describe('QQ_CAPABILITIES', () => {
  it('declares what QQ supports', () => {
    expect(QQ_CAPABILITIES).toEqual({
      groupChats: true, threads: false, editOutbound: false, editWindowMs: null, minEditIntervalMs: 0,
      maxTextLength: 2_000, textFormat: 'plain', interactionButtons: false, reactions: false, typingIndicator: false,
      inboundFiles: true, outboundFiles: true, maxFileBytes: MAX_FILE_BYTES,
    })
    expect(MAX_FILE_BYTES).toBe(10 * 1024 * 1024)
  })
})

describe('QqAdapter.run', () => {
  it('reads its identity, identifies on the gateway, and forwards messages as events', async () => {
    const fake = new FakeQq()
    const { adapter, events, controller, running } = await online(fake)
    expect(fake.calls.map(call => `${call.method} ${call.path}`)).toEqual(['POST /app/getAppAccessToken', 'GET /users/@me', 'GET /gateway'])
    expect(fake.calls[1]?.headers.get('authorization')).toBe('QQBot t-1')
    expect(fake.socket.sent[0]).toEqual({ op: 2, d: { token: 'QQBot t-1', intents: INTENT_GROUP_AND_C2C, shard: [0, 1] } })
    fake.socket.receive(c2cText('ROBOT1.0_in', 'hello'))
    fake.socket.receive(groupAt('ROBOT1.0_g', ' /hi'))
    await vi.waitFor(() => { expect(events).toHaveLength(2) })
    expect(events[0]).toMatchObject({
      type: 'message', messageId: 'ROBOT1.0_in', route: DIRECT, addressed: true, controlText: 'hello',
    })
    expect(events[1]).toMatchObject({ type: 'message', messageId: 'ROBOT1.0_g', route: GROUP, controlText: '/hi' })
    expect(adapter.platform).toBe('qq')
    expect(adapter.botId).toBe(APP_ID)
    controller.abort()
    await running
    expect(fake.socket.terminated).toBe(true)
  })

  it('warns about an event the bridge rejects and keeps the connection', async () => {
    const fake = new FakeQq()
    const { events, warnings, controller, running } = await online(fake, { accept: () => Promise.reject(new Error('bridge said no')) })
    fake.socket.receive(c2cText('ROBOT1.0_bad', 'nope'))
    fake.socket.receive(c2cText('ROBOT1.0_ok', 'yep'))
    await vi.waitFor(() => { expect(events).toHaveLength(2) })
    expect(warnings).toEqual(['handling a dispatch failed: bridge said no', 'handling a dispatch failed: bridge said no'])
    controller.abort()
    await running
  })

  it('ignores events the bridge does not consume and resolves when aborted while the identity read is pending', async () => {
    const fake = new FakeQq()
    const { adapter, events, warnings, controller, running } = await online(fake)
    fake.socket.receive({ op: 0, s: 3, t: 'FRIEND_ADD', id: 'f', d: { openid: 'o' } })
    fake.socket.receive({ op: 0, s: 4, t: 'C2C_MESSAGE_CREATE', id: 'e', d: { content: 'no id' } })
    await adapter.send({ kind: 'direct', chatId: 'o' }, { text: 'still nothing remembered' })
    expect(events).toEqual([])
    expect(warnings).toEqual([])
    expect(fake.to('/messages')[0]?.json).toEqual({ msg_type: 0, content: 'still nothing remembered' })
    controller.abort()
    await running
    const pending = new FakeQq()
    let rejectIdentity: (error: Error) => void = () => undefined
    pending.script('GET /users/@me', { throws: new TypeError('unused') })
    const wired = connect(pending)
    const stalled = new AbortController()
    const original = pending.fetch
    pending.fetch = async (input: URL, init: RequestInit) => {
      if (input.pathname === '/users/@me') return new Promise<Response>((_resolve, reject) => { rejectIdentity = reject })
      return original(input, init)
    }
    const run = wired.adapter.run({ accept: () => Promise.resolve() }, stalled.signal)
    await vi.waitFor(() => { expect(rejectIdentity).not.toBe(undefined) })
    stalled.abort()
    rejectIdentity(new Error('aborted read'))
    await run
  })

  it('resumes the previous session on the next run and stops on request', async () => {
    const fake = new FakeQq()
    const first = await online(fake)
    fake.socket.emit('close', 1006)
    expect(await failure(first.running)).toMatchObject({ code: 'network' })
    const second = await online(fake, { adapter: first.adapter })
    expect(fake.socket.sent[0]).toMatchObject({ op: 6, d: { token: 'QQBot t-1', session_id: 'sess-1', seq: 1 } })
    await second.adapter.stop()
    await second.running
    expect(second.controller.signal.aborted).toBe(false)
    expect(fake.socket.terminated).toBe(true)
  })

  it('classifies a refused token and a refused gateway as auth-failed, and a lost identity read as network', async () => {
    const refused = new FakeQq()
    refused.script('POST /app/getAppAccessToken', { status: 401, body: { code: 100037, errmsg: 'invalid appid' } })
    const { adapter: a } = connect(refused)
    const rejected = await failure(adapterRun(a))
    expect(rejected.code).toBe('auth-failed')
    expect(rejected.message).not.toContain(SECRET)
    const closed = new FakeQq()
    const session = await online(closed)
    closed.socket.emit('close', 4004)
    expect((await failure(session.running)).code).toBe('auth-failed')
    const lost = new FakeQq()
    lost.script('GET /users/@me', { throws: new TypeError('fetch failed') })
    const { adapter: c } = connect(lost)
    expect((await failure(adapterRun(c))).code).toBe('network')
  })
})

function adapterRun(adapter: QqAdapter): Promise<void> {
  return adapter.run({ accept: () => Promise.resolve() }, new AbortController().signal)
}

describe('QqAdapter.send', () => {
  it('sends text as a passive reply to the named or the latest message, or actively when nothing is remembered', async () => {
    const fake = new FakeQq()
    const { adapter, events, controller, running } = await online(fake)
    const sent = await adapter.send(GROUP, { text: 'cold' })
    expect(sent.route).toBe(GROUP)
    expect(fake.to(GROUP_MESSAGES)[0]?.json).toEqual({ msg_type: 0, content: 'cold' })
    fake.socket.receive(c2cText('ROBOT1.0_a', 'one'))
    fake.socket.receive(groupAt('ROBOT1.0_b', 'two'))
    fake.socket.receive(groupAt('ROBOT1.0_c', 'three'))
    await vi.waitFor(() => { expect(events).toHaveLength(3) })
    const bodies = () => fake.to(GROUP_MESSAGES).map(call => call.json)
    await adapter.send(GROUP, { text: 'named', replyToMessageId: 'ROBOT1.0_b' })
    await adapter.send(GROUP, { text: 'latest' })
    await adapter.send(GROUP, { text: 'again', replyToMessageId: 'ROBOT1.0_b' })
    await adapter.send(DIRECT, { text: 'dm' })
    expect(bodies().slice(1)).toEqual([
      { msg_type: 0, content: 'named', msg_id: 'ROBOT1.0_b', msg_seq: 1 },
      { msg_type: 0, content: 'latest', msg_id: 'ROBOT1.0_c', msg_seq: 1 },
      { msg_type: 0, content: 'again', msg_id: 'ROBOT1.0_b', msg_seq: 2 },
    ])
    expect(fake.to('/v2/users/DD8246C68EC19CAF8D2AA76941180EA4/messages')[0]?.json).toEqual({
      msg_type: 0, content: 'dm', msg_id: 'ROBOT1.0_a', msg_seq: 1,
    })
    controller.abort()
    await running
  })

  it('names the spent passive window behind a refused active message', async () => {
    // 40034105 reads like a permission the chat was thought to grant; what the operator needs is why the reply could
    // not answer an event the chat already holds.
    const fake = new FakeQq()
    const { adapter, events, controller, running } = await online(fake)
    fake.script(`POST ${GROUP_MESSAGES}`, { status: 400, body: { code: 40034105, message: '主动消息失败, 无权限' } })
    const cold = await failure(adapter.send(GROUP, { text: 'notice' }))
    expect(cold).toMatchObject({ code: 'send-failed', published: 'no' })
    expect(cold.message).toBe('chat-adapter(qq): this reply answers no inbound event, and this chat does not allow active messages')
    expect(cold.cause).toMatchObject({ code: 40034105 })
    expect((cold.cause as Error).message).toContain('主动消息失败, 无权限')
    fake.script(`POST ${GROUP_MESSAGES}`, { body: { id: 'answered' } })
    fake.socket.receive(groupAt('ROBOT1.0_b', 'five answers please'))
    await vi.waitFor(() => { expect(events).toHaveLength(1) })
    for (let index = 0; index < 5; index++) await adapter.send(GROUP, { text: `answer ${String(index)}` })
    fake.script(`POST ${GROUP_MESSAGES}`, { status: 400, body: { code: 40034105, message: '主动消息失败, 无权限' } })
    const spent = await failure(adapter.send(GROUP, { text: 'a sixth answer' }))
    expect(spent.message).toBe('chat-adapter(qq): the five-minute / five-reply budget of the event being answered is spent, and this chat does not allow active messages')
    // A refusal of a reply that carried a passive ticket keeps the platform's own answer: no explanation applies there.
    fake.socket.receive(groupAt('ROBOT1.0_c', 'one more'))
    await vi.waitFor(() => { expect(events).toHaveLength(2) })
    fake.script(`POST ${GROUP_MESSAGES}`, { status: 400, body: { code: 40034105, message: '主动消息失败, 无权限' } })
    expect((await failure(adapter.send(GROUP, { text: 'passive' }))).message).toContain('主动消息失败, 无权限')
    controller.abort()
    await running
  })

  it('names the absent inbound event behind a refused active file send', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-qq-adapter-'))
    roots.push(root)
    const path = join(root, 'a.txt')
    await writeFile(path, 'hello')
    const fake = new FakeQq()
    const { adapter } = connect(fake)
    fake.script(`POST ${GROUP_MESSAGES}`, { status: 400, body: { code: 40034105, message: '主动消息失败, 无权限' } })
    const refused = await failure(adapter.sendFile(GROUP, { filePath: path, fileName: 'a.txt', mediaType: 'text/plain', bytes: 5 }))
    expect(refused.message).toBe('chat-adapter(qq): this reply answers no inbound event, and this chat does not allow active messages')
    expect(refused).toMatchObject({ code: 'send-failed', published: 'no' })
  })

  it('reports a lost answer as unknown, a refusal as unpublished, a rate limit with its hint, and a lost request as unknown', async () => {
    const fake = new FakeQq()
    const { adapter } = connect(fake)
    fake.script(`POST ${GROUP_MESSAGES}`, { body: { timestamp: 'no id' } })
    expect(await failure(adapter.send(GROUP, { text: 'a' }))).toMatchObject({ code: 'send-failed', published: 'unknown' })
    fake.script(`POST ${GROUP_MESSAGES}`, { status: 400, body: { code: 40034102, message: 'refused' } })
    expect(await failure(adapter.send(GROUP, { text: 'b' }))).toMatchObject({ code: 'send-failed', published: 'no' })
    fake.script(`POST ${GROUP_MESSAGES}`, { status: 429, headers: { 'retry-after': '7' } })
    expect(await failure(adapter.send(GROUP, { text: 'c' }))).toMatchObject({ code: 'rate-limited', retryAfterMs: 7_000 })
    fake.script(`POST ${GROUP_MESSAGES}`, { throws: new TypeError('fetch failed') })
    expect(await failure(adapter.send(GROUP, { text: 'd' }))).toMatchObject({ code: 'send-failed', published: 'unknown' })
    fake.script('POST /app/getAppAccessToken', { throws: new TypeError('fetch failed') })
    const { adapter: cold } = connect(fake)
    expect(await failure(cold.send(GROUP, { text: 'e' }))).toMatchObject({ code: 'network' })
  })
})

describe('QqAdapter.sendFile', () => {
  it('uploads the file by media type and sends a media message as a passive reply', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-qq-adapter-'))
    roots.push(root)
    const path = join(root, 'a.png')
    await writeFile(path, Buffer.from([1, 2, 3]))
    const fake = new FakeQq()
    const { adapter, events, controller, running } = await online(fake)
    fake.socket.receive(groupAt('ROBOT1.0_b', 'file please'))
    await vi.waitFor(() => { expect(events).toHaveLength(1) })
    const ref = await adapter.sendFile(GROUP, { filePath: path, fileName: 'a.png', mediaType: 'image/png', bytes: 3 })
    expect(ref.route).toBe(GROUP)
    expect(fake.to('/files')[0]?.json).toEqual({ file_type: 1, file_data: 'AQID', srv_send_msg: false })
    expect(fake.to(GROUP_MESSAGES)[0]?.json).toEqual({ msg_type: 7, media: { file_info: 'file_info_1' }, msg_id: 'ROBOT1.0_b', msg_seq: 1 })
    for (const [mediaType, fileType] of [['video/mp4', 2], ['audio/silk', 3], ['text/plain', 4], [undefined, 4]] as const) {
      await adapter.sendFile(GROUP, { filePath: path, fileName: 'x', ...(mediaType === undefined ? {} : { mediaType }), bytes: 3 })
      expect(fake.to('/files').at(-1)?.json).toMatchObject({ file_type: fileType })
    }
    controller.abort()
    await running
  })

  it('sends a file actively when the chat has no message to answer', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-qq-adapter-'))
    roots.push(root)
    const path = join(root, 'a.txt')
    await writeFile(path, 'hello')
    const fake = new FakeQq()
    const { adapter } = connect(fake)
    await adapter.sendFile(GROUP, { filePath: path, fileName: 'a.txt', mediaType: 'text/plain', bytes: 5 })
    expect(fake.to(GROUP_MESSAGES)[0]?.json).toEqual({ msg_type: 7, media: { file_info: 'file_info_1' } })
  })

  it('refuses a file over the limit before any request', async () => {
    const fake = new FakeQq()
    const { adapter } = connect(fake)
    const failed = await failure(adapter.sendFile(GROUP, { filePath: '/nowhere', fileName: 'big', bytes: MAX_FILE_BYTES + 1 }))
    expect(failed.code).toBe('file-too-large')
    expect(fake.calls).toEqual([])
  })
})

describe('QqAdapter.fetchAttachment', () => {
  it('fetches an admitted attachment with a size cap and reports its media type', async () => {
    const fake = new FakeQq()
    const { adapter } = connect(fake)
    const url = 'https://multimedia.nt.qq.com.cn/download?fileid=img-01&rkey=rk01'
    const bytes = Uint8Array.from([1, 2, 3, 4, 5])
    fake.resources.set(url, { body: bytes, headers: { 'content-type': 'image/jpeg' } })
    const { stream, mediaType } = await adapter.fetchAttachment({ attachmentId: url, name: 'p.jpg' }, 1_000, new AbortController().signal)
    expect(mediaType).toBe('image/jpeg')
    expect(new Uint8Array(await new Response(stream).arrayBuffer())).toEqual(bytes)
    expect(fake.calls[0]?.headers.has('authorization')).toBe(false)
    const typed = await adapter.fetchAttachment({ attachmentId: url, mediaType: 'image/png' }, 1_000, new AbortController().signal)
    expect(typed.mediaType).toBe('image/png')
    await new Response(typed.stream).arrayBuffer()
  })

  it('refuses an attachment from another host, an absent one, and one over the cap', async () => {
    const fake = new FakeQq()
    const { adapter } = connect(fake)
    const signal = (): AbortSignal => new AbortController().signal
    expect((await failure(adapter.fetchAttachment({ attachmentId: 'http://169.254.169.254/latest' }, 10, signal()))).code).toBe('network')
    expect(fake.calls).toEqual([])
    const url = 'https://gchat.qpic.cn/a'
    fake.resources.set(url, { body: null, status: 404 })
    expect((await failure(adapter.fetchAttachment({ attachmentId: url }, 10, signal()))).code).toBe('network')
    fake.resources.set(url, { body: Uint8Array.from([1]), headers: { 'content-length': '99' } })
    expect((await failure(adapter.fetchAttachment({ attachmentId: url }, 10, signal()))).code).toBe('file-too-large')
    fake.resources.set(url, { body: new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(Uint8Array.from([1, 2, 3]))
        controller.close()
      },
    }) })
    const { stream } = await adapter.fetchAttachment({ attachmentId: url }, 2, signal())
    await expect(new Response(stream).arrayBuffer()).rejects.toMatchObject({ code: 'file-too-large' })
    fake.resources.set(url, { body: null })
    expect((await failure(adapter.fetchAttachment({ attachmentId: url }, 10, signal()))).code).toBe('network')
    const lostUrl = 'https://gchat.qpic.cn/lost'
    fake.script('GET /lost', { throws: new TypeError('fetch failed') })
    const lost = await failure(adapter.fetchAttachment({ attachmentId: lostUrl }, 10, signal()))
    expect(lost.code).toBe('network')
    expect(lost.cause).toBeInstanceOf(QqApiError)
  })
})

describe('QqAdapter.directRoute', () => {
  it('addresses a user directly', () => {
    expect(connect(new FakeQq()).adapter.directRoute('u1')).toEqual({ kind: 'direct', chatId: 'u1' })
  })
})

describe('classify', () => {
  it('passes an adapter error through and maps api facts for each operation', () => {
    const existing = new ChatAdapterError('network', 'qq', 'already classified')
    expect(classify(existing, 'send')).toBe(existing)
    const plain = classify(new Error('plain'), 'send')
    expect(plain).toMatchObject({ code: 'send-failed', published: 'unknown' })
    expect(plain.message).toBe('chat-adapter(qq): plain')
    expect(classify('bare string', 'send').message).toBe('chat-adapter(qq): bare string')
    expect(classify(new QqApiError('refused', { status: 400 }), 'send')).toMatchObject({ code: 'send-failed', published: 'no' })
    expect(classify(new QqApiError('lost', { transport: true }), 'send')).toMatchObject({ code: 'send-failed', published: 'unknown' })
    const cases: Array<[QqApiError, 'run' | 'send' | 'download', ChatAdapterError['code'], Record<string, unknown>?]> = [
      [new QqApiError('401', { status: 401 }), 'send', 'auth-failed'],
      [new QqApiError('token', { token: true, status: 400 }), 'send', 'auth-failed'],
      [new QqApiError('token transport', { token: true, transport: true }), 'send', 'network'],
      [new QqApiError('429', { status: 429, retryAfterMs: 5_000 }), 'send', 'rate-limited', { retryAfterMs: 5_000 }],
      [new QqApiError('22009', { code: 22009 }), 'send', 'rate-limited', { retryAfterMs: 1_000 }],
      [new QqApiError('304003', { code: 304003 }), 'run', 'rate-limited'],
      [new QqApiError('413', { status: 413 }), 'send', 'file-too-large'],
      [new QqApiError('5xx', { status: 503, published: 'unknown' }), 'send', 'send-failed', { published: 'unknown' }],
      [new QqApiError('drop', { transport: true }), 'run', 'network'],
      [new QqApiError('miss', { status: 404 }), 'download', 'network'],
    ]
    for (const [error, operation, code, extra] of cases) {
      const classified = classify(error, operation)
      expect(classified.code).toBe(code)
      expect(classified).toMatchObject(extra ?? {})
      if (extra === undefined) expect(classified.published).toBeUndefined()
      expect(classified.cause).toBe(error)
    }
  })
})
