/**
 * usage domain zod schemas (names derived from map keys: usageReadRequestSchema /
 * usageSummaryValueSchema). This folder stays free of host runtime imports, so the
 * ledger's page, scope, and stat bounds are stated here as they are in the
 * session-query service, which re-validates every request on its own terms.
 */

import { z } from 'zod'
import type { RequestPayload, ResponseValue } from './rpc-map.ts'
import type { Wire } from './rpc.schema.ts'
import type { UsageCumulativeSnapshot } from './usage.ts'
import { sessionIdSchema } from './sessions.schema.ts'

/** Largest accepted `usage.read` page size; mirrors `SESSION_QUERY_USAGE_MAX_LIMIT`. */
export const USAGE_READ_MAX_LIMIT = 5000

/** Largest accepted session scope of one usage read or summary; mirrors `SESSION_QUERY_USAGE_MAX_SESSIONS`. */
export const USAGE_SCOPE_MAX_SESSIONS = 500

/** Most group keys one summary names: one per dimension a family carries. */
export const USAGE_SUMMARY_MAX_KEYS = 9

/** Most stats one summary names: one per stat a family carries. */
export const USAGE_SUMMARY_MAX_STATS = 6

/** The opaque continuation of one ledger read. */
const usageCursorSchema = z.string().min(1)

const familySchema = z.enum(['llm', 'attempt', 'vendor', 'turn', 'tool'])

const sessionScopeSchema = z.array(sessionIdSchema).min(1).max(USAGE_SCOPE_MAX_SESSIONS)

const timeSchema = z.number().int().nonnegative()

/** usage.read request payload. */
export const usageReadRequestSchema = z.object({
  after: usageCursorSchema.optional(),
  limit: z.number().int().min(1).max(USAGE_READ_MAX_LIMIT).optional(),
  family: familySchema.optional(),
  sessionIds: sessionScopeSchema.optional(),
}).strict() satisfies z.ZodType<Wire<RequestPayload<'usage.read'>>>

const tokensShape = {
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
}

const totalsShape = {
  requests: z.number().int().nonnegative(),
  firstTime: z.number().nullable(),
  lastTime: z.number().nullable(),
}

const measureSchema = timeSchema.nullable()

/** The session lineage fields every ledger row carries. */
const lineageShape = {
  parentSessionId: sessionIdSchema.nullable(),
  origin: z.enum(['subagent', 'peer']).nullable(),
  delegationDepth: z.number().int().nullable(),
  agentProfile: z.string().nullable(),
}

/** The request parameters an `llm` row carries. */
const requestParamsSchema = z.object({
  maxTokens: z.number().int().nullable(),
  temperature: z.number().nullable(),
  stopSequences: z.array(z.string()).nullable(),
  reasoningEffort: z.string().nullable(),
})

/** One `llm` ledger row. */
export const usageLlmRowSchema = z.object({
  family: z.literal('llm'),
  sessionId: sessionIdSchema,
  seq: z.number().int().nonnegative(),
  time: z.number(),
  turn: z.number().int().nullable(),
  step: z.number().int().nullable(),
  kind: z.enum(['step', 'compaction', 'title']),
  provider: z.string(),
  model: z.string(),
  ...tokensShape,
  finish: z.string(),
  attempts: z.number().int().nonnegative(),
  retries: z.number().int().nonnegative(),
  ttftMs: measureSchema,
  decodeMs: measureSchema,
  durationMs: measureSchema,
  code: z.string(),
  status: z.number().int().nullable(),
  endpoint: z.string(),
  params: requestParamsSchema.nullable(),
  ...lineageShape,
})

