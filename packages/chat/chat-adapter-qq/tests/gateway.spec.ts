/** Gateway session: hello, identify and resume, heartbeat liveness, dispatch handoff, and how each ending classifies. */

import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatAdapterError } from '@deepseek-ai/dsh-chat-adapter'
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS, INTENT_GROUP_AND_C2C, QqGateway, type Dispatch, type GatewaySession, type SocketLike,
} from '../src/gateway.ts'

afterEach(() => { vi.useRealTimers() })

/** A controllable socket. */
class FakeSocket extends EventEmitter implements SocketLike {
  sent: Record<string, unknown>[] = []
  terminated = false

  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>) }
  terminate(): void { this.terminated = true }
  close(): void { this.terminated = true }

  /** Deliver one text frame to the gateway. */
  receive(frame: unknown): void { this.emit('message', JSON.stringify(frame)) }
}

interface Setup {
  gateway: QqGateway
  socket: FakeSocket
  dispatches: Dispatch[]
  warnings: string[]
  session: GatewaySession
  urls: string[]
}

const INTENTS = INTENT_GROUP_AND_C2C

function setup(options: {
  session?: GatewaySession
  token?: () => Promise<string>
  url?: string | (() => Promise<string>)
  dispatch?: (dispatch: Dispatch) => Promise<void>
} = {}): Setup {
  const socket = new FakeSocket()
  const dispatches: Dispatch[] = []
  const warnings: string[] = []
  const urls: string[] = []
  const session = options.session ?? {}
  const gateway = new QqGateway({
    intents: INTENTS,
    session,
    gatewayUrl: () => {
      urls.push('asked')
      return typeof options.url === 'function' ? options.url() : Promise.resolve(options.url ?? 'wss://api.sgroup.qq.com/websocket')
    },
    token: options.token ?? (() => Promise.resolve('access-token')),
    createSocket: (url) => { urls.push(url); return socket },
    onDispatch: async (dispatch) => {
      dispatches.push(dispatch)
      await options.dispatch?.(dispatch)
    },
    warn: (message, error) => { warnings.push(`${message}: ${error instanceof Error ? error.message : String(error)}`) },
  })
  return { gateway, socket, dispatches, warnings, session, urls }
}

/** Run the session and capture how it ends: `aborted`, or the rejection value. */
function settled(run: Promise<void>): Promise<{ code: string; message: string } | 'resolved'> {
  return run.then(() => 'resolved', (error: unknown) => {
    expect(error).toBeInstanceOf(ChatAdapterError)
    return { code: (error as ChatAdapterError).code, message: (error as ChatAdapterError).message }
  })
}

/** Run the session and let discovery connect; the session ends when `done` settles. */
async function started(s: Setup, signal = new AbortController().signal): Promise<{ done: ReturnType<typeof settled> }> {
  const done = settled(s.gateway.run(signal))
  await vi.advanceTimersByTimeAsync(0)
  return { done }
}

const HELLO = { op: 10, d: { heartbeat_interval: 1_000 } }
const READY = { op: 0, s: 3, t: 'READY', d: { session_id: 'sess-1', user: { id: '3404', username: 'bot', bot: true } } }

