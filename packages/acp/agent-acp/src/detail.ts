/**
 * The session header's qualifier for an ACP session: which external agent it
 * runs. The key belongs to the roster ([`dsh-agent-presets`](../../preset/agent-presets/README.md)),
 * which is what the header label reads after the preset's name; this row
 * keeps its value from the agent record the driver writes.
 * @module @deepseek-ai/dsh-agent-acp/detail
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-agent-presets/types'
import { z as zod } from 'zod'

/**
 * Install the `presetDetail` projection for as long as this row stands. The
 * value is the label of the agent the session's log last recorded; a session
 * whose log records none — one on another preset, or one that has not started
 * — contributes no detail.
 * @param ctx - the plugin's context.
 * @param labelOf - the label of one recorded agent name, or `undefined` when the row drives no such agent.
 */
export function installDetailProjection(ctx: Context, labelOf: (recorded: string) => string | undefined): void {
  ctx.inject(['sessionProjections'], (projectionCtx) => {
    projectionCtx.sessionProjections.register<'presetDetail', string | null>({
      key: 'presetDetail',
      schema: zod.string().optional(),
      init: () => null,
      apply: (state, event) => event.type === 'acp/agent' ? event.data.agent : state,
      view: state => state === null ? undefined : labelOf(state),
      stateVersion: 1,
    })
  })
}
