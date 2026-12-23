/** SQL of the usage ledger's two reads over the derived SQLite index. */

import type { DatabaseSync } from 'node:sqlite'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  SESSION_QUERY_USAGE_STATS_MAX_ROWS,
  SESSION_QUERY_USAGE_SUMMARY_MAX_ROWS,
  SessionQueryError,
  type NormalizedUsageRead,
  type NormalizedUsageSummary,
  type UsageAttemptOutcome,
  type UsageCursorPosition,
  type UsageBucket,
  type UsageDeletion,
  type UsageDimension,
  type UsageFamily,
  type UsageLlmKind,
  type UsageLlmTotals,
  type UsageRequestTotals,
  type UsageRow,
  type UsageStat,
  type UsageStatSummary,
  type UsageStats,
  type SessionUsageSummaryPage,
} from '@deepseek-ai/dsh-session-query'

/** The columns of `usage_rows` after `id`, in the order rows bind them and reads select them. */
export const USAGE_ROW_COLUMNS = [
  'family', 'session_id', 'seq', 'time', 'turn', 'step', 'kind', 'provider', 'model',
  'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens',
  'finish', 'attempts', 'retries', 'ttft_ms', 'decode_ms', 'duration_ms', 'code', 'status', 'endpoint',
  'api', 'attempt', 'outcome', 'request_bytes', 'retry_after_ms',
  'tool', 'vendor', 'requests', 'ok',
] as const

/** The columns every ledger row writes. */
interface UsageLeadRecord {
  id: number
  session_id: string
  seq: number
  time: number
}

/** A tombstone of a session whose rows left the ledger. */
interface UsageDeletedRecord {
  id: number
  family: 'deleted'
  session_id: string
  time: number
}

/** One stored row of `usage_rows`. */
type UsageStoredRow = UsageRowRecord | UsageDeletedRecord

/**
 * One stored ledger row as {@link USAGE_ROW_COLUMNS} reads it. A column the
 * row's family writes is present; the other families' columns are `null`.
 */