/** One `attempt` ledger row. */
export const usageAttemptRowSchema = z.object({
  family: z.literal('attempt'),
  sessionId: sessionIdSchema,
  seq: z.number().int().nonnegative(),
  time: z.number(),
  turn: z.number().int(),
  step: z.number().int(),
  provider: z.string(),
  model: z.string(),
  api: z.string(),
  endpoint: z.string(),
  attempt: z.number().int().positive(),
  outcome: z.enum(['success', 'http-error', 'stream-error', 'transport-error', 'aborted']),
  status: z.number().int().nullable(),
  code: z.string(),
  durationMs: timeSchema,
  requestBytes: z.number().int().nonnegative(),
  retryAfterMs: measureSchema,
  ...lineageShape,
})

/** One `vendor` ledger row. */
export const usageVendorRowSchema = z.object({
  family: z.literal('vendor'),
  sessionId: sessionIdSchema,
  seq: z.number().int().nonnegative(),
  time: z.number(),
  turn: z.number().int().nullable(),
  step: z.number().int().nullable(),
  tool: z.string(),
  vendor: z.string(),
  requests: z.number().int().min(1),
  ok: z.boolean(),
  durationMs: measureSchema,
  callId: z.string().nullable(),
  ...lineageShape,
})

/** One `turn` ledger row. */
export const usageTurnRowSchema = z.object({
  family: z.literal('turn'),
  sessionId: sessionIdSchema,
  seq: z.number().int().nonnegative(),
  time: z.number(),
  turn: z.number().int(),
  step: z.null(),
  kind: z.enum(['start', 'end']),
  finish: z.string(),
  durationMs: measureSchema,
  ...lineageShape,
})

/** One `tool` ledger row. */
export const usageToolRowSchema = z.object({
  family: z.literal('tool'),
  sessionId: sessionIdSchema,
  seq: z.number().int().nonnegative(),
  time: z.number(),
  turn: z.number().int(),
  step: z.number().int(),
  tool: z.string(),
  callId: z.string(),
  ok: z.boolean(),
  durationMs: measureSchema,
  ...lineageShape,
})

/** usage.read response value. */
export const usageReadValueSchema = z.object({
  rows: z.array(z.discriminatedUnion('family', [
    usageLlmRowSchema, usageAttemptRowSchema, usageVendorRowSchema, usageTurnRowSchema, usageToolRowSchema,
  ])),
  deletions: z.array(z.object({ sessionId: sessionIdSchema, deletedAt: z.number() })),
  pendingSessions: z.number().int().nonnegative(),
  nextCursor: usageCursorSchema.optional(),
  restarted: z.literal(true).optional(),
}) satisfies z.ZodType<Wire<ResponseValue<'usage.read'>>>

const dimensionSchema = z.enum([
  'bucket', 'session', 'provider', 'model', 'endpoint', 'kind', 'finish', 'api', 'outcome', 'status', 'code', 'tool', 'vendor', 'ok',
])

const statSchema = z.enum(['ttftMs', 'decodeMs', 'durationMs', 'tokensPerSecond', 'inputTokens', 'outputTokens'])

const statSummarySchema = z.object({
  count: z.number().int().nonnegative(),
  min: z.number().nullable(),
  p50: z.number().nullable(),
  p95: z.number().nullable(),
  p99: z.number().nullable(),
  max: z.number().nullable(),
  mean: z.number().nullable(),
})

const statsSchema = z.object({
  ttftMs: statSummarySchema.optional(),
  decodeMs: statSummarySchema.optional(),
  durationMs: statSummarySchema.optional(),
  tokensPerSecond: statSummarySchema.optional(),
  inputTokens: statSummarySchema.optional(),
  outputTokens: statSummarySchema.optional(),
})

/** usage.summary grouped request payload. */
export const usageGroupedSummaryRequestSchema = z.object({
  family: familySchema,
  from: timeSchema.optional(),
  to: timeSchema.optional(),
  bucket: z.enum(['minute', 'hour', 'day']).optional(),
  by: z.array(dimensionSchema).max(USAGE_SUMMARY_MAX_KEYS).optional(),
  stats: z.array(statSchema).max(USAGE_SUMMARY_MAX_STATS).optional(),
  sessionIds: sessionScopeSchema.optional(),
}).strict()

