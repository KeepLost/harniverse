# Agent Note: dependabot follow-up — three majors land, build-time advisories dismissed

Status: implemented

English | [中文](2026-12-06-dependabot-major-updates-and-tar-dismissal.zh.md)

Date: 2026-12-06. Scope: `pnpm-workspace.yaml` (the `minimatch` override and its release-age exclusion), `pnpm-lock.yaml`, `packages/client/store/package.json`, `packages/subagent/subagent-claude-code/package.json`, `packages/subagent/subagent-codex` (manifest, tests, README), the [Claude Code and Codex backends note](../feature/2026-08-04-claude-code-and-codex-subagent-backends.md), and this repository's Dependabot alert states. It closes what [the same day's sweep](2026-12-06-dependabot-sweep-security-floors.md) left open.

## Problem

After the sweep, twenty-two alerts were still open: twenty on `tar`, `glob` GHSA-c6wh-w8c3-cv3g (its range has no lower bound, and `glob` 7.2.3 stays in the desktop-packaging chain), and the minimatch advisory GHSA-3924-r96c-gp9w published that morning. Three Dependabot PRs stayed open as well — `immer` 10 → 11 (#319), `@anthropic-ai/sdk` 0.93 → 1.x (#315), `@openai/codex` 0.147 → 0.167 (#318) — each deferred by the sweep for want of qualification.

## Decision

- **The minimatch floor moves to 11.0.10** (GHSA-3924-r96c-gp9w: a `__proto__` options key is scored like no options and poisons the module-global matcher cache for later callers); the override's range widens to `<= 11.0.9` and `minimumReleaseAgeExclude` follows.
- **The three majors land at the versions Dependabot proposed**, which are also the newest releases its thirty-day cooldown admits: `immer` `^11.2.9` in `client/store` (locked at 11.2.9, not at one of the five releases inside the cooldown), `@anthropic-ai/sdk` `1.6.0` exact in `subagent-claude-code` (`claude-agent-sdk` 0.3.220's peer range `>=0.93.0` admits it), and `@openai/codex` `0.167.0` in `subagent-codex`.
- **Codex 0.167.0 is the verified protocol baseline.** The package's README names what an upgrade must rerun, and each ran against the real binary: the handshake, exact answer selection, unattended approval without a side effect, and cancellation with a quiescent process tree in the keyless real-product spec; the unit suite; and the credentialed nonce path through the production provider and a real model — through a local OpenAI-compatible gateway rather than DeepSeek's endpoint, because no DeepSeek credential exists in this environment. The version facts in the tests, the wire doc, the README, and the backends note follow. Deployments are unaffected: they still supply `codex` on `PATH`, and the npm package stays a test-only dependency.
- **The twenty `tar` advisories and `glob` GHSA-c6wh-w8c3-cv3g are dismissed as tolerable risk**, each with a comment naming this record. Neither has a fix on the dependency line its consumers accept: the fixes exist only on `tar` 8, a rewritten API, and on `glob` 14, whose callback-free API `@electron/asar` and `rimraf` 2 cannot call. Forcing `tar` 8 onto `node-gyp` 12.4.0 was tried and breaks the from-source install: `node-gyp install` fails its header extraction with `TypeError: extract needs input or file`. Both consumers are build-time only, and the archive `node-gyp` extracts is the official Node headers tarball over HTTPS, checksum-verified against `SHASUMS256.txt`.

## Alternatives considered

**Leave the twenty-one advisories open until upstream moves.** Rejected: no consumer release accepts `tar` 8 (`node-gyp` 13.1.0 and `app-builder-lib` 26.18.0 still declare `^7`), so the list would stay red with no date; a dismissal that states its reopen condition records the same fact and keeps the open list a signal.

**Force `tar` 8 and clear the list without a dismissal.** Rejected on evidence: the documented from-source install depends on `node-gyp`'s streaming `tar.extract`, which `tar` 8 no longer returns.

**Take the newest releases instead of Dependabot's targets** (`immer` 11.2.14, `@anthropic-ai/sdk` 1.17.0, `@openai/codex` 0.174.0). Rejected: the repository's Dependabot cooldown is thirty days, and Dependabot's branches are the versions its CI already ran.

**Keep the three PRs deferred.** Rejected: the backlog was asked cleared, and the Codex README already names the evidence an upgrade needs; that evidence could be produced here.

## Consequences

One alert stays open until this change merges — minimatch GHSA-3924-r96c-gp9w — and closes with the lockfile; the open list is then empty. Dependabot #315, #318, and #319 close as landed here. The dismissed advisories are reopened by hand when `node-gyp`, `app-builder-lib`, or the electron-builder chain moves onto `tar` 8 or `glob` 14, and the override moves with them. `client/store` now runs immer's callback-based finalization with loose iteration on; its own suite, its three direct consumers (36 files, 449 tests), and the web lanes exercise it. The credentialed Claude Code path (`real-deepseek.e2e.ts`) needs an Anthropic-compatible endpoint and did not run here.

## Testing

`subagent-codex`: the unit suite and the keyless real-product spec (2 files, 56 tests) and both provider loader-composition e2e files; the credentialed nonce run through the gateway. `subagent-claude-code` and `client/store` suites (4 files, 48 tests together). `client/runtime`, `ui-slots`, `ui-context-menu` (36 files, 449 tests). `typecheck`, the type-aware lint on the changed files, and `pnpm run build`. The lockfile swaps exactly four entries (`@anthropic-ai/sdk`, `@openai/codex` with its platform packages, `immer`, `minimatch`). CI owns the exhaustive lanes.

## Related

[The same day's sweep](2026-12-06-dependabot-sweep-security-floors.md) owns the override regime and the first ten alerts; the candidate these feed follows the [release policy](../../../../docs/release-policy.md).
