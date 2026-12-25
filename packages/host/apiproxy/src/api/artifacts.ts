/**
 * Browser-safe artifact domain contract: paged reads of a spilled tool result
 * (what `artifact_read` reads on the model side) for a human viewer.
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RpcRequest, RpcResponse } from './rpc.ts'

/** One bounded page of an artifact's text. */
export interface ArtifactPageView {
  /** The page's text. */
  text: string
  /** Cursor of the next page; absent at the end of the artifact. */
  nextCursor?: string
}

/**
 * Human-facing artifact read. Authorizes through the session's live Agent;
 * the locator is the one a `tool/result` event carries.
 */
export interface ArtifactsApi {
  /** Read one bounded page of a spilled tool result. The page size is clamped to the store's maximum. */
  read(request: RpcRequest<{
    sessionId: SessionId
    /** Opaque locator from a tool result's artifact. */
    locator: string
    /** Opaque continuation cursor returned by a previous page; omitted for the first page. */
    cursor?: string
    /** Page character budget; omitted uses the store's default page size. */
    maxChars?: number
  }>, signal?: AbortSignal): Promise<RpcResponse<ArtifactPageView>>
}
