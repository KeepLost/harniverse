/**
 * The QQ {@link ChatAdapter}: receives messages over the WebSocket gateway, sends every text as a
 * plain-text message inside the passive window of the message it answers, and transfers files
 * through the upload route. QQ offers no message update, no typing hint, and no reactions, so the
 * bridge streams nothing here and renders interaction prompts as text. Failures are classified
 * into {@link ChatAdapterError} codes.
 * @module @deepseek-ai/dsh-chat-adapter-qq/adapter
 */

import { readFile } from 'node:fs/promises'
import { userAgent } from '@deepseek-ai/dsh-identity'
import {
  ChatAdapterError,
  type ChatAdapter, type ChatAdapterCapabilities, type ChatAttachmentRef, type ChatInboundSink, type ChatRoute,
  type OutboundFile, type OutboundMessage, type SentRef,
} from '@deepseek-ai/dsh-chat-adapter'
import { QqApi, type QqFileType, type QqMessageBody } from './api.ts'
import { QqApiError } from './error.ts'
import { QqGateway, type GatewaySession, type SocketLike } from './gateway.ts'
import { isAdmittedAttachmentUrl, normalizeDispatch } from './normalize.ts'
import { PassiveReplies } from './passive.ts'
import type { FetchLike } from './token.ts'

/** Characters of one text message; the platform publishes no number, and every extra message spends a passive reply. */
export const MAX_TEXT_LENGTH = 2_000
/** Largest file the upload route takes as base64, in bytes. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024
/** Deadline of one attachment download. */
const DOWNLOAD_TIMEOUT_MS = 60_000
/** Platform codes of the active-message quota and frequency limit. */
const RATE_LIMIT_CODES: ReadonlySet<number> = new Set([22009, 40034100])
/** Platform code of an active message the chat does not allow: the reply answered no event inside a passive window. */
const ACTIVE_MESSAGE_REFUSED_CODE = 40034105
/** Platform codes of the `304…` quota family. */
const QUOTA_RANGE: readonly [number, number] = [304_000, 304_999]

/** What QQ supports, as the bridge needs to know it. */
export const QQ_CAPABILITIES: ChatAdapterCapabilities = {
  groupChats: true,
  threads: false,
  editOutbound: false,
  editWindowMs: null,
  minEditIntervalMs: 0,
  maxTextLength: MAX_TEXT_LENGTH,
  textFormat: 'plain',
  interactionButtons: false,
  reactions: false,
  typingIndicator: false,
  inboundFiles: true,
  outboundFiles: true,
  maxFileBytes: MAX_FILE_BYTES,
}

type Operation = 'run' | 'send' | 'download'

/** Adapter construction. */
export interface QqAdapterOptions {
  api: QqApi
  /** Gateway events to subscribe to; see {@link INTENT_GROUP_AND_C2C}. */
  intents: number
  fetch: FetchLike
  createSocket(url: string): SocketLike
  warn(message: string, error: unknown): void
}

/**
 * Classify a thrown value for the operation that raised it.
 * @param error - anything thrown while talking to QQ.
 * @param operation - what was being attempted.
 * @returns the adapter error the bridge maps to user-visible behavior.
 */
export function classify(error: unknown, operation: Operation): ChatAdapterError {
  if (error instanceof ChatAdapterError) return error
  const failure = error instanceof QqApiError
    ? error
    : new QqApiError(error instanceof Error ? error.message : String(error), { transport: true, cause: error })
  const options = { cause: failure }
  const code = failure.code
  if (failure.status === 401 || (failure.token && failure.status !== undefined && failure.status < 500)) {
    return new ChatAdapterError('auth-failed', 'qq', 'the app credentials were rejected', options)
  }
  if (failure.token) return new ChatAdapterError('network', 'qq', failure.message, options)
  const quota = code !== undefined && (RATE_LIMIT_CODES.has(code) || (code >= QUOTA_RANGE[0] && code <= QUOTA_RANGE[1]))
  if (failure.status === 429 || quota) {
    return new ChatAdapterError('rate-limited', 'qq', failure.message, { ...options, retryAfterMs: failure.retryAfterMs ?? 1_000 })
  }
  if (failure.status === 413) return new ChatAdapterError('file-too-large', 'qq', failure.message, options)
  if (operation === 'run' || operation === 'download') return new ChatAdapterError('network', 'qq', failure.message, options)
  return new ChatAdapterError('send-failed', 'qq', failure.message, {
    ...options, published: failure.published ?? (failure.transport ? 'unknown' : 'no'),
  })
}

/**
 * `file_type` of the upload route for one media type: images, MP4 video, and SILK voice upload natively;
 * everything else is a file.
 */
function uploadType(mediaType: string | undefined): QqFileType {
  if (mediaType?.startsWith('image/')) return 1
  if (mediaType === 'video/mp4') return 2
  if (mediaType === 'audio/silk' || mediaType === 'audio/x-silk' || mediaType === 'application/silk') return 3
  return 4
}

/** QQ official bot transport for one app. */
export class QqAdapter implements ChatAdapter {
  readonly platform = 'qq'
  readonly botId: string
  readonly capabilities = QQ_CAPABILITIES

