# Agent Note: Session search ranks relevance — OR recall, joint term coverage, bm25, and Porter stemming

Status: implemented

English | [中文](2026-12-25-session-search-relevance-recall.zh.md)

- Date: 2026-12-25
- Scope: `dsh-session-query`, `dsh-session-query-sqlite`, `dsh-tool-session-query`, `dsh-client-connection`, `dsh-host-apiproxy`, `docs/tool-catalog`
- Owner direction: no embedding retrieval; every other step follows the recorded investigation.

## Problem

`session_search` and the Web search box answered a natural-language query with an empty page. Both reach `SqliteSessionQueryEngine`, whose default required every query term inside one matching event, an FTS5 AND of the folded terms. Three ordinary queries fail that way. Two words of one recollection sit in different events of the same session, one written by the user and one by the assistant, so no single event holds both. An unspaced Chinese sentence folds into overlapping two-character terms that must all coexist in one event, which is close to demanding the verbatim sentence. An inflected English word such as `timeouts` never reaches its base form `timeout`.

The two-pass fallback of the [tool diet](../simplification/2026-12-11-tool-diet-session-search-and-compaction-outline.md) did not close the gap. It ran only after the strict pass found nothing outside the calling session and only for a query with at least two whitespace-separated terms, which excludes every unspaced CJK sentence. Its `match: 'any'` pass then ranked a session by its best event alone, so a session whose events jointly held every term ranked no higher than one holding a single term.

Measured on an owner-provided corpus of 27 real sessions, a 507 MB derived index: of 20 queries reworded from the sessions' own tasks, the default returned an empty page for 10 and the expected session first for 5. Of 20 queries built from two fragments that sit in different events of one session, 14 returned an empty page.

## Decision

### Relevance is the default; the strict conjunction is opt-in

- `SessionMatchMode` is `'all'`. `match: 'all'` requires every folded term inside one matching event, as the default did before. Any other `match` value, including `'any'`, fails with `SESSION_QUERY_INVALID_FILTER`; a pre-release contract carries no alias.
- Without `match`, `searchSessions()` and `searchEvents()` recall an event that holds any query term and rank by relevance.

### Recall expression and rank keys

- `relevanceExpression()` in [`session-query-sqlite`](../../../../packages/session-query/session-query-sqlite/src/query.ts) builds the MATCH: every token of the folded query is one phrase, every whitespace-separated word is one phrase of its folded tokens, and OR joins them. bm25 weighs a phrase by how few events contain it, so an event holding a whole word — a camel-case identifier, a page reference, a quoted sentence — ranks above one that only scatters its tokens. The expression stays in the caller's token forms and FTS5 stems it exactly as it stemmed the index.
- An event ranks by the number of distinct query terms it holds, then by FTS5 bm25, then by event time and seq. A session ranks by the number of distinct query terms its scoped events hold together, then by that order applied to the event holding the most terms, with the session id breaking the last tie. That event is the `bestMatch`.
- `scoredDocumentsSql()` scores every hit with bm25 inside the MATCH and counts terms only for the scoped hits through the `fts5vocab` companion, so ranking still never rescans the corpus and never joins an unindexed intermediate.

### Tokenizer and folding

- Every FTS5 table — `docs`, `titles`, and the TEMP tokenizer oracle — uses `porter unicode61`.
- `ngramFtsText()` follows a token that joins letters and digits (`p103`, `utf8`, `第50页`) with its parts while keeping the whole token, so `103` reaches `p103` and an exact lookup of `p103` stays as selective as before.
- `SESSION_QUERY_SQLITE_SCHEMA_VERSION` rose from 15 to 16: index text and tokenizer changed, so derived tables rebuild in place.

### Consumers

- `tool-session-query` issues one request per query and passes no match mode; the partial-match pass and its note are gone. `PROMPT_TEXT`, the tool description, and the `query` parameter description tell the model to write plain words in any language and that the sessions holding more of them rank first.
- The Web search box (`session.search` in `dsh-host-apiproxy`) calls the default and changes no code. The browser fixture of `dsh-client-connection` mirrors the rank keys.
- `docs/tool-catalog.md` is regenerated. Its Chinese counterpart, the package READMEs, the subsystem page, and the acp and Web system-prompt snapshots follow the source.

