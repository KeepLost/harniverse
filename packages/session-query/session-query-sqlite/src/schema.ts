/** SQLite schema for the disposable session full-text read model. */

import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { mkdir, open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

/** Current derived-index schema version. Incompatible versions reset in place. */
export const SESSION_QUERY_SQLITE_SCHEMA_VERSION = 17

/** SQLite application id protecting unrelated databases from derived resets. */
export const SESSION_QUERY_SQLITE_APPLICATION_ID = 0x44534851

/**
 * How long an opening connection waits for the index lock before it treats the
 * file as owned elsewhere.
 */
export const SESSION_QUERY_LOCK_TIMEOUT_MS = 1_000

/** SQLite's `SQLITE_BUSY` result code, reported by `node:sqlite` as `errcode`. */
const SQLITE_BUSY = 5

/** Supported SQLite journal modes. */
export type JournalMode = 'wal' | 'delete' | 'truncate' | 'persist'

/**
 * Tokenizer of every full-text table: `unicode61` folding wrapped in the
 * Porter stemmer, so `timeouts` and `timeout` are one term.
 */
const FTS5_TOKENIZER = "tokenize = 'porter unicode61'"

/**
 * Every table a recognized derived index may contain: the current schema and
 * the tables earlier versions wrote, so an upgrade resets them in place.
 */
const DERIVED_USER_TABLES = new Set([
  'search_state',
  'usage_rows',
  'sessions',
  'docs',
  'docs_data',
  'docs_idx',
  'docs_content',
  'docs_docsize',
  'docs_config',
  'docs_vocab',
  'doc_rows',
  'activity',
  'titles',
  'titles_data',
  'titles_idx',
  'titles_content',
  'titles_docsize',
  'titles_config',
  'title_rows',
  'persisted_sessions',
  'persisted_activity',
  'persisted_titles',
  'persisted_titles_data',
  'persisted_titles_idx',
  'persisted_titles_content',
  'persisted_titles_docsize',
  'persisted_titles_config',
  'persisted_docs',
  'persisted_docs_data',
  'persisted_docs_idx',
  'persisted_docs_content',
  'persisted_docs_docsize',
  'persisted_docs_config',
  'persisted_docs_vocab',
])

/**
 * The derived index at `path` is owned by another connection.
 *
 * Exclusive locking gives one connection sole ownership for its lifetime, so
 * a second process or connection meets `SQLITE_BUSY` instead of sharing
 * generations and flags it cannot observe.
 */
export class SessionQueryIndexLockedError extends Error {
  constructor(readonly path: string, options?: ErrorOptions) {
    super(`session-search index "${path}" is locked by another connection`, options)
    this.name = 'SessionQueryIndexLockedError'
  }
}

/**
 * Exclusively create a missing database file with owner-only permissions.
 * Existing files retain their modes, and errors other than `EEXIST` propagate.
 */
async function createDatabaseFile(path: string): Promise<void> {
  try {
    const handle = await open(path, 'wx', 0o600)
    await handle.close()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

/**
 * Open, validate, and initialize the persistent schema and the connection-local tables.
 *
 * A file-backed index is opened in exclusive locking mode: the opening
 * connection becomes its only owner until it closes, a connection that finds
 * the index owned elsewhere fails with {@link SessionQueryIndexLockedError}, and
 * the operating system releases the lock when an owner exits.
 * @param path - dedicated derived-index path or `:memory:`; missing filesystem paths are created owner-only.
 * @param journalMode - validated SQLite journal mode.
 * @returns initialized database handle owned by the query service.
 * @throws SessionQueryIndexLockedError when another connection owns the index.
 */
export async function openSearchDatabase(path: string, journalMode: JournalMode): Promise<DatabaseSync> {
  const actual = path === ':memory:' ? path : resolve(path)
  if (actual !== ':memory:') {
    await mkdir(dirname(actual), { recursive: true, mode: 0o700 })
    await createDatabaseFile(actual)
  }
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(actual, { timeout: SESSION_QUERY_LOCK_TIMEOUT_MS })
  try {
    if (actual !== ':memory:') db.prepare('PRAGMA locking_mode = EXCLUSIVE').get()
    // Every statement below takes the exclusive lock on a file-backed index,
    // so an owner elsewhere surfaces as SQLITE_BUSY on the first one.
    initialize(db, actual, journalMode)
    return db
  } catch (error: unknown) {
    db.close()
    throw asLocked(error, actual)
  }
}

function initialize(db: DatabaseSync, actual: string, journalMode: JournalMode): void {
  const { application_id: applicationId } = db.prepare('PRAGMA application_id').get() as { application_id: number }
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  const userTables = listUserTables(db)
  if (applicationId !== 0 && applicationId !== SESSION_QUERY_SQLITE_APPLICATION_ID) {
    throw new Error(`session-search database at "${actual}" belongs to another application`)
  }
  if (applicationId === 0 && userTables.length > 0) {
    throw new Error(`session-search database at "${actual}" is not an empty or recognized derived index`)
  }
  if (applicationId === SESSION_QUERY_SQLITE_APPLICATION_ID) {
    assertDerivedUserTables(actual, userTables)
    if (version !== SESSION_QUERY_SQLITE_SCHEMA_VERSION) resetDerivedSchema(db, userTables)
  }
  // Apply mutating pragmas only after refusing foreign or canonical files.
  // journalMode is a validated closed union, not caller-controlled SQL.
  db.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`)
  ensurePersistentSchema(db)
  ensureTemporarySchema(db)
}

function asLocked(error: unknown, path: string): unknown {
  return (error as { errcode?: unknown } | null)?.errcode === SQLITE_BUSY
    ? new SessionQueryIndexLockedError(path, { cause: error })
    : error
}

function listUserTables(db: DatabaseSync): string[] {
  const rows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
  ).all() as Array<{ name: string }>
  return rows.map(row => row.name)
}

function assertDerivedUserTables(path: string, userTables: readonly string[]): void {
  const unknownTables = userTables.filter(name => !DERIVED_USER_TABLES.has(name))
  if (unknownTables.length > 0) {
    throw new Error(
      `session-search database at "${path}" has unrecognized user tables: ${unknownTables.join(', ')}`,
    )
  }
}

function resetDerivedSchema(db: DatabaseSync, userTables: readonly string[]): void {
  for (const name of userTables) {
    db.exec(`DROP TABLE IF EXISTS ${quoteIdentifier(name)}`)
  }
  db.exec('PRAGMA user_version = 0')
}

function ensurePersistentSchema(db: DatabaseSync): void {
  db.exec(`PRAGMA application_id = ${SESSION_QUERY_SQLITE_APPLICATION_ID}`)
  db.exec(`
    CREATE TABLE IF NOT EXISTS search_state (
      singleton         INTEGER PRIMARY KEY CHECK (singleton = 1),
      global_generation INTEGER NOT NULL,
      usage_epoch       TEXT NOT NULL
    ) STRICT
  `)
  // A fresh ledger gets a fresh identity: a cursor minted against the previous
  // one names a ledger that no longer exists.
  db.prepare('INSERT OR IGNORE INTO search_state (singleton, global_generation, usage_epoch) VALUES (1, 0, ?)')
    .run(randomUUID())
  // One row per logical session. `last_seq` and `boundary` describe the
  // visible indexed state; `staged_*` the rows physically present while a
  // longer index pass is still in progress. `complete` is 1 only when the
  // visible state is whole.
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id               TEXT PRIMARY KEY,
      version          INTEGER NOT NULL,
      created_at       INTEGER NOT NULL,
      cwd              TEXT,
      parent_session   TEXT,
      seed_length      INTEGER,
      delegation_depth INTEGER,
      agent_preset     TEXT,
      origin           TEXT NOT NULL CHECK (origin IN ('live', 'persisted')),
      revision         TEXT,
      fingerprint      TEXT,
      last_seq         INTEGER NOT NULL,
      boundary         TEXT NOT NULL,
      staged_last_seq  INTEGER NOT NULL,
      staged_boundary  TEXT NOT NULL,
      replacements     INTEGER NOT NULL,
      complete         INTEGER NOT NULL CHECK (complete IN (0, 1)),
      generation       INTEGER NOT NULL,
      usage_open_staged  TEXT NOT NULL DEFAULT '',
      usage_open_visible TEXT NOT NULL DEFAULT '',
      usage_pending      INTEGER NOT NULL DEFAULT 0 CHECK (usage_pending IN (0, 1))
    ) STRICT
  `)
  // The inverted index holds only the folded text; every mutable or filtered
  // column lives in doc_rows so a surface relabel never re-tokenizes a document.
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(
      text,
      ${FTS5_TOKENIZER}
    )
  `)
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS docs_vocab USING fts5vocab(docs, 'instance')
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS doc_rows (
      rid              INTEGER PRIMARY KEY,
      session_id       TEXT NOT NULL,
      seq              INTEGER NOT NULL,
      type             TEXT NOT NULL,
      time             INTEGER NOT NULL,
      surface          TEXT NOT NULL,
      codepoint_length INTEGER NOT NULL,
      raw_text         TEXT
    ) STRICT
  `)
  db.exec('CREATE INDEX IF NOT EXISTS doc_rows_session_seq_idx ON doc_rows (session_id, seq)')
  db.exec(`
    CREATE TABLE IF NOT EXISTS activity (
      session_id TEXT NOT NULL,
      seq        INTEGER NOT NULL,
      time       INTEGER NOT NULL,
      PRIMARY KEY (session_id, seq)
    ) STRICT
  `)
  db.exec('CREATE INDEX IF NOT EXISTS activity_time_idx ON activity (time, session_id)')
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS titles USING fts5(
      title,
      raw_title UNINDEXED,
      session_id UNINDEXED,
      updated_at UNINDEXED,
      codepoint_length UNINDEXED,
      ${FTS5_TOKENIZER}
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS title_rows (
      session_id TEXT PRIMARY KEY,
      snapshot   TEXT NOT NULL
    ) STRICT
  `)
  // The usage ledger: one immutable row per metered request, plus one
  // `deleted` row per session whose rows were removed with it. `id` is the
  // ledger position a reader's cursor names.
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_rows (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      family             TEXT NOT NULL CHECK (family IN ('llm', 'attempt', 'vendor', 'turn', 'tool', 'deleted')),
      session_id         TEXT NOT NULL,
      seq                INTEGER NOT NULL,
      time               INTEGER NOT NULL,
      turn               INTEGER,
      step               INTEGER,
      kind               TEXT,
      provider           TEXT,
      model              TEXT,
      input_tokens       INTEGER,
      output_tokens      INTEGER,
      cache_read_tokens  INTEGER,
      cache_write_tokens INTEGER,
      reasoning_tokens   INTEGER,
      finish             TEXT,
      attempts           INTEGER,
      retries            INTEGER,
      ttft_ms            INTEGER,
      decode_ms          INTEGER,
      duration_ms        INTEGER,
      code               TEXT,
      status             INTEGER,
      endpoint           TEXT,
      api                TEXT,
      attempt            INTEGER,
      outcome            TEXT,
      request_bytes      INTEGER,
      retry_after_ms     INTEGER,
      tool               TEXT,
      vendor             TEXT,
      requests           INTEGER,
      ok                 INTEGER,
      call_id            TEXT,
      parent_session_id  TEXT,
      origin             TEXT,
      delegation_depth   INTEGER,
      agent_profile      TEXT,
      max_tokens         INTEGER,
      temperature        REAL,
      stop_sequences     TEXT,
      reasoning_effort   TEXT
    ) STRICT
  `)
  db.exec('CREATE INDEX IF NOT EXISTS usage_rows_time_idx ON usage_rows (time, id)')
  db.exec('CREATE INDEX IF NOT EXISTS usage_rows_session_idx ON usage_rows (session_id, id)')
  db.exec(`PRAGMA user_version = ${SESSION_QUERY_SQLITE_SCHEMA_VERSION}`)
}

function ensureTemporarySchema(db: DatabaseSync): void {
  // Connection-local: which complete sessions this process can see, and how
  // each is available right now.
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS session_flags (
      id        TEXT PRIMARY KEY,
      live      INTEGER NOT NULL,
      persisted INTEGER NOT NULL,
      last_seq  INTEGER NOT NULL
    ) STRICT
  `)
  // Tokenizer oracle: SQLite folds and stems caller queries with the
  // tokenizer the document indexes use, so ranking terms need no
  // reimplementation of folding in JavaScript.
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS temp.query_tokens USING fts5(
      text,
      ${FTS5_TOKENIZER}
    )
  `)
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS temp.query_tokens_vocab USING fts5vocab(query_tokens, 'row')
  `)
  // The session scope of the usage read in flight.
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS usage_scope (
      session_id TEXT PRIMARY KEY
    ) STRICT
  `)
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}
