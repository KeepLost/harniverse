/** Request normalization, parameterized predicates, and result presentation. */

import {
  SessionQueryError,
  materializeSessionEventResultFilters,
  materializeSessionResultFilters,
} from '@deepseek-ai/dsh-session-query'
import type {
  SessionAvailability,
  SessionEventMetadataFilter,
  SessionEventResultFilter,
  SessionEventSearchRequest,
  SessionFindRequest,
  SessionMatchMode,
  SessionResultFilter,
  SessionResultRange,
  SessionSearchCursor,
  SessionSearchRequest,
} from '@deepseek-ai/dsh-session-query'

/** Collision-free marker inserted before an FTS5 match by `highlight()`. */
export const FTS_HIGHLIGHT_START = '\uFDD0'
/** Collision-free marker inserted after an FTS5 match by `highlight()`. */
export const FTS_HIGHLIGHT_END = '\uFDD1'

/** Largest page size whose internal lookahead remains an exact SQLite integer binding. */
export const SQLITE_MAX_PAGE_LIMIT = Number.MAX_SAFE_INTEGER - 1

/** Portable host-parameter ceiling shared by predicate and statement builders. */
export const SQLITE_PORTABLE_VARIABLE_LIMIT = 32_766

/** Supported outer-predicate budget that keeps SQLite FTS5 MATCH usable. */
export const SQLITE_FTS5_OUTER_PREDICATE_LIMIT = 14

/**
 * Reject prospective SQLite binding growth beyond the portable ceiling.
 * @param count - binding count at the current construction boundary.
 */
export function assertPortableBindingCount(count: number): void {
  if (count > SQLITE_PORTABLE_VARIABLE_LIMIT) {
    throw new SessionQueryError(
      `session-search request exceeds SQLite's portable ${SQLITE_PORTABLE_VARIABLE_LIMIT}-variable limit; reduce filter values`,
      'SESSION_QUERY_INVALID_FILTER',
    )
  }
}

/**
 * Reject compiled outer predicates beyond the supported FTS5 planner budget.
 * @param count - predicate count including fixed statement predicates.
 */
export function assertFts5OuterPredicateCount(count: number): void {
  if (count > SQLITE_FTS5_OUTER_PREDICATE_LIMIT) {
    throw new SessionQueryError(
      `session-search request exceeds the supported SQLite FTS5 outer-predicate budget of ${SQLITE_FTS5_OUTER_PREDICATE_LIMIT}; reduce filters`,
      'SESSION_QUERY_INVALID_FILTER',
    )
  }
}

/** Limit defaults needed to normalize a search request. */
export interface QueryLimits {
  /** Page size used when the request omits one. */
  defaultLimit: number
  /** Largest accepted page size. */
  maxLimit: number
}

/** Normalized cross-session request. */
export interface NormalizedSessionRequest {
  kind: 'sessions'
  query: string
  sessionFilters: readonly SessionResultFilter[]
  eventFilters: readonly SessionEventMetadataFilter[]
  /** Present only when the caller requires every term inside one matching event. */
  match?: SessionMatchMode
  limit: number
  cursor?: SessionSearchCursor
}

/** Normalized session-discovery request. */
export interface NormalizedFindRequest {
  kind: 'find'
  title?: string
  sessionFilters: readonly SessionResultFilter[]
  activity?: SessionResultRange
  limit: number
  cursor?: SessionSearchCursor
}

/** Normalized within-session request. */
export interface NormalizedEventRequest {
  kind: 'events'
  sessionId: SessionEventSearchRequest['sessionId']
  query: string
  filters: readonly SessionEventMetadataFilter[]
  /** Present only when the caller requires every term inside one matching event. */
  match?: SessionMatchMode
  limit: number
  cursor?: SessionSearchCursor
}

/** Parameterized SQL predicate fragment. */
export interface SqlWhere {
  /** SQL without the leading `WHERE`. */
  sql: string
  /** Bindings in placeholder order. */
  params: Array<string | number>
  /** Number of compiled predicates in `sql`. */
  predicateCount: number
}

/**
 * Validate and canonicalize a cross-session request.
 * @param request - caller-provided query, filters, limit, and cursor.
 * @param limits - configured default and maximum page sizes.
 * @returns normalized request with explicit arrays and limit.
 */
