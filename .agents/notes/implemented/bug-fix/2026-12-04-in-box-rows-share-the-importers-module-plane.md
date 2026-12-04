# Agent Note: An in-box plugin row loads in the module plane its importers share

Status: implemented

English | [中文](2026-12-04-in-box-rows-share-the-importers-module-plane.zh.md)

## Problem

The [installation-first row import](../architecture/2026-11-30-installation-closure-first-plugin-rows.md) resolved a row whose bare name the installation ships from the manifest that declared the package — a `package.json` URL. Under the built launcher that URL resolves every in-box row to its `lib/` file, which is also what the packages importing it load. Under `pnpm dsh` (`node --import tsx/esm apps/cli/src/bin.ts`) it does not: `tsx` maps a workspace name onto its TypeScript source through the `tsconfig.base.json` `paths` for a code-like or configuration parent, and answers a `package.json` parent with plain Node resolution. From 2026-11-30 every in-box row of the root composition therefore loaded from `lib/` while the same packages — imported as dependencies, or mounted by an agent preset, whose rows resolve from the composition's base — loaded from `src/`. Each core package existed twice, and the two copies did not share their symbols: `agent-loop` read `ctx.tools[TOOL_RUNTIME_SCHEDULER]` with the symbol of its `src/` copy while the `tools` service came from `lib/`, so every tool call of a source launch ended the turn with `Cannot read properties of undefined (reading 'prepare')`. A built launch, an in-process boot under vitest (no `tsx`), and the `built-bin` suite never load the source plane, so no gate saw it.

## Decision

- A row whose bare name is in the installation closure is first resolved the way the configuration would resolve it (the Include's base URL). When that resolution reaches a module inside the installation's copy, the row keeps it. Only when it reaches another copy — a package the profile installed under an in-box name, a fallback link left pointing at another installation, or a name the configuration cannot resolve at all — does the row import from the installation's anchor.
- The check asks the Node loader the Include imports through (`resolveSync` from Node 24.12, `resolve` before it), so a `tsx` source launch answers with the TypeScript source and keeps the one module instance, and a built launch answers with the `lib/` file. The comparison is on real paths, so the maintained fallback links count as the installation's copy.
- The anchor import stays as the fallback and keeps its 2026-11-30 meaning: the shipped plugin wins over a profile-local package of the same name.

## Alternatives considered

- **Resolve every row from the configuration directory again** — rejected: it restores the source launch and reintroduces the shadowing the 2026-11-30 decision closed.
- **Import from the anchor through a code-like parent URL** (a fictitious `.js` path beside the manifest) — rejected: it would depend on `tsx`'s rule for which parents its `paths` mapping applies to, a rule of a development tool this package does not own.
- **Resolve the row's file from the anchor with plain Node and import that URL** — rejected: under `tsx` the row would load from `lib/` while its own imports still map to `src/`, the same two instances under another name.
- **Map every workspace package in `tsconfig.base.json`** so that nothing loads from `lib/` — left alone: the unmapped packages are built-only by design, and the mismatch was never about which names are mapped.

## Consequences

- A source launch loads every in-box row and every package that imports it from one module instance again; its tool calls run.
- The anchor import no longer serves the common case. It runs exactly when the configuration's resolution does not reach the installation — the case it was introduced for.
- One resolve per in-box row at boot. A name that resolves to a module outside the file system (a hook-supplied virtual module) counts as another copy and loads from the anchor.
- The root `dsh` vector has a session-level gate. `apps/cli/tests/source-launch.e2e.ts` runs a headless task whose model answer calls `bash` through `node --import tsx/esm apps/cli/src/bin.ts` and asserts that the executed tool's output reached the model. It runs in the `built-bin-smoke` gate beside the built-launcher suite, which covers `lib/bin.js` alone.

## Testing

`packages/boot/app-boot/tests/app-boot.spec.ts` boots real Loader trees and records the base URL of every row import. A profile whose fallback links reach the installation's copy keeps the configuration's resolution for every row, through both the Node 24 and the Node 22 loader shapes; a profile that shadows an in-box name, or cannot resolve it, loads the row from the installation's anchor while out-of-tree and relative rows keep the profile's resolution; without the anchor the profile's copy loads as before. The source-launch e2e above is the assembled proof: red with the defect on the unchanged source, green after this decision.
