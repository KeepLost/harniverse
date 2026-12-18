/**
 * The harness's outbound `fetch`: one client for every request the process makes.
 *
 * Node's own `fetch` applies a browser's rules before it dispatches anything — it refuses the ports
 * the Fetch standard reserves for other protocols, and it reads its dispatcher through a global
 * symbol any imported copy of `undici` can redefine. This client keeps what a server-side harness
 * needs of the `fetch` contract — redirects, content codings, timeouts, aborts, streaming bodies —
 * and sends every request by the active proxy policy's own hops, so no URL is refused before it
 * leaves and no installed library can reroute it. Each hop asks the outbound policy before it is
 * sent. The launcher mounts it as the process `fetch`.
 * @module @deepseek-ai/dsh-http-proxy/fetch
 */

import type { Agent as HttpsAgent } from 'node:https'
import { pipeline, Readable } from 'node:stream'
import type { Transform } from 'node:stream'
import type { ReadableStream as WebStream } from 'node:stream/web'
import { createBrotliDecompress, createGunzip, createInflate, createZstdDecompress } from 'node:zlib'
import { admit, httpOutboundRequest, mergeGrantedOptions } from './admit.ts'
import { requestDirect, requestViaProxy, type ProxyHop, type ProxyRequestOptions } from './dispatcher.ts'
import { proxyRouteFor, type ProxyRoute } from './route.ts'

/** Node's own `fetch`, taken before any install could replace it. It still serves the URLs that never reach a network. */
const platformFetch: typeof globalThis.fetch = globalThis.fetch

/**
 * How long one request may wait before it fails, in the two places Node's own `fetch` bounds it.
 */
export interface FetchTimeouts {
  /** Milliseconds a request may wait for the origin's status line, the connection included. */
  readonly headersMs: number
  /** Milliseconds the answer body may go without delivering a chunk to a waiting reader. */
  readonly idleMs: number
}

const DEFAULT_TIMEOUTS: FetchTimeouts = { headersMs: 300_000, idleMs: 300_000 }

/**
 * The one option this client adds to `RequestInit`: `agent`, the HTTPS connection pool Node's own
 * `http.request` takes. A direct hop borrows its connections from it, and a tunnelled `https:` hop
 * dresses its TLS handshake with the agent's options — which is how a caller pins a server identity.
 */
export interface PolicyFetchInit extends RequestInit {
  readonly agent?: HttpsAgent
}

/** What a request carries between two origins: `bytes` can be sent again, `stream` only once. */
type OutgoingBody = { readonly bytes: Uint8Array } | { readonly stream: WebStream<Uint8Array> }

/** One request as it is sent, kept apart from the `Request` whose body can be read once. */
interface Outgoing {
  readonly method: string
  readonly headers: Headers
  readonly body: OutgoingBody | undefined
  readonly signal: AbortSignal
  readonly agent: HttpsAgent | undefined
}

/** One hop's answer, before it becomes the caller's `Response`. */
interface Answer {
  readonly status: number
  readonly location: string | null
  /** The caller's view: the body under the idle bound, and the URL this answer came from. */
  settle(url: URL, redirected: boolean): Response
  /** Drop the answer without reading it; a redirect's body is never returned. */
  discard(): void
}

/** The headers Node's own `fetch` adds when the caller names none of them. */
const DEFAULT_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ['accept', '*/*'],
  ['accept-language', '*'],
  ['sec-fetch-mode', 'cors'],
  ['user-agent', 'node'],
  ['accept-encoding', 'gzip, deflate'],
]

/** The methods whose request without a body still ends with `content-length: 0`, as `fetch` sends it. */
const METHODS_EXPECTING_BODY: ReadonlySet<string> = new Set(['PUT', 'POST', 'PATCH', 'QUERY', 'PROPFIND', 'PROPPATCH'])

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 20

/** Headers that describe a request body, dropped when a redirect turns the request bodyless. */
const BODY_HEADERS: readonly string[] = ['content-encoding', 'content-language', 'content-location', 'content-type', 'content-length']

/** Credentials and the origin they were addressed to, dropped when a redirect leaves that origin. */
const ORIGIN_HEADERS: readonly string[] = ['authorization', 'proxy-authorization', 'cookie', 'host']

