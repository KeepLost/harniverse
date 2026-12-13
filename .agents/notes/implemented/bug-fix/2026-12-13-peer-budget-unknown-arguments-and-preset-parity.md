# Agent Note: Peer budget, unknown arguments, preset parity, and tool-name consistency

Status: implemented

English | [中文](2026-12-13-peer-budget-unknown-arguments-and-preset-parity.zh.md)

## Problem

Four findings from the tool audit concerned contracts rather than wording.

`peer` advertised a `timeoutMs` ceiling of 900000 while the initiator's own HTTP request was cut at 120000, so any budget above two minutes could not be honored. Worse, at the default budget both timers expired together and the initiator's started first: over the real transport an unsettled turn failed with `peer: TRANSPORT_FAILED (The operation was aborted due to timeout)` instead of reporting `running`, so the outbox was never asked to track it. The accepting host also kept a 600000 default budget and a 900000 ceiling of its own.

Every first-party tool accepts an open argument root, by upstream design, so a mistyped optional argument such as `queries` for `query` is dropped silently and the tool runs on its defaults.

The `code` and `cordis` presets describe themselves as having all of `standard`'s capabilities, yet lacked three `standard` rows: `tool-governor`, `tool-queue`, and `tool-peer`.

Five Harniverse tools were named with hyphens (`queue-topic`, `queue-history`, `queue-subscription`, `queue-publish`, `resource-quota`) while the other 67 catalogued tools use snake_case, they were missing from `docs/tool-catalog.md` because its generator only scans `packages/*/tool-*`, and the capability panel could not list the queue tools individually because `TOOLS_BY_PACKAGE` had no entry for `dsh-queue/tool`.

## Decision

**One protocol budget.** `@deepseek-ai/dsh-peer-protocol` owns `PEER_SETTLE_DEFAULT_MS` and `PEER_SETTLE_MAX_MS`, both 120000, with `peerSettleBudget()` and `peerCallTimeoutMs()`. The `peer` tool, the `dsh peer` CLI, and the accepting host all read them, so the documented ceiling, the transport deadline, and the host's validation cannot drift again. The transport waits `PEER_TRANSPORT_GRACE_MS` (5000) beyond the budget, so the host's answer at the budget's expiry always arrives before the initiator's deadline and an unsettled turn reports `running` deterministically.

**Unknown arguments are noted, never rejected.** `defineTool` compares the call's top-level keys with the declared parameters and, for each undeclared key, appends one text block to the result naming the ignored argument. The root stays open and the existing pin of that behavior stands. The note also follows an argument failure, so one retry can fix both a missing required key and a typo.

**Presets carry what they promise.** `code` and `cordis` mount the governor, queue, and peer rows at the same positions as `standard`. `minimal`, `acp`, and `orchestrator` make no such promise and are unchanged.

**One naming convention and a complete catalog.** The five tools are renamed `queue_topic`, `queue_history`, `queue_subscription`, `queue_publish`, and `resource_quota`. Both packages join the catalog generator's boot manifest over a JSON-backed storage domain, and `TOOLS_BY_PACKAGE` lists all five, so the capability panel can switch each one.

## Alternatives considered

- *Raise the client deadline above a 900-second budget.* Kept a fifteen-minute synchronous wait that no model turn wants and left the host's default higher than its ceiling. Rejected.
- *Close the argument root (`additionalProperties: false`).* Would turn every typo into a hard failure and rewrite every tool's schema and snapshot. The owner chose a warning.
- *Log the unknown argument without showing the model.* Leaves the model repeating the typo; the result note lets it self-correct on the next step. Rejected.
- *Keep the hyphenated names.* The PTC SDK can only quote them (`tools["queue-topic"]`), and two conventions in one catalog invite mistakes. Rejected.

## Consequences

A `peer` turn that runs past 120 seconds now returns `running` on the real transport and the outbox can deliver its reply later; before, that path failed. Budgets above 120 seconds are clamped, and `defaultTimeoutMs` above 120000 fails configuration.

Tool results gain a trailing block only when a call passes an undeclared top-level argument; results for well-formed calls are byte-identical.

The renames are breaking for anything that named the old tools; saved transcripts still render, falling back to the generic tool row. The Cordis catalog of the two packages was regenerated and `resource_quota` is the name in every README, test, and settings string.

## Testing

`packages/bundle/peer-app/tests/peer-app.spec.ts` runs a one-second budget through the real assembled transport and asserts `running`; it failed with the transport timeout before the grace existed. `peer-protocol/tests/budget.spec.ts` pins the clamp and the grace. `core/tools/tests/tools.spec.ts` covers the note on a success, after a tool-owned finalizer, after an argument failure, and its absence for object-shaped and malformed arguments. `apps/cli/tests/web-agent-presets.e2e.ts` pins the exact catalogs of `standard` and `orchestrator`. `gen-tool-catalog.spec.ts` pins the two new manifest entries and their sources.
