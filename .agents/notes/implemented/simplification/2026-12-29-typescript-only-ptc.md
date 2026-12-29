# Agent Note: PTC supports TypeScript only

Status: implemented

English | [中文](2026-12-29-typescript-only-ptc.zh.md)

## Problem

Programmatic tool calling (`run_code`) presents one program language per mounted `ctx.ptcRuntime`, and the registry dispatched on `PtcRuntime.language`: `SDK_RENDERERS` in [`dsh-tools`](../../../../packages/core/tools/README.md) selected a `tools:sdk` renderer, `RUN_CODE_FLAVORS` selected the `run_code` schema strings, and the Python branches pointed at `py-types.ts` (`jsonSchemaToPy`, `renderToolsSdkPy`). The only provider that reported `language: 'python'` was `@deepseek-ai/dsh-ptc-runtime-python`, a CPython subprocess provider with its own fd-3 protocol and bootstrap. No shipped composition selected it: the bundle patches and the `code` preset mount [`dsh-ptc-runtime-node`](../../../../packages/ptc-runtime/ptc-runtime-node/README.md), so the second language cost a renderer, a provider, two dispatch tables, cross-language binding-name restrictions, and a deploy-closure entry without a consumer, and no keyless scenario replayed it. The Node provider's README also described `run_code` as exposing per-call timeout and sandbox choices that the tool never carried.

## Decision

PTC is TypeScript on Node.js only. [`dsh-tools`](../../../../packages/core/tools/README.md) renders one presentation: `renderToolsSdk` produces the `tools:sdk` section, and `run_code`'s two model-facing strings vary only by the loaded runtime's `programFormat` (function-body, or script/REPL). `requirePtcRuntime` and `run_code` execution both call `assertTypescriptRuntime`, so a mounted runtime whose `language` is not `'typescript'` fails prompt assembly and execution with a message that names the reported language and the Node provider.

Removed: the `packages/ptc-runtime/ptc-runtime-python` package; `packages/core/tools/src/py-types.ts` with the `jsonSchemaToPy` and `renderToolsSdkPy` exports; the Python `run_code` prompt text, `CodeSdkLanguage`, and both dispatch tables; the package's references in `tsconfig.host.json`, `vitest.config.ts`, `knip.json`, `pnpm-lock.yaml`, and the workspace-constraints, plugin-entry-export, and doc-graph scripts.

Unchanged: the `PtcRuntime.language` descriptor (informational, read by consumers); the portable-identifier exclusion sets `PORTABLE_RESERVED_WORDS`, `RESERVED_BINDING_GLOBALS`, `RESERVED_ERROR_MEMBERS`, and `DUNDER_MEMBER` with the Node provider's enforcement of them, owned by the [portable-identifier seam](../architecture/2026-07-31-code-runtime-portable-identifier-seam.md); the Node provider and its configuration; Harniverse's Python SDK and `python/sdk-runtime`, whose deploy manifest never depends on the removed package; plain Python scripts through the shell tool. `run_code` keeps exactly `code` and `description`; the Node provider's README states that contract.

A custom composition that selected the Python provider switches the row to `@deepseek-ai/dsh-ptc-runtime-node` (which needs `fs`, `subprocess`, `sandbox`, and `sandboxPolicy`) and rewrites its programs in TypeScript. No compatibility shim exists.

## Alternatives considered

**Keep the Python renderer for external providers.** Rejected: it preserves a second language's presentation, tests, and binding-name restrictions for a provider the repository neither ships nor replays, and leaves the Node README's false parameter claim in place.

**Drop the runtime-language check instead of failing loud.** Rejected: without it a non-TypeScript runtime receives a TypeScript SDK and schema and fails inside the program with a parse error; failing at assembly and execution is the repository's misconfiguration stance and names the fix.

**Narrow the portable exclusion sets to ECMAScript and remove `DUNDER_MEMBER`.** Not part of this decision: those sets are the [portable-identifier seam](../architecture/2026-07-31-code-runtime-portable-identifier-seam.md)'s contract, and changing them reverses that note rather than this one.

**Remove the Python SDK and runtime packaging as well.** Rejected: they start the harness and consume its public protocol; they do not execute Python PTC programs.

**Consolidate the Python provider note into this one.** Not consolidated: the exclusion sets that note motivated still ship, so this is a partial supersession and both notes stay cross-linked.

## Consequences

The model-visible TypeScript text is unchanged byte for byte — the `run_code` schema strings, the `tools:sdk` section, and the SDK instructions — so existing keyless TypeScript snapshots replay without re-recording. A composition that mounts a non-TypeScript runtime fails at prompt assembly and at `run_code` execution instead of presenting Python. The Python provider's process, protocol, sandbox, and built-entry suites are deleted with it. The rejected paths are pinned by `dsh-tools` unit tests: assembly in `code` and `both` rejects `language: 'python'` and an unknown language, `run_code` execution rejects a Python runtime, the TypeScript schema carries exactly `code` and `description`, and script and REPL runtimes carry the program-form schema.

## Verification

- `pnpm exec vitest run packages/core/tools/tests packages/ptc-runtime --maxWorkers=1` passes with the Python suites removed; targeted coverage over `packages/core/tools/src`, `packages/ptc-runtime/ptc-runtime/src`, and `packages/ptc-runtime/ptc-runtime-node/src` stays at the per-file threshold.
- `gen-config-catalog`, `gen-doc-graphs`, `gen-module-graph`, and `gen-cordis-catalog` drop the removed package and the Python wording from `docs/config-catalog`, `docs/module-graph`, `docs/capability-seams`, and the `ptc-runtime` subsystem page; their Chinese counterparts are updated to match.
- `scripts/smoke-python-runtime.py` still applies to the Python SDK runtime: it drives `run_code` through the Node provider and never selects the Python provider.
