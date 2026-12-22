/**
 * Usage-ledger vocabulary shared by every provider of `ctx.sessionQuery`: the
 * wire shape of one metered request, the pure per-session fold that settles
 * session events into ledger rows, and request normalization for the ledger's
 * two reads. The ledger states what was consumed, when, by which session, and
 * through which service; what a request costs never rides here.
 *
 * @module @deepseek-ai/dsh-session-query/usage
 */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
// Type-only: declares the `tool/code-dispatch` event the ledger reads.
import type {} from '@deepseek-ai/dsh-tools'
import { SessionQueryError } from './config.ts'

/** Which metered service a ledger row is about: a model request, or the external requests one tool call made. */
export type UsageFamily = 'llm' | 'vendor'

/** Which kind of model request an `llm` row is. */
export type UsageLlmKind = 'step' | 'compaction' | 'title'

/** The five disjoint token buckets of one model request, in `TokenUsage` names; absent optional buckets are 0. */
export interface UsageTokens {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

/** One model request a session log records. `seq` is the event that settled it, so `(sessionId, seq)` identifies the row. */
export interface UsageLlmRow extends UsageTokens {
  readonly family: 'llm'
  readonly sessionId: SessionId
  readonly seq: number
  /** Wall-clock time (epoch ms) of the settling event. */
  readonly time: number
  /** Turn the request ran in; `null` for a compaction summary or a title request. */
  readonly turn: number | null
  /** Step the request ran in; `null` for a compaction summary or a title request. */
  readonly step: number | null
  readonly kind: UsageLlmKind
  /** Provider route that served the request; empty when the log recorded none. */
  readonly provider: string
  /** Model that served the request; empty when the log recorded none. */
  readonly model: string
}

/** One tool call's report of the external service requests it consumed. */
export interface UsageVendorRow {
  readonly family: 'vendor'
  readonly sessionId: SessionId
  /** Seq of the `tool/result` or `tool/code-dispatch` event that reported the requests. */
  readonly seq: number
  readonly time: number
  /** Turn and step the call ran in; `null` for a `run_code` sub-call, whose event records neither. */
  readonly turn: number | null
  readonly step: number | null
  /** Tool name; empty when its call event was not part of the indexed log. */
  readonly tool: string
  /** Id of the external service that served the requests. */
  readonly vendor: string
  /** How many requests that service served. */
  readonly requests: number
  /** Whether the call succeeded; a report normally exists only for a successful call. */
  readonly ok: boolean
}

/** One metered request, as the ledger reads it. */
export type UsageRow = UsageLlmRow | UsageVendorRow

/** A session whose ledger rows were removed with it. */
export interface UsageDeletion {
  readonly sessionId: SessionId
  /** When the session's rows were removed (epoch ms). */
  readonly deletedAt: number
}

/** Opaque continuation token of one ledger read. */
export type SessionUsageCursor = Branded<'SessionUsageCursor'>

/**
 * Brand an encoded provider cursor for the public usage contract.
 * @param value - opaque encoded cursor value.
 * @returns the same runtime string with usage-cursor identity.
 */
export function SessionUsageCursor(value: string): SessionUsageCursor {
  return value as SessionUsageCursor
}

/** Page size of a `readUsage` request that omits `limit`. */
export const SESSION_QUERY_USAGE_DEFAULT_LIMIT = 1000

/** Largest accepted `readUsage` page size. */
export const SESSION_QUERY_USAGE_MAX_LIMIT = 5000

/** Largest accepted session scope of one read or summary. */
export const SESSION_QUERY_USAGE_MAX_SESSIONS = 500

/** Largest number of groups one summary returns; a request that would exceed it fails instead of truncating. */
export const SESSION_QUERY_USAGE_SUMMARY_MAX_ROWS = 10_000

/** One usage chunk of a step that has not settled yet. */
export interface UsagePendingChunk {
  readonly seq: number
  readonly time: number
  readonly turn: number
  readonly step: number
  readonly tokens: UsageTokens
}

/**
 * The fold state one session carries between two indexing passes: its unsettled
 * usage chunk, the names of the tool calls whose result it has not read, and
 * the route its newest request header named.
 */
export interface UsageFoldState {
  readonly pendingChunk: UsagePendingChunk | null
  /** `callId` → tool name, as plain entries. */
  readonly openCalls: readonly (readonly [string, string])[]
  /** Provider route of the latest `request/header`; a usage chunk names no route of its own. */
  readonly route: UsageRoute | null
}

/** A provider route, as a request header names it. */
export interface UsageRoute {
  readonly provider: string
  readonly model: string
}

/** State of a session whose log was never folded. */
export const EMPTY_USAGE_FOLD_STATE: UsageFoldState = { pendingChunk: null, openCalls: [], route: null }

/** A per-session ledger fold over one contiguous run of events. */
export interface UsageFold {
  /**
   * Fold one event of the session log.
   * @param event - the next event in seq order.
   * @returns the rows the event settles.
   */
  push(event: SessionEvent): UsageRow[]
  /**
   * End one pass.
   * @param final - whether the log end is settled: a cold or idle session's open step never continues.
   * @returns the rows the pass end settles.
   */
  finish(final: boolean): UsageRow[]
  /** The state the next pass of this session starts from. */
  state(): UsageFoldState
}

function tokensOf(usage: TokenUsage): UsageTokens {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    reasoningTokens: usage.reasoningTokens ?? 0,
  }
}