/** One decoder per content coding `fetch` understands; a coding missing here passes the body through. */
const DECODERS: Readonly<Record<string, (() => Transform) | undefined>> = {
  gzip: createGunzip,
  'x-gzip': createGunzip,
  deflate: createInflate,
  br: createBrotliDecompress,
  zstd: createZstdDecompress,
}

/**
 * The `fetch` every caller in the process uses once it is mounted: it parses a request exactly as
 * `fetch` does, follows redirects by `fetch`'s rules, decodes the content codings it knows, bounds
 * the wait for the answer, asks the outbound policy before every hop, and sends every hop by the
 * active proxy policy — through the proxy the policy names, or straight to the origin. A hop the
 * outbound policy denies fails the call as a transport failure does, with the policy's refusal as
 * the cause, and nothing is sent. A URL outside HTTP(S) never reaches a network and goes to Node's
 * own `fetch` untouched.
 * @param input - the request target, as `fetch` takes it.
 * @param init - method, headers, body, redirect mode, and abort signal, as `fetch` takes them.
 * @returns the final answer.
 */
export const policyFetch: typeof globalThis.fetch = createPolicyFetch()

/**
 * The same client with its two waiting limits replaced; the mounted one keeps the defaults.
 * @param timeouts - how long a request may wait for its status line, and a body between chunks.
 * @returns a `fetch` with those limits.
 */
export function createPolicyFetch(timeouts: FetchTimeouts = DEFAULT_TIMEOUTS): typeof globalThis.fetch {
  return async (input, init) => {
    // A URL outside HTTP(S) never reaches a network: it is Node's own, before anything here reads the request.
    const target = new URL(input instanceof Request ? input.url : input.toString())
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return platformFetch(input, init)
    const request = new Request(input, init)
    let url = target
    // Read the route before the first await, as the request `fetch` dispatches in the caller's own
    // tick does: an install disposed while a body is still being read cannot reroute this hop.
    let route = proxyRouteFor(url)
    let outgoing = await parse(request, init, callerSignal(input, init))
    let redirected = false
    for (let count = 0; ; count++) {
      const answer = await exchange(outgoing, url, timeouts, route)
      if (!REDIRECT_STATUSES.has(answer.status) || request.redirect === 'manual' || answer.location === null) {
        return answer.settle(url, redirected)
      }
      answer.discard()
      if (request.redirect === 'error') throw failure(new Error('unexpected redirect'))
      if (count === MAX_REDIRECTS) throw failure(new Error('redirect count exceeded'))
      const target = new URL(answer.location, url)
      if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        throw failure(new Error('URL scheme must be a HTTP(S) scheme'))
      }
      outgoing = redirectedRequest(outgoing, answer.status, url, target)
      url = target
      route = proxyRouteFor(url)
      redirected = true
    }
  }
}

/**
 * Make {@link policyFetch} this process's `fetch`, as the launcher does before the first plugin
 * mounts. Every later caller — harness code and provider SDKs alike — sends through it.
 * @returns a disposer restoring the `fetch` that was in place.
 */
export function installPolicyFetch(): () => void {
  const previous = globalThis.fetch
  globalThis.fetch = policyFetch
  return () => { globalThis.fetch = previous }
}

/**
 * The signal the caller bound the request to: `init.signal` when it names one (null meaning none),
 * else the signal a `Request` input carries, else none.
 */
function callerSignal(input: RequestInfo | URL, init: RequestInit | undefined): AbortSignal | undefined {
  if (init?.signal !== undefined) return init.signal ?? undefined
  return input instanceof Request ? input.signal : undefined
}

/**
 * Read the caller's request once, into a form that can be sent again after a redirect.
 * The body stays bound to the caller's own signal: a `Request`'s signal follows its source only
 * while that `Request` is alive, and the `Request` is not kept past the answer.
 */