## Alternatives considered

- **Keep the AND default and widen only the tool fallback.** The Web search box and every other engine consumer keep the empty page, and no gate on whitespace-separated terms can help an unspaced CJK sentence. Relevance became the engine default instead.
- **Embedding retrieval.** Rejected by the owner for this change. The repository has no embedding capability, and a model choice, vector storage without a SQLite vector extension, and content egress each need their own decision. Literal relevance is the layer such a retrieval would rank on top of.
- **Pure bm25 without term coverage.** Measured on the same corpus: it ranks the expected session first for 85% of each exact-evidence group against 93% and 95% for coverage-first, because a short event holding one fragment outscores the event that holds more of the query. Rejected.
- **Sum of bm25 over a session's events.** A long session with many weak single-term matches accumulates score: first place for 25% of the reworded queries against 70% for the strongest event. Rejected.
- **IDF-weighted coverage and whole-word coverage as a third key.** Each measured on the same corpus. Weighing coverage by IDF lowered one reworded query and raised none; a whole-word count before bm25 moved none. Neither is shipped.
- **The minimum bm25 over a session's events.** It raised the reworded group by two queries and lowered each exact-evidence group by one, because one strong event of a very large session outranks the session that holds the whole query. The rank of the event holding the most terms stays.
- **Keep `match: 'any'` as an alias of the default.** Two spellings of one behavior invite the question of which to use. The value is rejected instead.
- **A segmenter, synonyms, or cross-language normalization.** The verdict of the [CJK recall note](../feature/2026-09-15-session-search-cjk-and-merged-scopes.md) stands: a dependency with a nondeterministic recall surface.

## Consequences

- A natural-language query returns ranked sessions instead of an empty page. On the same corpus and 67 queries the default returns no empty page; the cross-event group ranks the expected session first for 100% of its queries against 30%, the single-event group stays at 100%, and the reworded group ranks first for 55% and within the first three for 75%, against 25% and 35%.
- Two reworded queries stay out of reach: one puts a Chinese sentence to Japanese text, the other a simplified-Chinese word to kanji. Literal matching shares no token with either. The provider README records this as a Known Limitation.
- Sessions that share the query terms through directory listings, instruction templates, or long compaction summaries tie on coverage. bm25 of the strongest event, event time, and the session id then decide, so a summary that mentions every term can outrank the session whose instruction names the topic; the other seven reworded queries land between second and sixth place behind such sessions. The provider README records this too.
- The default scores every hit of an OR query. On the 507 MB index a query takes about 115 to 155 ms against about 65 ms for the strict conjunction, and the standing limit remains: a stopword in a gigabyte-sized session takes seconds.
- A caller who needs every term inside one event opts in with `match: 'all'`. For a tool caller the ranking already puts the events that hold every term first, so the tool passes no mode.
- A derived index rebuilds once on its first open after the schema bump.
- A stem that is not a substring of its source word, such as `timing`, anchors the excerpt window at the document start. The prose itself stays exact.

## Verification

- `session-query-sqlite`: red-then-green tests for default partial recall in both scopes, joint term coverage across the events of one session for spaced and unspaced CJK, a whole identifier outranking its scattered parts, Porter stemming, letter-digit token parts, the strict conjunction, the rejected `any` mode, and the tie order. `query.spec.ts` pins `relevanceExpression()` and the folded form of `v4Pro`.
- `tool-session-query`: one provider request per query with no match mode and no partial-match note. Through the real provider, the integration suite ranks split terms within one session and across sessions and recalls a sentence that shares one two-character window.
- `dsh-client-connection`: the fixture ranks a session whose events hold both words above one holding a single word, and an event holding both above a session that scatters them.
- Keyless snapshots: the acp `session-query-spill` system prompt and tool schemas and the Web `fresh-round-trip` system prompt are refreshed after `pnpm run build`; the full `pnpm run test:snapshot` replay passes.
- Real corpus: the 27 owner-provided sessions were indexed from an isolated copy on the owner's machine. Session text never left that machine and none is quoted here. The queries are 27 built from two fragments of one event, 20 from fragments of two events of one session, and 20 reworded from the sessions' tasks.
