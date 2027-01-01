# Agent Note: Programs append context and history operations run directly

Status: implemented

English | [中文](2027-01-02-program-history-boundary.zh.md)

## Problem

An SDK call can participate in loops, retries and parallel branches. A request to replace earlier messages changes the very history the next step relies on. Deferring that request until the program completes still lets one program schedule several history changes against shifting positions. A flat tool name also serves poorly as both a stable registration ID and a method on a module.

## Decision

On a [session tool plan](2026-12-31-session-tool-plans-and-restricted-ptc.md), Native means direct-only. A program may change workspace or application state and append content of any supported modality to the conversation. A provider replacing earlier conversation content declares `history: 'rewrite'`. The registry rejects SDK routes for such tools at preview, commit and execution. Enabled history operations in a restored selection use the direct route. `context_compact` also refuses nested calls itself. Automatic pressure compaction remains a separate harness decision.

The [SDK](2027-01-01-sdk-root-tools-and-guides.md) uses provider-owned member keys. Dispatch and saved plans use registration IDs. The initial directory describes when to inspect each built-in module and the result to expect. External descriptions stay in runtime context.

## Alternatives considered

**Queue compaction until the next request.** A program can lose the correspondence between a call and the history it affects. A direct call returns its own outcome and can be disabled independently.

**Show only on-demand modules.** A module can mix resident and on-demand functions. A complete directory makes those modules discoverable without repeating signatures.

## Consequences

The directory adds a short stable entry per module. Old program snippets using renamed paths need updating. Trusted plugins still have to declare their effects accurately; the registry cannot isolate arbitrary in-process code.

## Verification

The registry tests exercise restoration, live nested denial and alias collisions. The [headless snapshot](../../../../examples/headless-agent/tests/headless.snapshot.ts) exercises the shipped development plan through the Loader.
