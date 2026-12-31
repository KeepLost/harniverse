# Agent Note: Long-session send gate

Status: implemented

English | [中文](2026-12-30-long-session-send-gate.zh.md)

## Problem

No CI lane exercised a long session end to end. The browser performance benchmark kept a 500-turn cold-history scenario as an opt-in diagnostic and was never wired into a job, and the [performance gates](2026-09-26-coding-agent-performance-gates.md) deliberately left cold history and high-cardinality sessions outside the blocking contract. A production deployment then lost the ability to send messages into a long session — the browser's 30-second unary limit expired while the Host exhausted its heap — and nothing in CI had been able to see it. The cause, a quadratic copy in the [token-meter surface fold](../bug-fix/2026-12-30-token-meter-linear-surface-fold.md), is invisible at small sizes: about 2,000 turns hide it, 16,000 turns turn it into a 42-second first turn.

## Decision

`apps/web/tests/long-session-send.e2e.ts` is an ordinary browser scenario in the Web e2e inventory with hard assertions. It seeds a closed session of 2,000 turns where every fifth turn issues ten tool calls with 2 KB results and one history compaction precedes the last fifty turns — about 4,000 tool calls and a 15 MB log — opens it cold from the sidebar search, and sends two messages from the composer. Each send measures from the key press to the `turn/start` the Host appends past the seeded history, which excludes model time; both the cold and the warm send must land within 3 seconds. The Host process may retain at most 768 MiB of additional heap across the open and both turns. The scenario reports its numbers as `WEB_LONG_SESSION_RESULT`, split into the browser's dispatch lag and the Host's acceptance lag, and the console warnings and page errors tripwires stay asserted.

The scenario runs alone in the `node 24 / long session send` job (`pnpm run check:ci:long-session`): one build, then that one file with a 3 GiB Node heap, so a Host that balloons fails as an out-of-memory crash instead of a slow runner. The job is a matrix of two history sizes on separate runners — 2,000 turns and, since 2026-12-31, 16,000 turns (121 MB log) — each under the same budgets, because two ultra-long scenarios on one runner would inflate each other's sends. The job is in the `all checks passed` aggregation. The sharded browser jobs exclude the file, because their runners share memory and the scenario is a contract of its own.

The workload and the budgets are source constants. `DSH_LONG_SESSION_TURNS` enlarges the seeded history to reproduce a larger incident shape; it never relaxes a budget.

### Calibration record

Linux x64, Node 24, Playwright Chromium, 2026-12-30. At the default workload the cold open renders in 1.3–1.9 seconds, the cold send reaches `turn/start` in 210–310 milliseconds, the warm send in 23–30 milliseconds, and the Host heap stays within 190–310 MiB. With `DSH_LONG_SESSION_TURNS=16000` (121 MB log) the cold send lands between 0.8 and 4.5 seconds — the remaining cost is linear in the log and shared with the cold open's background work — so the default workload keeps a tenfold margin under the 3-second budget while the larger shape stayed a diagnosis tool. Measured again on 2026-12-31 on an idle Linux x64 machine at the 16,000-turn shape: cold send 940 ms, warm 53 ms, 371 ms while a broad search ran, cold open 7.1 s, Host heap at most 957 MiB during the open and under 500 MiB after the turns. The earlier 0.8–4.5 s spread was taken while other experiments shared the machine, which is why the matrix row runs on its own runner and holds the same 3-second budget.

## Alternatives considered

**Raise the existing benchmark's workload and make it blocking.** Rejected: the benchmark reports medians and browser metrics over many scenarios; the contract here is one product path with a single budget, and a failing budget should name the send, not a family.

**Measure the Host alone without a browser.** Rejected: the budget is click to acceptance. A Host-only measurement would miss a browser main thread that cannot dispatch the request, which is part of what the user experiences.

**Assert on the first turn's completion instead of its start.** Rejected: the first turn includes prompt assembly and the model round trip; the budget excludes model time by decision, and turn completion is reported but not asserted.

**Cover the scenario in the sharded browser jobs only.** Rejected: the shards share a runner with the rest of the inventory under a default heap, which hides memory growth behind a passing latency budget.

## Consequences

Every pull request now proves that an ultra-long session opens and accepts a message within budget under a bounded heap, at the default workload and at the 16,000-turn incident shape. The two matrix rows add one build and about half a minute each on a standard runner. The gate guards the sizes it seeds: growth beyond them is visible through the report and the environment override, not through the assertion.

## Testing

`pnpm run check:ci:long-session` builds and runs the scenario; locally `DSH_SNAPSHOT=replay pnpm exec vitest run --config vitest.web.config.ts apps/web/tests/long-session-send.e2e.ts` after a build. `scripts/run-gates.spec.ts` pins the job's gate graph, the heap cap and the shard exclusion.
