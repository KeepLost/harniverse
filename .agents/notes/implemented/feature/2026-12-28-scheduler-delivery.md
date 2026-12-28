# Agent Note: Independent scheduled jobs and delivery receipts

Status: implemented

English | [中文](2026-12-28-scheduler-delivery.zh.md)

## Problem

Repeating a research task in a permanent job session carries yesterday's answers into today's request and accumulates history. The [original scheduler](2026-09-08-host-scheduler.md) also acknowledged queued messages before admission into a step. A successful enqueue could therefore hide a rejected input.

## Decision

Each scheduled or manual `job` starts a fresh ordinary session. Legacy bindings stop directing delivery; their sessions and history survive. Explicit session targets provide continuity. Only jobs support manual runs, so replay cannot reset or interrupt an existing conversation. The [job factory](../../../../packages/schedule/scheduler/src/job.ts) captures the directory and preset at creation and resolves a fixed model or the deployment default through normal Host admission. A single user's sessions manage tasks across creator boundaries through available tools and session gates. Remote reads and writes require observe and operate respectively.

The [scheduler](../../../../packages/schedule/scheduler/src/index.ts) correlates the admitted `user/message` by identity with its `step/start`. It retries a busy maintenance claim at idle at most twice before enqueue. Each run records the trigger and destination, plus the turn when admitted. The conversation owns later work, notifications and business outcomes. Startup skips expired slots; live timer delays retain the latest slot. Separate commits for session and schedule state provide no exactly-once guarantee.

The [calendar rules](2026-12-28-scheduler-calendar.md) remain available beside mutually exclusive numeric Cron and bounded RRULE expressions. Preview and edits share the Host evaluator. A grouped storage-domain index supplies five runs per page in descending time and key order; the exclusive cursor survives new inserts.

## Alternatives considered

Keeping old jobs bound would make the same target mean two different things. Retrying after admission could repeat side effects. Reading all attempts on each change scales with the lifetime of every schedule. The in-memory index trades additional key references at open for bounded reads without migrating the durable records.

## Consequences

Operators who need continuity select an existing session. Job sessions follow ordinary retention. Older versions cannot read expression rules. The domain still loads its records at open. There is no downtime catch-up, holiday calendar, execution lock or independent unattended approval policy.

## Testing

Exercise restart, busy claims, rejected inputs, manual and scheduled job identities, concurrent plan changes, DST and exhausted expressions. Verify paged reads with tied timestamps and intervening inserts. Replay the Web management view and correlate job receipts with real Agent turns.