type UsageRowRecord = UsageLeadRecord
  & (
    | {
      family: 'llm'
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
      finish: string
      attempts: number
      retries: number
      ttft_ms: number | null
      decode_ms: number | null
      duration_ms: number | null
      code: string
      status: number | null
      endpoint: string
    }
    | {
      family: 'attempt'
      turn: number
      step: number
      provider: string
      model: string
      endpoint: string
      api: string
      attempt: number
      outcome: string
      status: number | null
      code: string
      duration_ms: number
      request_bytes: number
      retry_after_ms: number | null
    }
    | {
      family: 'vendor'
      turn: number | null
      step: number | null
      duration_ms: number | null
      tool: string
      vendor: string
      requests: number
      ok: number
    }
  )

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
      SELECT id, ${USAGE_ROW_COLUMNS.join(', ')}
      FROM usage_rows
      WHERE id > ? ${request.family === undefined ? '' : 'AND family = ?'} ${scoped ? `AND ${SCOPE_CONDITION}` : ''}
      ORDER BY id LIMIT ?
    `).all(...(request.family === undefined ? [afterId] : [afterId, request.family]), request.limit + 1) as unknown as UsageStoredRow[]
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
  switch (record.family) {
    case 'attempt':
      return {
        family: 'attempt',
        sessionId,
        seq: record.seq,
        time: record.time,
        turn: record.turn,
        step: record.step,
        provider: record.provider,
        model: record.model,
        api: record.api,
        endpoint: record.endpoint,
        attempt: record.attempt,
        outcome: record.outcome as UsageAttemptOutcome,
        status: record.status,
        code: record.code,
        durationMs: record.duration_ms,
        requestBytes: record.request_bytes,
        retryAfterMs: record.retry_after_ms,
      }
    case 'llm':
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
        finish: record.finish,
        ttftMs: record.ttft_ms,
        decodeMs: record.decode_ms,
        durationMs: record.duration_ms,
        code: record.code,
        status: record.status,
        endpoint: record.endpoint,
        attempts: record.attempts,
        retries: record.retries,
      }
    default:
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
        durationMs: record.duration_ms,
      }
  }
}

/**
 * Count the sessions that still wait for a model request to settle.
 * @param db - open derived index.
 * @returns sessions whose visible fold state holds an unsettled request.
 */
export function countPendingUsageSessions(db: DatabaseSync): number {
  const { pending } = db.prepare('SELECT COUNT(*) AS pending FROM sessions WHERE usage_pending = 1').get() as { pending: number }
  return pending
}

/** The select and group expression of each group key; `bucket` depends on the request's width. */
const GROUP_KEYS = {
  session: 'session_id AS sessionId',
  provider: 'provider',
  model: 'model',
  endpoint: 'endpoint',
  kind: 'kind',
  finish: 'finish',
  api: 'api',
  outcome: 'outcome',
  status: 'status',
  code: 'code',
  tool: 'tool',
  vendor: 'vendor',
  ok: 'ok',
} as const satisfies Record<Exclude<UsageDimension, 'bucket'>, string>

/** The column alias each group key is read under. */
const GROUP_ALIASES: Record<UsageDimension, string> = {
  bucket: '"bucket"',
  session: '"sessionId"',
  provider: '"provider"',
  model: '"model"',
  endpoint: '"endpoint"',
  kind: '"kind"',
  finish: '"finish"',
  api: '"api"',
  outcome: '"outcome"',
  status: '"status"',
  code: '"code"',
  tool: '"tool"',
  vendor: '"vendor"',
  ok: '"ok"',
}

const TOKEN_COLUMNS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const

const TOKEN_SQL: Record<(typeof TOKEN_COLUMNS)[number], string> = {
  inputTokens: 'input_tokens',
  outputTokens: 'output_tokens',
  cacheReadTokens: 'cache_read_tokens',
  cacheWriteTokens: 'cache_write_tokens',
  reasoningTokens: 'reasoning_tokens',
}

/** The request, token, and time measures of each family: an `attempt` is one request, a `vendor` row reports many. */
const MEASURES: Record<UsageFamily, string> = {
  llm: `COUNT(*) AS requests, ${TOKEN_COLUMNS.map(column => `COALESCE(SUM(${TOKEN_SQL[column]}), 0) AS ${column}`).join(', ')}, MIN(time) AS firstTime, MAX(time) AS lastTime`,
  attempt: 'COUNT(*) AS requests, MIN(time) AS firstTime, MAX(time) AS lastTime',
  vendor: 'COALESCE(SUM(requests), 0) AS requests, MIN(time) AS firstTime, MAX(time) AS lastTime',
}

/** The SQL value of one stat's sample; `NULL` for a row that carries none. */
const STAT_SAMPLES: Record<UsageStat, string> = {
  ttftMs: 'ttft_ms',
  decodeMs: 'decode_ms',
  durationMs: 'duration_ms',
  tokensPerSecond: 'CASE WHEN decode_ms > 0 THEN ROUND(output_tokens * 1000.0 / decode_ms, 3) END',
  inputTokens: 'input_tokens',
  outputTokens: 'output_tokens',
}

/**
 * One aggregate row: the measures of the request's family, then the group
 * keys it was grouped by. A group key is read by its column alias.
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

/** One summary group: its public row, and the key its stat samples collect under. */
interface GroupedRow {
  readonly key: string
  readonly row: Record<string, unknown>
}

/** The samples of each requested stat. */
type UsageSamples = Record<UsageStat, number[]>

/** The WHERE clause and bindings of one summary's family, time window, and session scope. */
function usageFilter(request: NormalizedUsageSummary, scoped: boolean): { filter: string; params: (string | number)[] } {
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
  return { filter: where.join(' AND '), params }
}

/** The select expressions of a summary's group keys. */
function groupKeySelects(request: NormalizedUsageSummary): string[] {
  return request.by.map(dimension => dimension === 'bucket'
    // Normalization refuses the `bucket` key without a width.
    // oxlint-disable-next-line typescript/no-non-null-assertion
    ? bucketExpression(request.bucket!)
    : GROUP_KEYS[dimension])
}

/** SQLite expression naming one UTC bucket of an epoch-millisecond `time`. */
function bucketExpression(bucket: UsageBucket): string {
  const format = bucket === 'minute' ? '%Y-%m-%dT%H:%M' : bucket === 'hour' ? '%Y-%m-%dT%H' : '%Y-%m-%d'
  return `strftime('${format}', time / 1000, 'unixepoch') AS bucket`
}

/** The key the samples of one group collect under: its key values, in key order. */
function sampleKey(by: readonly UsageDimension[], record: Record<string, unknown>): string {
  return JSON.stringify(by.map(dimension => record[GROUP_ALIASES[dimension].replaceAll('"', '')]))
}

/**
 * Summarize one family of the ledger over a time window.
 *
 * A request whose groups exceed {@link SESSION_QUERY_USAGE_SUMMARY_MAX_ROWS}
 * fails instead of returning a truncated answer: a reader that bills on these
 * totals must never mistake a cut for the whole. Stats are exact over the
 * window's rows, so a window with more rows than
 * {@link SESSION_QUERY_USAGE_STATS_MAX_ROWS} is refused the same way.
 * @param db - open derived index.
 * @param request - validated summary.
 * @param pendingSessions - sessions that still settle a model request.
 * @returns one row per group and the window totals.
 * @throws SessionQueryError `SESSION_QUERY_INVALID_FILTER` when the groups are too many or the stats would read too many rows.
 */
export function summarizeUsage(
  db: DatabaseSync,
  request: NormalizedUsageSummary,
  pendingSessions: number,
): SessionUsageSummaryPage {
  return withUsageScope(db, request.sessionIds, (scoped) => {
    const { filter, params } = usageFilter(request, scoped)
    const totals = totalsOf(
      db.prepare(`SELECT ${MEASURES[request.family]} FROM usage_rows WHERE ${filter}`).get(...params) as unknown as AggregateRow,
      request.family,
    )
    const groups = request.by.length === 0 ? [] : groupRows(db, request, filter, params)
    if (request.stats.length === 0) {
      return { family: request.family, rows: groups.map(group => group.row), totals, pendingSessions } as unknown as SessionUsageSummaryPage
    }
    const stats = readStats(db, request, filter, params, groups)
    return {
      family: request.family,
      rows: groups.map(group => ({ ...group.row, stats: statsOf(request.stats, groupSamples(stats.groups, group.key)) })),
      totals: { ...totals, stats: statsOf(request.stats, stats.window) },
      pendingSessions,
    } as unknown as SessionUsageSummaryPage
  })
}

/** The groups of one summary, in key order. */
function groupRows(db: DatabaseSync, request: NormalizedUsageSummary, filter: string, params: (string | number)[]): GroupedRow[] {
  const aliases = request.by.map(dimension => GROUP_ALIASES[dimension]).join(', ')
  const groups = db.prepare(`
    SELECT ${groupKeySelects(request).join(', ')}, ${MEASURES[request.family]}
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
  return groups.map(group => ({
    key: sampleKey(request.by, group),
    row: { ...groupKeysOf(request.by, group), ...totalsOf(group, request.family) },
  }))
}

