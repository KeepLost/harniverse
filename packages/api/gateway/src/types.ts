/**
 * Carrier-independent Typert Gateway request, service, and error contracts.
 * @module @deepseek-ai/dsh-api-gateway/types
 */

import type { AuthenticationPrincipal } from '@deepseek-ai/dsh-authentication'

/** One Remote method request after a carrier has decoded its envelope. */
export interface InvokeRemoteRequest {
  /** Remote namespace selected by the generated descriptor. */
  readonly namespace: string
  /** Exported Service method name. */
  readonly method: string
  /** Named wire values; fields must exactly match the descriptor. */
  readonly args: Readonly<Record<string, unknown>>
  /** Carrier or direct-caller cancellation injected only into cancellation-aware methods. */
  readonly signal?: AbortSignal
  /** Authenticated network identity; absent only for trusted in-process callers. */
  readonly principal?: AuthenticationPrincipal
  /** Read-only headers of the HTTP request that carried the call; present when it arrived over HTTP. */
  readonly headers?: Readonly<Headers>
}

/**
 * Optional governance reviewer the Gateway consults once the declared
 * capability admitted an invocation. Governance only tightens: a reviewer
 * never grants what the capability check refused.
 */
export interface TypertGatewayReviewer {
  /**
   * Tighten one authenticated invocation and return what it produces.
   * `proceed` is the invocation itself, so a one-time credential is spent
   * exactly once: each `proceed` call validates the arguments and runs the
   * business method again, and a review that never calls it runs nothing.
   * @param request - the admitted invocation, carrying the read-only HTTP request headers when the call arrived over HTTP.
   * @param endpoint - canonical `<namespace>/<method>` Remote endpoint.
   * @param proceed - the rest of the invocation: argument validation, the business method call, and result validation.
   * @returns the invocation result, or the reviewer's own value when it runs nothing.
   * @throws {@link TypertGatewayError} with code `authorization-denied` when governance refuses the invocation;
   *   the Gateway returns it unchanged.
   */
  review(request: InvokeRemoteRequest, endpoint: string, proceed: () => Promise<unknown>): Promise<unknown>
}

/** Stable infrastructure and boundary failures emitted before or after business execution. */
export type TypertGatewayErrorCode =
  | 'ambiguous-endpoint'
  | 'arguments-invalid'
  | 'authorization-denied'
  | 'binding-invalid'
  | 'context-failed'
  | 'context-not-found'
  | 'context-unavailable'
  | 'definition-unavailable'
  | 'input-invalid'
  | 'invocation-unavailable'
  | 'lookup-failed'
  | 'lookup-not-found'
  | 'lookup-unavailable'
  | 'method-unavailable'
  | 'provider-mismatch'
  | 'result-invalid'
  | 'service-unavailable'
  | 'signature-invalid'

/** Host dispatcher consumed by Connection adapters. */
export interface TypertGateway {
  /**
   * Invoke one live Remote method without assuming a carrier or response envelope.
   * @param request - decoded endpoint and named wire arguments.
   * @returns the validated business result, or what the optional reviewer returns for the invocation.
   * @throws {@link TypertGatewayError} for dispatch, provider, boundary, and reviewer-refused invocations;
   *   lookup-policy and business errors retain identity.
   */
  invoke(request: InvokeRemoteRequest): Promise<unknown>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host dispatcher for Typert Remote calls. */
    typertGateway: TypertGateway
    /** Optional governance reviewer; the Gateway reads it with `ctx.get` on every invocation and never injects it. */
    typertGatewayReviewer?: TypertGatewayReviewer
  }
}
