# Agent Note: Wave-10 second batch (Cordis dispatch contract, deferred access stacks, PTC async failures, pi-ai failure classes, master CI failures)

Status: implemented

English | [中文](2026-12-07-wave10-dispatch-runtime-ci-batch.zh.md)

## Problem

The owner took the four small ports of the wave-10 menu (rows 14 and 5b, and two classification fixes of row 15) and asked for the master CI failures to be handled in the same change. Each upstream item was opened only for the files ported, at the frozen pin `da0d984253` (dsh 0.2.3-alpha.4).

1. **One throwing listener starved the rest of an `emit()`** and a promise a listener returned was discarded (official `53f3138e4c`, cordiverse/cordis#242 and #396).
2. **A listener removed while its dispatch was in flight still ran**, in `emit`, `parallel`, `serial`, `bail` and `waterfall` (same commits).
3. **Both property traps of the context proxy built an `Error`, stack included, on every access**, successful or not (official `4944b4fa14`, cordiverse/cordis#280).
4. **A caller's abort stopped reaching a response body** once a collection ran after the answer arrived: the mounted `fetch` bound the body to the signal of the `Request` it parsed the input into, and that signal follows its source only while the `Request` is alive (undici holds its controller through a `WeakRef`). The macOS unit lane met it as a flaky stalled-stream test; one in seven stalled streams hung in a local loop.
5. **A stalled `npm install` in the packed-install check sat for the runner's six-hour default**, and the Seatbelt unit leg met its forty-minute bound on a slow macOS runner.
6. **An uncaught callback exception or an unhandled rejection ended the PTC child**, so a retained Script environment lost every variable (official `ef4d899f2b`, `53eca856fe`, `1f282106a6`, `56ba7b83a4`).
7. **A native Gemini `MALFORMED_RESPONSE` stop and a gateway's `upstream SSE stream failed` wording fell through to the non-retryable `PI_AI_ERROR`** (official `c3b4cd86f8`, `8204d48a7f`).

## Decision

- **Dispatch contract** (`vendor/cordis`, V32): `emit()` runs every listener still registered when its turn comes, throws the synchronous failures as one labelled `AggregateError`, and logs a rejected promise through the listener's logger; `parallel()` throws the same aggregate; a removed listener is skipped in every mode and calls `next()` in a waterfall; an `internal/update` hook removed mid-chain calls `next()`. Two Harniverse additions keep a veto recognizable to the caller that acts on it: the `internal/dispatch` observers keep the plain loop, so the first failure of a validator on that channel is the dispatch's own failure, and an error carrying `symbols.veto` — `InvariantError` sets it — ends an `emit()` with itself.
- **Why the additions**: `dsh-invariants` and the validators beside it veto through `internal/dispatch` or on the event itself, and the call sites and 57 companion specs read the violation's code and message. Under the plain upstream contract 246 companion assertions and every `code === 'INVARIANT'` check would have had to unwrap an aggregate to recognize a veto.
- **Consumers** (`core/agent`, `core/session`, `core/tools`, `commands`, `llm`, `llm-retry`, `storage-domain`, `permission-presets`): the enumeration call sites that already contain each listener keep their shape; the two containment logs name the aggregate's members; `/permission` returns the listeners' messages instead of throwing; the retry waterfall drops its stale-callback guard, which the dispatch snapshot now provides; `tool-subagent-report` counts the members of a listener aggregate a rollback raises as that rollback's failures. Three `emit()` calls inside a `try` were read and left as they are: `authentication-local` and `tool-fs` rethrow or log the aggregate unchanged, and `workspace-file-write` reports an observer failure after a committed save under the aggregate text.
- **Deferred access stacks** (`vendor/cordis`, V31): an access creates a stack-less placeholder and builds the thrown error, with the caller's stack, only when the access fails.
- **Caller-owned abort** (`util/http-proxy`): `policyFetch` binds the outgoing request, and so the body's teardown, to the signal the caller passed — `init.signal`, else a `Request` input's own signal, else the parsed `Request`'s never-aborting one.
- **Release and sandbox budgets**: the packed-install check bounds `npm install` at ten minutes and the installed entry's `--version` at one, through a `timeout` the release process helpers hand to `spawnSync`; the pack job ends at thirty minutes; the Seatbelt leg, which runs the whole unit suite beside its proof, has sixty.
- **PTC async failures** (`ptc-runtime-node`): the child loop subscribes to `unhandledRejection` and `uncaughtException`. A failure inside an evaluation fails that evaluation; one in a reusable evaluation that already completed, or between evaluations, is buffered within 4 KiB and reported as `[background async error]` log lines on the next call; one in a non-reusable completed evaluation is dropped. The instruction the model reads says so.
- **pi-ai failure classes** (`llm-pi-ai`): the stop reason pi-ai reports beside the error decides — `MALFORMED_RESPONSE` is `SERVER` and stays retryable under the default policy, `MALFORMED_FUNCTION_CALL` stays `PI_AI_ERROR`; the gateway wording matches by pattern, with or without its error code.
- **Deviations**: the OpenRouter `returned an empty response` wording rides pi-ai 1.x and is not classified on this pin; classification by the response pi-ai reports needs `onResponse` on failure, which pi-ai 0.87.1 calls only after a successful response; the PTC port takes no `initialized` handshake, which belongs to a feature this tree does not carry.

## Alternatives considered

- **Take the upstream contract whole and unwrap the aggregate at every veto site** — rejected: 246 companion assertions and each fail-loud check would learn the shape of an aggregate to recognize a violation, and one missed site would downgrade a veto to an ordinary failure.
- **Keep every coded error out of the aggregate** — rejected: a veto is not any coded error, and a listener's `HarnessError` is a listener failure like any other.
- **Put the members' messages into the aggregate's own message** — rejected: the vendored file would leave the upstream text that the upstream specs assert.
- **Raise the stalled-stream test's timeout** — rejected: the test had found a lost abort, and a production stream would hang the same way.
- **Bound only the workflow job** — rejected: a stall would still cost its whole budget and say nothing about which step.
- **Rewrite the invariant companions to veto on `internal/dispatch` only** — rejected: companions read state at the event they validate, and the dispatch snapshot already keeps a removed listener from running.

## Consequences

- Plugin authors: `ctx.emit()` throws one `AggregateError` after every listener ran instead of the first listener's own error; a listener removed before its turn no longer runs; a rejected promise a listener returns is logged through that listener's logger.
- Model-visible: a PTC run that leaves asynchronous work failing between calls reads `[background async error]` lines on its next result instead of losing the environment; the PTC instruction text changes with it.
- Operators: a stalled packed install fails within ten minutes and the pack job within thirty; the Seatbelt unit leg has room on a slow runner. No snapshot fixture embeds the changed texts.
- Performance: an injected property read through the context proxy measures 9.4 ns before and 3.6 ns after in this tree; upstream measured about a quarter of the browser main thread's busy time when opening a Tool-heavy Session inside the eager stacks.
- Durable events: none change. The `tools/change` contract text names the aggregate.
- Known gaps: `scripts/gen-cordis-inspect-catalog.ts` still crashes inside the TypeScript checker (recorded with the first batch), so the client inspect catalog stays stale and ungated. Two specs that depend on POSIX permission bits — the Include journal's read-only retry and the subagent directory without search permission — fail in a root shell before and after this batch and pass on CI's unprivileged runner.

## Testing

- `scripts/cordis-dispatch.spec.ts` (new): isolation with a labelled aggregate, the rejected-promise log, a removed listener in `emit`, `bail`, `serial`, `parallel` and `waterfall`, a disposed `internal/update` hook, and a veto thrown as is.
- `scripts/cordis-access-error.spec.ts` (ported): a successful access captures no stack; a failing one throws a native error whose stack starts at the caller. It fails on the eager-stack file.
- `packages/runtime-diagnostics/invariants/tests/service.spec.ts`: a violation fails the emitting dispatch with itself.
- Every `tests/invariant.spec.ts` companion (84 files) and the consumer suites named above pass; the specs that read a listener's own error read the aggregate's members (`agent-loop` scope lifecycle, `tools`, `system-prompt`, `tool-cordis`, `subagent`, the invariants registry).
- `tool-subagent-report`: a failed listener behind a rollback is aggregated beside the registration failure; a rollback failure no aggregate wraps is kept as it is.
- `permission-presets`: the `/permission` command names each failed listener, a thrown `Error` or string from the approval writer, and still switches when nothing fails.
- `util/http-proxy`: a stalled body stays bound to the caller's signal after `gc()` — it hangs on the old binding — beside a `Request` input's signal and a null `init.signal`.
- `scripts/release/process.spec.ts`: a command past its timeout fails with `ETIMEDOUT` through `attempt` and `capture`.
- `ptc-runtime-node`: an uncaught callback and an unhandled rejection fail the evaluation and keep retained state; an idle failure is buffered and reported on the next call; the child routes both events to the active or the next evaluation within the byte budget, and unsubscribes at shutdown.
- `llm-pi-ai`: the stop-reason and wording table, and the default policy retrying `MALFORMED_RESPONSE`.
- Before the push: `typecheck`, the type-aware lint on the changed files, `build`, the package suites with the changed files at 100 %, `knip`, `publint`, `constraints`, `duplication`, `rescope-vendor:check`, the Cordis, config, event and module graph, translation-pairing and package gates, `verify-built-package-invariants`, and `release:verify --family dsh`.
