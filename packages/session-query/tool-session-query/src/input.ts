/**
 * Model argument schemas, normalization, and filter construction.
 *
 * @module @deepseek-ai/dsh-tool-session-query/input
 */

import {
  SessionId,
  type SessionEventType,
  type SessionId as SessionIdValue,
} from '@deepseek-ai/dsh-session'
import {
  SessionQueryError,
  type SessionAvailability,
  type SessionEventMetadataFilter,
  type SessionEventSurface,
  type SessionResultFilter,
} from '@deepseek-ai/dsh-session-query'

interface SessionFilterArgs {
  cwd?: string | null
  session_ids?: string[]
  created_at_from?: string
  created_at_to?: string
  parent_session_ids?: string[]
  include_root_sessions?: boolean
  availability?: SessionAvailability[]
}

/** Unified inspection request over one authorized session view. */
export interface SessionInspectArgs {
  session_id?: string
  view: 'summary' | 'messages' | 'history' | 'event' | 'lineage'
  limit?: number
  seq?: number
  before?: number
  after?: number
}

/** Literal `session_ids` entry that names the calling session. */
const CURRENT_SESSION = 'current'

/**
 * Model arguments for one search over sessions and their events. `query`
 * searches event content, `title` searches current session titles, and
 * neither lists sessions by their metadata.
 */
export interface SessionSearchArgs extends SessionFilterArgs {
  query?: string
  title?: string
  active_at_from?: string
  active_at_to?: string
  event_seq_from?: number
  event_seq_to?: number
  event_time_from?: string
  event_time_to?: string
  event_types?: string[]
  event_surfaces?: SessionEventSurface[]
}

interface EventFilterInput {
  readonly seqFrom?: number | undefined
  readonly seqTo?: number | undefined
  readonly timeFrom?: string | undefined
  readonly timeTo?: string | undefined
  readonly eventTypes?: string[] | undefined
  readonly surfaces?: SessionEventSurface[] | undefined
}

const sessionSearchParameters = {
  query: {
    type: 'string',
    description: 'Plain words over session content in any language: a session matches when its events hold any term, and sessions holding more terms rank first. Omit to list by the filters instead.',
  },
  title: {
    type: 'string',
    description: 'Full-text terms over current session titles. Lists session metadata only; not combinable with query or with exactly one session_ids entry.',
  },
  session_ids: {
    type: 'array',
    items: { type: 'string' },
    description: 'Optional session ids to restrict the search; the literal "current" names this session. Exactly one id lists every matching event of that session (the current session stops before the active step); several ids or none return each session\'s strongest match.',
  },
  cwd: {
    oneOf: [{ type: 'string' }, { type: 'null' }],
    description: 'Optional exact cwd filter. Omit to search all sessions; use null for sessions without a cwd.',
  },
  created_at_from: { type: 'string', description: 'Inclusive timezone-qualified ISO 8601 creation-time lower bound.' },
  created_at_to: { type: 'string', description: 'Inclusive timezone-qualified ISO 8601 creation-time upper bound.' },
  active_at_from: { type: 'string', description: 'Inclusive lower bound requiring at least one raw event of the session at or after this time.' },
  active_at_to: { type: 'string', description: 'Inclusive upper bound requiring at least one raw event of the session at or before this time.' },
  parent_session_ids: { type: 'array', items: { type: 'string' }, description: 'Optional direct parent session ids; the literal "current" names this session, so ["current"] lists the sessions whose direct parent is this one.' },
  include_root_sessions: { type: 'boolean', description: 'Include sessions with no parent in the parent filter.' },
  availability: {
    type: 'array',
    items: { type: 'string', enum: ['live', 'persisted'] },
    description: 'Require at least one selected source availability.',
  },
  event_seq_from: { type: 'integer', description: 'Inclusive event sequence lower bound.' },
  event_seq_to: { type: 'integer', description: 'Inclusive event sequence upper bound.' },
  event_time_from: { type: 'string', description: 'Inclusive timezone-qualified ISO 8601 event-time lower bound.' },
  event_time_to: { type: 'string', description: 'Inclusive timezone-qualified ISO 8601 event-time upper bound.' },
  event_types: { type: 'array', items: { type: 'string' }, description: 'Event types to include.' },
  event_surfaces: {
    type: 'array',
    items: { type: 'string', enum: ['current', 'shadowed', 'log-only'] },
    description: 'Event surfaces to include.',
  },
} as const

const targetSessionParameter = {
  session_id: { type: 'string', description: 'Target session id. Omit for the current session.' },
} as const

const messageTailParameters = {
  session_id: { type: 'string', description: 'Target session id. Omit for the current session.' },
  limit: { type: 'integer', description: 'Maximum finalized messages to return. Defaults to 10.' },
} as const

const logTailParameters = {
  session_id: { type: 'string', description: 'Target session id. Omit for the current session.' },
  limit: { type: 'integer', description: 'Maximum complete raw events to return. Defaults to 20.' },
} as const

