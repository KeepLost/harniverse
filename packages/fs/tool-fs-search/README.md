# @deepseek-ai/dsh-tool-fs-search

English | [中文](README.zh.md)

The **model-facing filesystem discovery tools**—`glob`, `grep`—are backed by the **packaged ripgrep binary** (`@vscode/ripgrep`), not by `ctx.fs` provider methods and not by a system `rg` install. Registration is unconditional: the binary ships inside the npm dependency, so there is no load-time availability probe. Each call spawns the binary through the `ctx.subprocess` seam with a fixed argv vector (`--no-config` prepended so a host `RIPGREP_CONFIG_PATH` cannot inject a `--pre` preprocessor into the unconfined spawn; model-controlled values are plain argv elements — no shell layer exists, so no quoting applies), streams the raw `rg` stdout into records as it arrives, and returns a workdir-relative canonical value. Both tools search hidden files and apply the project's ignore rules (`.gitignore`, `.ignore`, …) by default. The package injects `tools`, `systemPrompt`, and `subprocess`—deliberately **not** `fs`; `ctx.spillStore` is read opportunistically with `ctx.get()` because formatted-result spill is optional.

```ts ignore-check
// A deployment chooses how over-cap glob pages are selected.
await ctx.plugin(LocalSubprocessRuntime)                     // @deepseek-ai/dsh-subprocess-local
await ctx.plugin(ToolFsSearch, { sampleOverCapGlobResults: false })
// Optional: a spill backend makes capped results fully recoverable.
await ctx.plugin(LocalSpillStore)                           // @deepseek-ai/dsh-spill-local
```

Why spawn-backed: local workspace discovery is naturally a process-backed `rg` workflow, and putting search on `ctx.fs` would force every filesystem backend to grow a search API. The subprocess seam owns spawn execution, process-tree termination, environment scrubbing, and stderr capture; this package owns schemas, argument validation, argv construction, the stdout pipe and its byte cap, record parsing, retention, formatted-result spill, and timeout declaration. The tools never expose a background job — the call returns only after `rg` exits, is stopped by the search budget or the cooperative timeout, is aborted, or fails.

## Deployment requirement: no host rg, co-located workdir/filesystem

The binary ships with the package on every supported platform (macOS/Linux/Windows, x64/arm64), so no host `rg` install is required and the tools register on every deployment. Returned paths are displayed relative to the resolved workdir (the calling agent's session cwd when present, else `process.cwd()`; a call without a session cwd fails with `SEARCH_FAILED` when the mounted subprocess provider declares `locality: 'remote'`, because the host's process directory does not exist in that world) and are follow-up-readable with `read` only when that workdir and the filesystem root are the same workspace. That co-location requirement carries no runtime cross-service validation; remote or virtual filesystem search waits for a shared workspace contract or a provider-specific search backend.

## Config

`sampleOverCapGlobResults` is required and has no fallback; deployments choose the over-cap ordering contract explicitly. The remaining keys are optional search caps with the defaults below.

