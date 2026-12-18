/**
 * The outbound gate: the one process-wide policy every send asks, and the scope of the run that
 * asks for the send.
 *
 * A transport consults the gate through {@link admit}, which runs the send at once while no policy
 * is set and otherwise runs it only once the policy allows the request. This module imports no
 * transport, which is what lets the transports ask the policy without an import cycle;
 * `./outbound.ts` is the public surface of the seam.
 * @module @deepseek-ai/dsh-http-proxy/admit
 */

import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Who a request is made for. A run that asks for a connection may be executing on behalf of a
 * remote instance, and an API call forwarded to the instance behind an SSH forward names that
 * final instance and the action it carries.
 */
export interface OutboundScope {
  /** An API call forwarded to the instance behind an SSH forward: the final instance and the action. */
  readonly forward?: { readonly instanceId: string; readonly action: string }
  /** The run asking for the connection executes on behalf of a remote instance. */
  readonly origin?: { readonly instanceId: string }
}

/** One request as the policy judges it: an HTTP request about to be sent to a URL, or a dial to a host and port. */
export type OutboundRequest =
  | { readonly kind: 'http'; readonly url: URL; readonly method: string; readonly scope?: OutboundScope }
  | { readonly kind: 'dial'; readonly host: string; readonly port: number; readonly scope?: OutboundScope }

/**
 * What the policy decided about one request. An allow may carry headers, which are set over the
 * headers of that one request; a later request of the same call, such as a redirect hop, asks again.
 */
export type OutboundDecision =
  | { readonly kind: 'allow'; readonly headers?: Readonly<Record<string, string>> }
  | { readonly kind: 'deny'; readonly reason: string; readonly detail: string }

/** The policy every send asks while one is set. Nothing is sent without its allow. */
export interface OutboundPolicy {
  /**
   * Judge one request.
   * @param request - the request about to be sent.
   * @returns the decision; a rejection denies the request as a denial does.
   */
  decide(request: OutboundRequest): Promise<OutboundDecision>
}

/** The refusal a send surfaces when the policy denies it. No byte of the request left the process. */
export class OutboundDeniedError extends TypeError {
  /** The policy's short reason for the refusal. */
  readonly reason: string
  /** The policy's explanation of the refusal. */
  readonly detail: string

  constructor(reason: string, detail: string) {
    super(`outbound request denied: ${detail === '' ? reason : `${reason} (${detail})`}`)
    this.name = 'OutboundDeniedError'
    this.reason = reason
    this.detail = detail
  }
}

/** The headers a request takes in either form the transports accept: flat `[name, value, …]` pairs, or a record. */
export type RequestHeaders = readonly (string | Buffer)[] | Record<string, string | string[]>

/** The headers an allow adds to the one request it judged; `undefined` when it adds none or nothing was asked. */
export type GrantedHeaders = Readonly<Record<string, string>> | undefined

/** The policy every send asks, or `undefined` while none is set. Process-wide, like the transport that asks it. */
let active: OutboundPolicy | undefined

/** The scope of the run each asynchronous context asks for its sends in. */
const scopes = new AsyncLocalStorage<OutboundScope>()

/**
 * The policy every send asks.
 * @returns the active policy, or `undefined` while none is set.
 */
export function outboundPolicy(): OutboundPolicy | undefined {
  return active
}

/**
 * Make `policy` the one every send asks.
 * @param policy - the policy to set, or `undefined` to set none.
 * @returns the policy that was set before.
 */
export function replaceOutboundPolicy(policy: OutboundPolicy | undefined): OutboundPolicy | undefined {
  const previous = active
  active = policy
  return previous
}

/**
 * The scope of the run the caller asks for its sends in.
 * @returns the scope the enclosing {@link runWithOutboundScope} established, or `undefined` outside one.
 */
export function currentOutboundScope(): OutboundScope | undefined {
  return scopes.getStore()
}