const sessionInspectParameters = {
  session_id: { type: 'string', description: 'Target session id. Omit for the current session.' },
  view: {
    type: 'string',
    required: true,
    enum: ['summary', 'messages', 'history', 'event', 'lineage'],
    description: 'View to inspect: summary status, folded messages, raw history, one event, or lineage (which round replaced an event).',
  },
  limit: { type: 'integer', description: 'Maximum items for messages/history only. Defaults to 10 for messages and 20 for history; maximum 50.' },
  seq: { type: 'integer', description: 'Required for event; optional for lineage to name the round that replaced this event and the sources it cites. Omit for Session lineage.' },
  before: { type: 'integer', description: 'For event only, complete raw events before seq; maximum 50.' },
  after: { type: 'integer', description: 'For event only, complete raw events after seq; maximum 50.' },
} as const

function buildSessionFilters(args: SessionFilterArgs): SessionResultFilter[] {
  const filters: SessionResultFilter[] = []
  if (args.session_ids !== undefined) {
    assertNonEmptyArray('session_ids', args.session_ids)
    filters.push({ kind: 'id', values: args.session_ids.map(SessionId) })
  }
  const created = timestampRange('created_at', args.created_at_from, args.created_at_to)
  if (created !== undefined) filters.push({ kind: 'created-at', ...created })
  if (args.availability !== undefined) {
    assertNonEmptyArray('availability', args.availability)
    filters.push({ kind: 'availability', values: args.availability })
  }
  if (args.cwd !== undefined) filters.push({ kind: 'cwd', values: [args.cwd] })
  return filters
}

function buildActivityRange(
  args: Pick<SessionSearchArgs, 'active_at_from' | 'active_at_to'>,
): { from?: number; to?: number } | undefined {
  return timestampRange('active_at', args.active_at_from, args.active_at_to)
}

function materializeParentSessionIds(values: readonly string[] | undefined, callerId: string): SessionIdValue[] | undefined {
  if (values === undefined) return undefined
  assertNonEmptyArray('parent_session_ids', values)
  return [...new Set(values.map(id => SessionId(id === CURRENT_SESSION ? callerId : id)))]
}

function buildEventFilters(input: EventFilterInput): SessionEventMetadataFilter[] {
  const filters: SessionEventMetadataFilter[] = []
  const seq = sequenceRange(input.seqFrom, input.seqTo)
  if (seq.from !== undefined || seq.to !== undefined) filters.push({ kind: 'seq', ...seq })
  const time = timestampRange('time', input.timeFrom, input.timeTo)
  if (time !== undefined) filters.push({ kind: 'time', ...time })
  if (input.eventTypes !== undefined) {
    assertNonEmptyArray('event_types', input.eventTypes)
    filters.push({ kind: 'type', values: input.eventTypes as SessionEventType[] })
  }
  if (input.surfaces !== undefined) {
    assertNonEmptyArray('surfaces', input.surfaces)
    filters.push({ kind: 'surface', values: input.surfaces })
  }
  return filters
}

/**
 * Resolve the calling-session literal and drop duplicate ids.
 * @param ids - model-supplied session ids, if any.
 * @param callerId - the calling session's id.
 * @returns unique ids in first-appearance order, or undefined when none were supplied.
 */
function materializeSessionIds(ids: readonly string[] | undefined, callerId: string): string[] | undefined {
  if (ids === undefined) return undefined
  assertNonEmptyArray('session_ids', ids)
  return [...new Set(ids.map(id => id === CURRENT_SESSION ? callerId : id))]
}

/**
 * Refuse the term combinations that would make one search mean two things.
 * @param args - model-supplied search arguments.
 * @param sessionIds - resolved session ids, if any were supplied.
 */
function assertSearchCombination(
  args: Pick<SessionSearchArgs, 'query' | 'title'>,
  sessionIds: readonly string[] | undefined,
): void {
  if (args.query !== undefined && args.title !== undefined) {
    throw new SessionQueryError('session_search accepts query or title, not both', 'SESSION_QUERY_INVALID_FILTER')
  }
  if (args.title !== undefined && sessionIds?.length === 1) {
    throw new SessionQueryError(
      'session_search title lists sessions and cannot be combined with exactly one session_ids entry',
      'SESSION_QUERY_INVALID_FILTER',
    )
  }
}

function normalizeQuery(value: string): string {
  const query = value.trim().replace(/\s+/gu, ' ')
  if (query.length === 0) {
    throw new SessionQueryError(
      'session-search query must contain non-whitespace text',
      'SESSION_QUERY_INVALID_QUERY',
    )
  }
  if (query.includes('\0')) {
    throw new SessionQueryError(
      'session-search query must not contain NUL',
      'SESSION_QUERY_INVALID_QUERY',
    )
  }
  return query
}

function sequenceRange(
  from: number | undefined,
  to: number | undefined,
): { from?: number; to?: number } {
  if (from !== undefined) assertNonNegativeSafeInteger('sequence lower bound', from)
  if (to !== undefined) assertNonNegativeSafeInteger('sequence upper bound', to)
  if (from !== undefined && to !== undefined && from > to) {
    throw invalidRange('sequence', 'from must be less than or equal to to')
  }
  return {
    ...from === undefined ? {} : { from },
    ...to === undefined ? {} : { to },
  }
}