export function normalizeSessionRequest(
  request: SessionSearchRequest,
  limits: QueryLimits,
): NormalizedSessionRequest {
  const sessionFilters = materializeSessionResultFilters(request.sessionFilters ?? [])
  const eventFilters = materializeMetadataFilters(request.eventFilters ?? [])
  const cursor = materializeCursor(request.cursor)
  const match = normalizeMatch(request.match)
  return {
    kind: 'sessions',
    query: normalizeQuery(request.query),
    sessionFilters,
    eventFilters,
    ...match === undefined ? {} : { match },
    limit: normalizeLimit(request.limit, limits),
    ...cursor === undefined ? {} : { cursor },
  }
}

/**
 * Validate and canonicalize a current-title and metadata discovery request.
 * @param request - caller-provided title, metadata, activity, limit, and cursor.
 * @param limits - configured default and maximum page sizes.
 * @returns normalized request with explicit filters and limit.
 */
export function normalizeFindRequest(
  request: SessionFindRequest,
  limits: QueryLimits,
): NormalizedFindRequest {
  const sessionFilters = materializeSessionResultFilters(request.sessionFilters ?? [])
  const activity = request.activity === undefined
    ? undefined
    : materializeActivityRange(request.activity)
  const cursor = materializeCursor(request.cursor)
  return {
    kind: 'find',
    ...request.title === undefined ? {} : { title: normalizeQuery(request.title) },
    sessionFilters,
    ...activity === undefined ? {} : { activity },
    limit: normalizeLimit(request.limit, limits),
    ...cursor === undefined ? {} : { cursor },
  }
}

/**
 * Validate and canonicalize a within-session request.
 * @param request - caller-provided target, query, filters, limit, and cursor.
 * @param limits - configured default and maximum page sizes.
 * @returns normalized request with an explicit filter array and limit.
 */
export function normalizeEventRequest(
  request: SessionEventSearchRequest,
  limits: QueryLimits,
): NormalizedEventRequest {
  if (typeof request.sessionId !== 'string') {
    throw new SessionQueryError('session-search session id must be text', 'SESSION_QUERY_INVALID_FILTER')
  }
  const filters = materializeMetadataFilters(request.filters ?? [])
  const cursor = materializeCursor(request.cursor)
  const match = normalizeMatch(request.match)
  return {
    kind: 'events',
    sessionId: request.sessionId,
    query: normalizeQuery(request.query),
    filters,
    ...match === undefined ? {} : { match },
    limit: normalizeLimit(request.limit, limits),
    ...cursor === undefined ? {} : { cursor },
  }
}

function normalizeMatch(value: SessionMatchMode | undefined): SessionMatchMode | undefined {
  // A caller can send any JSON here; narrow from `unknown` so the rejected
  // values stay reachable for the type checker too.
  const match: unknown = value
  if (match === undefined) return undefined
  if (match === 'all') return 'all'
  throw new SessionQueryError('session-search match must be "all"', 'SESSION_QUERY_INVALID_FILTER')
}

/**
 * Compile logical-session predicates against selected-document columns.
 * @param filters - validated ANDed logical-session clauses.
 * @returns parameterized SQL fragment and ordered bindings.
 */
export function buildSessionWhere(filters: readonly SessionResultFilter[]): SqlWhere {
  const clauses: string[] = []
  const params: Array<string | number> = []
  for (const filter of filters) {
    switch (filter.kind) {
      case 'id':
        addList(clauses, params, 'session_id', filter.values)
        break
      case 'cwd':
        addNullableList(clauses, params, 'cwd', filter.values)
        break
      case 'created-at':
        addRange(clauses, params, 'created_at', filter)
        break
      case 'parent':
        addNullableList(clauses, params, 'parent_session', filter.values)
        break
      case 'availability': {
        const availability = [...new Set(filter.values)]
        if (availability.length === 0) clauses.push('0')
        else if (availability.length === 1) {
          const value = availability[0] as SessionAvailability
          switch (value) {
            case 'live':
              clauses.push('live = 1')
              break
            case 'persisted':
              clauses.push('persisted = 1')
              break
            default:
              unknownAvailability(value)
          }
        }
        break
      }
      default:
        unknownFilter(filter)
    }
  }
  assertFts5OuterPredicateCount(clauses.length)
  return { sql: clauses.join(' AND '), params, predicateCount: clauses.length }
}

