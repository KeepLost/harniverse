/**
 * Agent-plane presentation selector: the row an agent preset carries to say
 * which form of its tools the model sees.
 *
 * The tool registry itself stays on the host plane — the agent loop's
 * scheduler, the API proxy's presenters, and every tool plugin are all its
 * consumers, so it cannot move into a preset. What a preset CAN own is the
 * presentation: `ctx.tools.presentAs()` declares it for the mounting SCOPE,
 * which is the preset's standing mount, so the declaration covers every agent
 * joined to that preset and a PTC preset runs beside native ones in one
 * process. One row per composition, not one per session.
 *
 * `future` mode is the session-owned form: the row declares tool plan
 * templates (the registry projects each session's selection into the `tools`
 * SDK) and offers the plan as a creation choice. Templates are declared without waiting for
 * anything; a template that enables tools refuses a session on a deployment
 * with no restricted runtime. Which tools a session may call is enforced
 * by the registry from that session's own selection, not by this row.
 *
 * PTC needs a runtime, which is a host-plane service
 * ([`dsh-ptc-runtime-node`](../../../ptc-runtime/ptc-runtime-node/README.md)).
 * This row therefore waits for it rather than assuming it: a preset selecting
 * PTC against a deployment that composes no runtime fails at mount, named
 * in the preset's own activation audit, instead of at the first prompt.
 * @module @deepseek-ai/dsh-agent-tool-presentation
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ToolPresentationMode } from '@deepseek-ai/dsh-tools'
// Type-only: brings the `ctx.tools` Context merge into this program.
import type {} from '@deepseek-ai/dsh-tools'
// Type-only: brings the `ctx.agentPresets` Context merge into this program.
import type {} from '@deepseek-ai/dsh-agent-presets'
import type {} from '@deepseek-ai/dsh-agent-presets/types'
import type {} from '@deepseek-ai/dsh-session-projection'
import { z as zod } from 'zod'
import { DEFAULT_TOOL_PLAN, PLAN_TEMPLATES, TOOL_PLAN_CHOICE } from './plans.ts'

/** Cordis plugin name. */
export const name = 'tool-presentation'

/**
 * Required services. `ptcRuntime` is NOT listed: a `native` row must mount in
 * a deployment that composes no runtime, and the mode-dependent wait is
 * declared inside {@link apply} instead. `systemPrompt` is listed because the
 * `future` and PTC modes register prompt sections from this row's own scope.
 */
export const inject = ['tools', 'systemPrompt']

/** Plugin config. */
export interface Config {
  /**
   * The form this agent's model sees. `native` sends every visible schema,
   * `code` sends only `run_code` plus a generated SDK, `both` sends both,
   * `future` reaches tools through the `tools` SDK under a session-owned tool
   * plan (the deployment-wide `mode` of the tools row itself does not offer it).
   * Required rather than defaulted: the deployment default is what a preset
   * without this row already gets, so an omitted value would mean the row was
   * composed for nothing.
   */
  mode: ToolPresentationMode | 'future'
}

/** Runtime schema. */
export const Config: z<Config> = z.object({
  mode: z.union(['native', 'code', 'both', 'future'] as const).required(),
})

/**
 * Declare the tool presentation for every agent this composition covers.
 * @param ctx - the mounting composition's scope context (a preset's standing scope).
 * @param config - the selected presentation.
 */
export function apply(ctx: Context, config: Config): void {
  const mode = config.mode
  // `presentAs` is itself the effect — it registers through the calling
  // context and hands back that exact disposer — so the declaration unwinds
  // with this row without a second wrapper owning it.
  if (mode === 'native') {
    ctx.tools.presentAs('native')
    return
  }
  if (mode === 'future') {
    presentFuture(ctx)
    return
  }
  // The wait is the loud failure: an entry still pending on `ptcRuntime` is
  // what `dsh-agent-presets` reports as an unusable row, naming this id.
  ctx.inject(['ptcRuntime'], (runtimeCtx: Context) => {
    runtimeCtx.tools.presentAs(mode)
  })
}

/**
 * The session-owned form: templates for every agent under this scope, the
 * `tools` projection of each agent's selection, and the plan as a creation choice.
 * @param ctx - the mounting composition's scope context (a preset's standing scope).
 */
function presentFuture(ctx: Context): void {
  // Declared at once, whatever the deployment composes: every agent under
  // this scope is on a tool plan from its first moment, so a missing runtime
  // leaves it with no reachable tool rather than with every tool.
  // The registry projects each planned scope into the `tools` SDK itself.
  ctx.tools.presentPlans(PLAN_TEMPLATES)
  // The session header reads the plan's identity from the record, so a cold
  // session shows it as truthfully as a live one.
  ctx.inject(['sessionProjections'], (projectionCtx: Context) => {
    // The state is plain JSON (`null` until the session records a plan) so a
    // checkpoint stays lossless; the view turns that into `undefined`.
    projectionCtx.sessionProjections.register<'toolPlan', { readonly template: string; readonly revision: number } | null>({
      key: 'toolPlan',
      schema: zod.object({ template: zod.string(), revision: zod.number().int().min(1) }).optional(),
      init: () => null,
      apply: (state, event) => event.type === 'tools/plan' ? { template: event.data.template, revision: event.data.revision } : state,
      view: state => state ?? undefined,
      stateVersion: 1,
    })
  })
  // The roster is optional: without it no creation choice is offered and a
  // session starts on the default template.
  ctx.inject(['agentPresets'], (rosterCtx: Context) => {
    rosterCtx.agentPresets.declareChoice({
      id: TOOL_PLAN_CHOICE,
      label: 'Tool plan',
      default: DEFAULT_TOOL_PLAN,
      values: () => PLAN_TEMPLATES.map((template) => {
        const usable = template.requiresRuntime === false || ctx.get('ptcRuntime')?.supportsRestricted === true
        return {
          id: template.id,
          label: template.label,
          available: usable,
          ...usable ? {} : { unavailableReason: 'this host composes no PTC runtime with a restricted evaluation unit', hint: 'Load @deepseek-ai/dsh-ptc-runtime-node, or choose a plan that enables no tool.' },
        }
      }),
      apply: (agent, value) =>{  rosterCtx.tools.initializeToolPlan(agent, value) },
    })
  })
}
