# Agent Note: Search scope, order, streaming, and incomplete results for glob/grep

Status: implemented

English | [中文](2026-12-30-search-scope-order-and-incomplete-results.zh.md)

> Extends [packaged ripgrep spawn for glob/grep](../architecture/2026-08-01-packaged-ripgrep-search.md) (the spawn seam) and [cross-directory sampling of over-cap glob results](../bug-fix/2026-07-27-glob-sampling.md) (the over-cap page); both notes keep their decisions, and their order facts follow this one.

## Problem

Four costs of `@deepseek-ai/dsh-tool-fs-search` surfaced together on a large intranet workspace whose searches sometimes reached the 30 s budget. `glob` ran `rg --files --sort=modified --no-ignore --hidden`: the timestamp sort is single-threaded and prints its first path only after the whole traversal (first output 176 ms against 8 ms unsorted on a 19,149-file tree, 187 ms against 87 ms in total), the oldest-first page showed the model the least relevant files first, and `--no-ignore` made a broad pattern enumerate every ignored `node_modules` and build tree until the 20 MB raw cap failed the call. `grep` applied ignore rules only inside a git repository and never searched hidden files, and a positive `--glob` — the `include` filter, or `glob`'s own pattern — is a whitelist that overrides those rules, so `include: "*.ts"` returned matches from an ignored `ignored.ts`. A search that reached its budget returned `TOOL_TIMEOUT` and discarded every match it had found. On the Host side a 100,000-match grep spent 3,059 ms end to end while the ripgrep process took 83 ms: the inline preview was computed for every match before the over-cap ones were dropped, the registry's lossless snapshot of the value took about one second, and the value was deep-frozen again at each of three materializations. An intranet operator had no way to tell process time from Host time without exposing search content.

## Decision

