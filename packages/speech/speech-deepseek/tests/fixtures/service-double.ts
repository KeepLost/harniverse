/** A loopback double of the DeepSeek speech recognition API: it records every request and answers as scripted. */
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import { onTestFinished } from 'vitest'

/** What the double saw of one request. */
interface RecordedRequest {
  readonly method: string | undefined
  readonly path: string
  readonly headers: IncomingHttpHeaders
  readonly body: Uint8Array
}

/** One scripted answer. */
export type Reply = (request: RecordedRequest, response: ServerResponse) => void

/** The double's origin and its recorded requests. */
export interface ServiceDouble {
  readonly baseURL: string
  readonly requests: RecordedRequest[]
}

/** Answer with a JSON body. */
const json = (status: number, body: unknown): Reply => (_request, response) => {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

/** Answer recognized text as the service does. */
export const recognized = (text: string): Reply => json(200, { request_id: 'req-1', text, duration_ms: 1000 })

/** Answer a failure as the service does. */
export const failed = (status: number, message: string): Reply =>
  json(status, { error: { message, type: 'invalid_request_error', param: null, code: 'invalid_request_error' } })

/** Close the connection without an answer. */
export const dropped: Reply = (_request, response) => { response.destroy() }

/**
 * Start the double on an ephemeral loopback port; it closes when the test finishes.
 * @param replies - one answer per request, the last repeating.
 * @returns the origin to configure as `baseURL` and the request log.
 */
export async function serviceDouble(...replies: Reply[]): Promise<ServiceDouble> {
  const requests: RecordedRequest[] = []
  const server = createServer((request, response) => {
    const chunks: Uint8Array[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      const record = { method: request.method, path: request.url ?? '', headers: request.headers, body: Buffer.concat(chunks) }
      requests.push(record)
      const reply = replies[Math.min(requests.length - 1, replies.length - 1)]
      if (reply === undefined) { response.writeHead(500); response.end(); return }
      reply(record, response)
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  onTestFinished(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the double did not bind a port')
  return { baseURL: `http://127.0.0.1:${String(address.port)}/v1/tools`, requests }
}
