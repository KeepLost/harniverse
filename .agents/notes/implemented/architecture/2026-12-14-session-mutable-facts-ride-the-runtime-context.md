# Agent Note: Session-mutable facts ride the runtime context

Status: implemented

English | [中文](2026-12-14-session-mutable-facts-ride-the-runtime-context.zh.md)

Scope: `packages/core/system-prompt`, `packages/preset/environment`, `packages/mcp`

## Problem

A session has two prompt planes. The system prompt is assembled for each request and logged as the session's request header, so a change to it replaces the cached prefix from its first changed token. The runtime-context plane publishes facts as durable user-role snapshots, and a running session receives an update at its next step whenever they change. Two kinds of session-mutable fact sat on the wrong side of that line.

The environment section ended with `This session started in {{cwd}}; the working directory can change during the session.` while the `working-directory:current` context already stated the current directory in every snapshot. One directory was named twice, and after a change only the snapshot followed.

MCP server instructions (`mcp:<owner>`) and the reachable-server list (`mcp-resource-servers`) were prompt sections. A server that connected after a session's first request rewrote that session's system prompt, and the instructions — up to 32 KiB per server — stood in the prefix of every request.

## Decision

**The system prompt carries what stays put for the session; what can change rides the runtime context.**

**The environment section states the machine.** `environment:facts` reads `You are working on the machine <machine> (<os>[ with a <userland> userland]).` and references no prompt variable. The working directory is stated once, by `working-directory:current`; the `{{cwd}}` variable stays registered for persona templates.

**MCP instructions and the server list are contexts.** `registerServerContext` registers `mcp:<owner>` and `dsh-mcp-resources` registers `mcp-resource-servers` through `systemPrompt.context()`, at the order 60 they held as sections. Each reaches a session inside its current runtime-context snapshot; an instruction that arrives, changes, or disappears is published at the next step.

**`interpolate: false` on `PromptContext`.** External text keeps its braces verbatim on the context plane the way it does on the section plane: the flag rides `AssembledContext`, and `renderContextSections` skips only flagged contexts.

This narrows [MCP runtime — resources, server instructions, scoped visibility](../feature/2026-09-20-mcp-resources-instructions.md) and [Environment facts as a static system-prompt section](../feature/2026-09-26-environment-facts-section.md): their detection, resources, visibility, and bounds are unchanged; only the plane that carries the instructions, the server names, and the working directory moves.

## Alternatives considered

- *Keep the directory sentence in both places.* Two statements of one fact disagree after a directory change; the snapshot is the one that follows it. Rejected.
- *Leave MCP in the system prompt.* The per-step assembly already carries a late connection into the next request, so nothing is lost — but every late connect, reconnect with new instructions, or exclusion rewrites the cached prefix, and the instructions are paid on every request as prefix tokens. Rejected.
- *Escape braces in instruction text instead of adding `interpolate` to contexts.* Prompts have no escape syntax, and an external server cannot be asked to use one. Rejected.
- *Build session-binding machinery for a changing working directory and MCP set now.* Both planes are evaluated per step, so a change already reaches a running session with no new state owner. Nothing is built until a consumer switches them mid-session on purpose.

## Consequences

A server that connects late, reconnects with different instructions, or is excluded reaches the running session at its next step as a snapshot update, and the system prompt stays byte-identical across the change. The directory is stated once. No shipped section uses `interpolate: false` any more; the flag stays on `PromptSection` for passthrough text.

`includeRuntimeContext: false` now hides MCP instructions and server names with every other context; a deployment that turns runtime context off loses them. A snapshot update is complete whenever the contributing name set changes — a first instruction, a server leaving — so a late-arriving server costs one full runtime-context message; only a text change in place is a partial update. No keyless snapshot scenario configures an MCP server, so the MCP half is pinned by package tests rather than by the snapshot suite.

## Testing

`packages/core/system-prompt/tests/system-prompt.spec.ts` shows a flagged context passing through verbatim beside an interpolated one. `packages/mcp/mcp-client/tests/server-context.spec.ts` runs a real agent loop: the server list arrives in the first complete snapshot, instructions that appear mid-session re-publish the snapshot at the next step, changed instructions arrive as a partial update, and the system prompt is identical across all three requests. `packages/mcp/mcp-user-config/tests/generation-composition.spec.ts` and `packages/mcp/mcp-client/tests/resources.spec.ts` place instructions and server names in the runtime context and outside the system prompt through shipped rows and a real stdio server. `packages/preset/environment/tests/environment.spec.ts` renders the section with no variable registered; the keyless, Web, and headless snapshots carry the shortened system prompt.