/** usage.summary cumulative request payload. */
export const usageCumulativeSummaryRequestSchema = z.object({
  cumulative: z.literal(true),
}).strict()

/** usage.summary request payload. */
export const usageSummaryRequestSchema = z.union([
  usageGroupedSummaryRequestSchema,
  usageCumulativeSummaryRequestSchema,
]) satisfies z.ZodType<Wire<RequestPayload<'usage.summary'>>>

const groupShape = {
  bucket: z.string().optional(),
  sessionId: sessionIdSchema.optional(),
  ...totalsShape,
  stats: statsSchema.optional(),
}

const histogramSchema = z.object({
  boundaries: z.array(z.number()),
  counts: z.array(z.number().int().nonnegative()),
  count: z.number().int().nonnegative(),
  sum: z.number(),
})

/** usage.summary cumulative response value. */
export const usageCumulativeValueSchema = z.object({
  startTime: timeSchema,
  pendingSessions: z.number().int().nonnegative(),
  counters: z.object({
    requests: z.number().int().nonnegative(),
    attempts: z.number().int().nonnegative(),
    toolCalls: z.number().int().nonnegative(),
    turns: z.number().int().nonnegative(),
    vendorRequests: z.number().int().nonnegative(),
    ...tokensShape,
  }),
  histograms: z.object({
    ttftMs: histogramSchema,
    decodeMs: histogramSchema,
    durationMs: histogramSchema,
    inputTokens: histogramSchema,
    outputTokens: histogramSchema,
  }),
}) satisfies z.ZodType<Wire<Extract<ResponseValue<'usage.summary'>, UsageCumulativeSnapshot>>>

/** usage.summary response value. */
export const usageSummaryValueSchema = z.union([
  z.object({
    family: z.literal('llm'),
    rows: z.array(z.object({
      ...groupShape,
      provider: z.string().optional(),
      model: z.string().optional(),
      endpoint: z.string().optional(),
      kind: z.enum(['step', 'compaction', 'title']).optional(),
      finish: z.string().optional(),
      ...tokensShape,
    })),
    totals: z.object({ ...totalsShape, ...tokensShape, stats: statsSchema.optional() }),
    pendingSessions: z.number().int().nonnegative(),
  }),
  z.object({
    family: z.literal('attempt'),
    rows: z.array(z.object({
      ...groupShape,
      provider: z.string().optional(),
      model: z.string().optional(),
      endpoint: z.string().optional(),
      api: z.string().optional(),
      outcome: z.enum(['success', 'http-error', 'stream-error', 'transport-error', 'aborted']).optional(),
      status: z.number().int().nullable().optional(),
      code: z.string().optional(),
    })),
    totals: z.object({ ...totalsShape, stats: statsSchema.optional() }),
    pendingSessions: z.number().int().nonnegative(),
  }),
  z.object({
    family: z.literal('vendor'),
    rows: z.array(z.object({
      ...groupShape,
      tool: z.string().optional(),
      vendor: z.string().optional(),
      ok: z.boolean().optional(),
    })),
    totals: z.object({ ...totalsShape, stats: statsSchema.optional() }),
    pendingSessions: z.number().int().nonnegative(),
  }),
  z.object({
    family: z.literal('turn'),
    rows: z.array(z.object({
      ...groupShape,
      kind: z.enum(['start', 'end']).optional(),
      finish: z.string().optional(),
    })),
    totals: z.object({ ...totalsShape, stats: statsSchema.optional() }),
    pendingSessions: z.number().int().nonnegative(),
  }),
  z.object({
    family: z.literal('tool'),
    rows: z.array(z.object({
      ...groupShape,
      tool: z.string().optional(),
      ok: z.boolean().optional(),
    })),
    totals: z.object({ ...totalsShape, stats: statsSchema.optional() }),
    pendingSessions: z.number().int().nonnegative(),
  }),
  usageCumulativeValueSchema,
]) satisfies z.ZodType<Wire<ResponseValue<'usage.summary'>>>
