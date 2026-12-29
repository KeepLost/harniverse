/**
 * Host-minted continuation tokens for `session.search`. A token names the
 * request it belongs to, the provider page size the provider bound its own
 * cursor to, and the provider page plus leading rows where the next batch
 * resumes. The page is never the first provider page: a page holds at most
 * the page size, so the row past a full batch always lies on a later one.
 * Clients treat the token as opaque; the Host validates it before use.
 */

import { SessionSearchCursor } from '@deepseek-ai/dsh-session-query'
import type { SessionSearchCursor as SessionSearchProviderCursor } from '@deepseek-ai/dsh-session-query'
import { SESSION_SEARCH_RESULT_LIMIT, SESSION_SEARCH_TYPES } from './api/session-search.ts'

/** The request a continuation is bound to. */
export interface SessionSearchCursorRequest {
  query: string
  scope: keyof typeof SESSION_SEARCH_TYPES
  activeOnly: boolean
}

/** Where the next batch resumes inside the provider's ranked stream. */
export interface SessionSearchContinuation {
  /** Provider page size the request that minted the token learned. */
  limit: number
  /** Provider cursor of the page holding the next result. */
  provider: SessionSearchProviderCursor
  /** Rows of that page that precede the next result. */
  skip: number
}

interface CursorPayload extends SessionSearchCursorRequest, SessionSearchContinuation {
  version: 1
}

/**
 * Mint the continuation the next `session.search` batch sends back.
 * @param continuation - resume position inside the provider's ranked stream.
 * @param request - the request the continuation belongs to.
 * @returns the opaque wire cursor.
 */
export function encodeSessionSearchCursor(
  continuation: SessionSearchContinuation,
  request: SessionSearchCursorRequest,
): string {
  const payload: CursorPayload = { version: 1, ...request, ...continuation }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

/**
 * Validate a wire cursor against the request that carries it.
 * @param cursor - opaque cursor a previous response returned.
 * @param request - the current request.
 * @returns the resume position, or `undefined` when the cursor is malformed or belongs to another request.
 */
export function decodeSessionSearchCursor(
  cursor: string,
  request: SessionSearchCursorRequest,
): SessionSearchContinuation | undefined {
  let payload: unknown
  try {
    payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown
  } catch {
    // A cursor this Host never minted is not JSON; the caller reports it as invalid.
    return undefined
  }
  if (typeof payload !== 'object' || payload === null) return undefined
  const { version, query, scope, activeOnly, limit, skip, provider } = payload as Partial<CursorPayload>
  if (
    version !== 1
    || query !== request.query
    || scope !== request.scope
    || activeOnly !== request.activeOnly
    || limit === undefined
    || !Number.isSafeInteger(limit)
    || limit < 1
    || limit > SESSION_SEARCH_RESULT_LIMIT
    || skip === undefined
    || !Number.isSafeInteger(skip)
    || skip < 0
    || typeof provider !== 'string'
  ) return undefined
  return { limit, skip, provider: SessionSearchCursor(provider) }
}
