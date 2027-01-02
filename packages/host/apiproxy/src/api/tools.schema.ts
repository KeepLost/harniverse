/**
 * Tool plan domain zod schemas (names derived from map keys:
 * toolsPlanRequestSchema / toolsPlanValueSchema).
 */

import { z } from 'zod'
import type { RequestPayload, ResponseValue } from './rpc-map.ts'
import type { Wire } from './rpc.schema.ts'
import { sessionIdSchema } from './sessions.schema.ts'

const memberMode = z.union([z.literal('disabled'), z.literal('demand'), z.literal('resident')])

/** One member override of a draft, as `tools.applyPlan` carries it. */
export const toolPlanOverrideSchema = z.object({
  id: z.string().min(1),
  mode: memberMode,
  native: z.boolean(),
})

/** A proposed change, as `tools.plan` previews and `tools.applyPlan` commits. */
export const toolPlanDraftSchema = z.object({
  template: z.string(),
  revision: z.number().int().min(1),
  catalog: z.string(),
  changeId: z.string().min(1),
  overrides: z.array(toolPlanOverrideSchema),
})

/** One member as the management view lists it. */
export const toolPlanMemberSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  module: z.string(),
  provider: z.string(),
  mode: memberMode,
  native: z.boolean(),
  available: z.boolean(),
  external: z.boolean(),
})

/** A preview or committed state of one session's plan. */
export const toolPlanViewSchema = z.object({
  revision: z.number().int().min(1),
  catalog: z.string(),
  template: z.string(),
  templates: z.array(z.string()),
  members: z.array(toolPlanMemberSchema),
  bytes: z.number().int().min(0),
  headerChanged: z.boolean(),
  running: z.boolean(),
})

/** tools.plan request payload. */
export const toolsPlanRequestSchema = z.object({
  sessionId: sessionIdSchema,
  draft: toolPlanDraftSchema.optional(),
}) satisfies z.ZodType<Wire<RequestPayload<'tools.plan'>>>

/** tools.plan response value. */
export const toolsPlanValueSchema = z.object({
  sessionId: sessionIdSchema,
  plan: toolPlanViewSchema.nullable(),
}) satisfies z.ZodType<Wire<ResponseValue<'tools.plan'>>>

/** tools.applyPlan request payload. */
export const toolsApplyPlanRequestSchema = z.object({
  sessionId: sessionIdSchema,
  draft: toolPlanDraftSchema,
}) satisfies z.ZodType<Wire<RequestPayload<'tools.applyPlan'>>>

/** tools.applyPlan response value. */
export const toolsApplyPlanValueSchema = z.object({
  sessionId: sessionIdSchema,
  plan: toolPlanViewSchema,
}) satisfies z.ZodType<Wire<ResponseValue<'tools.applyPlan'>>>
