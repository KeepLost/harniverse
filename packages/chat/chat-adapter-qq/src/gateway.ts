/**
 * The WebSocket gateway of the QQ official bot: a Discord-like JSON protocol on one socket.
 *
 * | op | name | direction | meaning |
 * |---|---|---|---|
 * | 10 | `HELLO` | ← | announces `heartbeat_interval`; the socket must identify or resume right away |
 * | 2 | `IDENTIFY` | → | `{ token, intents, shard: [0, 1] }` opens a session |
 * | 6 | `RESUME` | → | `{ token, session_id, seq }` re-attaches to the session of a previous socket |
 * | 1 | `HEARTBEAT` | ↔ | `{ d }` (`seq` or `null`), at the announced interval; the server may send one too |
 * | 11 | `HEARTBEAT_ACK` | ← | proves the connection is alive; a missing ack makes the socket a zombie |
 * | 0 | `DISPATCH` | ← | one event plus the sequence number `s` that `RESUME` echoes |
 * | 7 | `RECONNECT` | ← | the server wants a new socket; the session stays resumable |
 * | 9 | `INVALID_SESSION` | ← | the session is gone; the next socket must identify again |
 *
 * One `run` is one socket. The session (id and last sequence) lives in the object the adapter
 * hands over, so it survives reconnects: the bridge's run loop reconnects with its own backoff
 * after a rejection, and the next socket resumes. Dispatches reach {@link QqGatewayOptions.onDispatch}
 * in arrival order, one at a time, and the sequence advances only after each one was handed over,
 * so a resume replays whatever was not seen.
 *
 * Protocol per the QQ Bot open platform and `@satorijs/adapter-qq` (MIT License, Copyright (c)
 * 2019-present Shigma) as vendored upstream; see THIRD_PARTY_NOTICES.md.
 * @module @deepseek-ai/dsh-chat-adapter-qq/gateway
 */

import { ChatAdapterError } from '@deepseek-ai/dsh-chat-adapter'

/** The socket surface the gateway drives; `ws` implements it. */
export interface SocketLike {
  on(event: 'open', listener: () => void): unknown
  on(event: 'close', listener: (code: number) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'message', listener: (data: unknown) => void): unknown
  send(data: string): void
  terminate(): void
  close(): void
}

/** One gateway event handed to the adapter. */
export interface Dispatch {
  op: 0
  /** Sequence number of the dispatch. */
  s?: number
  /** Event name (`C2C_MESSAGE_CREATE`, `GROUP_AT_MESSAGE_CREATE`, …). */
  t: string
  /** Outer event id of the dispatch. */
  id?: string
  /** Event body. */
  d: unknown
}

/** Session state the adapter keeps across sockets. */
export interface GatewaySession {
  /** Session id from `READY`; absent until the next socket must identify. */
  sessionId?: string
  /** Last dispatch sequence number handed over. */
  seq?: number
}

/** Gateway construction. */
export interface QqGatewayOptions {
  /** Events to subscribe to; see {@link INTENT_GROUP_AND_C2C}. */
  intents: number
  /** Session state shared with the adapter. */
  session: GatewaySession
  /** Discovers the WebSocket URL (`GET /gateway`). */
  gatewayUrl(signal: AbortSignal): Promise<string>
  /** Resolves the current access token for identify or resume. */
  token(signal?: AbortSignal): Promise<string>
  createSocket(url: string): SocketLike
  /** Receives each event dispatch, in arrival order. */
  onDispatch(dispatch: Dispatch): Promise<void>
  warn(message: string, error: unknown): void
}

/** `GROUP_AT_MESSAGE_CREATE`, `GROUP_MESSAGE_CREATE`, and `C2C_MESSAGE_CREATE`. */
export const INTENT_GROUP_AND_C2C = 1 << 25
/** Heartbeat period used when `HELLO` announces no usable one. */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 45_000
/** Close codes after which the credentials or the subscription are wrong, not the connection. */
const AUTH_CLOSE_CODES: ReadonlySet<number> = new Set([4004, 4012, 4013])
/** Close codes that keep the session resumable; every other 4xxx code ends it. */
const RESUMABLE_CLOSE_CODES: ReadonlySet<number> = new Set([4008, 4009])

interface Payload {
  op?: unknown
  s?: unknown
  t?: unknown
  id?: unknown
  d?: unknown
}

/** Text of one frame; the gateway speaks JSON, so anything but text or bytes is unusable. */
function textOf(data: unknown): string | undefined {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data))
  if (data instanceof Uint8Array) return new TextDecoder().decode(data)
  return undefined
}

/** One gateway socket. */
export class QqGateway {
  constructor(private readonly options: QqGatewayOptions) {}

