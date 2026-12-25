# @deepseek-ai/dsh-tool-session-query

English | [中文](README.zh.md)

Model tools over `ctx.sessionQuery` with id-bound exact observations and optional discovery/search filtering. The package registers one search tool and one unified inspection tool, and the shipped base and Agent Profile compositions mount it by default. Title discovery and compaction-round reading live in `session_search`, which replaced the former `session_find` and `compaction_history_inspect` tools.

## Configuration

| Key | Default | Meaning |
|---|---:|---|
| `maxSearchResults` | `100` | Maximum hits collected across internal provider pages, or events kept from one listing |
| `searchTimeoutMs` | `30000` | Cooperative deadline attached to discovery, both search passes, and event listing |
| `messageTailLimit` | `10` | Default folded current-message count returned by the `session_inspect` messages view; at most 50 |
| `logTailLimit` | `20` | Default complete raw-event count returned by the `session_inspect` history view; at most 50 |

The caller comes exclusively from `ToolExecution.exec.agent`. Exact targets are selected by opaque session id and every returned observation must retain that id; `cwd` is only an optional exact discovery/search filter, where omission leaves the deployment-visible corpus unconstrained and `null` selects sessions without a cwd. Discovery and search never expose provider cursors, offsets, page sizes, or a model-controlled limit. Because one operation consumes generation-bound provider cursors internally, `session_search` executes exclusively with sibling tool calls; `session_inspect` opts into parallel execution.

Every provider page asks for the whole remaining result budget, so a result set within the cap arrives in one page instead of one provider round per default page. A provider whose page ceiling is lower rejects that first page with `SESSION_QUERY_INVALID_LIMIT`; the page is then requested at half the size until one is accepted, and later pages keep the accepted size so their cursors stay bound to the same request.

`session_search` reads in three shapes. With `query`, it searches event content and returns each session's strongest matching event with its seq and snippet; sub-word CJK terms and camel-case identifier parts match, and compacted turns stay searchable. A session matches when its events hold any of the query terms: the sessions whose events hold more of them rank first, and the terms may sit in different events of one session. With exactly one `session_ids` entry — the literal `current` names the calling session — it lists every matching event of that one session instead, and the calling session's own listing stops immediately before the active step; without `query` that listing keeps the events passing `event_types`, sequence, and time filters, oldest first, and annotates each `compaction/summary` event with the span its round covers and the earlier rounds it folded in. With `title`, or with neither term kind, it lists sessions by current title, creation time, raw-event activity time, and session metadata, without content matches. `query` and `title` are mutually exclusive, and `title` cannot be combined with exactly one session id. A content search across sessions omits the calling session and, when only that session holds matches, says so instead of reporting nothing. Requested parent ids are deduplicated and checked for existence before indexed work. `session_inspect` dispatches summary status, folded messages, raw history, one event window, or lineage through one bounded read-only contract and never resumes cold sessions. Its messages view reads only the folded current surface; history and event views render complete raw events, shadowed and log-only records included. A `compaction/summary` event read through the event view on its own renders as its summary text and round facts instead of raw JSON; with `before` or `after` the window stays raw. Adding `seq` to lineage inspects that event's replacement and source relationships, which names the compaction round that replaced it.

Every trusted `ctx.sessionQuery` call crosses one model-boundary sanitizer. Caller cancellation is checked first and preserved exactly. Available corpus and provider diagnostics, including safely inspectable nested causes, are logged internally on a best-effort basis; unprintable failures use a fixed log placeholder. Diagnostic formatting and error classification are independently guarded, so an unprintable cause cannot escape or prevent a safely classified outer error, while unsafe classification or logging falls back to the fixed `SESSION_QUERY_TOOL_FAILED` code and message. Local argument-validation and authorization errors retain their precise tool-owned messages.

The package deliberately performs no byte or character truncation and does not import a spill backend. Deployments that need bounded inline output mount `@deepseek-ai/dsh-spill-policy`, which can replace the rendered text after execution while retaining the complete result.

## Model Experience

### System prompt

#### What the model sees

The model receives one fixed prior-history guidance section.

##### Prior-history guidance

```markdown
Session research: session_search finds prior sessions and their events. With query it searches content and returns each session's strongest matching event with seq and snippet. Write the query as plain words in any language: a session matches when its events hold any of them, the sessions holding more of them rank first, and the words may sit in different events of one session. Sub-word CJK terms and camel-case identifier parts match, and compacted turns remain searchable. Pass exactly one session_ids entry — the literal "current" names this session — to list every matching event of that one session instead; the current session stops before the active step. With that one session, omit query to list its events by event_types, sequence, or time: event_types ["compaction/summary"] lists each compaction round with the span it covers. Pass title instead of query, or neither, to list sessions by current title, creation time, or activity window; that listing returns session metadata only. Read one session with session_inspect: summary status; messages (the current folded view — compacted turns are absent); history (complete raw events, compacted originals included); one event, where a compaction summary renders as its text and round; or lineage, which names the round that replaced an event. Use session_message to continue a known ordinary session; inbox acceptance does not mean completion. Subagents are read-only here: list them with session_search parent_session_ids ["current"], read one with session_inspect, and act on one only with subagent_message and subagent_interrupt. Results are cursor-free.
```

#### Token effect

One fixed concise section is present on each request while the plugin is mounted.

#### KV Cache effect

Prefix-stable while the plugin and guidance text are unchanged.

### Tool schemas

#### What the model sees

The model sees the [two generated session-query schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-session-query): `session_search` and the unified `session_inspect` contract. No `session_search` parameter is required; `query` and `title` select its reading, and `cwd` is accepted as an optional filter but is not rendered in results.

#### Token effect

Two fixed read-only schemas are sent on each request while visible.

#### KV Cache effect

Prefix-stable while tool visibility and definitions are unchanged.

### Tool results

#### What the model sees

Each successful call emits one plain-text block. A session listing includes current titles and activity metadata without content-match fields; a content search includes titles and best-match excerpts. An event listing and a single-session search number their events with seq, type, surface, and time; a compaction summary row also states the span its round covers. Inspection history and event views include complete event JSON except for a summary read on its own, messages remain the folded current model-message surface, and lineage includes all authorized relationships. The generic spill policy may replace oversized inline text with its preview, opaque locator, and retrieval hint.

#### Token effect

Results are data-dependent and remain in logged tool history until compaction; `maxSearchResults` bounds search hits and listed events.

#### KV Cache effect

Append-only result text follows the reusable request prefix and does not invalidate earlier cache entries.

## Known Limitations and Deferred Work

- Search returns at most the deployment cap and asks the model to narrow its query when more matches exist; it offers no continuation token.
- Relevance is literal: a query matches the terms it shares with the stored text, so a paraphrase that shares no term returns nothing, and sessions that share the query terms through directory listings, instruction templates, or long summaries tie on coverage; bm25 of each session's strongest event, time, and the session id then decide. The search provider's strict conjunction (`match: 'all'`) is not exposed to the model.
- An event listing without `query` reads the session's events in seq order and stops at the deployment cap, so a long session's newest events need `event_seq_from`, a time bound, or `session_inspect` history.
- Mounting this opt-in Consumer exposes deployment-visible session discovery; session ids are bearer-like opaque references and must remain unguessable.
- Custom compositions without the generic spill policy accept complete trace and event payloads inline.