/**
 * Create the ledger fold of one session.
 *
 * Events a fork copied from its parent (`seq` below `header.seedLength`) made
 * no request in this session and settle nothing. A step's usage chunk is one
 * request: it becomes a row when the step's `assistant/message` carries no
 * usage, when a later boundary or a newer chunk of the same step proves the
 * attempt closed, or when a settled log ends on it. A message that reports
 * usage is the row for its step instead.
 * @param header - session whose rows are minted.
 * @param state - state a previous pass of this session ended with.
 * @returns the fold to drive over the session's next events.
 */
export function createUsageFold(header: SessionHeader, state: UsageFoldState = EMPTY_USAGE_FOLD_STATE): UsageFold {
  const sessionId = header.id
  const seedLength = header.seedLength ?? 0
  let pending = state.pendingChunk === null ? null : { ...state.pendingChunk }
  const openCalls = new Map(state.openCalls)
  let route = state.route
  const settleChunk = (rows: UsageRow[]): void => {
    if (pending === null) return
    rows.push({
      family: 'llm', sessionId, seq: pending.seq, time: pending.time, turn: pending.turn, step: pending.step, kind: 'step',
      provider: route?.provider ?? '', model: route?.model ?? '', ...pending.tokens,
    })
    pending = null
  }
  return {
    push(event) {
      const rows: UsageRow[] = []
      if (event.seq < seedLength) return rows
      switch (event.type) {
        case 'request/header':
          route = { provider: event.data.header.config.provider, model: event.data.header.config.model }
          break
        case 'assistant/chunk':
          if (event.data.chunk.type !== 'usage') break
          // Adapters report at most one usage chunk per request, so a second
          // chunk for one step is a retried attempt: the earlier one is its own row.
          settleChunk(rows)
          pending = {
            seq: event.seq,
            time: event.time,
            turn: event.data.turn,
            step: event.data.step,
            tokens: tokensOf(event.data.chunk.usage),
          }
          break
        case 'assistant/message': {
          const { data } = event
          const sameStep = pending !== null && pending.turn === data.turn && pending.step === data.step
          if (data.usage !== undefined) {
            rows.push({
              family: 'llm', sessionId, seq: event.seq, time: event.time, turn: data.turn, step: data.step, kind: 'step',
              provider: data.message.source.provider, model: data.message.source.model, ...tokensOf(data.usage),
            })
          } else if (sameStep) {
            settleChunk(rows)
          }
          if (sameStep) pending = null
          break
        }
        case 'step/start':
          if (pending !== null && (pending.turn !== event.data.turn || pending.step !== event.data.step)) settleChunk(rows)
          break
        case 'step/end':
          if (pending !== null && pending.turn === event.data.turn && pending.step === event.data.step) settleChunk(rows)
          break
        case 'turn/start':
          if (pending !== null && pending.turn < event.data.turn) settleChunk(rows)
          break
        case 'turn/end':
          if (pending !== null && pending.turn <= event.data.turn) settleChunk(rows)
          break
        case 'compaction/summary':
          if (event.data.usage !== undefined) {
            rows.push({
              family: 'llm', sessionId, seq: event.seq, time: event.time, turn: null, step: null, kind: 'compaction',
              provider: event.data.provider, model: event.data.model, ...tokensOf(event.data.usage),
            })
          }
          break
        case 'session/title': {
          const { source, usage } = event.data
          if (usage !== undefined && source.kind === 'provider') {
            rows.push({
              family: 'llm', sessionId, seq: event.seq, time: event.time, turn: null, step: null, kind: 'title',
              provider: source.model?.provider ?? '', model: source.model?.model ?? '', ...tokensOf(usage),
            })
          }
          break
        }
        case 'tool/call':
          openCalls.set(event.data.callId, event.data.name)
          break
        case 'tool/result': {
          const { data } = event
          const callId = data.message.source.callId
          const tool = openCalls.get(callId)
          openCalls.delete(callId)
          if (data.usage !== undefined) {
            rows.push({
              family: 'vendor', sessionId, seq: event.seq, time: event.time, turn: data.turn, step: data.step,
              tool: tool ?? '', vendor: data.usage.vendor, requests: data.usage.requests,
              ok: data.message.content[0].isError !== true,
            })
          }
          break
        }
        case 'tool/code-dispatch':
          if (event.data.usage !== undefined) {
            rows.push({
              family: 'vendor', sessionId, seq: event.seq, time: event.time, turn: null, step: null,
              tool: event.data.name, vendor: event.data.usage.vendor, requests: event.data.usage.requests,
              ok: !event.data.isError,
            })
          }
          break
        default:
          break
      }
      return rows
    },
    finish(final) {
      const rows: UsageRow[] = []
      if (final) settleChunk(rows)
      return rows
    },
    state: () => ({ pendingChunk: pending === null ? null : { ...pending }, openCalls: [...openCalls], route }),
  }
}