/**
 * Compile event metadata predicates against selected-document columns.
 * @param filters - validated ANDed event metadata clauses.
 * @returns parameterized SQL fragment and ordered bindings.
 */
export function buildEventWhere(filters: readonly SessionEventMetadataFilter[]): SqlWhere {
  const clauses: string[] = []
  const params: Array<string | number> = []
  for (const filter of filters) {
    switch (filter.kind) {
      case 'seq':
        addRange(clauses, params, 'seq', filter)
        break
      case 'time':
        addRange(clauses, params, 'time', filter)
        break
      case 'type':
        addList(clauses, params, 'type', filter.values)
        break
      case 'surface':
        addList(clauses, params, 'surface', filter.values)
        break
      default:
        unknownFilter(filter)
    }
  }
  assertFts5OuterPredicateCount(clauses.length)
  return { sql: clauses.join(' AND '), params, predicateCount: clauses.length }
}

/**
 * Compile an optional raw-event activity interval.
 * @param activity - validated inclusive raw-event time bounds.
 * @returns parameterized SQL fragment and ordered bindings.
 */
export function buildActivityWhere(activity: SessionResultRange | undefined): SqlWhere {
  if (activity === undefined) return { sql: '', params: [], predicateCount: 0 }
  const clauses: string[] = []
  const params: Array<string | number> = []
  addRange(clauses, params, 'time', activity)
  return { sql: clauses.join(' AND '), params, predicateCount: clauses.length }
}

/**
 * Quote caller text as FTS5 literals so query syntax remains inert data.
 * Whitespace-separated terms are quoted individually and joined with spaces:
 * FTS5 treats them as ANDed phrases instead of one adjacency-demanding
 * phrase, matching both adjacent and reordered term order.
 * @param query - normalized caller query with single-space separators.
 * @returns FTS5 expression of escaped literal phrases.
 */
export function quoteFtsData(query: string): string {
  return query.split(' ')
    .filter(term => term.length > 0)
    .map(term => quotePhrase([term]))
    .join(' ')
}

/**
 * Build the MATCH expression of the default relevance search.
 *
 * Every token of the folded caller query becomes one phrase on its own and
 * every whitespace-separated word becomes one phrase of its folded tokens, and
 * OR joins them all, so an event that holds any token matches. FTS5 weighs a
 * phrase by how few events contain it, so an event that holds a whole word
 * ranks above one that only scatters its tokens. The phrases keep the caller's
 * token forms: FTS5 stems them exactly as it stemmed the index.
 * @param query - normalized caller query with single-space separators.
 * @returns FTS5 expression of escaped literal phrases.
 */
export function relevanceExpression(query: string): string {
  const phrases = new Set<string>()
  for (const token of ngramFtsText(query).match(WORD_OR_NUMBER) ?? []) phrases.add(quotePhrase([token]))
  for (const word of query.split(' ')) {
    phrases.add(quotePhrase(ngramFtsText(word).split(' ').filter(part => part.length > 0)))
  }
  return [...phrases].join(' OR ')
}

function quotePhrase(terms: readonly string[]): string {
  return `"${terms.map(term => term.replaceAll('"', '""')).join(' ')}"`
}

/**
 * Remove reserved marker collisions before text enters FTS5 or MATCH.
 * @param text - extracted document text or normalized caller query.
 * @returns text with reserved noncharacters mapped to replacement characters.
 */
export function sanitizeFtsText(text: string): string {
  return text
    .replaceAll('\0', '\uFFFD')
    .replaceAll(FTS_HIGHLIGHT_START, '\uFFFD')
    .replaceAll(FTS_HIGHLIGHT_END, '\uFFFD')
}

/**
 * Script continua `unicode61` tokenizes as one whole token, making sub-word
 * CJK/kana/hangul queries miss unless they equal the entire run.
 */
const UNSPACED_SCRIPT_RUN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/gu

