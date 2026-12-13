# Agent Note: Environment facts as a static system-prompt section

Status: implemented

English | [中文](2026-09-26-environment-facts-section.zh.md)

## Problem

Agents issued shell commands, chose flags, and reasoned about paths without being told where they run. The only platform fact in the prompt was a hardcoded `bash -c` claim in the `tool-bash` description that is wrong on macOS (the executor runs `/bin/zsh -c` there), and the persona carried the working directory as a sentence bolted onto identity prose. The managed `$DSH_*` shell variables expose no platform facts either, so a model could not discover its OS or shell from the environment it was given.

## Decision

A new preset-row package, `@deepseek-ai/dsh-environment` (`packages/preset/environment`), registers one static system-prompt section `environment:facts` at order −90 — after the harness identity, before tool guidance. The section text is computed once at mount from process-stable platform facts and references no prompt variable. The facts and their sources:

| Fact | Source |
|---|---|
| OS | coarse platform label (`Linux`, `macOS`, `Windows`; others pass through raw) |
| Userland | `GNU` on Linux, `BusyBox` when `/etc/alpine-release` exists, `BSD` on macOS; omitted on Windows |
| Working machine | the host name |

Every shipped agent preset mounts the row next to `dsh-persona`, and every standalone example composition adds it beside its persona; include-based overlays inherit it from their base. The persona texts changed to `powered by {{provider}}/{{model}}` everywhere — presets, the headless and web-app deployment personas, and the example compositions — dropping the `{{cwd}}` sentence from persona prose. `tool-bash` renders its description through `defaultShellName()`, so macOS agents read `zsh -c` and the description matches the executor.

## Alternatives considered

**A dynamic runtime-context contribution for the machine facts.** Rejected: contexts re-materialize as superseding snapshots and a machine's OS and label cannot change during a session, so a static section is both cheaper and truer. The working directory takes the other road, as recorded above.

**Extending `ExecutionWorldDescriptor` with platform fields now.** Rejected for this round: no current composition co-mounts the environment row with an SSH remote profile, so the fields would be wire surface with no reader. The package README records the upgrade path — publish platform facts on the descriptor and resolve them here — as a Known Limitation instead of speculative wire.

## Consequences

Every preset-mounted agent knows its OS, userland family, and machine label before its first command; its working directory and shell arrive in the runtime context. The section sits in the static request prefix, so it is KV-cache-stable for the session. Deployments that consider the host name sensitive remove the row from their preset copy. Remote sessions still report host facts until the descriptor extension lands; the environment README states this. The `skill-filesystem` `providerName` JSDoc was also corrected to match its actual `filesystem` default.

Pared back on 2026-12-14 by [Session-mutable facts ride the runtime context]((../architecture/2026-12-14-session-mutable-facts-ride-the-runtime-context.md)): the working directory is stated once, by the `working-directory:current` runtime context, and the shell dialect rides `session-shell:current`; the section states the machine only.

## Testing

`packages/preset/environment/tests/environment.spec.ts` covers detection per platform (including the Alpine BusyBox probe), the section prose with and without a userland clause, scoped registration, rendering with no prompt variable registered, and fiber-disposal removal (HMR safety). `packages/preset/agent-presets` composition tests cover the updated persona defaults. Focused suites: `pnpm exec vitest run packages/preset packages/shell/tool-bash`.