/** A ledger read: rows after a cursor, optionally narrowed. */
export interface SessionUsageReadRequest {
  /** Continuation of an earlier read; absent starts at the first row. */
  after?: SessionUsageCursor
  /** Rows per page; at most {@link SESSION_QUERY_USAGE_MAX_LIMIT}, default {@link SESSION_QUERY_USAGE_DEFAULT_LIMIT}. */
  limit?: number
  /** Read one family only; absent reads both. */
  family?: UsageFamily
  /** Read these sessions only; at most {@link SESSION_QUERY_USAGE_MAX_SESSIONS}. */
  sessionIds?: readonly SessionId[]
}

/** One page of the ledger. */
export interface SessionUsageReadPage {
  readonly rows: readonly UsageRow[]
  readonly deletions: readonly UsageDeletion[]
  /** Sessions with an unsettled model request; their rows land on a later read. */
  readonly pendingSessions: number
  /** Continuation; absent when the ledger holds no further row. */
  readonly nextCursor?: SessionUsageCursor
  /** The cursor named a ledger that no longer exists, so this page started at the first row. */
  readonly restarted?: true
}

/** Time bucket of a summary group; buckets are UTC. */
export type UsageBucket = 'hour' | 'day'

/** A summary group key. `bucket` requires a `bucket` width. */
export type UsageDimension = 'bucket' | 'session' | 'provider' | 'model' | 'kind' | 'tool' | 'vendor' | 'ok'