describe('QqGateway', () => {
  it('discovers the url, identifies after HELLO, records the session, and heartbeats with the last sequence', async () => {
    vi.useFakeTimers()
    const s = setup()
    const controller = new AbortController()
    const { done } = await started(s, controller.signal)
    expect(s.urls).toEqual(['asked', 'wss://api.sgroup.qq.com/websocket'])
    s.socket.emit('open')
    s.socket.receive(HELLO)
    await vi.advanceTimersByTimeAsync(0)
    expect(s.socket.sent).toEqual([{ op: 2, d: { token: 'QQBot access-token', intents: INTENTS, shard: [0, 1] } }])
    s.socket.receive(READY)
    s.socket.receive({ op: 0, s: 4, t: 'C2C_MESSAGE_CREATE', id: 'e4', d: { id: 'm4' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(s.session).toEqual({ sessionId: 'sess-1', seq: 4 })
    expect(s.dispatches).toEqual([{ op: 0, s: 4, t: 'C2C_MESSAGE_CREATE', id: 'e4', d: { id: 'm4' } }])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(s.socket.sent[1]).toEqual({ op: 1, d: 4 })
    s.socket.receive({ op: 11 })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(s.socket.sent[2]).toEqual({ op: 1, d: 4 })
    controller.abort()
    expect(await done).toBe('resolved')
  })

  it('resumes the session it is handed, answers a resumed session, and keeps the last sequence', async () => {
    vi.useFakeTimers()
    const s = setup({ session: { sessionId: 'sess-9', seq: 77 } })
    const controller = new AbortController()
    const { done } = await started(s, controller.signal)
    s.socket.emit('open')
    s.socket.receive({ op: 10, d: { heartbeat_interval: 'bad' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(s.socket.sent).toEqual([{ op: 6, d: { token: 'QQBot access-token', session_id: 'sess-9', seq: 77 } }])
    s.socket.receive({ op: 0, s: 78, t: 'RESUMED', d: {} })
    await vi.advanceTimersByTimeAsync(0)
    expect(s.dispatches).toEqual([])
    expect(s.session).toEqual({ sessionId: 'sess-9', seq: 78 })
    await vi.advanceTimersByTimeAsync(DEFAULT_HEARTBEAT_INTERVAL_MS)
    expect(s.socket.sent[1]).toEqual({ op: 1, d: 78 })
    controller.abort()
    expect(await done).toBe('resolved')
  })

  it('hands dispatches over in arrival order, one at a time, and warns instead of failing when one is mishandled', async () => {
    vi.useFakeTimers()
    const order: string[] = []
    const s = setup({
      dispatch: async (dispatch) => {
        order.push(`start ${dispatch.t ?? ''}`)
        await new Promise<void>((resolve) => { setTimeout(resolve, 50) })
        order.push(`end ${dispatch.t ?? ''}`)
        if (dispatch.t === 'BOOM') throw new Error('handler failed')
      },
    })
    const controller = new AbortController()
    const { done } = await started(s, controller.signal)
    s.socket.emit('open')
    s.socket.receive(HELLO)
    s.socket.receive({ op: 0, s: 1, t: 'A', d: {} })
    s.socket.receive({ op: 0, s: 2, t: 'BOOM', d: {} })
    s.socket.receive({ op: 0, s: 3, t: 'B', d: {} })
    await vi.advanceTimersByTimeAsync(200)
    expect(order).toEqual(['start A', 'end A', 'start BOOM', 'end BOOM', 'start B', 'end B'])
    expect(s.dispatches.map(dispatch => dispatch.t)).toEqual(['A', 'BOOM', 'B'])
    expect(s.warnings).toEqual(['handling a dispatch failed: handler failed'])
    expect(s.session.seq).toBe(3)
    controller.abort()
    expect(await done).toBe('resolved')
  })

  it('ends the session as a network failure when a heartbeat goes unacknowledged', async () => {
    vi.useFakeTimers()
    const s = setup()
    const { done } = await started(s)
    s.socket.emit('open')
    s.socket.receive(HELLO)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(s.socket.sent.at(-1)).toEqual({ op: 1, d: null })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await done).toEqual({ code: 'network', message: 'chat-adapter(qq): the gateway did not acknowledge the heartbeat' })
    expect(s.socket.terminated).toBe(true)
  })

  it('answers a server heartbeat and ignores an opcode it does not know', async () => {
    vi.useFakeTimers()
    const s = setup()
    const controller = new AbortController()
    const { done } = await started(s, controller.signal)
    s.socket.emit('open')
    s.socket.receive(HELLO)
    await vi.advanceTimersByTimeAsync(0)
    s.socket.receive({ op: 1 })
    s.socket.receive({ op: 42 })
    await vi.advanceTimersByTimeAsync(0)
    expect(s.socket.sent[1]).toEqual({ op: 1, d: null })
    expect(s.warnings).toEqual(['ignoring an unsupported gateway opcode: op 42'])
    controller.abort()
    expect(await done).toBe('resolved')
  })

  it('drops malformed frames and frames without an opcode with a warning', async () => {
    vi.useFakeTimers()
    const s = setup()
    const controller = new AbortController()
    const { done } = await started(s, controller.signal)
    s.socket.emit('open')
    s.socket.emit('message', Buffer.from('not json'))
    s.socket.emit('message', Buffer.from('{"t":"READY"}'))
    s.socket.emit('message', { nested: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(s.warnings).toEqual([
      'dropping a frame that is not JSON: Unexpected token \'o\', "not json" is not valid JSON',
      'dropping a frame without an opcode: {"t":"READY"}',
      'dropping a frame that is not text: frame of type object',
    ])
    expect(s.session).toEqual({})
    controller.abort()
    expect(await done).toBe('resolved')
  })

  it('ends on RECONNECT with the session kept for a resume', async () => {
    vi.useFakeTimers()
    const s = setup()
    const { done } = await started(s)
    s.socket.emit('open')
    s.socket.receive(HELLO)
    s.socket.receive(READY)
    await vi.advanceTimersByTimeAsync(0)
    s.socket.receive({ op: 7, d: {} })
    expect(await done).toMatchObject({ code: 'network', message: 'chat-adapter(qq): the gateway asked for a reconnect' })
    expect(s.session).toEqual({ sessionId: 'sess-1', seq: 3 })
    expect(s.socket.terminated).toBe(true)
  })

  it('ends on INVALID_SESSION with the session dropped, so the next connection identifies', async () => {
    vi.useFakeTimers()
    const s = setup({ session: { sessionId: 'old', seq: 5 } })
    const { done } = await started(s)
    s.socket.emit('open')
    s.socket.receive({ op: 9, d: {} })
    expect(await done).toMatchObject({ code: 'network', message: 'chat-adapter(qq): the gateway invalidated the session' })
    expect(s.session).toEqual({})
  })

  it.each([
    [1000, { sessionId: 'sess-1', seq: 3 }, 'network'],
    [4009, { sessionId: 'sess-1', seq: 3 }, 'network'],
    [4006, {}, 'network'],
    [4004, {}, 'auth-failed'],
    [4013, {}, 'auth-failed'],
  ])('classifies close code %i', async (code, session, expected) => {
    vi.useFakeTimers()
    const s = setup()
    const { done } = await started(s)
    s.socket.emit('open')
    s.socket.receive(HELLO)
    s.socket.receive(READY)
    await vi.advanceTimersByTimeAsync(0)
    s.socket.emit('close', code)
    expect(await done).toMatchObject({ code: expected })
    expect(s.session).toEqual(session)
  })

  it('classifies a socket error and a plain close as network failures, and a refused discovery as it was raised', async () => {
    vi.useFakeTimers()
    const first = setup()
    const { done: errored } = await started(first)
    first.socket.emit('open')
    first.socket.emit('error', new Error('ECONNRESET'))
    expect(await errored).toMatchObject({ code: 'network', message: 'chat-adapter(qq): socket error' })
    const second = setup()
    const { done: closed } = await started(second)
    second.socket.emit('open')
    second.socket.emit('close', 1006)
    expect(await closed).toMatchObject({ code: 'network', message: 'chat-adapter(qq): connection closed' })
    const refusal = new ChatAdapterError('auth-failed', 'qq', 'refused')
    const third = setup({ url: 'wss://x', token: () => Promise.reject(refusal) })
    const { done: refused } = await started(third)
    third.socket.emit('open')
    third.socket.receive(HELLO)
    expect(await refused).toEqual({ code: 'auth-failed', message: 'chat-adapter(qq): refused' })
    expect(third.socket.sent).toEqual([])
  })

  it('does nothing when aborted before discovery finishes or before the session even starts', async () => {
    vi.useFakeTimers()
    const stopped = new AbortController()
    stopped.abort()
    const eager = setup()
    expect(await settled(eager.gateway.run(stopped.signal))).toBe('resolved')
    expect(eager.urls).toEqual([])
    let release: () => void = () => undefined
    const slow = setup({ url: () => new Promise<string>((resolve) => { release = () => { resolve('wss://slow') } }) })
    const controller = new AbortController()
    const { done } = await started(slow, controller.signal)
    controller.abort()
    release()
    expect(await done).toBe('resolved')
    expect(slow.urls).toEqual(['asked'])
  })

  it('ignores a frame that arrives after the session ended, and a token that resolves after it', async () => {
    vi.useFakeTimers()
    const closed = setup()
    const { done: closedDone } = await started(closed)
    closed.socket.emit('close', 1006)
    await closedDone
    closed.socket.receive(HELLO)
    closed.socket.receive({ op: 11 })
    expect(closed.socket.sent).toEqual([])
    expect(closed.warnings).toEqual([])
    let release: () => void = () => undefined
    const late = setup({ token: () => new Promise<string>((resolve) => { release = () => { resolve('late') } }) })
    const { done } = await started(late)
    late.socket.receive(HELLO)
    late.socket.emit('close', 1006)
    release()
    await vi.advanceTimersByTimeAsync(0)
    await done
    expect(late.socket.sent).toEqual([])
  })

  it('reads byte frames, a HELLO without a body, and transport dispatches without what they may omit', async () => {
    vi.useFakeTimers()
    const s = setup()
    const controller = new AbortController()
    const { done } = await started(s, controller.signal)
    s.socket.emit('message', new TextEncoder().encode('{"op":10}').buffer)
    await vi.advanceTimersByTimeAsync(0)
    s.socket.receive({ op: 0, t: 'READY', d: 'x' })
    s.socket.receive({ op: 0, t: 'READY', d: { session_id: '' } })
    s.socket.receive({ op: 0, s: 5, t: 'READY' })
    s.socket.receive({ op: 0, t: 'NOSEQ', d: { a: 1 } })
    await vi.advanceTimersByTimeAsync(0)
    expect(s.session).toEqual({ seq: 5 })
    expect(s.dispatches).toEqual([{ op: 0, t: 'NOSEQ', d: { a: 1 } }])
    await vi.advanceTimersByTimeAsync(DEFAULT_HEARTBEAT_INTERVAL_MS)
    s.socket.emit('message', new TextEncoder().encode('{"op":11}').buffer)
    await vi.advanceTimersByTimeAsync(DEFAULT_HEARTBEAT_INTERVAL_MS)
    expect(s.socket.sent.filter(frame => frame.op === 1)).toHaveLength(2)
    controller.abort()
    expect(await done).toBe('resolved')
  })

  it('skips a dispatch that was still queued when the session ended', async () => {
    vi.useFakeTimers()
    const s = setup()
    const { done } = await started(s)
    s.socket.receive(HELLO)
    s.socket.receive({ op: 0, s: 1, t: 'TOO_LATE', d: {} })
    s.socket.emit('close', 1006)
    await done
    await vi.advanceTimersByTimeAsync(0)
    expect(s.dispatches).toEqual([])
    expect(s.session).toEqual({})
  })

  it('settles once when the socket fails after the session already ended', async () => {
    vi.useFakeTimers()
    const aborted = setup()
    const controller = new AbortController()
    const { done } = await started(aborted, controller.signal)
    controller.abort()
    await done
    aborted.socket.emit('error', new Error('late error'))
    aborted.socket.emit('close', 1006)
    expect(await done).toBe('resolved')
    const closed = setup()
    const { done: closedDone } = await started(closed)
    closed.socket.emit('close', 1006)
    await closedDone
    closed.socket.emit('error', new Error('after close'))
    expect(await closedDone).toMatchObject({ code: 'network' })
  })

  it('resolves on abort and terminates the socket', async () => {
    vi.useFakeTimers()
    const s = setup()
    const controller = new AbortController()
    const { done } = await started(s, controller.signal)
    s.socket.emit('open')
    s.socket.receive(HELLO)
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    expect(await done).toBe('resolved')
    expect(s.socket.terminated).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(s.socket.sent).toHaveLength(1)
  })
})
