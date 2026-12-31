# @deepseek-ai/dsh-jobs-local

English | [中文](README.zh.md)

Process-local implementation of the [`@deepseek-ai/dsh-jobs`](../jobs/README.md) registry contract: `LocalJobRegistry` keeps every record in memory, issues per-kind `<kind>-N` ids, and hands out fresh snapshots, never live state. Load it as a plugin and it registers as `ctx.jobs`.

## Admission

`maxConcurrentJobsPerOwner` is a positive safe integer and defaults to `10`. Before invoking a producer, `start()` counts the exact owner's `running` and `stopping` records; all unowned jobs share one separate service bucket. Terminal history does not occupy capacity, and only producer `done` settlement releases a stopping job's place. A foreground record (`foreground: true`) is never counted and never refused; a serving controller is still required.

At capacity, `start()` fails before producer execution and id allocation with an error that names the limit and tells the model to use `job_kill`, wait for the job to finish stopping, and retry. The registry does not queue, preempt, or maintain a second mutable counter.

## Lifecycle

Jobs belong to their owner and backend, not the producer tool fiber, so producer and controller reloads do not stop them. The first job for an owner attaches one awaited effect to the exact `Agent` scope. Owner disposal cancels that object's jobs, awaits producer quiescence, and removes their snapshots; reused agent or session ids cannot redirect an old cleanup.

Service disposal closes listeners, cancels all live jobs, awaits their records, and detaches effects from surviving owner scopes. If teardown cancellation throws, the service force-fails the record and warns that work may be orphaned instead of deadlocking. A cancellation that returns but never settles `done` remains indistinguishable from a slow stop and can stall teardown.

Settlement is first-wins: the earliest terminal outcome — producer settlement, a rejected `done` contained as `failed`, or a teardown force-failure — records once, releases waiters, and notifies listeners once with per-listener containment. Pending waits mark the job reported before listeners run so completion reporters do not duplicate notices, and a teardown cancel marks it for the same reason: nothing will read a notice addressed to an owner being destroyed. Completion is the last thing a settlement announces, after the record is committed and the visible-set change is published, because a reporter may open a model turn synchronously and every other observer must already have seen the settled record.

Controllers and listeners are layered by the scope that registered them, in the tools-registry shape: a registration files into its registering context's scope, and a read unions the global layer with the owner's scope chain. One process-wide registry therefore answers per-owner questions per owner — `start()` refuses `background jobs unavailable: no job controller serves this agent (load @deepseek-ai/dsh-tool-jobs in its composition)` for an owner whose own composition attaches none, however many other compositions attach theirs, and a settlement reaches only the listeners its owner's composition registered.

## Output reads

Each job keeps one retained ring of its output, bounded by `followRingBytes` (a positive safe integer, default 256 KiB) and measured in JS string units. A producer's `tapOutput` pump alone feeds the ring: `read()` and `follow()` pump the tap before they slice, at most 128 chunks per call. A producer without a tap is never pumped for a viewer — its ring receives only what the model reads — and keeps its consuming `readOutput` for the model.

For a tap producer, `read()` serves the delta from the ring at the model's own per-record cursor, so any number of viewers polling `follow()` cannot take output away from the model; `emittedChars` is the ring total after the pump. When the model's cursor slid before the ring's retained start, the delta is the retained window followed on its own line by `[some output was dropped from memory; the complete output can be extracted to a file with job_output (extract: true)]`. The notice is not added when the window already contains `[some output was dropped from memory`, the producer's own loss notice.

`follow(id, offsetBytes?, caller?)` pumps a tap producer's ring and returns the window from the caller's offset with the job's snapshot; it never consumes output and never marks the job reported.

## Foreground jobs

A `foreground: true` start is the record of a foreground command. Its settlement records the outcome, releases waiters, and notifies change observers, but skips the completion listeners. Snapshots carry `foreground: true`, `toolCall`, `cwd`, and the `exitCode` / `signal` recorded from the outcome, and `list()` returns these records; the model-facing `job_list` and the UI filter on the snapshot flag.

Settled foreground records are retained so their complete output stays readable, at most 50 per exact owner (the unowned bucket counts as one owner). When a settlement exceeds the cap, the oldest settled foreground record by `finishedAt`, then `startedAt`, is deleted under the same change notification. A live foreground record is never trimmed.

`promote(id, caller?)` is access-checked and idempotent. It clears the flag under the same id and notifies change observers; from then on the record counts toward the cap, is announced when it settles, and is never trimmed as foreground.

## Paged output

`readOutputPage(id, caller, request)` checks access, then validates `stream` (`stdout` or `stderr`), a non-negative safe `offsetBytes`, and a positive safe `maxBytes` clamped to 256 KiB. It throws `job <id> exposes no paged <stream> output` when the producer's `outputStreams()` exposes no such stream, delegates to that stream, and throws `output before byte <offset> of job <id> is no longer available` for a page the producer can no longer recover.

`extractOutput(id, caller, signal?)` requires paged `stdout`. It writes one file `<run temp dir>/dsh-job-output-<16 hex digits>.txt` under exclusive create with mode `0o600`, where the run temp directory is the one `resolveRunTempDir()` names and is resolved once per registry. It streams successive 256 KiB pages from offset 0 through the terminal-replay normalizer — stdout first, then a `[stderr]` line and the normalized stderr pages when stderr holds any bytes — and resolves `{ path, bytes, lines }`, the UTF-8 bytes written and the newlines in the file. An aborted `signal` or a failed write removes the partial file and rejects.

The normalizer in `src/normalize.ts` is a pure streaming transform over text chunks with a carry for an unterminated line. Per line it removes ANSI escape sequences (CSI, OSC ended by BEL or by `ESC \`, and other `ESC` sequences, including one the line ends inside), keeps only the frame after the last carriage return while treating CRLF as a line break, resolves each backspace by removing the previous character, drops the bell, and passes every other character through; newlines are preserved and a line that ends up empty stays empty.

## Archive admission

The registry merges the `job` family of `workspace/session-activity`: an owner's `running` and `stopping` jobs hold its session, so a plain archive of that session refuses with one activity entry naming each job's id and label. A `workspace/session-stop` archive kills those jobs through the same `kill()` path the human two-step stop uses (`{ reason: 'session archived', reported: false }`), so the owner's completion notice survives; one kill failure is logged and the remaining jobs still die.

## Model Experience

Indirectly, through producer plugins and [`dsh-tool-jobs`](../tool-jobs/README.md), which render job ids, output (including the registry's ring loss notice), status, cancellation, and completion notices.

#### KV Cache effect

No direct invalidation; the named consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

- **Jobs are process-local** — records die with the harness process; durable or cross-restart execution needs a separate backend implementing the seam.
- **A silently ineffective cancel can stall teardown and hold capacity** — if `cancel` returns without settling `done`, the registry cannot distinguish it from a slow stop; the job keeps one bucket slot for the rest of the service lifetime, and only an explicit throw can be force-failed safely.
- **Ring offsets count string units, not bytes** — `follow()` offsets and `emittedChars` are JS string lengths although the wire names them `*Bytes`; treat them as opaque cursors rather than UTF-8 lengths.
- **Job ids restart with the process** — owned ids count per owning session for the whole process, so a re-created registry or a re-created agent on resume never reissues an id the session already saw, but a session resumed in a new process starts the sequence again; unowned work counts per registry and a stale id can at most alias unowned work, which every caller may already read.