function timestampRange(
  name: string,
  from: string | undefined,
  to: string | undefined,
): { from?: number; to?: number } | undefined {
  if (from === undefined && to === undefined) return undefined
  const fromTimestamp = from === undefined ? undefined : parseIsoTimestamp(`${name}_from`, from)
  const toTimestamp = to === undefined ? undefined : parseIsoTimestamp(`${name}_to`, to)
  if (
    fromTimestamp !== undefined
    && toTimestamp !== undefined
    && compareTimestamps(fromTimestamp, toTimestamp) > 0
  ) {
    throw invalidRange(name, 'from must be less than or equal to to')
  }
  return {
    ...fromTimestamp === undefined ? {} : { from: timestampLowerBound(fromTimestamp) },
    ...toTimestamp === undefined ? {} : { to: timestampUpperBound(toTimestamp) },
  }
}

const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|([+-])(\d{2}):(\d{2}))$/

interface ExactTimestamp {
  readonly millisecond: number
  /** Canonical decimal digits strictly below one millisecond; no trailing zeroes. */
  readonly remainder: string
}

function parseIsoTimestamp(name: string, value: string): ExactTimestamp {
  const match = ISO_TIMESTAMP.exec(value)
  if (match === null) {
    throw invalidRange(name, 'must be an ISO 8601 timestamp with Z or a numeric offset')
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6] ?? 0)
  const offsetHour = Number(match[10] ?? 0)
  const offsetMinute = Number(match[11] ?? 0)
  if (
    month < 1 || month > 12
    || day < 1 || day > daysInMonth(year, month)
    || hour > 23 || minute > 59 || second > 59
    || offsetHour > 23 || offsetMinute > 59
  ) {
    throw invalidRange(name, 'must be a valid ISO 8601 timestamp')
  }
  const fraction = match[7] ?? ''
  const millisecondDigits = fraction.slice(0, 3).padEnd(3, '0')
  const normalized = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}`
    + `:${match[6] ?? '00'}.${millisecondDigits}${match[8]}`
  const timestamp = Date.parse(normalized)
  if (!Number.isSafeInteger(timestamp)) {
    throw invalidRange(name, 'must be a valid ISO 8601 timestamp')
  }
  return {
    millisecond: timestamp,
    remainder: fraction.slice(3).replace(/0+$/u, ''),
  }
}

function compareTimestamps(left: ExactTimestamp, right: ExactTimestamp): number {
  if (left.millisecond !== right.millisecond) {
    return left.millisecond < right.millisecond ? -1 : 1
  }
  const length = Math.max(left.remainder.length, right.remainder.length)
  for (let index = 0; index < length; index += 1) {
    const leftDigit = left.remainder[index] ?? '0'
    const rightDigit = right.remainder[index] ?? '0'
    if (leftDigit !== rightDigit) return leftDigit < rightDigit ? -1 : 1
  }
  return 0
}

function timestampLowerBound(timestamp: ExactTimestamp): number {
  return timestamp.remainder.length === 0
    ? timestamp.millisecond
    : nextUpFinite(timestamp.millisecond)
}

function timestampUpperBound(timestamp: ExactTimestamp): number {
  return timestamp.remainder.length === 0
    ? timestamp.millisecond
    : nextDownFinite(timestamp.millisecond + 1)
}

function nextUpFinite(value: number): number {
  if (value === 0) return Number.MIN_VALUE
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, value)
  const bits = view.getBigUint64(0)
  view.setBigUint64(0, value > 0 ? bits + 1n : bits - 1n)
  return view.getFloat64(0)
}

function nextDownFinite(value: number): number {
  if (value === 0) return -Number.MIN_VALUE
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, value)
  const bits = view.getBigUint64(0)
  view.setBigUint64(0, value > 0 ? bits - 1n : bits + 1n)
  return view.getFloat64(0)
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28
  return [4, 6, 9, 11].includes(month) ? 30 : 31
}

function invalidRange(name: string, detail: string): SessionQueryError {
  return new SessionQueryError(
    `session ${name} range ${detail}`,
    'SESSION_QUERY_INVALID_FILTER',
  )
}

function assertNonNegativeSafeInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new SessionQueryError(
      `${name} must be a non-negative safe integer`,
      'SESSION_QUERY_INVALID_FILTER',
    )
  }
}

function assertNonEmptyArray(name: string, values: readonly unknown[]): void {
  if (values.length === 0) {
    throw new SessionQueryError(
      `${name} must contain at least one value when supplied`,
      'SESSION_QUERY_INVALID_FILTER',
    )
  }
}

/** Model schemas and model-owned value normalization shared by tool operations. */
export const toolInput = {
  sessionSearchParameters,
  targetSessionParameter,
  messageTailParameters,
  logTailParameters,
  sessionInspectParameters,
  buildSessionFilters,
  materializeSessionIds,
  assertSearchCombination,
  buildActivityRange,
  materializeParentSessionIds,
  buildEventFilters,
  normalizeQuery,
  sequenceRange,
  assertNonNegativeSafeInteger,
}