async function parse(request: Request, init: PolicyFetchInit | undefined, signal: AbortSignal | undefined): Promise<Outgoing> {
  const bound = signal ?? request.signal
  bound.throwIfAborted()
  const headers = new Headers(request.headers)
  for (const [name, value] of DEFAULT_HEADERS) {
    if (!headers.has(name)) headers.set(name, value)
  }
  const common = { method: request.method, headers, signal: bound, agent: init?.agent }
  if (request.body === null) {
    if (METHODS_EXPECTING_BODY.has(request.method)) headers.set('content-length', '0')
    return { ...common, body: undefined }
  }
  if (init?.body instanceof ReadableStream) return { ...common, body: { stream: webStream(request.body) } }
  // Whatever else the caller passed can be counted: its exact length frames it better than chunking,
  // and its bytes are what a redirect that keeps the method sends again.
  const bytes = new Uint8Array(await request.arrayBuffer())
  headers.set('content-length', String(bytes.byteLength))
  return { ...common, body: { bytes } }
}

/**
 * Send one hop, once the outbound policy allows it, by the active proxy policy and keep its answer
 * pending. The policy is asked inside the hop's own bounds: an abort or the status-line timeout
 * that lands while it decides is honored before anything is sent.
 */
async function exchange(outgoing: Outgoing, url: URL, timeouts: FetchTimeouts, route: ProxyRoute): Promise<Answer> {
  // The caller may have aborted while a body was being read: nothing leaves for a dead request.
  outgoing.signal.throwIfAborted()
  const pending = new AbortController()
  const expiry = new AbortController()
  const clock = setTimeout(() => { expiry.abort() }, timeouts.headersMs)
  // Whichever ends the wait for the status line first names why the hop was stopped.
  const stop = (): void => {
    pending.abort(outgoing.signal.aborted ? outgoing.signal.reason : new Error('headers timeout'))
  }
  outgoing.signal.addEventListener('abort', stop, { once: true })
  expiry.signal.addEventListener('abort', stop, { once: true })
  let hop: ProxyHop
  try {
    const options: ProxyRequestOptions = {
      method: outgoing.method,
      headers: Array.from(outgoing.headers).flat(),
      signal: pending.signal,
      ...(outgoing.body === undefined
        ? {}
        : { body: 'bytes' in outgoing.body ? [outgoing.body.bytes] : Readable.fromWeb(outgoing.body.stream) }),
      ...(outgoing.agent === undefined ? {} : { agent: outgoing.agent, tls: outgoing.agent.options }),
    }
    // Every hop is judged on its own — a redirect's target is another destination — and the headers
    // an allow grants ride this hop alone. The transports ask again as they send.
    hop = await admit(httpOutboundRequest(url, outgoing.method), (granted) => {
      // The caller or the clock may have given up while the policy decided: nothing leaves for a dead request.
      pending.signal.throwIfAborted()
      const hopOptions = mergeGrantedOptions(options, granted)
      return route.proxied ? requestViaProxy(route.proxy, url, hopOptions) : requestDirect(url, hopOptions)
    })
  } catch (error: unknown) {
    throw outgoing.signal.aborted
      ? outgoing.signal.reason
      : expiry.signal.aborted ? failure(new Error('headers timeout')) : failure(error)
  } finally {
    // The status line arrived or the hop is over: neither the caller nor the clock stops the body now.
    clearTimeout(clock)
    outgoing.signal.removeEventListener('abort', stop)
    expiry.signal.removeEventListener('abort', stop)
  }
  /* v8 ignore next -- Node always stamps the status code of a client response. */
  const status = hop.response.statusCode ?? 0
  if (status > 599) {
    hop.response.destroy()
    throw failure(new RangeError(`invalid status code ${String(status)}`))
  }
  const headers = new Headers()
  // Raw lines keep the headers the origin repeated as it repeated them.
  for (let index = 0; index < hop.response.rawHeaders.length; index += 2) {
    headers.append(String(hop.response.rawHeaders[index]), String(hop.response.rawHeaders[index + 1]))
  }
  // A HEAD answer names its coding and length without carrying the body they describe.
  const stream = status === 204 || status === 205 || status === 304
    ? null
    : decoded(hop, outgoing.signal, timeouts.idleMs, outgoing.method !== 'HEAD')
  if (stream === null) hop.response.resume()
  return {
    status,
    location: headers.get('location'),
    settle: (from, wasRedirected) => {
      /* v8 ignore next -- HTTP/1.1 always carries a reason phrase, if an empty one; the fallback only names its absence. */
      const statusText = hop.response.statusMessage ?? ''
      const response = new Response(stream as unknown as ReadableStream<Uint8Array> | null, { status, statusText, headers })
      return Object.defineProperties(response, { url: { value: from.href }, redirected: { value: wasRedirected } })
    },
    // Drained rather than destroyed, so the connection returns to its pool for the next hop.
    discard: () => { hop.response.resume() },
  }
}

