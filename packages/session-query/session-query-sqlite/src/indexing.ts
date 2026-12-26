/** Row-level indexing primitives for the derived SQLite session index. */

import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import {
  EMPTY_USAGE_FOLD_STATE,
  type SessionEventSearchDocument,
  type SessionEventSurfaceClassifier,
  type UsageAttemptRow,
  type UsageAttemptState,
  type UsageFoldState,
  type UsageLlmRow,
  type UsageRow,
  type UsageStepState,
  type UsageToolRow,
  type UsageTurnRow,
  type UsageVendorRow,
} from '@deepseek-ai/dsh-session-query'
import type { SessionTitleSnapshot } from '@deepseek-ai/dsh-session-title'
import { ngramFtsText, sanitizeFtsText } from './query.ts'
import { USAGE_ROW_COLUMNS } from './usage-query.ts'

/** Events staged per transaction; the indexer yields the thread between two of them. */
export const INDEX_SLICE_EVENTS = 256

/** Which source last validated a session's indexed rows. */
export type SessionOrigin = 'live' | 'persisted'

/** One indexed logical session. */
export interface SessionIndexRow {
  id: SessionId
  version: number
  created_at: number
  cwd: string | null
  parent_session: string | null
  seed_length: number | null
  delegation_depth: number | null
  agent_preset: string | null
  origin: SessionOrigin
  revision: string | null
  fingerprint: string | null
  /** Seq of the last event in the visible state; `-1` when none is visible. */
  last_seq: number
  /** Content identity of the last visible event; empty when none is visible. */
  boundary: string
  /** Seq of the last event whose rows exist; `-1` when none exists. */
  staged_last_seq: number
  /** Content identity of the last staged event; empty when none exists. */
  staged_boundary: string
  /** Surface replacements folded when the existing rows were labeled. */
  replacements: number
  complete: 0 | 1
  generation: number
  /** JSON usage fold state the staged suffix ended with; empty before the first slice. */
  usage_open_staged: string
  /** JSON usage fold state the visible state ended with; empty while no state is visible. */
  usage_open_visible: string
  /** 1 when the visible state still waits for a model request to settle. */
  usage_pending: 0 | 1
}

/** How one complete session is available to the connection that owns the index. */
export interface SessionFlag {
  id: SessionId
  live: 0 | 1
  persisted: 0 | 1
  lastSeq: number
}

/** The usage rows one slice or one pass settles, and the fold state it ends with. */
export interface UsageSettlement {
  rows: readonly UsageRow[]
  state: UsageFoldState
}

/** One transaction's worth of new events and their documents. */
export interface IndexSlice {
  header: SessionHeader
  origin: SessionOrigin
  revision: string | null
  fingerprint: string | null
  replacements: number
  events: readonly SessionEvent[]
  documents: readonly SessionEventSearchDocument[]
  stagedLastSeq: number
  stagedBoundary: string
  usage: UsageSettlement
}

/** The complete state one indexing pass leaves a session in. */
export interface SessionFinalState {
  header: SessionHeader
  origin: SessionOrigin
  revision: string | null
  fingerprint: string | null
  lastSeq: number
  boundary: string
  replacements: number
  generation: number
  /** The session's folded title; absent when its log holds no title event. */
  title: SessionTitleSnapshot | undefined
  /** Leave the stored title untouched; the indexed prefix still owns it. */
  retainTitle: boolean
  /** The usage rows the pass end settles, and the state the next pass starts from. */
  usage: UsageSettlement
}

/**
 * Content identity of one event.
 *
 * The digest covers a canonical serialization, so an event read back from any
 * storage backend keeps the identity it had while live.
 * @param event - event whose content is identified.
 * @returns a digest that changes with any field of the event.
 */
export function boundaryOf(event: SessionEvent): string {
  return createHash('sha1').update(canonicalJson(event), 'utf8').digest('base64url')
}

/**
 * Read one session's index row.
 * @param db - open derived index.
 * @param id - session to read.
 * @returns the row, or `undefined` when the session has none.
 */
export function readSessionIndexRow(db: DatabaseSync, id: SessionId): SessionIndexRow | undefined {
  return db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionIndexRow | undefined
}

/**
 * List every session row.
 * @param db - open derived index.
 * @returns rows in ascending id order.
 */
