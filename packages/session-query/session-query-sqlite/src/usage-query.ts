/** SQL of the usage ledger's two reads over the derived SQLite index. */

import type { DatabaseSync } from 'node:sqlite'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  SESSION_QUERY_USAGE_SUMMARY_MAX_ROWS,
  SessionQueryError,
  type NormalizedUsageRead,
  type NormalizedUsageSummary,
  type UsageCursorPosition,
  type SessionUsageSummaryPage,
  type UsageBucket,
  type UsageDeletion,
  type UsageDimension,
  type UsageLlmKind,
  type UsageLlmTotals,
  type UsageRow,
  type UsageVendorTotals,
} from '@deepseek-ai/dsh-session-query'

/**
 * One stored ledger row as {@link USAGE_ROW_COLUMNS} reads it: the columns of
 * the family that did not write the row are coalesced to their empty value, so
 * every field is present whatever the family.
 */
interface UsageRowRecord {
  id: number
  family: 'llm' | 'vendor' | 'deleted'
  session_id: string
  seq: number
  time: number
  turn: number | null
  step: number | null
  kind: string
  provider: string
  model: string
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  reasoning_tokens: number
  tool: string
  vendor: string
  requests: number
  ok: number
}

/** The read projection of `usage_rows`: absent family columns read as `''`, `0`, or the false outcome. */
const USAGE_ROW_COLUMNS = `
  id, family, session_id, seq, time, turn, step,
  COALESCE(kind, '') AS kind, COALESCE(provider, '') AS provider, COALESCE(model, '') AS model,
  COALESCE(input_tokens, 0) AS input_tokens, COALESCE(output_tokens, 0) AS output_tokens,
  COALESCE(cache_read_tokens, 0) AS cache_read_tokens, COALESCE(cache_write_tokens, 0) AS cache_write_tokens,
  COALESCE(reasoning_tokens, 0) AS reasoning_tokens,
  COALESCE(tool, '') AS tool, COALESCE(vendor, '') AS vendor, COALESCE(requests, 0) AS requests, COALESCE(ok, 0) AS ok
`

/** One page of the ledger. */
export interface UsageReadSlice {
  rows: UsageRow[]
  deletions: UsageDeletion[]
  /** Position after the last returned row; absent when the page reaches the ledger's end. */
  next: UsageCursorPosition | undefined
  /** The cursor named a ledger that no longer exists, so the page started at the first row. */
  restarted: boolean
}

const SCOPE_CONDITION = 'session_id IN (SELECT session_id FROM temp.usage_scope)'

/** The select, group, and order expression of every group key; `bucket` depends on the request's width. */
const GROUP_KEYS: Record<Exclude<UsageDimension, 'bucket'>, string> = {
  session: 'session_id AS sessionId',
  provider: 'provider',
  model: 'model',
  kind: 'kind',
  tool: 'tool',
  vendor: 'vendor',
  ok: 'ok',
}

const GROUP_ALIASES: Record<UsageDimension, string> = {
  bucket: '"bucket"',
  session: '"sessionId"',
  provider: '"provider"',
  model: '"model"',
  kind: '"kind"',
  tool: '"tool"',
  vendor: '"vendor"',
  ok: '"ok"',
}

const TOKEN_COLUMNS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const

/**
 * Read one page of ledger rows after a cursor.
 *
 * Rows come in ledger order whatever their event time. A cursor that names
 * another ledger restarts at the first row: rows keep their `(sessionId, seq)`
 * identity, so a reader that keys on it re-reads idempotently.
 * @param db - open derived index.
 * @param request - validated read.
 * @param epoch - identity of this ledger.
 * @returns the page and the position its continuation names.
 */