/** A time-windowed summary of one family. */
export interface SessionUsageSummaryRequest {
  readonly family: UsageFamily
  /** Inclusive lower bound of the settling event's time (epoch ms). */
  readonly from?: number
  /** Exclusive upper bound of the settling event's time (epoch ms). */
  readonly to?: number
  readonly bucket?: UsageBucket
  /** Group keys, in row order; empty returns totals only. */
  readonly by?: readonly UsageDimension[]
  /** Summarize these sessions only; at most {@link SESSION_QUERY_USAGE_MAX_SESSIONS}. */
  readonly sessionIds?: readonly SessionId[]
}

/** Request and time totals of one `llm` group. */
export interface UsageLlmTotals extends UsageTokens {
  readonly requests: number
  readonly firstTime: number | null
  readonly lastTime: number | null
}

/** Request and time totals of one `vendor` group. */
export interface UsageVendorTotals {
  readonly requests: number
  readonly firstTime: number | null
  readonly lastTime: number | null
}

/** One `llm` group: the requested keys, then its totals. */
export type UsageLlmSummaryRow = UsageLlmTotals & {
  readonly bucket?: string
  readonly sessionId?: SessionId
  readonly provider?: string
  readonly model?: string
  readonly kind?: UsageLlmKind
}

/** One `vendor` group: the requested keys, then its totals. */
export type UsageVendorSummaryRow = UsageVendorTotals & {
  readonly bucket?: string
  readonly sessionId?: SessionId
  readonly tool?: string
  readonly vendor?: string
  readonly ok?: boolean
}

/** The summary of one family. */
export type SessionUsageSummary =
  | { readonly family: 'llm'; readonly rows: readonly UsageLlmSummaryRow[]; readonly totals: UsageLlmTotals }
  | { readonly family: 'vendor'; readonly rows: readonly UsageVendorSummaryRow[]; readonly totals: UsageVendorTotals }

/** The summary page of one request: one family's groups and totals, and how many sessions still settle a request. */
export type SessionUsageSummaryPage = SessionUsageSummary & {
  readonly pendingSessions: number
}

/** A decoded ledger position: the ledger a reader was in, and the last row id it saw there. */
export interface UsageCursorPosition {
  readonly epoch: string
  readonly id: number
}

/** A validated ledger read. `after` is absent for a read that starts at the first row. */
export interface NormalizedUsageRead {
  readonly after: UsageCursorPosition | undefined
  readonly limit: number
  readonly family: UsageFamily | undefined
  readonly sessionIds: readonly SessionId[] | undefined
}

/** A validated summary request. */
export interface NormalizedUsageSummary {
  readonly family: UsageFamily
  readonly from: number | undefined
  readonly to: number | undefined
  readonly bucket: UsageBucket | undefined
  readonly by: readonly UsageDimension[]
  readonly sessionIds: readonly SessionId[] | undefined
}

/**
 * Validate and default one ledger read.
 * @param request - the caller's read.
 * @returns the read a provider executes.
 * @throws SessionQueryError `SESSION_QUERY_INVALID_CURSOR`, `SESSION_QUERY_INVALID_LIMIT`, or `SESSION_QUERY_INVALID_FILTER`.
 */
export function normalizeUsageReadRequest(request: SessionUsageReadRequest): NormalizedUsageRead {
  const limit = request.limit ?? SESSION_QUERY_USAGE_DEFAULT_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > SESSION_QUERY_USAGE_MAX_LIMIT) {
    throw new SessionQueryError(
      `usage limit must be an integer between 1 and ${SESSION_QUERY_USAGE_MAX_LIMIT}`,
      'SESSION_QUERY_INVALID_LIMIT',
    )
  }
  return {
    after: request.after === undefined ? undefined : decodeUsageCursor(request.after),
    limit,
    family: request.family,
    sessionIds: normalizeUsageSessionIds(request.sessionIds),
  }
}

/**
 * Validate one summary request.
 * @param request - the caller's summary.
 * @returns the summary a provider executes, its group keys deduplicated in first-occurrence order.
 * @throws SessionQueryError `SESSION_QUERY_INVALID_FILTER`.
 */
