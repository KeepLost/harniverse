# Agent Note: The two usage reads become an event stream and a cumulative snapshot

Status: implemented

English | [中文](2026-12-27-usage-streams-and-cumulative-summary.zh.md)

- Date: 2026-12-27
- Scope: `@deepseek-ai/dsh-session-query`, `@deepseek-ai/dsh-session-query-sqlite`, `@deepseek-ai/dsh-host-apiproxy`
- PR: pending (this note ships with the change)
- Extends: [the usage ledger and metered tool reports](2026-12-23-usage-ledger-and-metered-tool-reports.md)

The owner wants the two usage endpoints to carry the whole consumption story without new endpoints: `usage.read` as an event stream a consumer can follow live, and `usage.summary` as a cumulative snapshot a program can sample on its own interval and difference, the way a Prometheus scraper works against a vLLM server — without Prometheus scraping itself, without a second port, and with Harniverse still never uploading telemetry anywhere.

## Problem

- **The reads answered only on demand.** A consumer that wanted to follow consumption live had to poll `usage.read` on its own clock; there was no stream.
- **The structure around a request was invisible.** The ledger settled model requests, wire attempts, and usage-reporting tool calls; it had no row for a turn boundary, none for a tool call that reported no usage, and no row carried the session's lineage (parent session, origin, delegation depth, agent profile) or the request parameters the `request/header` named.
- **Summary totals had no stable zero.** A consumer computing rates needed counters over a defined span; summing the whole ledger mixes runs and can shrink when a session is deleted.

## Decision

### Five families of row, with lineage and parameters

The ledger settles two more families from the log. Every `turn/start` and `turn/end` is a `turn` row; the end row carries the end reason's kind and the start → end span. Every `tool/result` is a `tool` row — tool name, model call id, outcome, and duration — whatever tool it named and whether or not it reported usage; `run_code` sub-calls stay `vendor`-only. Every row now carries the lineage the session header states (`parentSessionId`, `origin`, `delegationDepth`, `agentProfile`), and an `llm` row carries the request parameters (`maxTokens`, `temperature`, `stopSequences`, `reasoningEffort`) the latest `request/header` named, alongside the route it already carried. A `vendor` row gains the model call id. The derived-index schema version moves 16 → 17, which rebuilds the index in place and re-derives the rows from the logs.

Derived quantities stay derived: the cache hit rate (`cacheReadTokens` over all three input buckets), the decode and end-to-end token rates, per-token latency, and the OTel-inclusive token totals (`input + cacheRead + cacheWrite`) are formulas over existing fields, documented in the READMEs rather than minted as columns. Content — prompts, tool arguments and results, error messages — still never enters the ledger.

### `usage.read` streams server-sent events on GET

`GET /api/usage.read` joins the no-envelope GET-stream family of the fetch handler. The `after` query parameter (or a `Last-Event-ID` header) replays the durable rows from that cursor, and the stream then follows the ledger: every frame is a `usage/page` payload holding one unary page, so a consumer parses stream and unary reads with one type. The stream wakes on the host's `session/event`, latches a settlement that lands while it reads its next page, and polls every ten seconds, which is how the ledger of harness logs the host does not hold live is discovered.

Production is pull-based: the ledger is read only when the consumer pulls the next frame, so a slow consumer bounds host memory to one page and falls behind on the durable ledger instead of buffering server-side. This replaces the bounded-drop queue the first proposal sketched: rows are immutable and keyed by `(sessionId, seq)`, so nothing is lost by falling behind and a consumer catches up through the unary read from its own cursor. The stream's cancellation is the response's, not the request's — a consumer that closes the body aborts the tail's next poll at once. The capability stays `harniverse.observe`; the same path still serves the unary POST read.

### `usage.summary` answers a cumulative snapshot

A `{ cumulative: true }` request returns the whole-ledger snapshot since the host process started: `startTime`, `pendingSessions`, counters over all five families (requests, attempts, tool calls, ended turns, vendor requests, and the five token buckets), and fixed-bucket histograms — OTel GenAI duration bounds extended past 60 s for long inferences, and the OTel token bounds — each with cumulative bucket counts, the observation count, and the sum. The query runs in SQL with `time >= startTime` and never reads rows back. Rows settled before `startTime` count nowhere, so deleting a session no live run settled cannot lower a counter; deleting a session this run settled can, and that is the snapshot's one non-monotonic edge. The grouped and windowed summaries are untouched.

### No Prometheus endpoint, still

The [previous note](2026-12-23-usage-ledger-and-metered-tool-reports.md) rejected a Prometheus text exposition endpoint; this change does not revive it. There is no new endpoint, no text format, and no scraper credential question: `usage.summary` keeps its POST JSON shape, and a consumer that wants counters samples the snapshot and differences it. The histograms exist because the consumer asked for distribution-shaped data a snapshot can carry without reading rows.

## Alternatives considered

- **A dedicated `usage.events` endpoint beside the two reads** — rejected by the owner: no new endpoints for this; the two reads are the contract.
- **A bounded per-subscriber queue with drop-oldest `gap` frames** — the first sketch. With a pull-based response the queue can never fill and the gap protocol would be dead machinery; falling behind on the durable ledger is strictly safer than dropping and asking the consumer to catch up.
- **Deriving a gap frame from the ReadableStream's queue** — the eager-drain carrier never applies consumer backpressure to the producer, so a queue there bounds nothing; the memory would only move into the response stream's buffer.
- **A Prometheus text exposition endpoint** — already rejected by [the ledger note](2026-12-23-usage-ledger-and-metered-tool-reports.md); the cumulative snapshot answers the same counters-and-buckets need without a new endpoint, a text format, or a scraper credential.

## Consequences

- A consumer follows consumption live from `GET /api/usage.read`, or samples `{ cumulative: true }` and differences it; both parse with the types the unary reads already publish, and no consumer needs a second connection family.
- The first `usage.*` call after this change rebuilds the derived index once (schema 17) and re-derives the ledger from the logs, as any schema bump does.
- Every ledger row names its session's lineage and an `llm` row names its request parameters, so a consumer can group by delegation depth, origin, or sampling settings without reading a message body.
- The stream's tail is pull-based: a slow consumer bounds host memory to one page and falls behind on the durable ledger, catching up by cursor through the unary read; nothing is dropped and no gap protocol exists to implement.
- A cumulative counter can only drop when a deletion removes a session the run settled; the edge is stated in both packages' READMEs and the snapshot's `startTime` exposes the restart a consumer must reset on.
- Content — prompts, tool arguments and results, error messages — still never enters the ledger or the stream, by the same construction the ledger note introduced.

## Verification

- `packages/session-query/session-query/tests/usage.spec.ts` — turn and tool rows, lineage and parameters, cumulative normalization.
- `packages/session-query/session-query-sqlite/tests/usage.spec.ts` — new families and columns round-trip through the index, lineage and parameters survive storage, turn/tool summaries, and the cumulative snapshot's counters, bucket counts, and `startTime` filter.
- `packages/host/apiproxy/tests/api-proxy-usage.spec.ts` — the stream's replay-then-tail, cursor naming, wake latch, unavailable-ledger refusals, and the GET carrier's SSE framing, query parameters, and `Last-Event-ID`; the cumulative wire schemas.
- `apps/web/tests/smoke-real.e2e.ts` — a real round through the assembled Host: the ledger's turn and tool rows beside the metered ones, their summaries, the cumulative snapshot, and the GET replay on the `usage.read` path.
- `pnpm run typecheck`, oxlint over the changed files, and the four touched suites.