/** The requested group keys of one summary row, each under its public name. */
function groupKeysOf(by: readonly UsageDimension[], group: AggregateRow): Record<string, unknown> {
  const keys: Record<string, unknown> = {}
  for (const dimension of by) {
    const value = group[GROUP_ALIASES[dimension].replaceAll('"', '')]
    if (dimension === 'session') {
      keys.sessionId = SessionId(value as string)
    } else if (dimension === 'ok') {
      keys.ok = value === 1
    } else {
      keys[dimension] = value
    }
  }
  return keys
}

/** The request and time totals of one aggregate row; token buckets ride only an `llm` aggregate. */
function totalsOf(record: AggregateRow, family: UsageFamily): UsageLlmTotals | UsageRequestTotals {
  const common = { requests: record.requests, firstTime: record.firstTime, lastTime: record.lastTime }
  if (family !== 'llm') return common
  return {
    ...common,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    cacheReadTokens: record.cacheReadTokens,
    cacheWriteTokens: record.cacheWriteTokens,
    reasoningTokens: record.reasoningTokens,
  }
}

/** One stat sample row: the group keys, then one column per requested stat. */
type SampleRow = Record<string, string | number | null>

/** The stat samples of one summary: over the window, and per group under the group's key. */
interface StatSamples {
  readonly window: UsageSamples
  readonly groups: ReadonlyMap<string, UsageSamples>
}

