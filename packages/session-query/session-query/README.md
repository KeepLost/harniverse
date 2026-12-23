# @deepseek-ai/dsh-session-query

English | [中文](README.zh.md)

`SessionQueryEngine` is the combined abstract `ctx.sessionQuery` contract. It implements exact session-history retrieval, relationship tracing, and provider-independent filtering over live `ctx.sessions` plus optional dynamically mounted `ctx.sessionPersistence`; concrete backends implement current-title/time discovery and two content full-text methods, and may keep a usage ledger. Matching ids produce one record: live events win, while `live` and `persisted` report both source availabilities. Conflicting immutable headers fail with `SESSION_QUERY_SOURCE_CONFLICT`.

## Reads

- `listSessions(signal?)` reads current persistence metadata, merges live records with live precedence, and returns cloned records in deterministic newest-first order.
- `readSession(sessionId)` returns one complete detached raw log after the same core replay validation used by resume; it never enters the session into the live store.
- `filterSessions(filters, signal?)` applies provider-independent session metadata and availability predicates to that same cloned logical corpus.
- `filterEvents(sessionId, filters)` extracts first-party semantic documents and applies provider-independent metadata and literal-text predicates in ascending seq order.
- `readTitleSnapshots(sessionIds, signal?)` resolves unique ids from one live-preferred corpus observation, passes cancellation through persisted listing and inspection, and returns ordered per-session settlements so one missing or malformed title source does not discard its peers. Each live source is folded directly, and each persisted worker folds to a detached header/title result and releases the full log before dequeuing another id. Cancellation rejects the whole batch. `readTitleSnapshot(sessionId, signal?)` is the one-observation view; `readTitle(sessionId, signal?)` returns only its optional folded `session/title`.
- `listEvents(sessionId)` loads the live-preferred raw log and classifies each event as `current`, `shadowed`, or `log-only` with the shared `dsh-session` surface fold.
- `readSurface(sessionId)` returns one cloned header, raw-log capture boundary, and the complete folded current surface in model-history order. A live session wins over persistence; compaction is observed before or after its replacement append, never as a synthetic mixture.
- `readRuntimeStatus(sessionId, signal?)` reports explicit loaded state, source availability, exact live Agent activity, and the observed final seq without resuming a cold session.
- `readMessageTail(sessionId, limit, signal?)` projects canonical finalized messages from one current-surface observation and returns a bounded chronological tail with source seq/time and truncation metadata.
- `readLogTail(sessionId, limit, signal?)` returns a bounded chronological tail of complete raw events from one live-preferred observation, including shadowed and log-only records.
- `readEvent(request, signal?)` returns a cloned header, the full target event, and a bounded raw-seq window. `before` and `after` default to zero and may not exceed `readWindowMax`.
- `readCompactionRounds(sessionId, signal?)` reads every `compaction/summary` event of one raw log in seq order with the span each round replaced, its token count, writer route, summary text, the checkpoint that committed it, and the earlier rounds it folded in.
- `traceSession(sessionId, signal?)` reads the corpus once and returns immediate-to-outward ancestors plus deterministic recursive descendant trees. `complete: false` identifies the first missing parent; a target-connected cycle fails with `SESSION_QUERY_INVALID_LINEAGE`.
- `traceEvent(request, signal?)` loads the logical log once and returns its cloned source header with direct positional replacements and direct cited source-event links. `replacementChain` follows positional replacers to the final replacement; source-event links remain non-transitive.

Persistence is optional and may mount or unmount dynamically. Cross-corpus listing and lineage tracing fail with `SESSION_QUERY_PERSISTENCE_FAILED` while mounted persistence is unreadable; a successfully read durable record that fails Session validation reports `SESSION_QUERY_CORRUPT_SESSION` instead. A title read, event trace, or event read targeting a known live session does not consult persistence, so durable backend health cannot make current in-memory state unreadable. Persisted title and event operations list before loading and reject a metadata mismatch rather than combining inconsistent observations. Lineage-trace cancellation is passed to persisted listing; event-trace and event-read cancellation is passed to persisted listing and inspection. Each waits for the started backend call to settle, then rejects with the signal's exact reason even when the backend ignored that signal. A pre-aborted known-live title read, event trace, or event read rejects before folding or snapshotting without consulting persistence. A batch title observation performs one metadata listing, inspects its unique persisted ids with at most `persistedInspectConcurrency` workers, and preserves each title's own observed header for downstream authorization. Cancellation starts no queued inspections and rejects only after already-started workers settle. `listSessions()` remains lightweight and does not load logs or index titles.

