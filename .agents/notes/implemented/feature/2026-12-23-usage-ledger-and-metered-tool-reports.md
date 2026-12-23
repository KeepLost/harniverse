# Agent Note: The usage ledger reports what each session consumed, and tools report their metered requests

Status: implemented

English | [中文](2026-12-23-usage-ledger-and-metered-tool-reports.zh.md)

- Date: 2026-12-23
- Scope: `@deepseek-ai/dsh-session-query`, `@deepseek-ai/dsh-session-query-sqlite`, `@deepseek-ai/dsh-host-apiproxy`, `@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-session`, `@deepseek-ai/dsh-agent-loop`, `@deepseek-ai/dsh-web`, `@deepseek-ai/dsh-tool-web`, `@deepseek-ai/dsh-session-title`, `@deepseek-ai/dsh-session-title-llm`
- PR: pending (this note ships with the change)

The owner wants to account for what Harniverse consumes — tokens per session, per model, and per period, and the vendor requests tools such as `web_search` and `web_fetch` make — in order to apply upstream billing policies. An earlier proposal to build cost or quota enforcement into Harniverse was rejected: a provider's pricing and limits change without notice, and a plugin that encodes them rots with every change. This note records the split that replaces it. Harniverse meters; it states what was consumed, when, by which session, and through which provider or vendor. An external program reads those facts and owns the policy. The same ledger also states how each model request ended and what its provider wire cost in time, so a program can watch the health of one model route the way Prometheus watches a vLLM server; those measures ride the same two reads.

## Problem

- **Token usage existed only as a whole-session total.** The `tokenUsage` projection of [`dsh-token-meter`](../../../../packages/llm/token-meter/README.md) sums four buckets for one session and names neither the model nor the turn. A program that wanted usage per model had to page every session's complete `session.history`, message bodies included, and re-implement the fold.
- **Auxiliary requests were invisible.** The model request behind a generated title discarded its provider-reported usage; no reader of the log could account for it.
- **Vendor requests were untraceable.** [`WebSearchResult`](../../../../docs/subsystems/web.md) and `WebFetchResult` named no provider, the durable `tool/result` carried no request count, and one `web_search` call fans out to up to four provider requests. Counting `tool/call` events answered neither "which vendor" nor "how many requests".
- **A `run_code` sub-call kept no presentation payload.** `presentationMeta` runs for top-level calls only, so any convention riding on it would have missed every tool a program dispatched.
- **Nothing said how a request ended or what it cost in time.** The `sessionStats` projection sums a first-token time per session only, and an attempt that failed and was retried left no trace outside the raw `llm/wire-attempt` and `llm/retry` events. A program could not tell a healthy model route from one that was failing and retrying, nor place a first token or a decode span per request and per model.

## Decision

### One ledger inside the session-query index

