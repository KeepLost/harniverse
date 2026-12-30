# Agent Note: Private headless tasks

Status: implemented

English | [中文](2026-12-28-headless-local-tasks.zh.md)

## Problem

A script needs to submit a multiline task, capture progress and continue after human review without keeping a process alive. A local login on a shared machine establishes neither ownership of another user's data nor permission to control a running Web instance.

## Decision

Keep the [direct core driver](../architecture/2026-08-09-headless-direct-core-entry-point.md) and [exclusive leases](../architecture/2026-09-27-profile-home-ownership.md). The launcher checks private ownership under the current OS identity before reading the shipped profile's environment. Explicit homes must exist. Host admission and the managed execution domain still apply. The local task interface stays within Operator operations without issuing credentials or admitting network requests. The official composition disables ordinary cross-session delivery, limits file effects through the shared sandbox policy and suspends approvals throughout the run. These restrictions cover children and leave saved policies alone.

The [runner](../../../../packages/bundle/headless/README.md) accepts UTF-8 stdin and supports separate progress and NDJSON views of the same committed events. `--session-id` uses core resume, checks compatibility during unpublished setup and again after activation, and appends a new user message. The interval starts after startup. Only the last turn's own completed terminal after settlement and flush gives a successful task exit. The [session and model listings and the per-run controls](2026-12-30-headless-list-and-run-controls.md) extend this contract without persisting anything.

## Alternatives considered

**Reuse the removed demo stream.** The [demo removal](../simplification/2026-08-08-remove-cli-demo.md) rejected preserving a protocol solely for tests. Supervisors need identity, activity and outcome. Raw logs would also export private tool payloads and internal protocol changes.

**Use HTTP authentication for local execution.** The account that fully controls the home already controls its installation. Remote programs use the authenticated API; the one-shot profile never takes over a running home.

**Persist temporary policy changes.** A crash could leave an unintended policy on a continued conversation. Caller-owned restrictions expire with the instance.

## Consequences

Current ownership is checked without recording historical creators. Incompatible profiles and shared directories fail closed. The trusted OS account and its installed code still control the machine resources granted to that account. Write limits do not isolate readable data. Output may contain sensitive assistant text.

## Testing

Profile tests check rejection before environment loading and lease contention. Runner tests cover input limits, descendant work, event selection, policy restrictions and missing terminals. The built CLI uses a mock provider across processes; the recorded product composition exercises a real confined tool call. Platform ACL semantics require native runners.