  private readonly passive = new PassiveReplies()
  /** Session shared by every socket, so a reconnect resumes instead of identifying. */
  private readonly session: GatewaySession = {}
  private ids: string[] = []
  private running: AbortController | undefined

  constructor(private readonly options: QqAdapterOptions) {
    this.botId = options.api.appId
  }

  /** @inheritdoc */
  async run(sink: ChatInboundSink, signal: AbortSignal): Promise<void> {
    const controller = new AbortController()
    this.running = controller
    const stop = AbortSignal.any([signal, controller.signal])
    try {
      const self = await this.options.api.self(stop)
      this.ids = [self.id, self.unionOpenid, this.botId].filter((id): id is string => id !== undefined && id !== '')
      await new QqGateway({
        intents: this.options.intents,
        session: this.session,
        gatewayUrl: gatewaySignal => this.options.api.gateway(gatewaySignal),
        token: tokenSignal => this.options.api.accessToken(tokenSignal),
        createSocket: url => this.options.createSocket(url),
        onDispatch: async (dispatch) => {
          const event = normalizeDispatch(dispatch, { ids: this.ids }, Date.now())
          if (event === undefined) return
          this.passive.remember(event.route, event.messageId)
          await sink.accept(event)
        },
        warn: (message, error) => { this.options.warn(message, error) },
      }).run(stop)
    } catch (error) {
      if (stop.aborted) return
      throw classify(error, 'run')
    } finally {
      this.running = undefined
    }
  }

  /** @inheritdoc */
  stop(): Promise<void> {
    this.running?.abort()
    return Promise.resolve()
  }

  private async operate<T>(operation: Operation, action: () => Promise<T>): Promise<T> {
    try {
      return await action()
    } catch (error) {
      throw classify(error, operation)
    }
  }

  /** @inheritdoc */
  send(route: ChatRoute, message: OutboundMessage): Promise<SentRef> {
    return this.operate('send', async () => ({ messageId: await this.publish(route, { msg_type: 0, content: message.text }, message.replyToMessageId), route }))
  }

  /** @inheritdoc */
  sendFile(route: ChatRoute, file: OutboundFile): Promise<SentRef> {
    return this.operate('send', async () => {
      if (file.bytes > MAX_FILE_BYTES) {
        throw new ChatAdapterError('file-too-large', 'qq', `${file.fileName} is larger than ${String(MAX_FILE_BYTES)} bytes`, {
          published: 'no',
        })
      }
      const fileData = (await readFile(file.filePath)).toString('base64')
      const file_info = await this.options.api.uploadFile(route, uploadType(file.mediaType), fileData)
      return { messageId: await this.publish(route, { msg_type: 7, media: { file_info } }), route }
    })
  }

  /**
   * Publish one body, as a passive reply when the chat holds a message to answer and actively otherwise. An active
   * send the platform refuses names why it had to be active: the platform's own answer says only "no permission",
   * which reads like a permission the chat was thought to grant. A refusal of a send that carried a passive ticket
   * keeps the platform's answer, because no explanation applies there.
   */
  private async publish(route: ChatRoute, body: QqMessageBody, replyTo?: string): Promise<string> {
    const ticket = this.passive.claim(route, replyTo)
    try {
      return await this.options.api.sendMessage(route, { ...body, ...(ticket ?? {}) })
    } catch (error) {
      if (ticket === undefined && error instanceof QqApiError && error.code === ACTIVE_MESSAGE_REFUSED_CODE) {
        throw new ChatAdapterError('send-failed', 'qq', `${this.passive.explain(route, replyTo)}, and this chat does not allow active messages`, {
          published: 'no',
          cause: error,
        })
      }
      throw error
    }
  }

  /** @inheritdoc */
  async fetchAttachment(
    ref: ChatAttachmentRef,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<{ stream: ReadableStream; mediaType: string }> {
    if (!isAdmittedAttachmentUrl(ref.attachmentId)) {
      throw new ChatAdapterError('network', 'qq', 'the attachment is not served over https from a QQ host')
    }
    const cap = Math.min(maxBytes, MAX_FILE_BYTES)
    const tooLarge = (): ChatAdapterError => new ChatAdapterError('file-too-large', 'qq', `attachment is larger than ${String(cap)} bytes`)
    let response: Response
    try {
      response = await this.options.fetch(new URL(ref.attachmentId), {
        headers: { 'user-agent': userAgent() },
        signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
        redirect: 'error',
      })
    } catch (error) {
      throw classify(error, 'download')
    }
    const body = response.body
    if (!response.ok || body === null) {
      await body?.cancel()
      throw new ChatAdapterError('network', 'qq', `the attachment download answered ${String(response.status)}`)
    }
    if (Number(response.headers.get('content-length') ?? Number.NaN) > cap) {
      await body.cancel()
      throw tooLarge()
    }
    let received = 0
    const stream = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength
        if (received > cap) throw tooLarge()
        controller.enqueue(chunk)
      },
    }))
    return { stream, mediaType: ref.mediaType ?? response.headers.get('content-type') ?? 'application/octet-stream' }
  }

  /** @inheritdoc */
  directRoute(userId: string): ChatRoute {
    return { kind: 'direct', chatId: userId }
  }
}