export function listSessionIndexRows(db: DatabaseSync): SessionIndexRow[] {
  return db.prepare('SELECT * FROM sessions ORDER BY id').all() as unknown as SessionIndexRow[]
}

/**
 * Run `run` inside one immediate transaction.
 * @param db - open derived index.
 * @param run - synchronous statements to commit together.
 * @returns what `run` returns.
 */
export function inTransaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = run()
    db.exec('COMMIT')
    return result
  } catch (error: unknown) {
    /* v8 ignore next 5 -- ROLLBACK failure requires a SQLite double fault; the original failure remains actionable. */
    try {
      db.exec('ROLLBACK')
    } catch {
      // The original SQLite failure remains the actionable cause.
    }
    throw error
  }
}

/**
 * Remove every indexed row of one session, including its usage rows, session row, and title.
 * @param db - open derived index.
 * @param id - session to forget.
 * @param deletedAt - when given, the session left the corpus: record its removal in the usage ledger.
 */
export function deleteSessionIndex(db: DatabaseSync, id: SessionId, deletedAt?: number): void {
  deleteDocumentRows(db, id, undefined)
  db.prepare('DELETE FROM usage_rows WHERE session_id = ?').run(id)
  if (deletedAt !== undefined) {
    db.prepare("INSERT INTO usage_rows (family, session_id, seq, time) VALUES ('deleted', ?, -1, ?)").run(id, deletedAt)
  }
  db.prepare('DELETE FROM titles WHERE session_id = ?').run(id)
  db.prepare('DELETE FROM title_rows WHERE session_id = ?').run(id)
  db.prepare('DELETE FROM sessions WHERE id = ?').run(id)
}

/**
 * Remove the staged rows beyond a session's visible state and point staging
 * back at that state, so the next pass re-indexes the suffix.
 * @param db - open derived index.
 * @param id - session whose staged suffix is stale.
 * @param visible - the session's visible state.
 */
export function discardStagedRows(
  db: DatabaseSync,
  id: SessionId,
  visible: Pick<SessionIndexRow, 'last_seq' | 'boundary'>,
): void {
  deleteDocumentRows(db, id, visible.last_seq)
  db.prepare('DELETE FROM usage_rows WHERE session_id = ? AND seq > ?').run(id, visible.last_seq)
  db.prepare(`
    UPDATE sessions
    SET staged_last_seq = ?, staged_boundary = ?, usage_open_staged = usage_open_visible
    WHERE id = ?
  `).run(visible.last_seq, visible.boundary, id)
}

function deleteDocumentRows(db: DatabaseSync, id: SessionId, afterSeq: number | undefined): void {
  const scope = afterSeq === undefined ? 'session_id = ?' : 'session_id = ? AND seq > ?'
  const params = afterSeq === undefined ? [id] : [id, afterSeq]
  db.prepare(`DELETE FROM docs WHERE rowid IN (SELECT rid FROM doc_rows WHERE ${scope})`).run(...params)
  db.prepare(`DELETE FROM doc_rows WHERE ${scope}`).run(...params)
  db.prepare(`DELETE FROM activity WHERE ${scope}`).run(...params)
}

/**
 * Commit one slice of a session's new events.
 *
 * A session that has no row yet gets an invisible one, so a later pass can
 * resume from the staged suffix this slice leaves behind.
 * @param db - open derived index.
 * @param slice - the events, their documents, and the staged position they reach.
 */