export function readUsageSlice(db: DatabaseSync, request: NormalizedUsageRead, epoch: string): UsageReadSlice {
  const restarted = request.after !== undefined && request.after.epoch !== epoch
  const afterId = request.after === undefined || restarted ? 0 : request.after.id
  return withUsageScope(db, request.sessionIds, (scoped) => {
    const records = db.prepare(`
      SELECT ${USAGE_ROW_COLUMNS}
      FROM usage_rows
      WHERE id > ? ${request.family === undefined ? '' : 'AND family = ?'} ${scoped ? `AND ${SCOPE_CONDITION}` : ''}
      ORDER BY id LIMIT ?
    `).all(...(request.family === undefined ? [afterId] : [afterId, request.family]), request.limit + 1) as unknown as UsageRowRecord[]
    const page = records.length > request.limit ? records.slice(0, request.limit) : records
    const last = page.at(-1)
    return {
      rows: page.flatMap(record => record.family === 'deleted' ? [] : [usageRowOf(record)]),
      deletions: page.flatMap(record => record.family === 'deleted'
        ? [{ sessionId: SessionId(record.session_id), deletedAt: record.time }]
        : []),
      next: records.length <= request.limit || last === undefined ? undefined : { epoch, id: last.id },
      restarted,
    }
  })
}

/** Run `run` with the connection-local session scope of one request loaded. */
function withUsageScope<T>(
  db: DatabaseSync,
  sessionIds: readonly SessionId[] | undefined,
  run: (scoped: boolean) => T,
): T {
  db.prepare('DELETE FROM temp.usage_scope').run()
  if (sessionIds !== undefined) {
    const insert = db.prepare('INSERT INTO temp.usage_scope (session_id) VALUES (?)')
    for (const id of sessionIds) insert.run(id)
  }
  return run(sessionIds !== undefined)
}

function usageRowOf(record: UsageRowRecord): UsageRow {
  const sessionId = SessionId(record.session_id)
  if (record.family === 'vendor') {
    return {
      family: 'vendor',
      sessionId,
      seq: record.seq,
      time: record.time,
      turn: record.turn,
      step: record.step,
      tool: record.tool,
      vendor: record.vendor,
      requests: record.requests,
      ok: record.ok === 1,
    }
  }
  return {
    family: 'llm',
    sessionId,
    seq: record.seq,
    time: record.time,
    turn: record.turn,
    step: record.step,
    kind: record.kind as UsageLlmKind,
    provider: record.provider,
    model: record.model,
    inputTokens: record.input_tokens,
    outputTokens: record.output_tokens,
    cacheReadTokens: record.cache_read_tokens,
    cacheWriteTokens: record.cache_write_tokens,
    reasoningTokens: record.reasoning_tokens,
  }
}

/**
 * Count the sessions that still wait for a model request to settle.
 * @param db - open derived index.
 * @returns sessions whose visible fold state holds an unsettled usage chunk.
 */
export function countPendingUsageSessions(db: DatabaseSync): number {
  const { pending } = db.prepare('SELECT COUNT(*) AS pending FROM sessions WHERE usage_pending = 1').get() as { pending: number }
  return pending
}

/** SQLite expression naming one UTC bucket of an epoch-millisecond `time`. */
function bucketExpression(bucket: UsageBucket): string {
  return bucket === 'hour'
    ? "strftime('%Y-%m-%dT%H', time / 1000, 'unixepoch') AS bucket"
    : "strftime('%Y-%m-%d', time / 1000, 'unixepoch') AS bucket"
}

/**
 * Summarize one family of the ledger over a time window.
 *
 * A request whose groups exceed {@link SESSION_QUERY_USAGE_SUMMARY_MAX_ROWS}
 * fails instead of returning a truncated answer: a reader that bills on these
 * totals must never mistake a cut for the whole.
 * @param db - open derived index.
 * @param request - validated summary.
 * @param pendingSessions - sessions that still settle a model request.
 * @returns one row per group and the window totals.
 * @throws SessionQueryError `SESSION_QUERY_INVALID_FILTER` when the groups are too many.
 */
