/**
 * `fetch` for a destination whose port the Fetch standard blocks.
 *
 * Global `fetch` refuses such a URL before it reaches any dispatcher, so an installed proxy policy
 * can never serve it. The request goes to the policy's own transports instead, which apply no port
 * policy of their own.
 * @module @deepseek-ai/dsh-http-proxy/fetch
 */

import type { IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import { requestDirect, requestViaProxy, type ProxyRequestOptions } from './dispatcher.ts'
import { proxyRouteFor } from './install.ts'

/**
 * The ports the Fetch standard blocks, each reserved for another protocol (SMTP, IRC, X11, SIP, …).
 * Node's global `fetch` refuses an `http(s)` URL that names one before any dispatch.
 * @see {@link https://fetch.spec.whatwg.org/#bad-port | Fetch § bad port}
 */
const FETCH_BLOCKED_PORTS: ReadonlySet<string> = new Set([
  '1', '7', '9', '11', '13', '15', '17', '19', '20', '21',
  '22', '23', '25', '37', '42', '43', '53', '69', '77', '79',
  '87', '95', '101', '102', '103', '104', '109', '110', '111', '113',
  '115', '117', '119', '123', '135', '137', '139', '143', '161', '179',
  '389', '427', '465', '512', '513', '514', '515', '526', '530', '531',
  '532', '540', '548', '554', '556', '563', '587', '601', '636', '989',
  '990', '993', '995', '1719', '1720', '1723', '2049', '3659', '4045', '4190',
  '5060', '5061', '6000', '6566', '6665', '6666', '6667', '6668', '6669', '6679',
  '6697', '10080',
])

/** The methods whose request without a body `fetch` still ends with `content-length: 0`. */
const METHODS_EXPECTING_BODY: ReadonlySet<string> = new Set(['PUT', 'POST', 'PATCH', 'QUERY', 'PROPFIND', 'PROPPATCH'])

/**
 * Whether global `fetch` refuses `url` before any dispatch. The standard applies its port list to
 * `http:` and `https:` alone.
 * @param url - the request target.
 * @returns `true` when the URL is `http(s)` and names a port the Fetch standard blocks.
 */
export function fetchRefuses(url: URL): boolean {
  return (url.protocol === 'http:' || url.protocol === 'https:') && FETCH_BLOCKED_PORTS.has(url.port)
}

/**
 * Global `fetch`, for every URL it serves and for every port it refuses.
 *
 * A URL global `fetch` serves goes to it untouched. A URL on a port the Fetch standard blocks — a
 * guard protecting browsers from cross-protocol requests, which an operator's own endpoint on such a
 * port has done nothing to deserve — is sent by the active policy's transports instead: through the
 * proxy the policy names, or directly. That answer comes back as the origin gave it: a redirect is
 * returned rather than followed, a content coding is not decoded, and nothing is advertised in
 * `accept-encoding` unless the caller sets it.
 * @param input - the request target, as `fetch` takes it.
 * @param init - method, headers, body, and abort signal, as `fetch` takes them.
 * @returns the origin's answer.
 */
export async function fetchUnblocked(input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString())
  return fetchRefuses(url) ? send(url, input, init) : fetch(input, init)
}

/** Send one refused request the way the active policy routes it, framed as `fetch` would frame it. */
async function send(url: URL, input: Parameters<typeof globalThis.fetch>[0], init: RequestInit | undefined): Promise<Response> {
  const request = new Request(input, init)
  request.signal.throwIfAborted()
  const streaming = init?.body instanceof ReadableStream
  const bytes = !streaming && request.body !== null ? new Uint8Array(await request.arrayBuffer()) : undefined
  // A body `fetch` can count travels with its length, a stream it cannot travels chunked, and a
  // request without one keeps the zero the methods above expect.
  const contentLength = request.body === null
    ? METHODS_EXPECTING_BODY.has(request.method) ? '0' : undefined
    : streaming ? undefined : String(bytes?.byteLength)
  const headers = [
    ...Array.from(request.headers)
      .filter(([name]) => name !== 'content-length' || contentLength === undefined)
      .flat(),
    ...(contentLength === undefined ? [] : ['content-length', contentLength]),
  ]
  const body: ProxyRequestOptions['body'] = bytes === undefined
    ? request.body === null
      ? undefined
      : Readable.fromWeb(request.body as import('node:stream/web').ReadableStream<Uint8Array>)
    : Readable.fromWeb(new Blob([bytes]).stream() as import('node:stream/web').ReadableStream<Uint8Array>)
  const options: ProxyRequestOptions = {
    method: request.method,
    headers,
    ...(body === undefined ? {} : { body }),
    signal: request.signal,
  }
  const route = proxyRouteFor(url)
  try {
    const hop = route.proxied ? await requestViaProxy(route.proxy, url, options) : await requestDirect(url, options)
    return toResponse(hop.response)
  } catch (error: unknown) {
    throw request.signal.aborted ? request.signal.reason : new TypeError('fetch failed', { cause: error })
  }
}

/** One hop's answer as the `Response` `fetch` builds from it. */
function toResponse(response: IncomingMessage): Response {
  const headers = new Headers()
  // Raw lines keep the headers the origin repeated as it repeated them.
  for (let index = 0; index < response.rawHeaders.length; index += 2) {
    headers.append(String(response.rawHeaders[index]), String(response.rawHeaders[index + 1]))
  }
  /* v8 ignore next -- Node always stamps the status code of a client response. */
  const status = response.statusCode ?? 0
  const body = status === 204 || status === 205 || status === 304
    ? null
    : Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>
  if (body === null) response.resume()
  return new Response(body, { status, headers })
}
