/**
 * artifacts domain zod schemas: the paged-read request and value validators.
 */

import { z } from 'zod'
import type { RequestPayload, ResponseValue } from './rpc-map.ts'
import type { Wire } from './rpc.schema.ts'
import { sessionIdSchema } from './sessions.schema.ts'

/** Wire validator for one artifact page request. */
export const artifactsReadRequestSchema = z.object({
  sessionId: sessionIdSchema,
  locator: z.string().min(1),
  cursor: z.string().min(1).optional(),
  maxChars: z.number().int().positive().optional(),
}) satisfies z.ZodType<Wire<RequestPayload<'artifacts.read'>>>

/** Wire validator for one artifact page. */
export const artifactsReadValueSchema = z.object({
  text: z.string(),
  nextCursor: z.string().min(1).optional(),
}) satisfies z.ZodType<Wire<ResponseValue<'artifacts.read'>>>