/**
 * ASCII identifier humps `unicode61` keeps inside one token: a lower-case
 * letter or digit before an upper-case letter (`renderLoginPage`), and the
 * last letter of an acronym run before a capitalized word (`XMLHttpRequest`).
 */
const CAMEL_HUMP = /([a-z0-9])([A-Z])|([A-Z]+)([A-Z][a-z])/gu

function splitIdentifierHumps(text: string): string {
  return text.replace(CAMEL_HUMP, (
    _match: string,
    lower: string | undefined,
    upper: string | undefined,
    acronym: string | undefined,
    head: string | undefined,
  ): string => lower === undefined ? `${acronym} ${head}` : `${lower} ${upper}`)
}

/**
 * One `unicode61` token: a contiguous run of letters and digits, such as
 * `p103`, `utf8`, or `第50页`.
 */
const WORD_OR_NUMBER = /[\p{L}\p{N}]+/gu

/** Letter and digit meeting inside one token. */
const LETTER_DIGIT_BOUNDARY = /(\p{L}\p{N})|(\p{N}\p{L})/u

/**
 * Follow every token that joins letters and digits with its parts.
 * `unicode61` keeps `p103` whole, so a query for the page number alone would
 * miss it; the whole token stays beside its parts, so an exact lookup of the
 * token is as selective as before.
 */
function emitWordNumberParts(text: string): string {
  if (!LETTER_DIGIT_BOUNDARY.test(text)) return text
  return text.replace(WORD_OR_NUMBER, (run: string): string => {
    if (!LETTER_DIGIT_BOUNDARY.test(run)) return run
    return [run, ...run.match(/[\p{L}]+|[\p{N}]+/gu) as string[]].join(' ')
  })
}

/**
 * Normalize text for both index and query sides of FTS5 `unicode61`: every
 * script continuum longer than two characters becomes space-joined overlapping
 * bigrams, so a two-character query matches inside longer runs and multi-word
 * queries match as contiguous bigram phrases. Runs of one or two characters
 * stay verbatim (they are already matchable tokens). Identifier humps become
 * word boundaries, so one part of a camel-case identifier matches on its own
 * and the whole identifier matches as the phrase of its parts. A token that
 * joins letters and digits is followed by those parts.
 * @param text - extracted document text or normalized caller query.
 * @returns sanitized text with split identifiers and bigram-separated script continua.
 */
export function ngramFtsText(text: string): string {
  return emitWordNumberParts(splitIdentifierHumps(sanitizeFtsText(text))).replace(UNSPACED_SCRIPT_RUN, (run) => {
    const characters = Array.from(run)
    if (characters.length <= 2) return run
    return Array.from({ length: characters.length - 1 }, (_, index) => characters.slice(index, index + 2).join(''))
      .join(' ')
  })
}

/**
 * Split index-side folded text into the literal terms a snippet window can
 * anchor on. Every folded term is a literal substring of the source prose:
 * a bigram spans two adjacent characters of its script continuum, an
 * identifier part is one hump of its word, and other scripts fold to themselves.
 * @param text - caller query already folded by {@link ngramFtsText}.
 * @returns non-empty folded terms in first-appearance order.
 */
export function ftsTermList(text: string): string[] {
  return text.split(' ').filter(term => term.length > 0)
}

/**
 * Build the stable normalized request identity stored in opaque cursors.
 * @param request - normalized request whose filter ordering is canonicalized.
 * @returns deterministic JSON identity for cursor binding.
 */
export function requestFingerprint(
  request: NormalizedSessionRequest | NormalizedEventRequest | NormalizedFindRequest,
): string {
  switch (request.kind) {
    case 'events':
      return JSON.stringify({
        scope: 'events',
        sessionId: request.sessionId,
        query: request.query,
        filters: canonicalFilters(request.filters),
        ...request.match === undefined ? {} : { match: request.match },
        limit: request.limit,
      })
    case 'find':
      return JSON.stringify({
        scope: 'find',
        ...request.title === undefined ? {} : { title: request.title },
        sessionFilters: canonicalFilters(request.sessionFilters),
        ...request.activity === undefined ? {} : { activity: request.activity },
        limit: request.limit,
      })
    case 'sessions':
      return JSON.stringify({
        scope: 'sessions',
        query: request.query,
        sessionFilters: canonicalFilters(request.sessionFilters),
        eventFilters: canonicalFilters(request.eventFilters),
        ...request.match === undefined ? {} : { match: request.match },
        limit: request.limit,
      })
  }
}

