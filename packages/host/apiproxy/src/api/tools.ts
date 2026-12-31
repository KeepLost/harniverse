/**
 * Session tool plan methods: read one session's committed plan (or preview a
 * change) and commit a previewed change. The registry owns every rule — which
 * members exist, what a draft produces, when a commit conflicts — and this
 * surface only carries the view and the refusal across the wire.
 */

import type { ToolPlanDraft, ToolPlanView } from '@deepseek-ai/dsh-tools/types'
import type { RpcRequest, RpcResponse } from './rpc.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Session tool plan methods. */
export interface ToolsApi {
  /**
   * Read the committed tool plan of one attached session, or preview what a
   * draft would produce. Nothing is recorded. `plan` is `null` for a session
   * that runs without one.
   */
  plan(request: RpcRequest<{ sessionId: SessionId; draft?: ToolPlanDraft }>): Promise<RpcResponse<{
    sessionId: SessionId
    plan: ToolPlanView | null
  }>>

  /**
   * Commit a previewed draft as the session's next plan. A draft prepared
   * against an earlier revision or a changed tool catalog is refused as
   * `tools-plan-conflict`; retrying a committed change returns its result.
   */
  applyPlan(request: RpcRequest<{ sessionId: SessionId; draft: ToolPlanDraft }>): Promise<RpcResponse<{
    sessionId: SessionId
    plan: ToolPlanView
  }>>
}