`readUsage` and `summarizeUsage` joined the [`SessionQueryEngine`](../../../../packages/session-query/session-query/README.md#usage-ledger) seam, and the [SQLite provider](../../../../packages/session-query/session-query-sqlite/README.md#usage-ledger) keeps the ledger in its derived index (schema version 15): `usage_rows` holds one immutable row per model request, per provider-wire attempt, per tool-call report, and one `deleted` row per session that left the corpus, and each session row stores the fold state of its staged and visible suffix. Every indexing pass drives the shared pure `createUsageFold` over the events it already stages, so a row is written in the slice transaction of the event that settled it and no log is read a second time. A pass that discards a stale suffix resumes from the visible fold state; a rebuilt session re-derives its rows.

### Rows settle from the log

Three families of row settle from the log. An `attempt` row is written as each `llm/wire-attempt` report lands — the agent loop already logs one per provider-wire attempt — with the endpoint origin, adapter protocol, outcome, HTTP status, failure code, duration, request size, and the retry delay the provider asked for. An `llm` row is one step's model request whether or not it succeeded: its `assistant/message` settles it with the usage it reports, and a request that got no message settles at its `step/end`, or where its last evidence landed when a settled log ends inside the step, with no tokens. Adapters report at most one usage chunk per request, so a second chunk for one step is a retried attempt: the earlier one becomes a row of its own carrying that attempt's facts, and a chunk whose step closes without a usage-reporting message is the request's row on the route the latest `request/header` named. `compaction/summary` and provider-written `session/title` usage are `llm` rows outside any turn. A `vendor` row comes from the `usage` a `tool/result` or `tool/code-dispatch` carries, under the tool its `tool/call` named, with the call's duration. The `tokenUsage` projection keeps only the last attempt, so a session with retried steps shows a larger ledger than status line. Events a fork copied from its parent (`seq` below `header.seedLength`) settle nothing: the parent's ledger already holds them. A running session's open request stays pending until it settles — `pendingSessions` counts such sessions — while a cold or idle session settles its open request at the log end.

A cursor names the ledger's epoch and the last row read. An index rebuilt in place gets a new epoch, and a cursor of the previous one restarts at the first row with `restarted: true`; because a row is keyed by `(sessionId, seq)`, a reader that upserts on that key absorbs the restart without a duplicate. Removing a session drops its rows and records a deletion, so a reader learns that its own copy is now the only record.

### Every request states its outcome and timing

An `llm` row's attempt is the one that streamed the settled reply, or the last one a request without a reply took. `finish` is the `kind` of that attempt's finish chunk — `stop`, `tool-calls`, `max-tokens`, `aborted`, or `error` — or, when none landed, the outcome its wire report proves; `aborted` is a cancellation on the Harness side and not a provider failure. `attempts` counts the step's wire reports and `retries` its `llm/retry` and `model/fallback` records up to the settling event. Timing is derived from the log rather than measured anew: a success report's time less its `durationMs` is the attempt's dispatch, so `ttftMs` is the time to its first non-empty delta, `decodeMs` the span to its last one, and `durationMs` the whole attempt. An adapter that reports no wire attempt leaves the counts at 0 and the timings `null`; compaction and title requests dispatch outside the agent loop, log no attempt, and carry tokens only. No durable event changed: every build since wire reporting already wrote what the fold reads, so the schema-15 rebuild backfills outcome and timing for existing sessions.

### Summaries carry exact distributions

`usage.summary` groups `llm` rows by `bucket`, `session`, `provider`, `model`, `endpoint`, `kind`, and `finish`; `attempt` rows by `bucket`, `session`, `provider`, `model`, `endpoint`, `api`, `outcome`, `status`, and `code`; and `vendor` rows by `bucket`, `session`, `tool`, `vendor`, and `ok`, over a UTC `minute`, `hour`, or `day` bucket. A `stats` list names measures — for an `llm` row `ttftMs`, `decodeMs`, `durationMs`, `tokensPerSecond`, `inputTokens`, and `outputTokens`; for an `attempt` or `vendor` row `durationMs` — and every group and the window totals gain an exact nearest-rank distribution with `count`, `min`, `p50`, `p95`, `p99`, `max`, and `mean`. A row without the measure is no sample. The samples are the window's rows themselves, so a request whose stats would read more than 200,000 rows is refused with `SESSION_QUERY_INVALID_FILTER` rather than sampled.

### Tools report usage through the executor

`ToolUsage { vendor, requests }` lives in [`@deepseek-ai/dsh-session`](../../../../packages/core/session/README.md), and a tool may declare `output.usage(args, value)`. The executor in [`@deepseek-ai/dsh-tools`](../../../../packages/core/tools/README.md) calls it for every successful execution, top-level and `run_code` sub-calls alike, validates the report after detaching it — a non-empty `vendor` and a `requests` safe integer of at least one — and fails the call as a `ToolOutputError` otherwise. The report rides the durable result as `tool/result.usage` or `tool/code-dispatch.usage`. The report states what was consumed and by which service; pricing never belongs in it.

### The web seam names its serving provider

`WebRuntime.search()` and `fetch()` return `ServedWebSearchResult` and `ServedWebFetchResult`: the provider's outcome plus the id of the provider that served it. `web_search` carries `provider` and `requests` on its canonical value — distinct queries run — and `web_fetch` carries `provider`; both report them through `output.usage`. A failed call reports nothing: no successful result exists for the executor to project. One call is assumed to use one provider, which holds because every query of a fan-out resolves its provider in the same synchronous tick.

### Title requests record their usage

`SessionTitleProviderResult` and the `session/title` event carry an optional `usage`, validated the way `model` is. A title request that fails records nothing, since no title event lands.

### Two reads on `/api`

`usage.read({ after?, limit?, family?, sessionIds? })` pages rows of all three families in ledger order with `deletions` and `pendingSessions`; `usage.summary({ family, from?, to?, bucket?, by?, stats?, sessionIds? })` groups one family by the keys above and fails with `SESSION_QUERY_INVALID_FILTER` past 10,000 groups or past 200,000 rows of stats rather than truncating. Both are `harniverse.observe` reads in the legacy unary map, because the session reads an external program already uses live there and `api.describe` enumerates them. The wire types are stated in [`dsh-host-apiproxy`'s browser-safe contract layer](../../../../packages/host/apiproxy/src/api/usage.ts) rather than imported from the session-query root entry, which drags host services into every client program. A deployment without a ledger answers `usage-unavailable`; a refused request answers `usage-request-rejected` with the ledger's closed code as `reason`.

### Durable-format additions

Three existing events gained an optional field and nothing else: `tool/result.usage`, `tool/code-dispatch.usage`, and `session/title.usage`. A log written before this change replays unchanged because every reader treats an absent field as "no report". A log written after it replays on an earlier build because the envelope validation ignores unknown data fields. [`docs/session-contract-digest.json`](../../../../docs/session-contract-digest.json) was regenerated for these payloads; the `session-title-after-turn` keyless snapshot was re-authored through the ordinary app composition and now carries the title request's usage, while every other snapshot is byte-identical.

## Alternatives considered

- **A built-in cost or quota plugin** — rejected by the owner before this work: it encodes upstream pricing and limits that change without notice.
- **Per-session projections only** — `usageByModel` and `usageByTurn` units need no new wire method, but a turn-level cross-session total takes one call per session, cold sessions answer only from their last checkpoint, and no time window can be asked.
- **A separate usage plugin with its own ledger** — it isolates the accounting rows but must re-implement the incremental scan, the single-owner lock, and the checkpointing the search index already has, and reads every cold log a second time.
- **A Prometheus text exposition endpoint or a metrics plugin** — per-request precision is lost in counters, and the Access Token lifetime of at most fifteen minutes is hostile to a scraper; a script that wants counters derives them from `usage.summary`. The owner asked for the measures without a dedicated endpoint, so they ride the two reads every consumer already has.
- **Server-side `turn` and `step` grouping** — the first design grouped by turn on the server; the owner's framing was a metrics feed, so rows carry `turn` and `step` as fields and the reader buckets them.
- **A `tool/result.meta.usage` convention** — `presentationMeta` runs for top-level calls only, so a `run_code` sub-call would have reported nothing; the first-class `output.usage` projector runs for every call.
- **Replacing a step's earlier sample, as `tokenUsage` does** — it under-counts a retried step to its last attempt; the ledger keeps one row per attempt because each attempt was a billed request.
- **Fixed histogram buckets** — Prometheus fixes bucket edges before the data exists and loses the tail inside a bucket; the ledger keeps every row, so a summary computes exact nearest-rank quantiles and refuses a window too large to read.
- **Timing measured at the wire** — a live timer in each adapter would need a new durable field per measure and would time nothing in logs written before it; the agent loop already logs every wire report and every chunk's time, so the fold derives the measures and the rebuild backfills them.
- **Counting only requests that reported usage** — a failed request reports none, and failed requests are what a route's health is about; every step request settles a row and every wire attempt is a row.

## Consequences

- An external program can bill on consumption without reading a message body: one `usage.read` page per interval, keyed on `(sessionId, seq)`, is a complete record.
- The first `usage.*` call after the corpus changes indexes the changed sessions before answering, on the same terms as search; the first call after this change rebuilds the index once, as any schema bump does.
- Deleting a session removes its ledger rows and records a deletion; a program that bills on history must have read them first.
- A failed or cancelled tool call reports nothing, so a `web_search` fan-out whose sibling fails under-reports the requests its provider already served.
- Tools defined inside the `cordis-host-runner` sandbox do not forward `output.usage` and report nothing.
- The ledger covers every session the index can see, including subagent-origin sessions.
- A request that failed before reporting usage is an `llm` row with zero tokens, and an unfiltered `usage.read` also returns `attempt` rows; a program that counts requests as rows filters by `family` and `finish`.
- Stats read every row of their window, so a window past 200,000 rows is refused; a monitor buckets by minute or hour.

## Testing

- Unit, each new case red before its change. `@deepseek-ai/dsh-session-query` folds message, chunk-only, retried, failed, aborted, fallback, compaction, title, vendor, timed-attempt, and fork-inherited events, and normalizes both reads; `@deepseek-ai/dsh-session-query-sqlite` pages with a cursor, restarts on another epoch, reads each family, keeps a running session's streaming request pending, settles an idle session's open request, records a deletion, re-derives after a log rewrite, fails a malformed stored fold state, groups every family by its keys, buckets by the minute, computes exact stats per group and over the window, and refuses stats past the row bound; `@deepseek-ai/dsh-host-apiproxy` maps the service's refusals and cancellations onto the wire and validates the request and value schemas, `attempt` rows, and stats.
- `@deepseek-ai/dsh-tools` reports usage for a top-level call and a `run_code` sub-call, turns an invalid report and a throwing projector into output errors, and records nothing when no projector is declared; `@deepseek-ai/dsh-agent-loop` carries the report onto `tool/result`; `@deepseek-ai/dsh-web` stamps the serving provider on both results; `@deepseek-ai/dsh-tool-web` reports the distinct-query count and `requests: 1`, and nothing on failure; `@deepseek-ai/dsh-session-title` and `@deepseek-ai/dsh-session-title-llm` carry and validate title usage.
- A real composition: `apps/web/tests/smoke-real.e2e.ts` boots `dsh web` from the published entry against a mock provider, runs one round whose first model step calls `web_search` with two queries and `web_fetch`, fails the closing request's first attempt with HTTP 500 so `llm-retry` repeats it, waits for the provider-written title, and asserts that `usage.read` returns two step rows, one title row, and two vendor rows with the expected requests, that the retried step states `attempts: 2`, `retries: 1`, its `finish`, and non-null timings beside three `attempt` rows — success, `http-error` 500 `SERVER`, success — that `usage.summary` groups both families, groups attempts by outcome, status, and code, carries `stats`, and that a refused summary carries `SESSION_QUERY_INVALID_FILTER`.
- The `session-title-after-turn` keyless snapshot was refreshed through `DSH_SNAPSHOT=refresh`; the session contract digest was regenerated after the additive payloads above were recorded here.