export function summarizeUsage(
  db: DatabaseSync,
  request: NormalizedUsageSummary,
  pendingSessions: number,
): SessionUsageSummaryPage {
  return withUsageScope(db, request.sessionIds, (scoped) => {
    const where = ['family = ?']
    const params: Array<string | number> = [request.family]
    if (request.from !== undefined) {
      where.push('time >= ?')
      params.push(request.from)
    }
    if (request.to !== undefined) {
      where.push('time < ?')
      params.push(request.to)
    }
    if (scoped) where.push(SCOPE_CONDITION)
    const filter = where.join(' AND ')
    const measures = request.family === 'llm'
      ? `COUNT(*) AS requests, ${TOKEN_COLUMNS.map(column => `COALESCE(SUM(${columnSql(column)}), 0) AS ${column}`).join(', ')}, MIN(time) AS firstTime, MAX(time) AS lastTime`
      : 'COALESCE(SUM(requests), 0) AS requests, MIN(time) AS firstTime, MAX(time) AS lastTime'
    const totals = totalsOf(
      db.prepare(`SELECT ${measures} FROM usage_rows WHERE ${filter}`).get(...params) as unknown as AggregateRow,
      request.family,
    )
    if (request.by.length === 0) {
      return { family: request.family, rows: [], totals, pendingSessions } as SessionUsageSummaryPage
    }
    const keys = request.by.map(dimension => dimension === 'bucket'
      // Normalization refuses the `bucket` key without a width.
      // oxlint-disable-next-line typescript/no-non-null-assertion
      ? bucketExpression(request.bucket!)
      : GROUP_KEYS[dimension])
    const aliases = request.by.map(dimension => GROUP_ALIASES[dimension]).join(', ')
    const groups = db.prepare(`
      SELECT ${keys.join(', ')}, ${measures}
      FROM usage_rows
      WHERE ${filter}
      GROUP BY ${aliases}
      ORDER BY ${aliases}
      LIMIT ?
    `).all(...params, SESSION_QUERY_USAGE_SUMMARY_MAX_ROWS + 1) as unknown as AggregateRow[]
    if (groups.length > SESSION_QUERY_USAGE_SUMMARY_MAX_ROWS) {
      throw new SessionQueryError(
        `usage summary exceeds ${SESSION_QUERY_USAGE_SUMMARY_MAX_ROWS} groups; narrow the time window or the group keys`,
        'SESSION_QUERY_INVALID_FILTER',
      )
    }
    const rows = groups.map(group => ({ ...groupKeysOf(request.by, group), ...totalsOf(group, request.family) }))
    return { family: request.family, rows, totals, pendingSessions } as SessionUsageSummaryPage
  })
}

const COLUMN_SQL: Record<(typeof TOKEN_COLUMNS)[number], string> = {
  inputTokens: 'input_tokens',
  outputTokens: 'output_tokens',
  cacheReadTokens: 'cache_read_tokens',
  cacheWriteTokens: 'cache_write_tokens',
  reasoningTokens: 'reasoning_tokens',
}

function columnSql(column: (typeof TOKEN_COLUMNS)[number]): string {
  return COLUMN_SQL[column]
}

/** The requested group keys of one summary row, each under its public name. */
function groupKeysOf(by: readonly UsageDimension[], group: AggregateRow): Record<string, unknown> {
  const keys: Record<string, unknown> = {}
  for (const dimension of by) {
    const value = group[GROUP_ALIASES[dimension].replaceAll('"', '')]
    // The `session` key publishes the session id under its wire name.
    keys[dimension === 'session' ? 'sessionId' : dimension] = dimension === 'session'
      ? SessionId(value as string)
      : dimension === 'ok' ? value === 1 : value
  }
  return keys
}

/** The request and time totals of one aggregate row; token buckets ride only an `llm` aggregate. */
/**
 * One aggregate row: the measures of the request's family, then the group keys
 * it was grouped by. A group key is read by its column alias.
 */
type AggregateRow = {
  requests: number
  firstTime: number | null
  lastTime: number | null
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  [alias: string]: unknown
}

/** The request and time totals of one aggregate row; token buckets ride only an `llm` aggregate. */
function totalsOf(record: AggregateRow, family: NormalizedUsageSummary['family']): UsageLlmTotals | UsageVendorTotals {
  const common = { requests: record.requests, firstTime: record.firstTime, lastTime: record.lastTime }
  return family === 'vendor' ? common : {
    ...common,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    cacheReadTokens: record.cacheReadTokens,
    cacheWriteTokens: record.cacheWriteTokens,
    reasoningTokens: record.reasoningTokens,
  }
}