Exact reads borrow their source instead of copying it. A live session lends its frozen header and log, and `inspect()` already returns detached values, so a read clones only what it returns: one event read on a long log clones that event and its header, never the whole log.

## Filtering and extraction

`SessionResultFilter` covers id, nullable cwd, created-at range, nullable parent, and source availability. `SessionEventResultFilter` covers seq/time ranges, event type, surface, and semantic text. Filter arrays are ANDed; values within one list clause are ORed. Empty list values match nothing, ranges are inclusive, and malformed ranges or closed-union values fail with `SESSION_QUERY_INVALID_FILTER`.

The text clause is deliberately independent of FTS providers: caller text is escaped into a Unicode, case-insensitive regular expression, and each whitespace run matches one or more whitespace characters. It is a literal semantic-text scan, not a full-text query. `extractSessionEventText()` and `buildSessionEventSearchDocuments()` define the shared first-party document projection; compaction summaries project their summary blocks, while reasoning blocks, structural boundaries, stream chunks, request headers, and unknown declaration-merged variants produce no document. `buildSessionEventSearchDocumentsFrom(sessionId, events, from, classify)` projects only the events from `from` onward, for an index that already holds the earlier ones, and `classifySessionEventSurface(events)` returns every event's surface together with the committed replacement count.

## Discovery and full-text methods

`SessionQueryEngine.findSessions(request, exec?)` discovers sessions by the current folded title, session metadata, or an inclusive activity interval that requires at least one complete raw event in range. Its hits carry the current title and latest/matched activity timestamps but deliberately contain no content event, seq, or snippet. `searchSessions(request, exec?)` instead groups content matches by strongest semantic event, and `searchEvents(request, exec?)` searches content inside one logical session. All three return pages whose continuation is an owned branded `SessionSearchCursor` and accept optional cancellation; only the two content methods expose snippets. An event-search page also carries the cloned target header from the same indexed generation as its hits, allowing authorization consumers to bind policy to the payload observation. Content-search requests accept only metadata event filters, because literal-text filtering is the scan path described above.

The package has no provider coordinator, fallback implementation, or standalone concrete plugin. A concrete service backend inherits the implemented reads, filters, and traces while owning discovery/search observation, reconciliation, ranking, cursor generations, and query execution; the first implementation is [`@deepseek-ai/dsh-session-query-sqlite`](../session-query-sqlite/README.md).

`SessionQueryError.code` is a closed union covering request validation, missing targets, malformed surfaces, source conflicts, persistence/index failures, cancellation, invalid or stale cursors, and a deployment without a usage ledger; the exact literals are defined in [`src/config.ts`](src/config.ts).

`listEvents()`, `readSurface()`, and `traceEvent()` run the same one-pass `dsh-session` surface fold. A loaded log is valid only when event seqs are zero-based and contiguous, surface markers obey event-type eligibility, source-event arrays are nonempty and duplicate-free, references name earlier events, and each positional replacement names and cites every surface node it removes; every violation fails with `SESSION_QUERY_INVALID_SURFACE`.

<a id="usage-ledger"></a>
## Usage ledger

`readUsage(request, exec?)` and `summarizeUsage(request, exec?)` read the usage ledger: one immutable row per metered request or provider-wire attempt a session log records, keyed by `(sessionId, seq)`. The base service keeps no ledger and fails both reads with `SESSION_QUERY_USAGE_UNAVAILABLE`; a provider that keeps one serves them after bringing the ledger up to the corpus. A row states what a session consumed, when, through which provider or vendor, how each model request ended, and what its provider wire cost in time. Nothing in the ledger prices a request: that is the caller's business.