export function normalizeUsageSummaryRequest(request: SessionUsageSummaryRequest): NormalizedUsageSummary {
  // The request type is a hint for callers, not a guarantee: a wire payload reaches here untyped.
  const families: readonly string[] = ['llm', 'vendor']
  if (!families.includes(request.family)) {
    throw new SessionQueryError('usage summary family must be "llm" or "vendor"', 'SESSION_QUERY_INVALID_FILTER')
  }
  const family = request.family
  const from = request.from ?? undefined
  const to = request.to ?? undefined
  if ((from !== undefined && !isTime(from)) || (to !== undefined && !isTime(to)) || (from !== undefined && to !== undefined && to < from)) {
    throw new SessionQueryError('usage summary bounds must be epoch milliseconds with "to" not before "from"', 'SESSION_QUERY_INVALID_FILTER')
  }
  const buckets: readonly string[] = ['hour', 'day']
  const requested = request.bucket
  if (requested !== undefined && !buckets.includes(requested)) {
    throw new SessionQueryError('usage summary bucket must be "hour" or "day"', 'SESSION_QUERY_INVALID_FILTER')
  }
  const bucket = requested
  const allowed: readonly UsageDimension[] = family === 'llm'
    ? ['bucket', 'session', 'provider', 'model', 'kind']
    : ['bucket', 'session', 'tool', 'vendor', 'ok']
  const by: UsageDimension[] = []
  for (const dimension of request.by ?? []) {
    if (!allowed.includes(dimension) || (dimension === 'bucket' && bucket === undefined)) {
      throw new SessionQueryError(
        `usage summary cannot group an "${family}" ledger by "${dimension}"${dimension === 'bucket' && bucket === undefined ? ' without a bucket width' : ''}`,
        'SESSION_QUERY_INVALID_FILTER',
      )
    }
    if (!by.includes(dimension)) by.push(dimension)
  }
  return { family, from, to, bucket, by, sessionIds: normalizeUsageSessionIds(request.sessionIds) }
}

function isTime(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

function normalizeUsageSessionIds(sessionIds: readonly SessionId[] | undefined): readonly SessionId[] | undefined {
  if (sessionIds === undefined) return undefined
  if (sessionIds.length > SESSION_QUERY_USAGE_MAX_SESSIONS || sessionIds.some(id => id.length === 0)) {
    throw new SessionQueryError(
      `usage sessionIds must list at most ${SESSION_QUERY_USAGE_MAX_SESSIONS} non-empty session ids`,
      'SESSION_QUERY_INVALID_FILTER',
    )
  }
  return [...new Set(sessionIds)]
}

/**
 * Decode one ledger position.
 * @param cursor - an opaque cursor an earlier read returned.
 * @returns the ledger identity and the last row id the reader has seen.
 * @throws SessionQueryError `SESSION_QUERY_INVALID_CURSOR` when the cursor is not a ledger position.
 */
export function decodeUsageCursor(cursor: SessionUsageCursor): UsageCursorPosition {
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch (error: unknown) {
    throw invalidUsageCursor(error)
  }
  const { version, epoch, id } = (typeof decoded === 'object' && decoded !== null ? decoded : {}) as Record<string, unknown>
  if (version !== 1 || typeof epoch !== 'string' || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) {
    throw invalidUsageCursor(new Error('cursor is not a usage ledger position'))
  }
  return { epoch, id }
}

/**
 * Encode one ledger position.
 * @param position - the ledger identity and the last row id the reader has seen.
 * @returns the opaque cursor a later read continues from.
 */
export function encodeUsageCursor(position: UsageCursorPosition): SessionUsageCursor {
  return SessionUsageCursor(Buffer.from(JSON.stringify({ version: 1, ...position }), 'utf8').toString('base64url'))
}

function invalidUsageCursor(cause: unknown): SessionQueryError {
  return new SessionQueryError('usage cursor is invalid', 'SESSION_QUERY_INVALID_CURSOR', { cause })
}