/**
 * Read the stat samples of one summary.
 * @param db - open derived index.
 * @param request - validated summary naming at least one stat.
 * @param filter - WHERE clause of the summary.
 * @param params - bindings of the clause.
 * @param groups - the summary's groups; each owns its sample list.
 * @returns the samples of each stat, over the window and per group.
 * @throws SessionQueryError `SESSION_QUERY_INVALID_FILTER` when the window holds more rows than the stat bound.
 */
function readStats(
  db: DatabaseSync,
  request: NormalizedUsageSummary,
  filter: string,
  params: (string | number)[],
  groups: readonly GroupedRow[],
): StatSamples {
  const columns = request.stats.map(stat => `${STAT_SAMPLES[stat]} AS "${stat}"`).join(', ')
  const samples = db.prepare(`
    SELECT ${[...groupKeySelects(request), columns].join(', ')}
    FROM usage_rows
    WHERE ${filter}
    LIMIT ?
  `).all(...params, SESSION_QUERY_USAGE_STATS_MAX_ROWS + 1) as unknown as SampleRow[]
  if (samples.length > SESSION_QUERY_USAGE_STATS_MAX_ROWS) {
    throw new SessionQueryError(
      `usage summary stats would read more than ${SESSION_QUERY_USAGE_STATS_MAX_ROWS} rows; narrow the time window`,
      'SESSION_QUERY_INVALID_FILTER',
    )
  }
  const window = sampleLists()
  const byGroup = new Map<string, UsageSamples>(groups.map(group => [group.key, sampleLists()] as const))
  for (const sample of samples) {
    // A request without group keys collects the window only.
    const group = groups.length === 0 ? undefined : groupSamples(byGroup, sampleKey(request.by, sample))
    for (const stat of request.stats) {
      // Every stat expression is numeric: a count, a duration in ms, or a rate.
      const value = sample[stat] as number | null
      if (value !== null) {
        window[stat].push(value)
        if (group !== undefined) group[stat].push(value)
      }
    }
  }
  return { window, groups: byGroup }
}

/** Empty sample lists; a stat the request did not name keeps its empty one. */
function sampleLists(): UsageSamples {
  return { ttftMs: [], decodeMs: [], durationMs: [], tokensPerSecond: [], inputTokens: [], outputTokens: [] }
}

/** The sample lists of one summary group. */
function groupSamples(groups: ReadonlyMap<string, UsageSamples>, key: string): UsageSamples {
  const samples = groups.get(key)
  /* v8 ignore next -- a sample row always carries the key of a group the same query grouped. */
  if (samples === undefined) throw new Error(`usage summary group ${key} owns no stat samples`)
  return samples
}

/** The nearest-rank distribution of each requested stat over its samples. */
function statsOf(stats: readonly UsageStat[], samples: UsageSamples): UsageStats {
  const result: Partial<Record<UsageStat, UsageStatSummary>> = {}
  for (const stat of stats) result[stat] = summarizeSamples([...samples[stat]].sort((left, right) => left - right))
  return result
}

/** The exact distribution of sorted samples; quantiles are nearest-rank. */
function summarizeSamples(sorted: readonly number[]): UsageStatSummary {
  const count = sorted.length
  if (count === 0) return { count: 0, min: null, p50: null, p95: null, p99: null, max: null, mean: null }
  const rank = (quantile: number): number => {
    const value = sorted[Math.max(0, Math.min(count - 1, Math.ceil(quantile * count) - 1))]
    /* v8 ignore next -- the index is clamped into the sorted samples. */
    if (value === undefined) throw new Error('usage stat rank is out of range')
    return value
  }
  const sum = sorted.reduce((total, value) => total + value, 0)
  return {
    count,
    min: rank(0),
    p50: rank(0.5),
    p95: rank(0.95),
    p99: rank(0.99),
    max: rank(1),
    mean: Math.round((sum / count) * 1000) / 1000,
  }
}