**Order.** `glob` passes no ordering flag by default, so ripgrep keeps its parallel traversal and the listing order is unspecified; `sort` accepts `modified-asc` (ripgrep's `--sort=modified`, the former default), `modified-desc` (`--sortr=modified`), or `none`. The over-cap page — sampled or head — follows the listing it is given, and no model-facing text claims an order the run did not have.

**Scope.** Both tools search hidden files and apply the project's ignore rules by default (`--no-require-git`, so `.gitignore` applies outside a git repository as well as inside one). Because the pattern's own `--glob` is a whitelist, a search that applies the rules runs a second, concurrent `rg --files` listing every file the rules let through — for `glob` always, for `grep` only with an `include` filter — and keeps a path or a match only when that listing contains its file. Both passes share the search budget and the raw byte cap. `respectIgnore: false` runs one exact `--no-ignore` search instead. VCS metadata directories stay excluded for both tools, and an explicitly named file stays searchable whatever the rules say.

**Streaming acquisition.** Each ripgrep process gets a stdout pipe the tool drains itself: UTF-8 is decoded across chunk boundaries, text is handed to an incremental record parser as it arrives, the drain yields to the event loop at least every 256 KiB, and raw bytes are counted against `rawOutputMaxBytes`. Output past the cap, or a malformed record, stops the process tree at once instead of running to completion. Only the retained inline page is previewed, and the complete formatted artifact is built only once its save can proceed.

**Incomplete results.** The search budget is `timeoutMs` minus the terminate grace and a 2 s finalization allowance, never less than half of `timeoutMs`. A process still running when the budget ends is terminated, and the records it produced are reported as a lower bound: a direct call returns a successful value carrying `incomplete: { reason: 'timeout' }` whose text opens with `Search incomplete` and states that an absent path is not proof of absence; the value projects no search card, so a UI shows that text as the generic result. A nested Code dispatch fails with `SEARCH_INCOMPLETE` instead, so a program reading `matches` or `paths` never mistakes a partial list for the complete result. Caller cancellation stays `SEARCH_ABORTED`, a process that exited normally as the budget fired reports a complete result, and the timeout policy's own deadline remains the final say.

**Diagnostics.** With `diagnostics: true` each search logs one line of stage durations (spawn, first output, process, parse, registry finalization, artifact, total), raw byte and record counts, and the outcome. The line is built from counts and closed vocabularies only — never a path, pattern, matched text, or command line — so it can be shared as is.

**Registry result processing.** The session JSON walker takes a recursive fast path for ordinary depths (one container read per property, prototypes proven native once per prototype, plain assignment unless `Object.prototype` carries a defining property of the same name) and hands deeper subtrees to the iterative walker; the schema validator memoizes the same native-prototype proof; and a result materialization no longer re-freezes a value the registry already froze and validated. The snapshot and validation contracts are unchanged.

## Alternatives considered

**Keep the timestamp sort as the default and add `sort` as an opt-in speed-up.** Rejected: the sort costs more than it returns — about half of the traversal, single-threaded, with no output until the end — and the oldest-first page was never a product decision; a model that needs age order asks for it.

**Apply the pattern through `--type-add` so it no longer overrides the ignore rules.** Rejected after measuring: type globs are not equivalent to `-g` for patterns with separators (`**/deep/**` listed nothing), and a mismatch there would be silent.

**Filter the candidate listing in the Host with a glob library.** Deferred: it would make every pattern a single pass that prunes ignored directories, but it imports a second glob dialect next to ripgrep's and a new dependency; the two-pass intersection keeps ripgrep as the only owner of glob and ignore semantics.

**Deliver partial results from the cooperative timeout policy.** Rejected: the policy serves every tool and owns a hard deadline; the search tool knows which rows are complete, so it stops its own processes inside the budget and the policy stays the backstop.

**Report an incomplete search as an error that carries the rows.** Rejected: the rows are valid and the model should use them; an error look would hide them. The text carries the caveat instead.

**Move result finalization off the main thread.** Deferred: after the registry changes the block is about 0.6 s for 100,000 matches; isolation would copy every large result across a thread boundary and is reconsidered only with evidence from larger workloads.

**Skip schema validation for large values.** Rejected: validation is the registry's contract with every tool; the change removed repeated work, not a check.

**A live progress display during long searches.** Deferred: it needs a UI channel for a transient value; the diagnostics line covers diagnosis first.

## Consequences

The model-visible texts changed: the glob prompt and description state the unspecified order, the ignore rules, and `Search incomplete`; the grep prompt and description add the scope and the incomplete header; the capped glob footer no longer claims a sorted artifact. `sort: "modified-asc"` restores the former order and `respectIgnore: false` the former scope; `grep` now searches hidden files and honours `.gitignore` outside git repositories, so its scope moved in both directions. An ignore-respecting `glob` costs two ripgrep processes, and a pattern that matches every name still enumerates ignored trees in its pattern pass; the README records both under Known Limitations and Deferred Work.

The default search budget is 25 s of the 30 s tool-call budget. An incomplete result is the one successful value whose presentation meta is declined by the search card, and `SEARCH_INCOMPLETE` joins the error codes a caller can branch on. `tool-fs-search` exports no new plugin-entry value: the parsers, the runner, and the trace live in `src/search-core.ts`, which tests import directly.

The `benchmarks/tool-search.bench.ts` benchmark pins the result on the reference machine: grep 10,000 matches 321 → 118 ms, grep 100,000 matches 3,059 → 738 ms with a 0.6 s synchronous finalization block, glob over a 40,000-file tree with 30,000 ignored files 63 ms (76 ms with the rules off). The unit, integration, and benchmark suites cover every batch boundary, the byte cap at and past its limit, the budget stop with and without rows, the nested failure, cancellation, the candidate pass, the diagnostics line against a secret-bearing fixture, and the JSON walker's depth handoff, cycle, and `__proto__` paths. The `fs-glob-sampling` ACP snapshot's recorded turn is patched by `replay.override.json` to request `sort: "modified-asc"`, because a sampled page over an unordered listing is not reproducible between runs.