function materializeActivityRange(range: SessionResultRange): SessionResultRange {
  const [materialized] = materializeSessionEventResultFilters([{ kind: 'time', ...range }]) as [{
    kind: 'time'
    from?: number
    to?: number
  }]
  return {
    ...materialized.from === undefined ? {} : { from: materialized.from },
    ...materialized.to === undefined ? {} : { to: materialized.to },
  }
}

/**
 * Build a whitespace-normalized excerpt of source prose no longer than `maxChars`.
 * @param text - stored document text exactly as its session event carried it.
 * @param terms - folded query terms from {@link ftsTermList} used to place the window.
 * @param maxChars - maximum result length in Unicode code points.
 * @returns bounded plain-text snippet.
 */
export function makeSnippet(text: string, terms: readonly string[], maxChars: number): string {
  const characters = normalizeWhitespace(text)
  const readable = characters.join('')
  if (characters.length <= maxChars) return readable
  if (maxChars === 1) return '…'
  const matchedIndex = Math.min(locateTerm(characters, terms), characters.length - 1)
  let start = Math.max(0, matchedIndex - Math.floor(maxChars / 3))
  const prefix = start > 0 ? '…' : ''
  let suffix = '…'
  let contentLength = maxChars - prefix.length - suffix.length
  if (contentLength < 1) {
    start = matchedIndex
    suffix = ''
    contentLength = maxChars - prefix.length - suffix.length
  } else if (matchedIndex >= start + contentLength) {
    start = matchedIndex - contentLength + 1
  }
  let end = Math.min(characters.length, start + contentLength)
  if (end === characters.length) {
    suffix = ''
    contentLength = maxChars - prefix.length
    start = Math.max(0, end - contentLength)
  }
  end = Math.min(characters.length, start + contentLength)
  return `${prefix}${characters.slice(start, end).join('')}${suffix}`
}

function normalizeWhitespace(text: string): string[] {
  return Array.from(text.replace(/\s+/gu, ' ').trim())
}

/**
 * Characters on which {@link foldCharacter} is plain ASCII lowercasing or the
 * identity: ASCII, CJK ideographs, and CJK symbols and punctuation.
 */
const SELF_FOLDING = /^[\u0000-\u007f\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]*$/u

/** Fold a whole document for the excerpt comparison without visiting every character. */
function foldCharacters(characters: readonly string[]): string {
  const source = characters.join('')
  return SELF_FOLDING.test(source) ? source.toLowerCase() : characters.map(foldCharacter).join('')
}

/**
 * Fold one character the way the excerpt window compares text: lowercase and
 * strip diacritics, but only while the result stays a single code point so
 * folded positions keep addressing the source characters.
 */
function foldCharacter(character: string): string {
  const lowered = character.toLowerCase()
  if (Array.from(lowered).length !== 1) return character
  const stripped = lowered.normalize('NFD').replace(/\p{M}/gu, '')
  return Array.from(stripped).length === 1 ? stripped : lowered
}

/**
 * Position the excerpt window on the earliest folded term occurrence. The
 * anchor is approximate by contract: `unicode61` equivalences this comparison
 * does not reproduce fall back to the start of the document.
 */
function locateTerm(characters: readonly string[], terms: readonly string[]): number {
  const folded = foldCharacters(characters)
  let earliest: number | undefined
  for (const term of terms) {
    const needle = Array.from(term).map(foldCharacter).join('')
    const index = folded.indexOf(needle)
    if (index >= 0 && (earliest === undefined || index < earliest)) earliest = index
  }
  // Folding preserves one code point per source character, so a hit lands on a
  // code-point boundary and its prefix length is the source character index.
  return earliest === undefined ? 0 : Array.from(folded.slice(0, earliest)).length
}

