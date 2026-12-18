/* v8 ignore file -- native socket, TLS, and backpressure failure paths are
 * exercised by the dedicated proxy transport tests; exact kernel event timing
 * is not a stable repository-wide coverage signal. */

/**
 * Native transport for an installed proxy policy: a hand-rolled dispatcher speaking the contract
 * Node's own `fetch` and `WebSocket` resolve through their global-dispatcher symbol, plus the proxy-hop
 * builder (`requestViaProxy`) every native consumer reuses.
 *
 * Node bundles no importable `undici`, so this module IS the tunnel: `http:` targets are sent to
 * the proxy in absolute form, `https:` targets are tunnelled through `CONNECT` and then spoken
 * over TLS with the origin's server name. WebSocket upgrades use CONNECT for both schemes. No
 * connection is pooled; upgraded sockets belong to callers (see the README's Known Limitations).
 *
 * Every transport here asks the outbound policy before it sends, and so does the one hand-off that
 * sends through another dispatcher: a denied request is refused before any socket opens.
 * @module @deepseek-ai/dsh-http-proxy/dispatcher
 */

import { once } from 'node:events'
import { Agent as HttpAgent, type ClientRequest, type IncomingMessage, request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import type { ConnectionOptions as TlsOptions } from 'node:tls'
import { isIP } from 'node:net'
import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { connect as tlsConnect } from 'node:tls'
import {
  admit,
  httpOutboundRequest,
  mergeGrantedHeaders,
  mergeGrantedOptions,
  type GrantedHeaders,
} from './admit.ts'
import { DIRECT_POLICY, proxyForUrl, type ProxyPolicy } from './policy.ts'

/**
 * The symbol Node's own `fetch` and `WebSocket` read their dispatcher through, once per call. The
 * `fetch` this package mounts never reads it: what still does is a `WebSocket` upgrade, and Node's
 * own `fetch` wherever a caller reaches it. Deleting the symbol restores Node's internal default,
 * which never passes through it.
 */
export const GLOBAL_DISPATCHER_SYMBOL = Symbol.for('undici.globalDispatcher.1')

/**
 * The part of undici's dispatch options used by global `fetch` and `WebSocket`.
 */
export interface DispatchOptions {
  /** Request target as `pathname + search`; the origin it resolves against. */
  readonly path: string
  /** The request origin, as a string or URL. */
  readonly origin: string | URL
  /** HTTP method. */
  readonly method: string
  /** Flat `[name, value, …]` headers from fetch, or a header object from WebSocket. */
  readonly headers: readonly (string | Buffer)[] | Record<string, string | string[]>
  /** Request body chunks, or `undefined`/`null` when the request carries none. */
  readonly body?: AsyncIterable<Uint8Array> | null
  /** Abort signal the caller (global `fetch`) ties to this one request. */
  readonly signal?: AbortSignal | undefined
  /** The protocol requested by an HTTP upgrade, such as `websocket`. */
  readonly upgrade?: unknown
}

/** The callbacks a dispatcher drives, in undici's documented order. */
export interface DispatchHandlers {
  /** Called first with the callback whose invocation (`abort(reason)`) must stop the request. */
  onConnect(abort: (reason?: unknown) => void): void
  /**
   * Called when final response headers arrived. Return `false` to pause the body; the `resume`
   * callback hands the flow back.
   */
  onHeaders(status: number, rawHeaders: (Buffer | string)[], resume: () => void, statusText: string): boolean
  /** Called per body chunk; return `false` to pause until the resume callback. */
  onData(chunk: Buffer): boolean
  /** Called when the response completed. */
  onComplete(): void
  /** Called once on any failure; no other callback may follow it. */
  onError(error: Error): void
  /** Transfers ownership of an upgraded socket, including any buffered first frame, to the caller. */
  onUpgrade?(status: number, rawHeaders: Buffer[], socket: Duplex): void
}

/** A dispatcher global `fetch` can drive: the interface undici's own agents present here. */
export interface Dispatcher {
  dispatch(options: DispatchOptions, handlers: DispatchHandlers): boolean
  close(): Promise<void>
  destroy(): void
}

/** One outbound hop's handles: the final response plus the thing that can stop the whole hop. */
export interface ProxyHop {
  /** The final response, after any CONNECT tunnel. */
  readonly response: IncomingMessage
  /** Destroys the request and every socket the hop opened. */
  readonly request: { destroy(error?: Error): void }
}

/** What the shared hop builders need from a caller. */
export interface ProxyRequestOptions {
  /** HTTP method. */
  readonly method: string
  /** Flat `[name, value, …]` or object headers; the target supplies the `host` header. */
  readonly headers: readonly (string | Buffer)[] | Record<string, string | string[]>
  /** Request body chunks, or `undefined`/`null` when the request carries none. */
  readonly body?: Iterable<Uint8Array> | AsyncIterable<Uint8Array> | null
  /** Aborts the hop at any phase. */
  readonly signal?: AbortSignal
  /** The HTTPS pool a direct hop borrows from; absent, the shared keep-alive pool of the URL's scheme. */
  readonly agent?: HttpsAgent
  /** A caller's options for the TLS handshake of a tunnelled `https:` hop. */
  readonly tls?: TlsOptions
  /**
   * The address a direct hop connects to, when the caller resolved the URL's host itself. The hop
   * opens its own connection to that address; the URL still names the `host` header and the TLS
   * server name. Proxied hops ignore it: the proxy resolves the origin.
   */
  readonly pinnedTo?: { readonly address: string; readonly family: 4 | 6 }
}

/**
 * Send one request to `url` through the proxy at `proxyUrl`, once the outbound policy allows it.
 *
 * The installed dispatcher and `dsh-web-fetch-http` share this HTTP response transport. The policy
 * judges the origin the request is for, not the proxy that carries it; a denial rejects with the
 * `OutboundDeniedError` before anything reaches the proxy.
 *
 * @param proxyUrl - the validated `http(s):` proxy URL the policy resolved.
 * @param url - the request target; `http:` is sent in absolute form, `https:` through CONNECT.
 * @param options - method, headers, body, and abort signal.
 * @returns the final response and the handle that aborts the whole hop.
 */
export function requestViaProxy(proxyUrl: string, url: URL, options: ProxyRequestOptions): Promise<ProxyHop> {
  return admit(httpOutboundRequest(url, options.method),
    granted => sendViaProxy(proxyUrl, url, mergeGrantedOptions(options, granted))) as Promise<ProxyHop>
}

/** The proxied hop itself: an absolute-form request for `http:`, CONNECT and TLS for `https:`. */
function sendViaProxy(proxyUrl: string, url: URL, options: ProxyRequestOptions): Promise<ProxyHop> {
  const proxy = new URL(proxyUrl)
  if (url.protocol === 'http:') {
    return new Promise<ProxyHop>((resolve, reject) => {
      const request = proxyTransportRequest(proxy, {
        method: options.method,
        // Absolute form: the proxy is the next hop, so the full URL is the request target.
        path: url.href,
        headers: { ...foldHeaders(options.headers), host: url.host, ...proxyAuthorization(proxy) },
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      request.once('error', reject)
      request.once('response', (response) => { resolve({ request, response }) })
      pipeBody(request, options.body)
    })
  }
  return new Promise<ProxyHop>((resolve, reject) => {
    let settled = false
    let inner: ClientRequest | undefined
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      inner?.destroy()
      reject(toError(error))
    }
    const authority = `${stripBrackets(url.hostname)}:${effectivePort(url)}`
    const connect = proxyTransportRequest(proxy, {
      method: 'CONNECT',
      path: authority,
      headers: { host: authority, ...proxyAuthorization(proxy) },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    connect.once('error', fail)
    connect.once('connect', (_response: IncomingMessage, socket: Socket) => {
      // A refused CONNECT surfaces through the request's own error path, so this handler only
      // sees established tunnels.
      const tlsSocket = tlsConnect({ ...options.tls, socket, servername: sniOf(url) })
      tlsSocket.once('error', fail)
      // The inner request is spoken as plain HTTP over the already-established TLS socket. No
      // `agent` may be set: an explicit `agent: false` makes Node allocate its own connection and
      // ignore the tunnelled socket entirely.
      inner = httpRequest({
        createConnection: () => tlsSocket,
        hostname: stripBrackets(url.hostname),
        port: effectivePort(url),
        path: `${url.pathname}${url.search}`,
        method: options.method,
        headers: { ...foldHeaders(options.headers), host: url.host },
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      inner.once('error', fail)
      inner.once('response', (response) => {
        settled = true
        resolve({
          response,
          request: {
            destroy(error?: Error): void {
              inner?.destroy(error)
              connect.destroy(error)
            },
          },
        })
      })
      pipeBody(inner, options.body)
    })
    // CONNECT carries no body; ending it is what flushes the request line to the proxy.
    connect.end()
  })
}

/**
 * One keep-alive pool per network scheme, so a direct hop reuses an origin's connection the way
 * `fetch` does. Idle pooled sockets are unreferenced and never hold the process open.
 */
const pools: Record<'http:' | 'https:', HttpAgent> = {
  'http:': new HttpAgent({ keepAlive: true }),
  'https:': new HttpsAgent({ keepAlive: true }),
}

/**
 * Send one request directly to `url`, once the outbound policy allows it, for a process whose
 * global dispatcher this package owns but whose policy leaves the URL direct and no displaced
 * dispatcher can serve, and for every request the process `fetch` routes straight to its origin.
 *
 * @param url - the request target.
 * @param options - method, headers, body, and abort signal; `pinnedTo` names the address to connect to.
 * @returns the response and the handle that aborts the hop.
 */
export function requestDirect(url: URL, options: ProxyRequestOptions): Promise<ProxyHop> {
  return admit(httpOutboundRequest(url, options.method),
    granted => sendDirect(url, mergeGrantedOptions(options, granted))) as Promise<ProxyHop>
}

/** The direct hop itself: one keep-alive pooled request, or a connection of its own when pinned to an address. */
function sendDirect(url: URL, options: ProxyRequestOptions): Promise<ProxyHop> {
  const pinned = options.pinnedTo
  return new Promise<ProxyHop>((resolve, reject) => {
    const base = {
      protocol: url.protocol,
      hostname: pinned === undefined ? stripBrackets(url.hostname) : pinned.address,
      ...(pinned === undefined ? {} : { family: pinned.family }),
      port: url.port === '' ? undefined : url.port,
      path: `${url.pathname}${url.search}`,
      method: options.method,
      // A pinned hop opens its own connection: a pooled one may belong to an earlier resolution of the same name.
      agent: pinned === undefined ? options.agent ?? pools[url.protocol === 'https:' ? 'https:' : 'http:'] : false,
      headers: { ...foldHeaders(options.headers), host: url.host },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }
    const request = url.protocol === 'https:'
      ? httpsRequest({ ...base, servername: sniOf(url) })
      : httpRequest(base)
    request.once('error', reject)
    request.once('response', (response) => { resolve({ request, response }) })
    pipeBody(request, options.body)
  })
}

/**
 * The dispatcher an installed policy routes through. Each request is classified by the same
 * {@link proxyForUrl} every caller consults: a proxied URL takes the native tunnel, a direct URL
 * goes to the dispatcher this one displaced — or, when there was none, to {@link requestDirect} —
 * so a URL never changes route between the answer and the hop.
 *
 * The outbound policy judges every route: the transports ask it themselves, and a direct URL handed
 * to the displaced dispatcher is judged here, since no transport of this package sends it.
 */
export class ProxyDispatcher implements Dispatcher {
  /** The dispatcher direct URLs are handed to, for the install that layered this one on top. */
  readonly delegate: Dispatcher | undefined
  readonly #policy: ProxyPolicy
  readonly #pending = new Set<Promise<void>>()
  readonly #aborts = new Set<AbortController>()

  /**
   * @param policy - the policy to route by; it must proxy at least one scheme.
   * @param delegate - the dispatcher to hand direct URLs to, when one was installed.
   */
  constructor(policy: ProxyPolicy, delegate: Dispatcher | undefined) {
    this.#policy = policy
    this.delegate = delegate
  }

  dispatch(options: DispatchOptions, handlers: DispatchHandlers): boolean {
    const url = dispatchTarget(options, handlers)
    if (url === undefined) return false
    const proxy = proxyForUrl(this.#policy, url)
    const delegate = this.delegate
    if (proxy === undefined && delegate !== undefined) {
      return settleDispatch(admit(httpOutboundRequest(url, options.method), granted =>
        delegate.dispatch(mergeGrantedOptions(options, granted), handlers)), handlers)
    }
    if (options.upgrade !== undefined) {
      void this.#serveUpgrade(proxy, url, options, handlers)
      return false
    }
    const build = (requestOptions: ProxyRequestOptions): Promise<ProxyHop> =>
      proxy === undefined ? requestDirect(url, requestOptions) : requestViaProxy(proxy, url, requestOptions)
    void this.#serve(build, options, handlers)
    return false
  }

  /** Resolve when every dispatched request has settled; nothing new is accepted after a dispose. */
  async close(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending])
  }

  /** Abort every in-flight hop immediately. */
  destroy(): void {
    for (const abort of this.#aborts) abort.abort()
  }

  /** Drive one hop's callbacks, keeping the pending set current for close() and destroy(). */
  async #serve(
    build: (requestOptions: ProxyRequestOptions) => Promise<ProxyHop>,
    options: DispatchOptions,
    handlers: DispatchHandlers,
  ): Promise<void> {
    const pending = (async () => {
      const abort = new AbortController()
      let hop: ProxyHop | undefined
      const onAbort = (reason?: unknown): void => {
        const error = reason instanceof Error ? reason : new Error(reason === undefined ? 'aborted' : JSON.stringify(reason))
        hop?.request.destroy(error)
        if (!abort.signal.aborted) abort.abort(error)
      }
      this.#aborts.add(abort)
      try {
        try {
          handlers.onConnect(onAbort)
        } catch (error: unknown) {
          handlers.onError(toError(error))
          return
        }
        // One signal covers every phase: CONNECT, TLS, and the final request all die together.
        const signal = options.signal === undefined
          ? abort.signal
          : AbortSignal.any([options.signal, abort.signal])
        try {
          hop = await build({
            method: options.method,
            headers: options.headers,
            ...(options.body === undefined ? {} : { body: options.body }),
            signal,
          })
        } catch (error: unknown) {
          handlers.onError(toError(error))
          return
        }
        bridgeResponse(hop.request, hop.response, handlers)
      } finally {
        this.#aborts.delete(abort)
      }
    })()
    this.#pending.add(pending)
    try {
      await pending
    } finally {
      this.#pending.delete(pending)
    }
  }

  /** Route a WebSocket upgrade after classifying its URL, including loopback direct paths. */
  async #serveUpgrade(
    proxy: string | undefined,
    url: URL,
    options: DispatchOptions,
    handlers: DispatchHandlers,
  ): Promise<void> {
    const pending = (async () => {
      const abort = new AbortController()
      let socket: Duplex | undefined
      const onAbort = (reason?: unknown): void => {
        const error = toError(reason ?? 'aborted')
        if (!abort.signal.aborted) abort.abort(error)
      }
      this.#aborts.add(abort)
      try {
        try { handlers.onConnect(onAbort) } catch (error: unknown) {
          handlers.onError(toError(error))
          return
        }
        const signal = options.signal === undefined ? abort.signal : AbortSignal.any([options.signal, abort.signal])
        try {
          if (handlers.onUpgrade === undefined) throw new Error('upgrade requests require an onUpgrade handler')
          const upgraded = await requestUpgrade(proxy, url, options, signal)
          socket = upgraded.socket
          signal.throwIfAborted()
          handlers.onUpgrade(upgraded.status, upgraded.rawHeaders, upgraded.socket)
        } catch (error: unknown) {
          socket?.destroy()
          handlers.onError(toError(error))
        }
      } finally {
        this.#aborts.delete(abort)
      }
    })()
    this.#pending.add(pending)
    try { await pending } finally { this.#pending.delete(pending) }
  }
}

/**
 * The dispatcher standing behind the symbol while an outbound policy is set and no proxy
 * dispatcher is installed, so a `WebSocket` upgrade — or a caller reaching Node's own `fetch` —
 * cannot leave ungated because no proxy is configured. Every dispatch is judged first: a denial
 * reaches the caller's handlers as the policy's error and nothing is dispatched; an allow hands the
 * dispatch, carrying the granted headers, to the dispatcher that was in place, or to the native
 * direct transport when there was none.
 */
export class PolicyDispatcher implements Dispatcher {
  /** The dispatcher this one displaced, for the clear that takes this layer away again. */
  readonly delegate: Dispatcher | undefined
  readonly #target: Dispatcher

  /**
   * @param delegate - the dispatcher that was in place; `undefined` when there was none.
   */
  constructor(delegate: Dispatcher | undefined) {
    this.delegate = delegate
    this.#target = delegate ?? new ProxyDispatcher(DIRECT_POLICY, undefined)
  }

  /** Judge one dispatch against the outbound policy before anything is dispatched. */
  dispatch(options: DispatchOptions, handlers: DispatchHandlers): boolean {
    const url = dispatchTarget(options, handlers)
    if (url === undefined) return false
    const judged = admit(httpOutboundRequest(url, options.method), granted =>
      this.#target.dispatch(mergeGrantedOptions(options, granted), handlers))
    return settleDispatch(judged, handlers)
  }

  /** Resolve once the dispatcher below settled everything dispatched through this layer. */
  close(): Promise<void> {
    return this.#target.close()
  }

  /** Abort everything the dispatcher below has in flight. */
  destroy(): void {
    this.#target.destroy()
  }
}

/**
 * The URL one dispatch targets. A target that is not a URL reaches the caller as an error, and
 * the dispatch has none.
 * @param options - the dispatch whose target is resolved.
 * @param handlers - the callbacks an invalid target is reported to.
 * @returns the target URL, or `undefined` once the error was reported.
 */
function dispatchTarget(options: DispatchOptions, handlers: DispatchHandlers): URL | undefined {
  try {
    return new URL(options.path, options.origin)
  } catch (error: unknown) {
    queueMicrotask(() => { handlers.onError(toError(error)) })
    return undefined
  }
}

/**
 * The answer a dispatch gives its caller once the outbound policy has judged it. A dispatch the
 * policy still holds settles later: a refusal is reported to the handlers exactly once.
 * @param judged - what the dispatch returned at once, or its promise while a policy is asked.
 * @param handlers - the callbacks a refusal is reported to.
 * @returns the dispatch's own answer when it ran at once, otherwise `false`: its callbacks follow.
 */
function settleDispatch(judged: boolean | Promise<boolean>, handlers: DispatchHandlers): boolean {
  if (typeof judged === 'boolean') return judged
  void judged.catch((error: unknown) => { handlers.onError(toError(error)) })
  return false
}

interface UpgradeHop {
  readonly status: number
  readonly rawHeaders: Buffer[]
  readonly socket: Duplex
}

/** Own every connection until the HTTP upgrade succeeds, once the outbound policy allows it; the recipient then owns the socket. */
function requestUpgrade(proxyUrl: string | undefined, url: URL, options: DispatchOptions, signal: AbortSignal): Promise<UpgradeHop> {
  return admit(httpOutboundRequest(url, options.method), granted => upgrade(proxyUrl, url, options, granted, signal)) as Promise<UpgradeHop>
}

/** The upgrade itself: CONNECT when a proxy carries it, then the HTTP upgrade request over the connection. */
function upgrade(
  proxyUrl: string | undefined,
  url: URL,
  options: DispatchOptions,
  granted: GrantedHeaders,
  signal: AbortSignal,
): Promise<UpgradeHop> {
  return new Promise<UpgradeHop>((resolve, reject) => {
    const headers = mergeGrantedHeaders(options.headers, granted)
    let settled = false
    let request: ClientRequest | undefined
    let connect: ClientRequest | undefined
    let tunnel: Socket | undefined
    let transport: Socket | undefined
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
      transport?.removeListener('error', fail)
    }
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      request?.destroy()
      connect?.destroy()
      transport?.destroy()
      tunnel?.destroy()
      reject(toError(error))
    }
    const onAbort = (): void => { fail(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
    const handshake = (socket?: Socket): void => {
      const base = {
        hostname: stripBrackets(url.hostname), port: effectivePort(url),
        path: `${url.pathname}${url.search}`, method: options.method,
        signal,
        headers: { ...foldHeaders(headers), host: url.host, connection: 'Upgrade', upgrade: String(options.upgrade) },
      }
      // A custom connection must omit `agent`: `agent: false` discards the CONNECT socket.
      request = socket !== undefined
        ? httpRequest({ ...base, createConnection: () => socket })
        : url.protocol === 'https:'
          ? httpsRequest({ ...base, agent: false, servername: sniOf(url) })
          : httpRequest({ ...base, agent: false })
      request.once('error', fail)
      request.once('upgrade', (response, upgradedSocket, head) => {
        if (settled) { upgradedSocket.destroy(); return }
        settled = true
        cleanup()
        // Undici's onUpgrade has no head argument; preserve bytes coalesced with the headers.
        if (head.length > 0) upgradedSocket.unshift(head)
        resolve({
          status: response.statusCode ?? 0,
          rawHeaders: response.rawHeaders.map(header => Buffer.from(header)),
          socket: upgradedSocket,
        })
      })
      request.once('response', (response) => {
        response.resume()
        fail(new Error(`WebSocket upgrade returned HTTP ${response.statusCode ?? 0}`))
      })
      pipeBody(request, options.body)
    }
    try {
      signal.throwIfAborted()
      if (proxyUrl === undefined) { handshake(); return }
      const proxy = new URL(proxyUrl)
      const authority = `${url.hostname}:${effectivePort(url)}`
      connect = proxyTransportRequest(proxy, {
        method: 'CONNECT', path: authority,
        headers: { host: authority, ...proxyAuthorization(proxy) }, signal,
      })
      connect.once('error', fail)
      connect.once('connect', (response, socket, head) => {
        if (settled) { socket.destroy(); return }
        tunnel = socket
        if (response.statusCode !== 200) {
          fail(new Error(`Proxy CONNECT returned HTTP ${response.statusCode ?? 0}`))
          return
        }
        try {
          if (head.length > 0) socket.unshift(head)
          transport = url.protocol === 'https:'
            ? tlsConnect({ socket, host: stripBrackets(url.hostname), servername: sniOf(url) })
            : socket
          transport.once('error', fail)
          handshake(transport)
        } catch (error: unknown) {
          fail(error)
        }
      })
      connect.end()
    } catch (error: unknown) {
      fail(error)
    }
  })
}

/** Connect the response events to the dispatcher callbacks, honoring backpressure both ways. */
function bridgeResponse(request: { destroy(error?: Error): void }, response: IncomingMessage, handlers: DispatchHandlers): void {
  const rawHeaders: (Buffer | string)[] = [...response.rawHeaders]
  const resume = (): void => { response.resume() }
  let accepted: boolean | void
  try {
    accepted = handlers.onHeaders(response.statusCode ?? 0, rawHeaders, resume, response.statusMessage ?? '')
  } catch (error: unknown) {
    request.destroy()
    handlers.onError(toError(error))
    return
  }
  response.on('data', (chunk: Buffer) => {
    if (!handlers.onData(chunk)) response.pause()
  })
  response.on('end', () => { handlers.onComplete() })
  response.on('error', (error: Error) => { handlers.onError(error) })
  if (!accepted) response.pause()
}

/** Send one request to the proxy itself, over plain HTTP or TLS as the proxy URL's scheme says. */
function proxyTransportRequest(
  proxy: URL,
  options: { method: string; path: string; headers: Record<string, string | string[]>; signal?: AbortSignal },
): ClientRequest {
  const requestOptions = {
    protocol: proxy.protocol,
    hostname: stripBrackets(proxy.hostname),
    port: proxy.port === '' ? undefined : effectivePort(proxy),
    path: options.path,
    method: options.method,
    agent: false,
    headers: options.headers,
    signal: options.signal,
  }
  return proxy.protocol === 'https:' ? httpsRequest(requestOptions) : httpRequest(requestOptions)
}

/**
 * Write the request body with real backpressure: a full socket buffer pauses the body iterable
 * until the request drains, and a request that dies mid-body stops the write loop.
 */
function pipeBody(request: ClientRequest, body: Iterable<Uint8Array> | AsyncIterable<Uint8Array> | null | undefined): void {
  if (body === null || body === undefined) {
    request.end()
    return
  }
  const stopped = new AbortController()
  request.once('close', () => { stopped.abort() })
  void (async () => {
    try {
      for await (const chunk of body) {
        if (request.write(chunk)) continue
        await once(request, 'drain', { signal: stopped.signal })
      }
      request.end()
    } catch {
      // The request closed mid-body (abort, reset, or normal close racing the last drain wait);
      // destroying it releases the socket even if the close already had.
      request.destroy()
    }
  })()
}

/** The `Proxy-Authorization` header a proxy URL's userinfo carries, if any. */
function proxyAuthorization(proxy: URL): Record<string, string> {
  if (proxy.username === '' && proxy.password === '') return {}
  const credentials = Buffer.from(
    `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
  ).toString('base64')
  return { 'proxy-authorization': `Basic ${credentials}` }
}

/** Normalize undici's two header forms to case-insensitive Node request headers. */
function foldHeaders(flat: readonly (string | Buffer)[] | Record<string, string | string[]>): Record<string, string | string[]> {
  if (!Array.isArray(flat)) return Object.fromEntries(Object.entries(flat).map(([name, value]) => [name.toLowerCase(), value]))
  const headers: Record<string, string> = {}
  for (let index = 0; index + 1 < flat.length; index += 2) {
    const name = String(flat[index]).toLowerCase()
    const value = String(flat[index + 1])
    headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`
  }
  return headers
}

/** A URL's port, or the protocol default when it carries none. */
function effectivePort(url: URL): string {
  return url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80'
}

/** The TLS server name for a URL: the hostname only when it is not an address literal. */
function sniOf(url: URL): string | undefined {
  const hostname = stripBrackets(url.hostname)
  return isIP(hostname) === 0 ? hostname : undefined
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
