# Agent Note: `session_search` indexes sessions incrementally, ranks only its hits, and keeps a durable single-owner index

Status: implemented

English | [中文](2026-12-22-session-search-incremental-index.zh.md)

- Date: 2026-12-22
- Scope: `@deepseek-ai/dsh-session-query-sqlite`, `@deepseek-ai/dsh-session-query`, `@deepseek-ai/dsh-tool-session-query`, `@deepseek-ai/dsh-session-persistence-jsonl`; shipped composition in `@deepseek-ai/dsh-base` and `@deepseek-ai/dsh-web-app`
- PR: pending (this note ships with the change)

This note takes up the event-level incremental index that [the session search overhaul](../feature/2026-09-15-session-search-cjk-and-merged-scopes.md) deferred in favor of the O(1) live fingerprint, and carries the tool through [its merged search shape](../simplification/2026-12-11-tool-diet-session-search-and-compaction-outline.md).

## Problem

Measured on the real composition — JSONL persistence, the shipped in-memory index, the mounted tool — with synthetic tool-result logs, before this change:

- **Every search rebuilt every changed session.** A moved live fingerprint sent the whole log through `structuredClone`, document extraction, and an FTS delete-and-reinsert, synchronously on the JavaScript thread. The calling session changes with every step, so in practice every `session_search` call paid it: after one 60-byte event the next search took 2.0 s on a 32 MB English session, 10.1 s on a 32 MB Chinese session, and 28.3 s on a 96 MB Chinese one, with the event loop frozen for all but a few hundred milliseconds and 1.66 GB resident — against a 30 s tool timeout. Full-text insertion and deletion were 90% of that time.
- **Ranking grew with the square of the hits and read every matching body.** The left join between matched documents and their term counts ran against an unindexed materialized CTE, and the source prose of every match was read before `LIMIT`: a common word on the 32 MB English session cost 3.4–3.6 s per page, and the tool's five 20-row pages made one call take 20.7 s.
- **Every page re-listed the store.** Each reconciliation listed snapshots twice and read every log's header line each time; the tool's authorization pass listed once more, and titles of cold hits re-inspected whole logs. An unchanged corpus cost 1.3 s per cross-session search with 300 live sessions and 4.2 s with 1000.
- **Cold work was all-or-nothing and vanished with the process.** The shipped `path` was `:memory:`, so every restart re-read and re-indexed the whole corpus at the first search (19 s for one 96 MB session), and the single write transaction discarded every inspection when a call was cancelled before it.
- **Sibling reads copied whole logs.** `session_inspect` of one event cloned the complete log; three reads of a 50-event log made 209 `structuredClone` calls.

The owner's own store held 201 sessions (41 MB compressed; the largest 6 MB, about 30 MB of JSON), which put each search inside that session near ten seconds.

## Decision

### One row set, extended in place

The derived schema is version 13 and holds one row set for both sources: `sessions` (one row per logical session), an FTS5 `docs` table that contains only folded text, a regular `doc_rows` table keyed by the FTS rowid with every mutable and filtered column, `activity`, the `titles` FTS5 table, and `title_rows` with each folded title snapshot. The connection-local TEMP tables that shadowed persisted rows with live copies are gone; what remains TEMP is the per-connection visibility of complete sessions (`session_flags`) and the tokenizer oracle. An incompatible version rebuilds the disposable index in place, so an upgrade costs one full index pass.

### Staged slices keep their progress

Indexing follows the append-only log. When the event a previous pass last indexed still heads the source — compared through a SHA-1 digest over a canonical, key-sorted serialization, so a replaced log with the same length, seq, time, and type is still recognized as different — the pass indexes only the events after it. A staged suffix that no longer extends the source is discarded and re-indexed from the visible state; a log that is not an extension of the visible state rebuilds the session. A surface replacement relabels the rows it shadows in place instead of rewriting documents, which is why `doc_rows` exists. New events are staged 256 at a time, each slice in its own transaction, and the session becomes visible with the last one; between two slices the indexer yields the thread and checks cancellation. A live session whose replacement count has not moved classifies its resident suffix from the surface it already keeps, so the common case reads no history at all.

### Both sources share the rows

A live session extends the rows that its own stored log already indexed instead of indexing them again; a cold session is re-read only when its stored revision moves; and an unchanged live fingerprint still skips everything. Rows this process validated under one persistence binding are re-read once when a replacement binding reports the same opaque revisions, because another store may hold different content under them; rows a previous process wrote are trusted by revision, which is what makes a durable index reusable. `readTitleSnapshots` serves a title from the index while its session still matches the indexed fingerprint or stored revision and folds every other title from the corpus.

### Ranking counts only the hits

Each content operation runs the MATCH alone over the inverted index, scopes the hits to the visible sessions and the caller's filters, counts query terms only for those hits through the `fts5vocab` companion, and reads the source prose of only the returned page. The rank keys are unchanged and the browser fixture that mirrors them is untouched. The excerpt anchor folds a document in one pass when it is ASCII, CJK ideographs, or CJK punctuation, and per character otherwise.