| Key | Default | Meaning |
|---|---|---|
| `sampleOverCapGlobResults` | none (required) | `true` samples an over-cap `glob` page across top-level entries; `false` keeps the head of the listing. When formatted spill succeeds, both modes preserve the complete list in that artifact. |
| `globMaxResults` | `100` | Max paths one `glob` call shows inline (matches Claude Code's `GlobTool` limit). A result within the cap remains complete, in ripgrep's listing order. |
| `grepMaxMatches` | `250` | Max flat matches one `grep` call retains inline (matches Claude Code's `GrepTool` `head_limit`); later matches go to the formatted spill artifact. |
| `grepMaxLineBytes` | `2000` | Producer-side byte cap per matched-line preview. ripgrep bounds an overlong line before stdout capture and marks the omitted tail; Native rendering preserves UTF-8 boundaries and marks its inline cut `(line truncated)`. |
| `rawOutputMaxBytes` | `20000000` | Max raw `rg` stdout one ripgrep process of a search may produce (matches Claude Code's ripgrep raw buffer). The drain counts bytes as they arrive and stops the process as soon as the cap is passed; the search then fails with `SEARCH_RAW_OUTPUT_OVERFLOW`. |
| `timeoutMs` | `30000` | Cooperative tool-call budget attached to both tool definitions, enforced by `@deepseek-ai/dsh-tool-call-timeout-policy` through `exec.signal`. A search still running when its own budget ends — `timeoutMs` minus the terminate grace and a result finalization allowance, never less than half of `timeoutMs` for the search — is stopped and reported incomplete instead of timing out with nothing. |
| `graceMs` | `3000` | Positive terminate-escalation grace the subprocess seam grants past a termination before the process tree is killed; it cannot exceed [`MAX_TIMER_DELAY_MS`](../../util/timeout/README.md). |
| `stderrMaxBytes` | `65536` | Diagnostic-tail budget for `rg` stderr, captured through the subprocess seam's collect disposition; a lossy read keeps only the tail (marked `[stderr truncated]`). |
| `diagnostics` | `false` | Log one content-free line per search through `ctx.logger.info`: stage durations, raw byte and record counts, and the outcome. Never a path, a pattern, matched text, or a command line. |

## Tools

| Tool | Arguments | Behavior |
|---|---|---|
| `glob` | `pattern`, `path?`, `sort?`, `respectIgnore?` | `rg --files --hidden` plus the pattern's `--glob` and VCS metadata excludes (`.git`, `.svn`, `.hg`, `.bzr`, `.jj`, `.sl`). `path` is an optional **directory** search root; omitted means the resolved workdir. Returns one FILE path per line; `rg --files` never emits directory entries. The pattern keeps ripgrep semantics: without a `/` it matches the basename at any depth, so `*` matches the whole tree. `sort` is `modified-asc` or `modified-desc` (ripgrep's single-threaded timestamp sort) or omitted for the fastest listing in an unspecified order; over-cap presentation follows `sampleOverCapGlobResults`. |
| `grep` | `pattern`, `path?`, `include?`, `respectIgnore?` | Line-oriented ripgrep output with NUL-separated path and line-number fields (no colon or newline ambiguity), `--hidden`, and `--max-columns` / `--max-columns-preview` to bound matching lines at the producer. `pattern` is a ripgrep regex; `path` is an optional **file or directory** target (an explicitly named file is searched whatever the ignore rules say); `include` is ONE positive glob filter — a comma-separated list or a negated (`!…`) value is rejected up front (brace alternation like `*.{ts,tsx}` is fine), and an exactly empty value counts as omitted. Returns matches grouped by file as `Line N: <preview>`. |

### Ignore rules and the candidate pass

`respectIgnore` defaults to `true`: both tools pass `--no-require-git`, so `.gitignore` files apply inside and outside a git repository, alongside `.ignore` and `.rgignore`. A positive `--glob` is a whitelist that overrides those rules, so a search that applies them cannot rely on the pattern's own `--glob`: `glob` runs a second, concurrent `rg --files` that lists every file the rules let through, and `grep` does the same when it has an `include` filter. A path (or a match's file) is kept only when that listing contains it, so the result is exactly "matches the pattern AND is not ignored". Both passes share the search budget and the raw byte cap. With `respectIgnore: false` a single `--no-ignore` search is exact and no second pass runs; VCS metadata directories stay excluded either way.

Routine budgets stay out of the model-facing schema (no `head_limit`/`offset`/`case_insensitive`/output modes): a model that needs surrounding context reads the matched file with `read`. For a truncated line, it uses the reported line number as `offset` and follows same-line `line_byte_offset` cursors; one that needs later results follows the returned spill locator's retrieval hint.

## Two budgets, two artifacts

Raw `rg` stdout and stderr are internal transport details. Each ripgrep process gets a stdout pipe the tool drains itself and a `stderrMaxBytes` collected diagnostic tail — no spill files on either stream (the tool never reads a raw spill path). The drain decodes UTF-8 across chunk boundaries, hands text to the record parser as it arrives, yields to the event loop at least every 256 KiB, and counts raw bytes against `rawOutputMaxBytes`; output past the cap stops the process tree at once and fails the search with `SEARCH_RAW_OUTPUT_OVERFLOW`. A malformed record stops the process the same way and fails with `SEARCH_FAILED`. Grep additionally gives ripgrep `grepMaxLineBytes` as `--max-columns` with `--max-columns-preview`; JSON mode is not used because ripgrep ignores max-column controls there. Every grep record is therefore bounded before capture by the preview cap plus a fixed omission marker, an OS-bounded path, and numeric framing. A lossy stderr read only marks the diagnostic excerpt `[stderr truncated]`. A successful `glob` keeps the displayed search root and every acquired path in `{ root, paths }`; when sampling is enabled, `root` lets the Native renderer group an explicit relative or absolute search path by entries beneath that root rather than by its workdir prefix. `grep` keeps every acquired `{ path, lineNumber, line }` in `{ matches }`, where an overlong line is the producer-bounded preview and omission marker rather than the complete line. Inline item retention and the final UTF-8-safe preview pass apply in the Native renderer, and only to the retained page. For a direct surface call with more logical results than the inline cap, post-policy best-effort saves the complete formatted result through `ctx.spillStore.saveText()` (formatted only once the save can proceed) and replaces only presentation with the configured page plus locator. Nested Code dispatches skip that spill because their full canonical value does not enter model context. Missing/failed spill keeps the inline page and reports that the complete result could not be saved—never an `isError`.

## Incomplete results

When the search budget ends before ripgrep finishes, every process tree is terminated and the records it produced so far are reported as a lower bound. A direct surface call returns a successful value carrying `incomplete: { reason: 'timeout' }` — `{ root, paths, incomplete }` for `glob`, `{ matches, incomplete }` for `grep` — whose text opens with `Search incomplete`, states what was found in the part that was searched, and says that an absent path is not proof of absence; an over-cap incomplete result saves its observed rows as the artifact. The value carries no search card, so a UI shows that text as the generic result. A nested Code dispatch fails instead with `SEARCH_INCOMPLETE`: a program that reads `matches` or `paths` must never mistake a partial list for the complete result. Caller cancellation is never an incomplete result — it stays `SEARCH_ABORTED` — and a process that exited normally as the budget fired reports a complete result.

## Errors

Search failures carry the package-owned `SearchError` (a `HarnessError` subclass), surfaced as `{ name, code }` on `isError` results: `SEARCH_INVALID_PATTERN` (ripgrep rejected the regex/glob), `SEARCH_FAILED` (a failed `rg` launch, inaccessible target, signal kill, malformed output, a stdout pipe that failed), `SEARCH_RAW_OUTPUT_OVERFLOW` (raw output past `rawOutputMaxBytes`), `SEARCH_ABORTED` (cooperative tool timeout or caller cancellation), and `SEARCH_INCOMPLETE` (a nested Code search stopped by its budget). ripgrep exit semantics are tool-owned: exit 0 is success with results, exit 1 is a successful empty search (`No files found` / `No matches found`), and only other exits are failures. Model argument mistakes (blank pattern, a list-valued `include`) stay ordinary tool argument errors.

## Model Experience

### System prompt

#### What the model sees

Every request in this plugin's registration scope contains the independently registered glob and grep guidance below. Agent-scoped tool restrictions can hide either schema without removing its prompt section.

##### Glob guidance with `sampleOverCapGlobResults: true`

```markdown
Use the glob tool — not shell find — to discover files by path pattern. A pattern with no "/" matches basenames at any depth, so "*" matches every file in the tree rather than its top level. Results are files only, never directories, and include hidden files; files and directories the project ignores (.gitignore, .ignore) are skipped unless respectIgnore is false (VCS metadata directories are always excluded). The order is unspecified unless sort is set: a result that fits comes back whole, while a larger one is sampled across top-level entries, so it spans the tree instead of one subtree. A result headed "Search incomplete" was cut by the time budget and lists only what it found: it never proves that a file is absent.
```

##### Glob guidance with `sampleOverCapGlobResults: false`

```markdown
Use the glob tool — not shell find — to discover files by path pattern. A pattern with no "/" matches basenames at any depth, so "*" matches every file in the tree rather than its top level. Results are files only, never directories, and include hidden files; files and directories the project ignores (.gitignore, .ignore) are skipped unless respectIgnore is false (VCS metadata directories are always excluded). The order is unspecified unless sort is set: a result that fits comes back whole, while a larger one keeps the head of the listing. A result headed "Search incomplete" was cut by the time budget and lists only what it found: it never proves that a file is absent.
```

##### Grep guidance

```markdown
Use the grep tool — not shell grep or rg — to search file contents. Use read on a matched file when you need surrounding context. If a matching line is truncated, read that path with its line number as offset; continue the same line with line_byte_offset when needed. Hidden files are searched; files the project ignores (.gitignore, .ignore) are skipped unless respectIgnore is false. A result headed "Search incomplete" was cut by the time budget and lists only what it found: it never proves that a match is absent.
```

#### Token effect

Fixed guidance cost per request while the tools are registered; the required sampling choice selects one glob variant.

#### KV Cache effect

Prefix-stable while the plugin scope, sampling choice, and guidance text are unchanged. Activation, disposal, or changing the choice may invalidate reuse from this prompt section.

### Tool schemas

#### What the model sees

The glob description states the configured over-cap ordering; both schemas expose `respectIgnore`, and glob also `sort` (`none`, `modified-asc`, `modified-desc`) with the cost of a timestamp sort. The generated [`glob` and `grep` schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-fs-search) use `sampleOverCapGlobResults: true`; the tools are registered unconditionally.

#### Token effect

Fixed schema cost on every request where the tools are visible.

#### KV Cache effect

Prefix-stable while tool visibility and definitions are unchanged. Registration lifecycle or scoped restrictions may invalidate reuse from the first changed schema token.

### Results and spill notices

#### What the model sees

`glob` returns one path per line; `grep` groups `Line <line>: <preview>` matches beneath each path. An overlong matching line carries a bounded preview/omission marker and remains recoverable with `read` from the reported line. Empty searches return `No files found` or `No matches found`. A capped result ends with its omission count plus the spill locator and backend retrieval hint, or says the complete result could not be saved. With `sampleOverCapGlobResults: true`, an over-cap `glob` page takes paths round-robin across entries immediately beneath the actual search root, and the footer states the sampled basis and how many top-level entries it reached; when it cannot reach them all, the footer tells the model to narrow `path`. With `false`, the page is the head of the listing and keeps the plain capped-result footer. A result that fits inline is untouched, and a flat sampled result also keeps the plain footer because its sample equals the head. The glob spill artifact holds the complete list in listing order; grep spill retains every match but only the producer-bounded preview for an overlong line. An incomplete result opens with `Search incomplete`, states the lower bound found in the part that was searched, and ends with the narrowing advice.

#### Token effect

Inline paths and matches are bounded by `globMaxResults`, `grepMaxMatches`, and `grepMaxLineBytes`; the call and retained result remain in history until compaction.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

### Tool errors

#### What the model sees

Failures are normalized as `Error: <message>` with structured `SEARCH_INVALID_PATTERN`, `SEARCH_FAILED`, `SEARCH_RAW_OUTPUT_OVERFLOW`, `SEARCH_ABORTED`, or `SEARCH_INCOMPLETE` metadata for callers.

#### Token effect

Only a failing call adds these retained tokens.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

- **Search and file access have no shared-workspace proof** — returned paths are follow-up-readable only when the workdir and filesystem root denote the same workspace; the package performs no runtime cross-service validation.
- **The packaged binary is fixed at dependency version** — `@vscode/ripgrep` covers the platforms it ships (macOS/Linux/Windows, x64/arm64); an unsupported platform or a corrupted install fails calls with `SEARCH_FAILED`. Remote or virtual filesystems need a co-located workspace or another search consumer.
- **The schemas expose one bounded page** — offset pagination, case-mode switches, path ordering, alternate output modes, and provider-backed discovery remain outside this package; capped complete output requires a spill backend.
- **An ignore-respecting search runs two ripgrep processes, and a pattern that matches every name still walks ignored directories** — the pattern's `--glob` is a whitelist in ripgrep, so `glob("*")` enumerates ignored trees in its pattern pass and relies on the candidate pass to drop them; the candidate listing is itself capped by `rawOutputMaxBytes`, so a tree with more non-ignored files than that cap holds fails every `glob` call. A Host-side pattern matcher over the candidate listing would remove both costs and is deferred until a matcher with ripgrep's glob semantics is chosen.
- **No live progress** — a long search shows no record count while it runs; the content-free diagnostics line is written only once it ends.
- **A large result is finalized in one synchronous block** — the tool registry snapshots, validates, and freezes the canonical value in one turn of the event loop (about 0.6 s for 100,000 grep matches on the reference machine); other sessions wait for that block.
- **Sampling, when enabled, groups by first path segment beneath the search root only** — an over-cap `glob` page balances across those top-level entries, so a result concentrated deeper (one busy directory inside an otherwise even tree) is still shown unevenly below that level; recursive balancing is deferred.