/** The next hop of a request whose answer redirected it, by the rules `fetch` follows a redirect with. */
function redirectedRequest(outgoing: Outgoing, status: number, from: URL, to: URL): Outgoing {
  // A 303 turns everything but HEAD into GET, and a 301 or 302 turns POST into GET; a request that
  // keeps its method must still be able to send its body again.
  const bodyless = status === 303 ? outgoing.method !== 'HEAD' : (status === 301 || status === 302) && outgoing.method === 'POST'
  if (!bodyless && outgoing.body !== undefined && 'stream' in outgoing.body) {
    throw failure(new Error(`cannot resend a streaming request body after a ${String(status)}`))
  }
  const headers = new Headers(outgoing.headers)
  for (const name of bodyless ? BODY_HEADERS : []) headers.delete(name)
  if (from.origin !== to.origin) {
    for (const name of ORIGIN_HEADERS) headers.delete(name)
  }
  return {
    method: bodyless ? 'GET' : outgoing.method,
    headers,
    body: bodyless ? undefined : outgoing.body,
    signal: outgoing.signal,
    agent: outgoing.agent,
  }
}

/** The answer body as the caller reads it: content-decoded when its coding is known, and never idle past the bound. */
function decoded(hop: ProxyHop, signal: AbortSignal, idleMs: number, carriesBody: boolean): WebStream<Uint8Array> {
  const bounded = idleBounded(hop, signal, idleMs)
  const coding = hop.response.headers['content-encoding']?.trim().toLowerCase()
  const decoder = !carriesBody || coding === undefined ? undefined : DECODERS[coding]
  // A pipeline tears the bounded body down together with its decoder, so a reader that stops
  // reading stops the hop whichever of the two it lets go of.
  return Readable.toWeb(decoder === undefined ? bounded : pipeline(bounded, decoder(), () => {})) as WebStream<Uint8Array>
}

/**
 * The hop's body as a stream that fails once it stays silent for `idleMs` while a reader waits.
 * The caller's signal stays live for the whole body and tears the hop down when it fires.
 */
function idleBounded(hop: ProxyHop, signal: AbortSignal, idleMs: number): Readable {
  const reader = webStream(Readable.toWeb(hop.response)).getReader()
  const tear = (): void => { hop.request.destroy(asError(signal.reason)) }
  signal.addEventListener('abort', tear, { once: true })
  let timer: NodeJS.Timeout | undefined
  const body = new Readable({
    read() {
      // A reader asked for the next chunk: that wait, and only that wait, is what the bound covers.
      let timedOut = false
      timer = setTimeout(() => { timedOut = true; tear() }, idleMs)
      void reader.read().then(
        ({ done, value }) => {
          clearTimeout(timer)
          body.push(done ? null : Buffer.from(value.buffer, value.byteOffset, value.byteLength))
        },
        (error: unknown) => {
          clearTimeout(timer)
          body.destroy(signal.aborted ? asError(signal.reason) : failure(timedOut ? new Error('body timeout') : error))
        },
      )
    },
    destroy(error, callback) {
      clearTimeout(timer)
      signal.removeEventListener('abort', tear)
      // A body its reader let go of releases the hop; one that ended or failed has nothing left
      // to release, and a cancel that finds it already errored still settles on this stream's error.
      const settled = (): void => { callback(error) }
      reader.cancel(error ?? undefined).then(settled, settled)
    },
  })
  return body
}

/** Any abort reason as the error a stream failure needs. */
function asError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason))
}

/** The one stream type this module speaks: Node names it, the `fetch` contract exposes it. */
function webStream(stream: object): WebStream<Uint8Array> {
  return stream as WebStream<Uint8Array>
}

/** The error every transport failure surfaces as, the shape `fetch` fails with. */
function failure(cause: unknown): TypeError {
  return new TypeError('fetch failed', { cause })
}