### One owner per index file

A file-backed index is opened in SQLite exclusive locking mode with a one-second busy timeout. A second process or connection meets `SQLITE_BUSY`, after which that service uses an in-memory index for the rest of its life and logs a warning. The operating system releases the lock when an owner exits, so a crashed owner leaves nothing behind. The shipped composition names the base layer's index `index.db` and the Web overlay's `web.db`: the service resolves a bare name under `session-query/` in the harness home, while `:memory:` and an absolute path are used as given. A restart therefore reuses the index, and the Web server never waits on a one-shot process's lock; both stay at `openAt: first-search`.

### Whole results, cached headers, borrowed reads

`session_search` requests every provider page at the whole remaining result budget, so a result set within the cap arrives in one page; a provider whose ceiling is lower rejects that first page with `SESSION_QUERY_INVALID_LIMIT`, and the page is then requested at half the size until one is accepted, the pattern the Web search route already uses. The JSONL backend parses a log's header only when the file's stat identity changed since the previous listing. The corpus lends a live session's frozen log and a persisted inspection's detached values to exact reads, which clone only what they return.

## Alternatives considered

- **Append deltas inside the TEMP/durable split** — it removes the per-search rebuild but keeps indexing every live session twice and re-indexing it on every attach and restart, which is the cost a durable index exists to avoid. One row set costs a schema bump and nothing else, because the index is disposable.
- **A shared index with per-source watermarks** — several processes could then read one file, but a session another process is running would carry that process's newest surface labels while showing an older persisted prefix, and every row transition would need an optimistic concurrency check. Single ownership through SQLite's own lock gives the same durability without those cases.
- **A pid-based lease file** — it needs stale-lease detection and cleanup. SQLite's exclusive lock is released by the operating system and needs neither.
- **`bm25()` or the `fts5vocab` `row` mode for ranking** — `bm25()` changes the documented ordering, and `row` mode reports the number of documents holding a term and its total count, not a per-document count; neither reproduces the instance-count rank.
- **Indexing on every append (the deferred subscription)** — it removes the per-search delta, but needs its own scheduling and disposal owner. Request-driven extension already makes that delta one turn of events, and the staged-slice machinery is what such a subscription would write through.
- **A public page-ceiling member on the engine** — the retry-on-`INVALID_LIMIT` halving keeps the service definition unchanged and matches the existing Web route.
- **A `!!js dshHomePath(...)` expression in the composition rows** — a usage-error launch (`dsh web --host 0.0.0.0`) mounts the row while the tree is being torn down, and the expression then reads the released root provision and logs an error on a stdout that the CLI tests require to be empty. The service resolves the name itself, as the other home-relative plugins do.

## Consequences

- A search in a changed live session costs its delta plus its query, not its size: 67 ms where the 32 MB English session took 2.0 s, and 12 ms where the 96 MB Chinese session took 28.3 s. A common word through the tool takes 0.28 s instead of 20.7 s. The longest event-loop stall during a first index of the 96 MB session is 0.46 s instead of 28.3 s, and a cross-session search over 300 unchanged live sessions takes 0.31 s instead of 1.3 s.
- A first index of a very large session still costs the same work, now sliced; until it completes, an aborted search leaves that session unsearchable and the next search resumes it. A restart against a memory index still reads the corpus once; against the shipped file it does not.
- Exclusive locking keeps the WAL index in the owner's memory, so no `-shm` sidecar is created and another process cannot read the file while the owner lives.
- Instance counting stays linear in the occurrences of the query terms: a stopword in a gigabyte-sized session still takes seconds.
- A retry after an unstable observation re-reads fewer logs, because the earlier attempt's slices stay committed.

## Testing

- Unit, each new case red before its change. The SQLite provider extends a live session without touching its earlier rows, relabels shadowed rows without rewriting them, rebuilds a stored log that is not an extension, discards a stale staged suffix, keeps committed slices hidden and resumes an aborted first index, deletes an incomplete session without moving the generation, owns a file-backed index exclusively and lends it on close, resolves a bare index name under the harness home and reuses it across owners, lets a live owner extend persisted rows, extends a windowed session from its complete log, indexes an empty session, discovers through id and availability filters, serves current titles from the index, rolls back a refused slice, and labels an appended log-only document without a second fold.
- The tool halves the requested page until the provider accepts it, stops at a one-item page, and surfaces a rejection after the first page; the JSONL backend reads each header once per log identity; the corpus clones only what a read returns (56 `structuredClone` calls where the previous corpus made 209).
- `@deepseek-ai/dsh-session-query-sqlite` passes 96 tests at 100% statements, branches, functions, and lines; `@deepseek-ai/dsh-tool-session-query` 131; `@deepseek-ai/dsh-session-persistence-jsonl` 329; the bundle composition tests pin the bare index names and the built CLI bin keeps a usage-error launch's stdout empty.
