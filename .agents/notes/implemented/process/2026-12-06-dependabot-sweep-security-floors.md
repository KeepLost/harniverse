# Agent Note: dependabot sweep — six security floors, three compatible bumps, tar 8 held

Status: implemented

English | [中文](2026-12-06-dependabot-sweep-security-floors.zh.md)

Date: 2026-12-06. Scope: `pnpm-workspace.yaml` (the security overrides and `minimumReleaseAgeExclude`), `pnpm-lock.yaml`, the manifests that declare `ws`, `cross-spawn`, `@modelcontextprotocol/sdk`, and `smol-toml` directly, and the three workflows that run `actions/setup-python`. One sweep branch takes every alert that has a fix this repository can accept, the compatible dependabot bumps, and records why the rest stay as they are.

## Problem

Thirty-one dependabot alerts were open on six packages — twenty-one on `tar`, three on `cross-spawn`, two each on `glob`, `dompurify`, and `minimatch`, one on `ws` — and nine dependabot PRs (#315–#319, #332, #352, #354, #359) sat on stale bases: the two security PRs (#354, #359) were CI-red on a supply-chain release-age violation their rebased lockfiles trigger, the rest on timing-sensitive lanes. Three of the packages are reached from shipped code: `cross-spawn` through the OAR runtime embedded in `subagent-oar` and through the pi agents, `ws` as the transport of `client/connection`, `remote-hosts`, the chat adapters, and `browser-controller`, and `minimatch` 11 through `@earendil-works/pi-coding-agent` under `subagent-oar`. `glob` 14 and `dompurify` sit in test and documentation chains and `tar` in build tooling.

## Decision

- **Transitive floors stay overrides; direct dependencies move in their manifests.** A range-scoped override pins every resolution inside a vulnerable range to the release that fixes it: `'cross-spawn@>=7.0.0 <7.1.2': '7.1.2'` (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f), `'tar@>=7.0.0 <7.5.24': '7.5.24'` (GHSA-ph3c-p786-j4rp), `'glob@>=9.0.0 <=14.0.5': '14.0.6'` (GHSA-qxr8-q827-836c, GHSA-c6wh-w8c3-cv3g), `'minimatch@>=7.0.0 <=11.0.7': '11.0.8'` (GHSA-cf2h-pxjq-68xw, GHSA-c859-jr93-m5j4), `'ws@>=8.0.0 <8.23.1': '8.23.1'` (GHSA-37g9-w4hg-h9qr — the optional `@google/genai` backend resolves `ws` as a peer, and the upper bound keeps one copy beside the manifests), and `dompurify: '3.5.0'` (GHSA-qm7q-q8h9-jg8q, GHSA-hrxw-jjj6-2g2j). `subagent-oar` declares `cross-spawn` `^7.1.2` and six manifests declare `ws` `^8.23.0`; `minimumReleaseAgeExclude` follows every moved pin.
- **cross-spawn lands on 7.1.2, not on the 7.1.1 minimum.** 7.1.2 also restores a batch file's own directory under `%~dp0`, which 7.1.0 broke for shims found on `PATH` such as Gradle's — a regression an agent that spawns command shims on Windows would inherit.
- **tar stays on the 7 line.** Twenty of the twenty-one tar advisories are fixed only in 8.x, and tar 8 is a new API — callbacks and Node.js streams removed, `Parser`, `Pack`, and `Unpack` no longer streams — while its only two consumers still declare `^7`: `node-gyp` 12.4.0, which extracts the Node headers during the from-source install the release notes document, and `app-builder-lib` 26.15.7, which extracts inside desktop packaging; the newest releases of both (`node-gyp` 13.1.0, `app-builder-lib` 26.18.0) agree. The sweep takes 7.5.24, which closes GHSA-ph3c-p786-j4rp, and leaves the other twenty open until a consumer release accepts tar 8.
- **Three compatible dependabot bumps land:** `@modelcontextprotocol/sdk` 1.32.0 → 1.32.2 in `mcp-client`, `ssh`, and the pin (#316); `smol-toml` 1.9.0 → 1.9.1 in the root manifest and the pin (#317); `actions/setup-python` 6.3.0 → 7.1.0 in `ci.yml`, `build-exe-for-python-sdk.yml`, and `python-release.yml` (#332).
- **The MCP SDK bump removes three casts.** 1.32.2 types the transports' optional callbacks with `| undefined`, so the `as Transport` casts that the client transport factory and the two server fixtures carried for the `exactOptionalPropertyTypes` mismatch are gone; the repository-wide type-aware lint rejects them now.
- **Three majors are deferred, none on a defect:** `immer` 10 → 11.2.9 (#319) rewrites finalization and turns loose iteration on by default in the client store; `@anthropic-ai/sdk` 0.93 → 1.5.0 (#315) crosses a 0.x boundary in the Claude Code provider and needs real-provider qualification; `@openai/codex` 0.147 → 0.166 (#318) moves the Codex app-server the adapter talks to and needs the native Codex tests. None carries an advisory, so each belongs to its own qualified change rather than to a release-candidate sweep.

## Alternatives considered

**Override tar to 8.0.x and clear every alert.** Rejected: both consumers drive the 7 API (`require('tar')`, streaming `extract`), so the override would break the documented from-source install and desktop packaging. A shorter alert list bought with a broken native build is the worse trade.

**Take the dependabot branches as they stand.** Rejected: each carries a re-resolution of unrelated `@aws-sdk/*` entries younger than pnpm's one-day `minimumReleaseAge`, which is what turns their CI red. The sweep applies the same manifest changes on a current base, so the lockfile diff is one version swap per package.

**Pin cross-spawn at 7.1.1, the minimum fixed release.** Rejected: 7.1.2 carries the `%~dp0` fix described above; the extra release changes nothing else.

**Force `glob` 7.2.3 onto 14.0.6.** Rejected: `@electron/asar` and `rimraf` 2 use the callback API that 10.x removed; the override would break the desktop-packaging chain over an advisory with no 7-line fix.

## Consequences

Ten alerts close with the lockfile: `cross-spawn` ×3, `dompurify` ×2, `minimatch` ×2, `ws`, `tar` GHSA-ph3c-p786-j4rp, and `glob` GHSA-qxr8-q827-836c. GHSA-c6wh-w8c3-cv3g is published as `<= 14.0.5` without a lower bound, so `glob` 7.2.3 — resolved only by `@electron/asar` and `rimraf` 2 in the desktop-packaging chain — may keep that one open; it is not reachable from shipped code. Dependabot #316, #317, #332, #352, #354, and #359 close as landed here; #315, #318, and #319 close as deferred with the rationale above. The same day's [follow-up note](2026-12-06-dependabot-major-updates-and-tar-dismissal.md) then lands the three deferred majors, moves the minimatch floor once more, and dismisses the tar and glob advisories as build-time-only. CI owns the exhaustive lanes, including the desktop packaging and native builds that exercise tar 7.5.24.

## Testing

The lockfile swaps exactly eight entries and nothing else (`@modelcontextprotocol/sdk`, `cross-spawn`, `dompurify`, `glob`, `minimatch`, `smol-toml`, `tar`, `ws`). Focused vitest over the nine packages that resolve a moved dependency plus the release and notices scripts: 97 files, 1523 tests; the single failure — `remote-hosts` `continuity.spec.ts`, an eight-second reconnect poll under two parallel workers — passes alone three times out of three and with its package (20 files, 97 tests) on one worker. `verify-third-party-notices`, `verify-mermaid` (dompurify through mermaid), `verify-package-invariants`, `verify-dsh-package-licenses`, `typecheck`, and `build:lib:host` are green; the built `subagent-oar` bundle resolves `cross-spawn` 7.1.2; `node-gyp install` downloads and extracts the Node 24.14.0 headers through tar 7.5.24. After the cast removal `mcp-client` and `ssh` run again: 23 files, 359 tests, and the three edited files pass the type-aware lint.

## Related

The override regime's history lives in `pnpm-workspace.yaml` comments; the previous sweep is [the hono floor note](2026-11-14-dependabot-sweep-hono-override.md); what this sweep left open is closed by [the same day's follow-up](2026-12-06-dependabot-major-updates-and-tar-dismissal.md); the candidate it feeds follows the [release policy](../../../../docs/release-policy.md).
