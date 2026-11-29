/**
 * Session expiry of a Streamable HTTP connection: how the SDK reports a server
 * that no longer knows the session it issued, what a request refused that way
 * reports, and the bounded wait for the connection that replaces the expired
 * one.
 *
 * @module
 */

import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'

/** Message fragment of a failed POST, as the Streamable HTTP transport reports it. */
const POST_FAILED = 'Error POSTing to endpoint'

/** Wording servers put in an HTTP 400 body when they no longer know the session. */
const SESSION_REJECTION = /session|not initialized/i

/** Message fragment of a refused event-stream GET; the SDK's own reconnect report carries it too. */
const STREAM_REFUSED = 'Failed to open SSE stream'

/** What a request the server refused for its session reports when no second attempt ran. */
const SESSION_EXPIRED_NOT_RUN = 'MCP server session expired; this call was not run. A new call may succeed after the client reconnects. State the server kept for the expired session may be lost.'

/**
 * Whether the server rejected a POST because it no longer knows the Streamable HTTP session. HTTP 404 is the
 * specified answer; HTTP 400 counts only when its body names the session, because servers also answer malformed
 * requests with 400.
 * @param error - SDK error reported for a connection that holds a session id.
 * @returns true when later requests can succeed only after a new `initialize`.
 */
export function sessionRejected(error: unknown): boolean {
  if (!(error instanceof StreamableHTTPError) || !error.message.includes(POST_FAILED)) return false
  if (error.code === 404) return true
  return error.code === 400 && SESSION_REJECTION.test(error.message)
}

/**
 * Whether the server refused the event-stream GET. The refusal does not say whether the session is alive: servers
 * without an event stream answer the GET of a live session with 404 or 400.
 * @param error - SDK error reported for a connection that holds a session id.
 * @returns true for a refused event-stream GET.
 */
export function eventStreamRefused(error: unknown): boolean {
  return error instanceof Error && error.message.includes(STREAM_REFUSED)
}

/**
 * The server refused a request because it no longer knows the session, so the request did not run.
 */
export class McpSessionRefused extends Error {
  /**
   * @param replacement - Resolves to whether the connection that replaces the refused one connected, once the first
   *   attempt to replace it ended.
   */
  constructor(readonly replacement: Promise<boolean>) {
    super(SESSION_EXPIRED_NOT_RUN)
    this.name = 'McpSessionRefused'
  }
}

/** The rejection the SDK reports for a request whose caller cancelled it. */
function cancellation(signal: AbortSignal): McpError {
  return signal.reason instanceof McpError ? signal.reason : new McpError(ErrorCode.RequestTimeout, String(signal.reason))
}

/**
 * Wait for the connection that replaces a refused one. The wait ends when the caller cancels the refused call or
 * after `timeoutMs`, whichever comes first.
 * @param refused - The first attempt's rejection.
 * @param signal - Cancellation of the refused call.
 * @param timeoutMs - Longest wait for the replacement connection.
 * @returns Whether the replacement connected; rejects with the cancellation as the SDK reports it.
 */
export async function replacementWithin(refused: McpSessionRefused, signal: AbortSignal, timeoutMs: number): Promise<boolean> {
  const outcome: PromiseWithResolvers<boolean> = Promise.withResolvers()
  const timer = setTimeout(() => { outcome.resolve(false) }, timeoutMs)
  timer.unref()
  const cancel = (): void => { outcome.reject(cancellation(signal)) }
  signal.addEventListener('abort', cancel, { once: true })
  // A listener added after the abort never runs.
  if (signal.aborted) cancel()
  void refused.replacement.then(outcome.resolve)
  try {
    return await outcome.promise
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}
