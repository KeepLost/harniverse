/** A loopback double of the DeepSeek speech synthesis API: it records every request and answers as scripted. */

import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import { onTestFinished } from 'vitest'

/** One request as the service received it. */
export interface RecordedRequest {
  readonly method: string | undefined
  readonly path: string
  readonly headers: IncomingHttpHeaders
  /** The raw request body. */
  readonly body: Uint8Array
  /** Whether the client closed the connection before the reply ended. */
  closed: boolean
}

/** One scripted answer. */
export type Reply = (request: RecordedRequest, response: ServerResponse) => void

/** Answer with a JSON body. */
export const json = (status: number, body: unknown): Reply => (_request, response) => {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

/** Answer a failure as the service does. */
export const failed = (status: number, message: string): Reply =>
  json(status, { error: { message, type: 'authentication_error', param: null, code: 'invalid_request_error' } })

/**
 * Answer a success as the service does: chunked raw PCM with the documented content type.
 * @param chunks - audio chunks written one by one.
 * @returns a reply streaming the chunks.
 */
export const audio = (...chunks: readonly Uint8Array[]): Reply => (_request, response) => {
  response.writeHead(200, { 'content-type': 'audio/pcm; rate=24000; encoding=signed-integer; bits=16; channels=1' })
  for (const chunk of chunks) response.write(chunk)
  response.end()
}

/**
 * @param status - HTTP status.
 * @param text - raw body; sent without a content type.
 * @returns a reply sending the body as is.
 */
export const raw = (status: number, text: string): Reply => (_request, response) => { response.writeHead(status).end(text) }

/**
 * @param chunk - audio sent before the connection breaks.
 * @returns a reply that starts the audio and then destroys the socket, as the service does when synthesis fails midway.
 */
export const cut = (chunk: Uint8Array): Reply => (_request, response) => {
  response.writeHead(200, { 'content-type': 'audio/pcm' })
  response.write(chunk, () => { response.socket?.destroy() })
}

/**
 * @param chunk - audio sent before the reply stalls.
 * @returns a reply that starts the audio and never finishes it.
 */
export const stalled = (chunk: Uint8Array): Reply => (_request, response) => {
  response.writeHead(200, { 'content-type': 'audio/pcm' })
  response.write(chunk)
}

/** A reply that never answers; the listener closes the socket at teardown. */
export const silent: Reply = () => {}

/**
 * Start the double on an ephemeral loopback port; it closes when the test finishes.
 * @param replies - one answer per request, the last repeating.
 * @returns the origin to configure as `baseURL` and the request log.
 */
export async function serviceDouble(...replies: Reply[]): Promise<{ baseURL: string; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = []
  const server = createServer((request, response) => {
    const chunks: Uint8Array[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      const recorded: RecordedRequest = {
        method: request.method, path: request.url ?? '', headers: request.headers, body: Buffer.concat(chunks), closed: false,
      }
      response.on('close', () => { recorded.closed = !response.writableFinished })
      requests.push(recorded)
      const reply = replies[Math.min(requests.length - 1, replies.length - 1)]
      if (reply === undefined) { response.writeHead(500); response.end(); return }
      reply(recorded, response)
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  onTestFinished(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the double did not bind a port')
  return { baseURL: `http://127.0.0.1:${String(address.port)}/v1/tools`, requests }
}
