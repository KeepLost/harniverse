# Agent Note: Local calendar schedules on the Host

Status: implemented

English | [中文](2026-12-28-scheduler-calendar.zh.md)

## Problem

A weekday digest needs one local clock time even when UTC offsets change. A remote operator's browser can use a different zone from the server. Reinterpreting a UTC string as local time also moved a one-shot when only its prompt changed.

## Decision

[Independent jobs and delivery receipts](2026-12-28-scheduler-delivery.md) supersedes the original permanent job, ownership, downtime and retry decisions below and adds Cron and RRULE.

Keep the [Host scheduler](2026-09-08-host-scheduler.md), ownership rules and fixed job sessions. One weekly rule stores a nonempty set of ISO weekdays, local `HH:mm` and a named zone. All seven days mean daily. The editor reads the Host system zone with `harniverse.observe`; browser time requires an explicit choice. The model tool also defaults to the Host. Saving pins the identifier. A prompt-only edit preserves the exact stored instant, including seconds and milliseconds.

The [calendar evaluator](../../../../packages/schedule/scheduler/src/time.ts) uses Temporal and follows DeepSeek Harness `a27af8b2` for actual local occurrences: skip gaps, choose the earlier overlap, search near the decision date and keep the committed due time as a lower bound. A missing one-shot wall time is rejected. Recurrences coalesce missed deliveries, follow the [resume policy](2026-11-26-scheduler-resume-first-future-occurrence.md) and continue after delivery failures. Fixed intervals cannot resume before their first anchor. The Host segments long waits at the shared Node timer maximum.

## Alternatives considered

**Duplicate fixed intervals per weekday.** This multiplies task records and shifts local time across daylight saving changes.

**Adopt the whole upstream service or a calendar language.** The [earlier simplification](../simplification/2026-08-09-bounded-fixed-rate-schedule.md) documents the complexity of Cron. Weekday selection needs no general grammar, extra scheduler, broader model editing rights or new session lifecycle.

## Consequences

Existing rules and run history remain readable. Older builds cannot read new weekly records. The schedule store remains authoritative; the delivery envelope describes the rule. The browser shows no stale next run while paused. Selecting Monday through Friday does not account for holidays.

## Testing

Fake timers exercise segmented waits, future anchors, dispatch and retry policy. Calendar cases cover clock transitions, catch-up and exact boundaries. Loader restart keeps the original due instant. Web replay creates and edits a schedule with different browser and Host zones.
