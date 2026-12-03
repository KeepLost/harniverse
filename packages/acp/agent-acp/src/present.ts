/**
 * How the tool calls of an external agent render: the registry knows no tool
 * by the names that agent uses, so the driver declares the presenters for
 * them in its preset's scope. They read what the driver recorded on each
 * result — the agent's own report of the call, with the diff it sent.
 * @module @deepseek-ai/dsh-agent-acp/present
 */

import type { FileDiff, ToolPresenters, ToolResultView } from '@deepseek-ai/dsh-tools'

/** What {@link AcpStepDriver} records on a finished call's result. */
interface Recorded {
  readonly title?: string
  readonly diffs?: readonly FileDiff[]
}

/**
 * Read the agent's report of a finished call.
 * @param meta - the result event's `meta`, as the driver recorded it.
 * @returns the report, or `undefined` for a result that carries none.
 */
export function recordedOf(meta: unknown): Recorded | undefined {
  if (typeof meta !== 'object' || meta === null) return undefined
  const recorded = (meta as { acp?: unknown }).acp
  return typeof recorded === 'object' && recorded !== null ? recorded : undefined
}

/** The presenters of an external agent's tool calls. */
export const EXTERNAL_TOOL_PRESENTERS: ToolPresenters = {
  presentResult: (_args, result): ToolResultView | undefined => {
    const recorded = recordedOf(result.meta)
    if (recorded === undefined) return undefined
    // An edit the agent reported is drawn as the diff it sent; anything else keeps its own text.
    const diffs = recorded.diffs ?? []
    if (diffs.length > 0) return { card: 'diff', title: recorded.title ?? 'External edit', diffs: [...diffs] }
    return recorded.title === undefined ? undefined : { card: 'generic', title: recorded.title }
  },
}
