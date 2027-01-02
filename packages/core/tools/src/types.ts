/**
 * Durable Tool event vocabulary shared with type-only consumers.
 *
 * @module @deepseek-ai/dsh-tools/types
 */

import type { CallId } from '@deepseek-ai/dsh-llm/brand'
import type { ContentBlock } from '@deepseek-ai/dsh-llm/types'
import type { ToolUsage } from '@deepseek-ai/dsh-session/types'
import type { ToolPlanEventData } from './plan.ts'
// The plan's wire shapes travel through this type-only entry: the API
// contract the browser imports reads them without the host registry module.
export type { ToolPlanDraft, ToolPlanMemberView, ToolPlanOverride, ToolPlanSelection, ToolPlanView } from './plan.ts'

/** Payload recorded when one nested PTC Tool dispatch starts. */
export interface CodeDispatchStartEventData {
  rootCallId: CallId
  parentCallId: CallId
  subCallId: CallId
  name: string
  arguments: unknown
}

/** Payload recorded when one nested PTC Tool dispatch settles. */
export interface CodeDispatchEventData extends CodeDispatchStartEventData {
  isError: boolean
  content: ContentBlock[]
  /** The sub-call's report of the metered external service requests it consumed, when its tool made one. */
  usage?: ToolUsage
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * One sub-dispatch STARTING inside a `run_code` program: the parent
     * `run_code` call id, the deterministic sub-call id (`<parent>:code:<n>`,
     * numbered in submission order), and the tool `name` with its
     * JSON-normalized `arguments` — the exact value dispatched, normalized
     * BEFORE dispatch, so this append can never fail on payload shape.
     * Appended when the scheduler actually starts the call (not at
     * submission), so a start means the tool body pipeline was entered; a
     * call abandoned in the queue logs nothing. Log-only: `deriveMessages()`
     * ignores it; UIs use it for live per-sub-call running state and pair it
     * with `tool/code-dispatch` by `subCallId` (timing = the two events'
     * `time` fields).
     */
    'tool/code-dispatch-start': CodeDispatchStartEventData
    /**
     * One bridged sub-dispatch SETTLING: the pairing ids (matching the
     * `tool/code-dispatch-start` with the same `subCallId`), the tool `name`
     * with the same JSON-normalized `arguments`, and the sub-call's complete
     * model-facing outcome in `tool/result`'s own vocabulary
     * (`content` + `isError`), so UIs render a sub-call through the exact
     * code path that renders a native call. A sub-call whose tool reported
     * the external service requests it consumed carries that `usage` report
     * as well. Every started sub-call settles
     * with exactly one of these (abort included: the aborted pipeline result
     * is an `isError` outcome).
     * Log-only: `deriveMessages()` ignores it, so sub-calls never re-enter
     * model context; persistence and UIs get every call. Appended inside the
     * parent `run_code`'s execution (the bridge drains in-flight dispatches
     * before returning), so its execution-enclosure relation holds by
     * construction.
     */
    'tool/code-dispatch': CodeDispatchEventData
    /**
     * One session's tool plan as committed: the monotonic `revision`, the
     * `template` the selection was copied from (informational after the copy),
     * the `changeId` that produced it (an import is `import:<template>`), and
     * every `members` setting — tool `name`, `mode` (`disabled`, `demand`, or
     * `resident`), and whether `native` direct calls are accepted. The log is
     * the authority: a resumed or forked session restores its latest event
     * and never re-appends it, and a template edited later does not reach it.
     * Log-only: `deriveMessages()` ignores it; what the model saw is
     * reconstructable because the registry enforces the selection the event
     * records. Sessions composed without tool plan templates record none.
     */
    'tools/plan': ToolPlanEventData
    /** Log-only snapshot of SDK contracts delivered in successful model requests. */
    'tools/disclosures': { versions: Record<string, string> }
  }
}