`createUsageFold(header, state)` is the pure per-session fold every provider shares, settling three families of row. An `attempt` row is written as each `llm/wire-attempt` report lands, with the endpoint origin, adapter protocol, outcome (`success`, `http-error`, `stream-error`, `transport-error`, or `aborted`), HTTP status, failure code, duration, request size, and the retry delay the provider asked for. An `llm` row is one step's model request, settled by its `assistant/message` whether or not it reports usage or, for a request that got no message, at its `step/end` or, when the log ends settled, where its last evidence landed. It carries the tokens, the `finish` (`stop`, `tool-calls`, `max-tokens`, `aborted`, or `error`), the step's attempt and retry counts, and, when the attempt that streamed the reply succeeded on the wire, the time to its first non-empty delta, the span to its last one, and its whole duration. Adapters report at most one usage chunk per request, so a second chunk for one step is a retried attempt: the earlier chunk becomes a row of its own with that attempt's facts, while a chunk whose step closes without a usage-reporting message is that request's row on the route the latest `request/header` named. `compaction/summary` and provider-written `session/title` usage are `llm` rows outside any turn; their dispatch paths log no attempt, so they record no outcome and no timing. A `vendor` row comes from the `usage` a `tool/result` or `tool/code-dispatch` carries, under the tool its `tool/call` named, with the call's duration. Events a fork copied from its parent (`seq` below `header.seedLength`) settle nothing. `push(event)` returns the rows one event settles, `finish(final)` settles an open request when the log end is final, and `state()` is what the next pass of that session resumes from.

A read page carries the rows after its cursor in ledger order, the sessions removed since it as `deletions`, and `pendingSessions`, the sessions whose in-flight request has not settled. A `SessionUsageCursor` is opaque and names the ledger and the last row read; a cursor of a ledger that was rebuilt restarts at the first row with `restarted: true`, which a reader that keys its records on `(sessionId, seq)` absorbs without duplicating one. A summary returns one row per requested group key — `bucket`, `session`, `provider`, `model`, `endpoint`, `kind`, and `finish` for `llm`; `bucket`, `session`, `provider`, `model`, `endpoint`, `api`, `outcome`, `status`, and `code` for `attempt`; `bucket`, `session`, `tool`, `vendor`, and `ok` for `vendor` — plus the window totals; `bucket` requires a UTC `minute`, `hour`, or `day` width. A `stats` list adds an exact nearest-rank distribution (`count`, `min`, `p50`, `p95`, `p99`, `max`, `mean`) of each named measure to every group and to the totals: an `llm` row carries `ttftMs`, `decodeMs`, `durationMs`, `tokensPerSecond`, `inputTokens`, and `outputTokens`, an `attempt` or `vendor` row `durationMs`, and a row without the measure is no sample. A malformed cursor, page size, or scope fails with `SESSION_QUERY_INVALID_CURSOR`, `SESSION_QUERY_INVALID_LIMIT`, or `SESSION_QUERY_INVALID_FILTER`.

## Configuration

| Key | Default | Contract |
|---|---:|---|
| `readWindowMax` | `50` | Maximum `before` or `after` raw-event count. |
| `persistedInspectConcurrency` | `4` | Maximum concurrent persisted-log inspections in one batch read; must be a positive safe integer. |

## Model Experience

None, as this trusted query service returns cloned session records only to its callers and registers no model-facing prompt, schema, tool, or message.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **No caller authorization** — this is trusted context-wide infrastructure; a future model tool or UI must constrain which sessions its caller may inspect.
- **No provider-independent runtime queue detail** — status deliberately exposes only live/persisted/running and final seq; Host-owned jobs, interactions, and queue projections remain outside this seam.
- **A failed tool call reports nothing** — a `vendor` row exists only for a call that succeeded, so a cancelled or failed `web_search` fan-out under-reports the requests its provider already served.
- **A failed title request records no usage** — title usage rides the `session/title` event of the request that produced a title.
- **Auxiliary requests record no outcome** — compaction and title rows carry tokens only: their dispatch paths log no wire attempt, so they state no `finish`, timing, or attempt facts.
- **Timing needs a reported wire attempt** — a request whose adapter reported none keeps `attempts` at 0 and its timings `null`.
