# Agent Note: Sidebar search Load more

Status: implemented

English | [中文](2026-12-29-sidebar-search-load-more.zh.md)

## Problem

The [first sidebar search](2026-07-27-web-session-search.md) answers one page of 20 sessions and tells the user to narrow the query. A query that matches dozens of conversations cannot be browsed past the first 20, while loading every match up front would spend index work and browser rows on results nobody reaches. The original note rejected exposed cursor pagination to keep interaction and cancellation state bounded.

## Decision

Each `session.search` request returns one batch of at most 20 sessions. The [gateway](../../../../packages/host/apiproxy/README.md) adds `nextCursor` to a page with `hasMore` and accepts it back on the next request. The [sidebar](../../../../packages/client/ui-workspace/README.md) shows a Load more action only while the Host reports more, requests the next batch on click, and appends it behind the loaded rows without touching the query, the open session or the draft. Nothing is prefetched and nothing loads on scroll. The cumulative cap is five batches (100 rows): past it the list says it shows the first 100 results and offers no further batch. A new query, a scope change or a collapsed sidebar restarts from the first batch.

### Wire cursor

The wire cursor wraps the provider's own [`SessionSearchCursor`](../../../../packages/session-query/session-query/README.md) with the learned provider page size, the provider page holding the Host's lookahead, and the rows of that page before it, bound to the query, scope and archive filter. The provider orders a cross-session page by term coverage, bm25, event time, session id and seq, and binds its cursor to the index generation, so within one generation the resumed page returns the same rows and the batches neither repeat nor skip a session. The Host re-checks list visibility for every batch. A request that carries a cursor never restarts: a moved-on generation answers `session-search-rejected` with `SESSION_QUERY_STALE_CURSOR`, and a malformed, foreign or no longer accepted cursor answers the same code with `SESSION_QUERY_INVALID_CURSOR`. The client keeps the loaded rows, offers a retry after other failures, and turns the action into Search again after a refusal.

## Alternatives considered

- **Exclude already shown session ids instead of a cursor.** Each click would re-rank the whole stream and skip the shown ids, so later pages reflect the latest index without a stale error. It costs a bounded id list on the wire, repeated retrieval of earlier results and a second ranking policy. The cursor reuses the provider's existing continuation and stays valid in the single-user local deployment, where a write between two clicks is rare.
- **Keyset cursor on the ranking tuple.** A keyset over coverage, rank, time and session id would survive unrelated writes, but the SQLite layer has no exclusive-key path and adding one changes the provider the model tool shares. The provider's offset cursor with its generation check needs no provider change.
- **Carry the lookahead row inside the cursor.** This saves one provider page per batch but puts result rows into a client-held token that then needs its own re-validation. Re-reading the one page that holds the lookahead keeps a single visibility path.
- **Infinite scroll or prefetch.** Rejected by the product decision: the user asks for each batch explicitly.

## Consequences

The first page stays one round trip and every further batch is one request. Each continuation re-reads the provider page that holds the previous batch's lookahead, so a batch costs two provider pages of index work. A write to any indexed session between two clicks refuses the continuation and the user restarts from the first batch; the browser never silently re-ranks under a list the user has scrolled. The model-facing `session_search` contract, the index schema and the [relevance ranking](../bug-fix/2026-12-25-session-search-relevance-recall.md) are unchanged.

## Testing

Gateway tests page 60 sessions across three batches without a repeat or a skip, return the lookahead of an exhausted stream as the final batch, re-check the archive set per batch, reject malformed and foreign cursors before touching the index, report a stale or refused continuation instead of restarting, and carry the learned provider page size. Schema tests pin the cursor bound, that `nextCursor` rides exactly the pages with `hasMore`, and the refusal code. Client tests cover append without re-search, the five-batch cap, the loading and failed states with retry, the refused continuation with Search again, and the reset on scope change. The [browser scenario](../../../../apps/web/tests/sidebar-search-load-more.e2e.ts) pages 100 of 101 seeded persisted sessions across five batches over SQLite, counts one request per batch, and pins the Load more control and the capped note.