  /**
   * Discover the URL, connect, and serve until aborted.
   * @param signal - ends the socket; abort resolves normally.
   * @throws {ChatAdapterError} `network` for a dropped, zombie, or refused socket, `auth-failed` when the
   * gateway closed on a credential or intent code; discovery and token failures propagate as raised.
   */
  async run(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return
    const url = await this.options.gatewayUrl(signal)
    const stopped = (): boolean => signal.aborted
    if (stopped()) return
    await new Promise<void>((resolve, reject) => {
      const socket = this.options.createSocket(url)
      const session = this.options.session
      let timer: ReturnType<typeof setInterval> | undefined
      let acked = true
      let settled = false
      let chain: Promise<void> = Promise.resolve()
      const finish = (error?: Error): void => {
        if (settled) return
        settled = true
        clearInterval(timer)
        signal.removeEventListener('abort', onAbort)
        socket.terminate()
        if (error === undefined) resolve()
        else reject(error)
      }
      const onAbort = (): void => { finish() }
      signal.addEventListener('abort', onAbort, { once: true })
      const drop = (): void => {
        delete session.sessionId
        delete session.seq
      }
      const beat = (): void => {
        if (!acked) {
          finish(new ChatAdapterError('network', 'qq', 'the gateway did not acknowledge the heartbeat'))
          return
        }
        socket.send(JSON.stringify({ op: 1, d: session.seq ?? null }))
        acked = false
      }
      const hello = async (payload: Payload): Promise<void> => {
        const announced = fieldOf(payload.d, 'heartbeat_interval')
        const interval = typeof announced === 'number' && Number.isFinite(announced) && announced > 0
          ? announced
          : DEFAULT_HEARTBEAT_INTERVAL_MS
        const token = await this.options.token(signal)
        if (settled) return
        socket.send(JSON.stringify(session.sessionId === undefined
          ? { op: 2, d: { token: `QQBot ${token}`, intents: this.options.intents, shard: [0, 1] } }
          : { op: 6, d: { token: `QQBot ${token}`, session_id: session.sessionId, seq: session.seq } }))
        acked = true
        clearInterval(timer)
        timer = setInterval(beat, interval)
        timer.unref()
      }
      /** A transport-level dispatch (`READY`, `RESUMED`) is applied at once; an event waits for the one before it. */
      const ready = (payload: Payload): boolean => {
        if (payload.t === 'READY') {
          const sessionId = fieldOf(payload.d, 'session_id')
          if (typeof sessionId === 'string' && sessionId !== '') session.sessionId = sessionId
        } else if (payload.t !== 'RESUMED') {
          return false
        }
        if (typeof payload.s === 'number') session.seq = payload.s
        return true
      }
      const dispatch = async (payload: Payload): Promise<void> => {
        try {
          await this.options.onDispatch({
            op: 0, ...(typeof payload.s === 'number' ? { s: payload.s } : {}), t: String(payload.t), ...idOf(payload), d: payload.d,
          })
        } catch (error) {
          this.options.warn('handling a dispatch failed', error)
        }
        if (typeof payload.s === 'number') session.seq = payload.s
      }
      socket.on('error', (error) => { finish(new ChatAdapterError('network', 'qq', 'socket error', { cause: error })) })
      socket.on('close', (code: number) => {
        if (code >= 4000 && !RESUMABLE_CLOSE_CODES.has(code)) drop()
        finish(AUTH_CLOSE_CODES.has(code)
          ? new ChatAdapterError('auth-failed', 'qq', `the gateway refused the connection (code ${String(code)})`)
          : new ChatAdapterError('network', 'qq', 'connection closed'))
      })
      socket.on('message', (data: unknown) => {
        if (settled) return
        const text = textOf(data)
        if (text === undefined) {
          this.options.warn('dropping a frame that is not text', new TypeError(`frame of type ${typeof data}`))
          return
        }
        let payload: Payload
        try {
          payload = JSON.parse(text) as Payload
        } catch (error) {
          this.options.warn('dropping a frame that is not JSON', error)
          return
        }
        if (typeof payload.op !== 'number') {
          this.options.warn('dropping a frame without an opcode', new TypeError(text))
          return
        }
        switch (payload.op) {
          case 10: void hello(payload).catch(finish); break
          case 11: acked = true; break
          case 1: socket.send(JSON.stringify({ op: 1, d: session.seq ?? null })); break
          case 0: if (!ready(payload)) chain = chain.then(() => settled ? undefined : dispatch(payload)); break
          case 7: finish(new ChatAdapterError('network', 'qq', 'the gateway asked for a reconnect')); break
          case 9:
            drop()
            finish(new ChatAdapterError('network', 'qq', 'the gateway invalidated the session'))
            break
          default: this.options.warn('ignoring an unsupported gateway opcode', new RangeError(`op ${String(payload.op)}`))
        }
      })
    })
  }
}

/** One field of a dispatch body, or undefined for a body that is not an object. */
function fieldOf(body: unknown, field: string): unknown {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[field] : undefined
}

function idOf(payload: Payload): { id?: string } {
  return typeof payload.id === 'string' && payload.id !== '' ? { id: payload.id } : {}
}
