# Agent Note: Checked projects and independent roots in restricted PTC

Status: implemented

English | [中文](2027-01-02-restricted-projects.zh.md)

## Problem

Erasing types cannot check a tool's return value or compile a module graph. Serializing every function call through the Host also loses closures. Multiple global objects need a common inspector that can distinguish equally named members.

## Decision

The [restricted runtime](../../../../packages/ptc-runtime/ptc-runtime-node/README.md) accepts a closed TypeScript project per call. The Worker checks a virtual entry and its supplied dependencies before evaluating any initializer. The compiler and QuickJS share relative resolution. Each evaluation owns one fresh guest and one authority scope. Each binding root supplies its declarations and can register inspection identities with its own reference handler. The [tool plan](2026-12-31-session-tool-plans-and-restricted-ptc.md) supplies `tools` and retains its dispatch checks.

## Alternatives considered

**Print every inspection.** This sends full module declarations even when a program needs a single field. The Worker instead recognizes standalone inspection statements and checks callee identity, so assigning a declaration costs no model context. `inspect` has resident overloads and describes itself. Public snapshots carry neither the binding nor its reference keys. Only a displayed declaration can report the keys for Host rendering. The extra parsing pass covers both erased bodies and checked modules.

**Always run the checker.** Rebuilding a compiler project adds work to every short lookup. Explicit projects require checks; the provider can opt ordinary bodies in. **Use Node resolution.** Workspace packages and their initialization effects exceed the restricted guest's grants.

## Consequences

Type information consumes no model context on its own. A diagnostic can stop a checked run before dispatch. Guest failures after initialization can leave completed effects. Only trusted code supplies root setup. Sharing a guest does not isolate modules from each other.

## Verification

[Project tests](../../../../packages/ptc-runtime/ptc-runtime-node/tests/project.spec.ts) exercise both entry forms, source positions, imports, cancellation and root identity. [Agent loop tests](../../../../packages/core/agent-loop/tests/sdk-disclosures.spec.ts) verify structured results, preflight failure and independent disclosure checks. [Published exports](../../../../packages/ptc-runtime/ptc-runtime-node/tests/built-lib.e2e.ts) exercise the built worker. These checks cover per-run modules; they make no persistence or cross-authority sharing guarantee.