export function stageSlice(db: DatabaseSync, slice: IndexSlice): void {
  const insertDocument = db.prepare('INSERT INTO docs (text) VALUES (?)')
  const insertRow = db.prepare(`
    INSERT INTO doc_rows (rid, session_id, seq, type, time, surface, codepoint_length, raw_text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  for (const document of slice.documents) {
    const text = ngramFtsText(document.text)
    const raw = sanitizeFtsText(document.text)
    const rid = Number(insertDocument.run(text).lastInsertRowid)
    insertRow.run(
      rid,
      slice.header.id,
      document.seq,
      document.type,
      document.time,
      document.surface,
      Array.from(raw).length,
      text === raw ? null : raw,
    )
  }
  const insertActivity = db.prepare('INSERT INTO activity (session_id, seq, time) VALUES (?, ?, ?)')
  for (const event of slice.events) insertActivity.run(slice.header.id, event.seq, event.time)
  insertUsageRows(db, slice.header.id, slice.usage.rows)
  db.prepare(`
    INSERT INTO sessions (
      id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset,
      origin, revision, fingerprint, last_seq, boundary, staged_last_seq, staged_boundary, replacements, complete, generation,
      usage_open_staged
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, -1, '', ?, ?, ?, 0, 0, ?)
    ON CONFLICT(id) DO UPDATE SET
      staged_last_seq = excluded.staged_last_seq,
      staged_boundary = excluded.staged_boundary,
      usage_open_staged = excluded.usage_open_staged
  `).run(
    slice.header.id,
    ...headerBindings(slice.header),
    slice.origin,
    slice.revision,
    slice.fingerprint,
    slice.stagedLastSeq,
    slice.stagedBoundary,
    slice.replacements,
    JSON.stringify(slice.usage.state),
  )
}

/**
 * Append the usage rows one slice or pass end settled.
 * @param db - open derived index.
 * @param id - session the rows belong to.
 * @param rows - settled usage rows.
 */
export function insertUsageRows(db: DatabaseSync, id: SessionId, rows: readonly UsageRow[]): void {
  if (rows.length === 0) return
  const insert = db.prepare(`
    INSERT INTO usage_rows (${USAGE_ROW_COLUMNS.join(', ')})
    VALUES (${USAGE_ROW_COLUMNS.map(() => '?').join(', ')})
  `)
  for (const row of rows) insert.run(...usageBindings(row, id))
}

type UsageColumn = (typeof USAGE_ROW_COLUMNS)[number]

/** The `usage_rows` value of one column. */
type UsageBinding = string | number | null

/** A binding with every column `null`; the row's family fills its own columns. */
const NO_BINDINGS: Record<UsageColumn, UsageBinding> = {
  family: null, session_id: null, seq: null, time: null, turn: null, step: null, kind: null, provider: null, model: null,
  input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null,
  finish: null, attempts: null, retries: null, ttft_ms: null, decode_ms: null, duration_ms: null, code: null, status: null, endpoint: null,
  api: null, attempt: null, outcome: null, request_bytes: null, retry_after_ms: null,
  tool: null, vendor: null, requests: null, ok: null,
  call_id: null, parent_session_id: null, origin: null, delegation_depth: null, agent_profile: null,
  max_tokens: null, temperature: null, stop_sequences: null, reasoning_effort: null,
}

type UsageLead = Pick<Record<UsageColumn, UsageBinding>, 'family' | 'session_id' | 'seq' | 'time' | 'turn' | 'step'>

/** The `usage_rows` column values of one ledger row, in {@link USAGE_ROW_COLUMNS} order. */
function usageBindings(row: UsageRow, id: SessionId): UsageBinding[] {
  const lead: UsageLead = { family: row.family, session_id: id, seq: row.seq, time: row.time, turn: row.turn, step: row.step }
  const lineage: Partial<Record<UsageColumn, UsageBinding>> = {
    parent_session_id: row.parentSessionId, origin: row.origin, delegation_depth: row.delegationDepth, agent_profile: row.agentProfile,
  }
  const bindings: Record<UsageColumn, UsageBinding> = row.family === 'llm'
    ? { ...NO_BINDINGS, ...lead, ...lineage, ...llmBindings(row) }
    : row.family === 'attempt'
      ? { ...NO_BINDINGS, ...lead, ...lineage, ...attemptBindings(row) }
      : row.family === 'vendor'
        ? { ...NO_BINDINGS, ...lead, ...lineage, ...vendorBindings(row) }
        : row.family === 'turn'
          ? { ...NO_BINDINGS, ...lead, ...lineage, ...turnBindings(row) }
          : { ...NO_BINDINGS, ...lead, ...lineage, ...toolBindings(row) }
  return USAGE_ROW_COLUMNS.map(column => bindings[column])
}

/** The `llm` columns of one model request, from `kind` through `endpoint`. */
function llmBindings(row: UsageLlmRow): Partial<Record<UsageColumn, UsageBinding>> {
  return {
    kind: row.kind, provider: row.provider, model: row.model,
    input_tokens: row.inputTokens, output_tokens: row.outputTokens, cache_read_tokens: row.cacheReadTokens,
    cache_write_tokens: row.cacheWriteTokens, reasoning_tokens: row.reasoningTokens,
    finish: row.finish, attempts: row.attempts, retries: row.retries, ttft_ms: row.ttftMs, decode_ms: row.decodeMs,
    duration_ms: row.durationMs, code: row.code, status: row.status, endpoint: row.endpoint,
    max_tokens: row.params?.maxTokens ?? null, temperature: row.params?.temperature ?? null,
    stop_sequences: row.params?.stopSequences == null ? null : JSON.stringify(row.params.stopSequences),
    reasoning_effort: row.params?.reasoningEffort ?? null,
  }
}

/** The `attempt` columns of one provider-wire attempt. */
function attemptBindings(row: UsageAttemptRow): Partial<Record<UsageColumn, UsageBinding>> {
  return {
    provider: row.provider, model: row.model, endpoint: row.endpoint, api: row.api, attempt: row.attempt, outcome: row.outcome,
    status: row.status, code: row.code, duration_ms: row.durationMs, request_bytes: row.requestBytes, retry_after_ms: row.retryAfterMs,
  }
}

/** The `vendor` columns of one tool call report. */
function vendorBindings(row: UsageVendorRow): Partial<Record<UsageColumn, UsageBinding>> {
  return {
    duration_ms: row.durationMs, tool: row.tool, vendor: row.vendor, requests: row.requests, ok: row.ok ? 1 : 0, call_id: row.callId,
  }
}

/** The `turn` columns of one turn boundary. */
function turnBindings(row: UsageTurnRow): Partial<Record<UsageColumn, UsageBinding>> {
  return { kind: row.kind, finish: row.finish, duration_ms: row.durationMs }
}

/** The `tool` columns of one tool call. */
function toolBindings(row: UsageToolRow): Partial<Record<UsageColumn, UsageBinding>> {
  return { tool: row.tool, call_id: row.callId, ok: row.ok ? 1 : 0, duration_ms: row.durationMs }
}

/**
 * Read back a stored usage fold state. Empty text, and text that is not a fold
 * state, yield the empty one: the rows already written stay, and the next pass
 * re-derives what it can instead of failing every read of a derived row nothing
 * else writes.
 * @param text - the stored JSON; empty for a session never folded.
 * @returns the state the next pass starts from.
 */
export function parseUsageState(text: string): UsageFoldState {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    // Unreadable text reads as never folded.
    return EMPTY_USAGE_FOLD_STATE
  }
  const state = value as Partial<UsageFoldState> | null
  if (state === null
    || (state.pendingChunk !== null && typeof state.pendingChunk !== 'object')
    || !Array.isArray(state.openCalls)
    || (state.route !== null && typeof state.route !== 'object')
    || (state.step != null && !isOpenStep(state.step))
    || (state.pendingChunk != null && !isAttempt(state.pendingChunk.attempt))) {
    return EMPTY_USAGE_FOLD_STATE
  }
  return state as UsageFoldState
}

/** Whether a stored open step names its numbers and carries its latest attempt. */
function isOpenStep(value: unknown): boolean {
  if (typeof value !== 'object') return false
  const step = value as Partial<UsageStepState>
  return typeof step.turn === 'number' && typeof step.step === 'number' && isAttempt(step.latest)
}

/** Whether a stored value is an attempt's facts rather than a scalar. */
function isAttempt(value: unknown): value is UsageAttemptState {
  return typeof value === 'object' && value !== null
}

/**
 * Bring every existing row of one session onto the current surface fold.
 * @param db - open derived index.
 * @param id - session whose rows are relabeled.
 * @param classify - surface of one event seq under the current fold.
 * @param replacements - replacement count of the current fold.
 * @returns how many rows changed their surface.
 */
export function relabelSessionRows(
  db: DatabaseSync,
  id: SessionId,
  classify: SessionEventSurfaceClassifier,
  replacements: number,
): number {
  const rows = db.prepare('SELECT rid, seq, surface FROM doc_rows WHERE session_id = ?').all(id) as Array<{
    rid: number
    seq: number
    surface: string
  }>
  const update = db.prepare('UPDATE doc_rows SET surface = ? WHERE rid = ?')
  let changed = 0
  for (const row of rows) {
    const surface = classify(row.seq) ?? 'log-only'
    if (surface === row.surface) continue
    update.run(surface, row.rid)
    changed += 1
  }
  db.prepare('UPDATE sessions SET replacements = ? WHERE id = ?').run(replacements, id)
  return changed
}

/**
 * Publish a session's staged rows as its visible state and store its title.
 * @param db - open derived index.
 * @param state - the complete state the session reaches.
 */
export function finalizeSession(db: DatabaseSync, state: SessionFinalState): void {
  const id = state.header.id
  if (!state.retainTitle) {
    db.prepare('DELETE FROM titles WHERE session_id = ?').run(id)
    db.prepare('DELETE FROM title_rows WHERE session_id = ?').run(id)
    if (state.title !== undefined) {
      const title = ngramFtsText(state.title.title)
      db.prepare(`
        INSERT INTO titles (title, raw_title, session_id, updated_at, codepoint_length)
        VALUES (?, ?, ?, ?, ?)
      `).run(title, state.title.title, id, state.title.updatedAt, Array.from(title).length)
      db.prepare('INSERT INTO title_rows (session_id, snapshot) VALUES (?, ?)')
        .run(id, JSON.stringify(state.title))
    }
  }
  const usageState = JSON.stringify(state.usage.state)
  insertUsageRows(db, id, state.usage.rows)
  db.prepare(`
    INSERT INTO sessions (
      id, version, created_at, cwd, parent_session, seed_length, delegation_depth, agent_preset,
      origin, revision, fingerprint, last_seq, boundary, staged_last_seq, staged_boundary, replacements, complete, generation,
      usage_open_staged, usage_open_visible, usage_pending
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      usage_open_staged = excluded.usage_open_staged,
      usage_open_visible = excluded.usage_open_visible,
      usage_pending = excluded.usage_pending,
      version = excluded.version,
      created_at = excluded.created_at,
      cwd = excluded.cwd,
      parent_session = excluded.parent_session,
      seed_length = excluded.seed_length,
      delegation_depth = excluded.delegation_depth,
      agent_preset = excluded.agent_preset,
      origin = excluded.origin,
      revision = excluded.revision,
      fingerprint = excluded.fingerprint,
      last_seq = excluded.last_seq,
      boundary = excluded.boundary,
      staged_last_seq = excluded.staged_last_seq,
      staged_boundary = excluded.staged_boundary,
      replacements = excluded.replacements,
      complete = 1,
      generation = excluded.generation
  `).run(
    id,
    ...headerBindings(state.header),
    state.origin,
    state.revision,
    state.fingerprint,
    state.lastSeq,
    state.boundary,
    state.lastSeq,
    state.boundary,
    state.replacements,
    state.generation,
    usageState,
    usageState,
    usagePending(state.usage.state) ? 1 : 0,
  )
}

/** Whether a session's visible state still waits for a model request to settle. */
function usagePending(state: UsageFoldState): boolean {
  return state.pendingChunk !== null || (state.step !== null && state.step.requested && !state.step.settled)
}

/**
 * Replace the connection-local visibility of every complete session.
 * @param db - open derived index.
 * @param flags - one entry per session this connection can see.
 */
export function replaceSessionFlags(db: DatabaseSync, flags: readonly SessionFlag[]): void {
  db.exec('DELETE FROM temp.session_flags')
  const insert = db.prepare('INSERT INTO session_flags (id, live, persisted, last_seq) VALUES (?, ?, ?, ?)')
  for (const flag of flags) insert.run(flag.id, flag.live, flag.persisted, flag.lastSeq)
}

/**
 * Read every stored title snapshot.
 * @param db - open derived index.
 * @returns the stored snapshot of each session that has a title event.
 */
export function readIndexedTitles(db: DatabaseSync): Map<SessionId, SessionTitleSnapshot> {
  const rows = db.prepare('SELECT session_id, snapshot FROM title_rows').all() as Array<{
    session_id: string
    snapshot: string
  }>
  return new Map(rows.map(row => [row.session_id as SessionId, JSON.parse(row.snapshot) as SessionTitleSnapshot]))
}

function headerBindings(header: SessionHeader): (string | number | null)[] {
  return [
    header.version,
    header.createdAt,
    header.cwd ?? null,
    header.parentSession ?? null,
    header.seedLength ?? null,
    header.delegationDepth ?? null,
    header.agentProfile ?? null,
  ]
}

/**
 * Canonical JSON with sorted object keys, so equal events serialize equally
 * whichever object shape a storage round trip produced.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  // Event objects are lossless JSON, so every key is present with a JSON value.
  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => (left < right ? -1 : 1))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
}
