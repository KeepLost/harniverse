# Agent Note: dependabot sweep — vite and semver floors, four compatible bumps, plist held

Status: implemented

English | [中文](2026-12-22-dependabot-sweep-vite-semver-floors.zh.md)

Date: 2026-12-22. Scope: `pnpm-workspace.yaml` (the security overrides and `minimumReleaseAgeExclude`), `pnpm-lock.yaml`, the manifests that declare `vite`, `katex`, `@codemirror/view`, `fast-check`, and `oxlint-tsgolint` directly, and the `ui-workspace-editor` README pair. One sweep branch takes every alert that has a fix this repository can accept, the compatible dependabot bumps, and disposes of the seven open dependabot PRs; no release is granted.

## Problem

Six dependabot alerts were open on four packages — `vite` ×2 (critical, GHSA-p4f5-76q4-ffq7: a network-exposed development server permits remote code execution, fixed on 6.4.6 and 8.1.7), `semver` ×3 (medium, GHSA-rfgr-cjwv-66j6: regular-expression denial of service in range parsing, fixed on each line at 5.7.3, 6.3.2, and 7.8.6), and `plist` ×1 (high, GHSA-rwwr-mcmf-whxp: uncontrolled recursion in the binary property-list parser, fixed on 5.0.1) — and seven dependabot PRs sat on master (#365 jscpd, #366 `@codemirror/view`, #367 `oxlint-tsgolint`, #368 `katex`, #369 `fast-check`, #386 `semver`, #388 `vite`). None can merge as it stands: #388 and #386 are red on every job because the lockfiles dependabot regenerated carry freshly published `@aws-sdk/*` entries younger than pnpm's one-day `minimumReleaseAge`; #365 trips the duplication gate; #366, #367, and #369 are red on timing flakes; only #368 is green. The copy behind the critical vite alert is this repository's own override — the vitest chain's `'vite@8': '8.1.6'` — so no dependabot PR can move it.

## Decision

- **vite moves on both lines.** `apps/web` and `website` declare `^6.4.6`; the vitepress chain's pin follows to the same copy so the website config keeps sharing one vite 6 (`'vitepress>vite': '6.4.6'`); the vitest chain's 8 line moves 8.1.6 → 8.1.7, still short of the 8.3.0–8.3.2 launch-editor range the hold guards against. The `vite@8.1.6` entry leaves `minimumReleaseAgeExclude`: 8.1.7 was published on 2026-11-09 and needs no exemption.
- **semver gets three line-scoped floors.** `'semver@>=5.0.0 <5.7.3': '5.7.3'`, `'semver@>=6.0.0 <6.3.2': '6.3.2'`, and `'semver@>=7.0.0 <7.8.6': '7.8.6'` keep all sixteen dependents on their own API lines — `tiny-async-pool` on 5; `@babel/core`, `@babel/helper-compilation-targets`, and `@electron/get` 3 on 6; the pi coding agent, sharp, node-gyp, tsdown, app-builder-lib, and seven more on 7 — and collapse the three 7.x copies into one. Dependabot's #386 moves only 5.7.2 and would have left two alerts open.
- **Four compatible dependabot bumps land:** `katex` 0.18.2 → 0.19.1 in `ui-primitives` and the collapse pin, so the mermaid chain's 0.16 line follows (#368); `@codemirror/view` 6.43.13 → 6.43.15 in `ui-workspace-editor` and its README pair (#366); `oxlint-tsgolint` 7.0.2001 → 7.0.2006 (#367); `fast-check` 4.8.0 → 4.10.2 (#369).
- **fast-check lands on dependabot's target, not the newest release in range.** pnpm resolves `^4.10.2` to 4.11.1, published 2026-12-17 — inside the repository's thirty-day dependabot cooldown and a release no CI has run. The lockfile pins 4.10.2 under the caret spec.
- **`@codemirror/view` stays one copy.** The sibling CodeMirror packages declare `@codemirror/view` as a dependency, and pnpm keeps their locked 6.43.13 when only the direct pin moves — a tree split across two `EditorView` copies. The lockfile moves the eight siblings onto 6.43.15 the way dependabot's #366 does.
- **jscpd stays on 5.0.12 (#365, deferred).** 5.4.2 reads the same tree as over the duplication threshold (`jscpd found too many duplicates (0.5%) over threshold (0.5%)`); recalibrating the detector is its own decision, not a rider on a security sweep.
- **plist stays open (#237), without an override.** Its three consumers — `@electron/osx-sign` 1.3.3, `@electron/universal` 2.0.3, and `app-builder-lib` 26.15.7, the desktop packaging and signing chain — all declare `^3`, and so do their newest releases (2.7.2, 3.0.6, 26.18.0); the fix is two majors up and ESM-only (`type: module`), so an override would break desktop packaging over an advisory in a binary parser that only ever reads the repository's own files at build time.

## Alternatives considered

**Merge the dependabot branches.** Rejected: #388 and #386 fail the supply-chain policy on lockfiles this repository cannot install, and every PR is based on a master that has since moved. The sweep applies the same version changes on the current `dev`, so the lockfile diff is the intended swap per package.

**Take fast-check 4.11.1, the newest release the caret range admits.** Rejected: it was published five days ago, inside the thirty-day cooldown, and no CI has run it. Dependabot's branch is the release its CI already ran — the same rule the December follow-up applied to the three majors.

**Override plist to 5.0.1 and close the alert.** Rejected on evidence from the registry: plist 5 is ESM-only while all three consumers are CommonJS packages pinned to `^3`, so the override would break the macOS signing and packaging path over a build-time advisory with no reachable input. It moves when a consumer release accepts plist 5.

**Bump jscpd and loosen the threshold in the same change.** Rejected: the detector change and the threshold are two decisions; bundling them into a security sweep would hide a calibration nobody asked for.

## Consequences

Five alerts close with the lockfile on master: `vite` ×2 and `semver` ×3. `plist` GHSA-rwwr-mcmf-whxp stays open until the owner dismisses it as tolerable build-time risk the way the tar family was, or a consumer release accepts plist 5. vite 6.4.6 brings rolldown 1.1.8 and its fifteen binding packages; fast-check 4.10.2 drops `commander` 8.3.0 from the lockfile. The workspace stays on `1.0.0-rc.4`: no release is granted. After the sweep merges, dependabot #386, #388, #366, #367, #368, and #369 close as landed and #365 closes as deferred.

## Testing

The lockfile swaps exactly the intended entries — `vite` 6.4.5 → 6.4.6 and 8.1.6 → 8.1.7; `semver` 5.7.2, 6.3.1, 7.7.4, 7.8.4, and 7.8.5 → 5.7.3, 6.3.2, and 7.8.6; `katex`, `fast-check`, `@codemirror/view`; `oxlint-tsgolint` with its six platform packages — plus what vite 6.4.6 requires (`rolldown` 1.1.5 → 1.1.8 and its fifteen bindings, the wasm binding's `@napi-rs/wasm-runtime` snapshot) and what fast-check 4.10.2 drops (`commander` 8.3.0). `pnpm install --frozen-lockfile` accepts it and the supply-chain check passes on its 1452 entries. One toolchain note: pnpm's optimistic repeat install answers `Already up to date` to a lockfile whose only edits are transitive, so applying such an edit locally needs `--config.optimisticRepeatInstall=false`.

Focused vitest over the fast-check users (`core/session`, `llm/llm`, `core/tools`, `core/agent-loop`) and the katex and CodeMirror packages (`ui-primitives`, `ui-workspace-editor`): 149 files, 3292 tests, all green. Web e2e replay over `math-rendering`, `markdown-cjk-strong` and its `-open` twin, `workspace-file-edit`, and `workspace-workbench` against rebuilt client bundles: 5 files, 7 tests, every golden unchanged. A coverage spot check with vite 8.1.7 (`context/agent-instructions`, `ssh/remote-hosts`, `ui-primitives`, `ui-workspace-editor`) prints nothing from the per-file 100% reporter; its one failure — `agent-instructions.spec.ts` expecting a file made unreadable with `chmod` to fail the read — is the root-user artifact of this machine, not a dependency effect.

Gates: third-party notices up to date without regeneration; 378 DSH package licenses; package invariants; constraints; optional dependency imports; runtime closure; release verify (377 members on `1.0.0-rc.4`); typecheck; the repository-wide type-aware lint under `oxlint-tsgolint` 7.0.2006; the docs site build on the vitepress chain's vite 6.4.6 (2768 fragments resolve); verify-mermaid (20 blocks).

## Related

[The December sweep](2026-12-06-dependabot-sweep-security-floors.md) set the override regime this follows; [its follow-up](2026-12-06-dependabot-major-updates-and-tar-dismissal.md) records the build-time dismissal precedent for `plist`; the override history lives in `pnpm-workspace.yaml` comments.