/**
 * Run `body` with `scope` as the scope of every send it asks for, across everything it awaits.
 * The scope holds inside `body` only: it is gone once `body` returns or throws, whether `body`
 * returned a value or a promise still pending.
 * @param scope - who the sends of `body` are made for.
 * @param body - the work whose sends carry the scope.
 * @returns what `body` returns.
 */
export function runWithOutboundScope<T>(scope: OutboundScope, body: () => T): T {
  return scopes.run(scope, body)
}

/**
 * One HTTP request as the policy judges it, carrying the scope of the run that asks for it.
 * @param url - the request target.
 * @param method - the request method.
 * @returns the request to hand to the policy.
 */
export function httpOutboundRequest(url: URL, method: string): OutboundRequest {
  const scope = scopes.getStore()
  return { kind: 'http', url, method, ...(scope === undefined ? {} : { scope }) }
}

/**
 * Ask the active outbound policy about `request` and run `send` only once the request is allowed.
 * With no policy set, `send` runs at once, in the caller's own tick. A denial rejects with the
 * {@link OutboundDeniedError} before `send` runs; a policy that fails to answer rejects with its
 * own failure, and one that answers with a shape outside {@link OutboundDecision} fails closed.
 * @param request - the request about to be sent.
 * @param send - what sends it; it receives the headers the allow adds, or `undefined`.
 * @returns what `send` returns: its own result at once while no policy is set, otherwise a promise.
 */
export function admit<T>(request: OutboundRequest, send: (granted: GrantedHeaders) => T): T | Promise<T> {
  const policy = active
  if (policy === undefined) return send(undefined)
  return policy.decide(request).then(decision => send(grantedOf(decision)))
}

/** The headers an allow adds to the request it judged; a denial is the refusal that stops the send. */
function grantedOf(decision: OutboundDecision): GrantedHeaders {
  switch (decision.kind) {
    case 'allow':
      return decision.headers
    case 'deny':
      throw new OutboundDeniedError(decision.reason, decision.detail)
    default:
      return assertNever(decision)
  }
}

/**
 * The headers of one request with the headers an allow granted set over them. A granted name
 * replaces the request's own spelling of that name instead of joining its value, so a header sent
 * twice is sent once, as the policy wrote it.
 * @param headers - the headers the request carries.
 * @param granted - the headers the allow adds, or `undefined`.
 * @returns the headers to send: `headers` itself when the allow adds none.
 */
export function mergeGrantedHeaders(headers: RequestHeaders, granted: GrantedHeaders): RequestHeaders {
  if (granted === undefined) return headers
  const grantedNames = new Set(Object.keys(granted).map(name => name.toLowerCase()))
  if (Array.isArray(headers)) {
    const flat: string[] = []
    for (let index = 0; index + 1 < headers.length; index += 2) {
      if (!grantedNames.has(String(headers[index]).toLowerCase())) flat.push(String(headers[index]), String(headers[index + 1]))
    }
    for (const [name, value] of Object.entries(granted)) flat.push(name, value)
    return flat
  }
  const kept = Object.entries(headers).filter(([name]) => !grantedNames.has(name.toLowerCase()))
  return Object.fromEntries([...kept, ...Object.entries(granted)])
}

/**
 * The options of one request with the headers an allow granted set over their headers.
 * @param options - the request options, among them `headers`.
 * @param granted - the headers the allow adds, or `undefined`.
 * @returns the options to send with: `options` itself when the allow adds none.
 */
export function mergeGrantedOptions<T extends { readonly headers: RequestHeaders }>(
  options: T,
  granted: GrantedHeaders,
): T {
  return granted === undefined ? options : { ...options, headers: mergeGrantedHeaders(options.headers, granted) }
}

/** Fail loudly when a closed union gains a member this code does not handle. */
function assertNever(value: never): never {
  throw new Error(`http-proxy: unexpected outbound decision ${JSON.stringify(value)}`)
}
