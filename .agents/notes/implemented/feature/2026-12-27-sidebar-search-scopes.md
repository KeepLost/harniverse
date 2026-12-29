# Agent Note: Sidebar search scopes

Status: implemented

English | [中文](2026-12-27-sidebar-search-scopes.zh.md)

## Problem

An error code can appear only in a tool result. The [original sidebar search](2026-07-27-web-session-search.md) limits retrieval to messages. Including every tool output by default lets repeated build logs compete with the conversations people remember. Filtering archives after taking the top 20 can also hide the first active match.

## Decision

The [sidebar](../../../../packages/client/ui-workspace/README.md) defaults to messages, with separate calls, results and combined scopes. The combined scope uses one ranked stream so terms in different event kinds can contribute to one session's score. The [gateway](../../../../packages/host/apiproxy/README.md) checks event type and placement together: only `tool/call` uses `log-only`. A call cannot identify whether its associated message has been replaced. The UI discloses historical calls in both scopes that include them. Assistant messages can also contain embedded calls. Reasoning blocks remain excluded.

The sidebar requests active, nonblank sessions before counting. Its query and scope jointly identify the response, and a continuation the [load-more decision](2026-12-29-sidebar-search-load-more.md) adds to it. Metadata matching in Messages and All works through an index failure; reserving only five leading local rows leaves room for ranked hits even when the Workspace name matches every row. The best event supplies the excerpt, source and time. [Display rules](2026-12-03-display-only-credential-concealment.md) mask recognized credentials before literal highlighting. A fragment can lack the surrounding evidence needed to recognize a credential. Display masking gives no authorization guarantees.

## Alternatives considered

- **Invoke `session_search` from the browser.** The tool assumes a calling agent and excludes its own session from broad content searches. The browser needs list visibility and structured results. Both consumers use `ctx.sessionQuery` directly.
- **Install another index.** Independent indexing duplicates reconciliation and deletion work and can give the two consumers inconsistent rankings.
- **Run three queries for All.** Merging separate pages loses joint term coverage and would require a second ranking policy.

## Consequences

The scope selector makes tool output discoverable without a model request. A session has one best excerpt, which can omit terms matched elsewhere. The [original limits](2026-07-27-web-session-search.md) still bound work and navigation. The model tool, index format and canonical log stay unchanged.

## Testing

Gateway tests cover scoped filters, mismatched event placement and an active result behind 20 archives. Client tests cover ID priority, fallback, cancellation and masked highlights. The [browser replay](../../../../apps/web/tests/navigation-panes.e2e.ts) checks all four scopes on one unopened persisted session through SQLite, then opens it with the query intact. The [load-more scenario](../../../../apps/web/tests/sidebar-search-load-more.e2e.ts) pages the messages scope in batches.