function normalizeQuery(value: string): string {
  if (typeof value !== 'string') {
    throw new SessionQueryError('session-search query must be text', 'SESSION_QUERY_INVALID_QUERY')
  }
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

function materializeCursor(cursor: SessionSearchCursor | undefined): SessionSearchCursor | undefined {
  if (cursor === undefined) return undefined
  if (typeof cursor !== 'string') {
    throw new SessionQueryError('session-search cursor must be text', 'SESSION_QUERY_INVALID_CURSOR')
  }
  return cursor
}

function materializeMetadataFilters(
  filters: readonly SessionEventMetadataFilter[],
): SessionEventMetadataFilter[] {
  const candidates: readonly SessionEventResultFilter[] = filters
  for (const filter of candidates) {
    switch (filter.kind) {
      case 'seq':
      case 'time':
      case 'type':
      case 'surface':
        break
      case 'text':
        throw new SessionQueryError(
          'session-search metadata filters do not accept text clauses',
          'SESSION_QUERY_INVALID_FILTER',
        )
      default:
        unknownFilter(filter)
    }
  }
  return materializeSessionEventResultFilters(filters) as SessionEventMetadataFilter[]
}

function normalizeLimit(value: number | undefined, limits: QueryLimits): number {
  const limit = value ?? limits.defaultLimit
  const maxLimit = Math.min(limits.maxLimit, SQLITE_MAX_PAGE_LIMIT)
  if (
    !Number.isSafeInteger(limit)
    || limit < 1
    || limit > maxLimit
  ) {
    throw new SessionQueryError(
      `session-search limit must be an integer between 1 and ${maxLimit}`,
      'SESSION_QUERY_INVALID_LIMIT',
    )
  }
  return limit
}

function addList(
  clauses: string[],
  params: Array<string | number>,
  column: string,
  values: readonly (string | number)[],
): void {
  if (values.length === 0) {
    clauses.push('0')
    return
  }
  clauses.push(`${column} IN (${appendListBindings(params, values)})`)
}

function addNullableList(
  clauses: string[],
  params: Array<string | number>,
  column: string,
  values: readonly (string | null)[],
): void {
  if (values.length === 0) {
    clauses.push('0')
    return
  }
  const concrete = values.filter((value): value is string => value !== null)
  const parts: string[] = []
  if (concrete.length > 0) {
    parts.push(`${column} IN (${appendListBindings(params, concrete)})`)
  }
  if (values.includes(null)) parts.push(`${column} IS NULL`)
  clauses.push(`(${parts.join(' OR ')})`)
}

function addRange(
  clauses: string[],
  params: Array<string | number>,
  column: string,
  range: { from?: number; to?: number },
): void {
  if (range.from !== undefined) {
    assertPortableBindingCount(params.length + 1)
    clauses.push(`CAST(${column} AS INTEGER) >= ?`)
    params.push(range.from)
  }
  if (range.to !== undefined) {
    assertPortableBindingCount(params.length + 1)
    clauses.push(`CAST(${column} AS INTEGER) <= ?`)
    params.push(range.to)
  }
}

function appendListBindings(
  params: Array<string | number>,
  values: readonly (string | number)[],
): string {
  assertPortableBindingCount(params.length + values.length)
  for (const value of values) params.push(value)
  return values.map(() => '?').join(', ')
}

function canonicalFilters(filters: readonly (SessionResultFilter | SessionEventMetadataFilter)[]): unknown[] {
  return filters.map((filter) => {
    if ('values' in filter) {
      return { ...filter, values: [...filter.values].sort(compareNullable) }
    }
    return {
      kind: filter.kind,
      from: filter.from ?? null,
      to: filter.to ?? null,
    }
  }).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

function compareNullable(a: string | null, b: string | null): number {
  if (a === b) return 0
  if (a === null) return -1
  if (b === null) return 1
  return a.localeCompare(b)
}

function unknownAvailability(value: never): never {
  throw new SessionQueryError(
    `session availability filter contains unknown value "${String(value)}"`,
    'SESSION_QUERY_INVALID_FILTER',
  )
}

function unknownFilter(filter: never): never {
  const kind = (filter as { kind?: unknown }).kind
  throw new SessionQueryError(
    `session filter contains unknown kind ${typeof kind === 'string' ? `"${kind}"` : '(missing)'}`,
    'SESSION_QUERY_INVALID_FILTER',
  )
}
