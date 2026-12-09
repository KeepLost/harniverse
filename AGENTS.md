# AGENTS.md

Harniverse is a DeepSeek Harness downstream on vendored Cordis: **everything is a plugin**. Before changing `packages/`, read [architecture.md](docs/architecture.md); follow [docs/AGENTS.md](docs/AGENTS.md) for documentation.

## Harniverse downstream contract

- Preserve upstream architecture and engineering processes unless a Harniverse decision changes them. Current contracts belong in architecture, subsystem references, and package READMEs; decisions and required verification belong in [Agent Notes](.agents/notes/README.md).
- Implement downstream behavior through documented plugin extension points. A capability includes its Service Definition, Service Provider, and Consumer roles; do not replace that seam with `agent-loop`, launcher, or bundle special cases.
- Update the owning documentation with each package, capability, or shipped-composition change. Keep implementation history in Git and PRs rather than a central change ledger or follow-up SHA-tracking commits.
- Every Remote declares a required `harniverse.*` capability, and business routes deny missing metadata. Only explicit authentication/bootstrap routes may be public. Preserve owner sealing, loopback-only bypass, and TLS for non-loopback Web listeners ([authentication](docs/subsystems/authentication.md)).
- Plugin diagnostics are observation-only. Repair, restart, disable, delete, configuration writes, and process control require a separate authorized capability ([diagnostics](docs/subsystems/plugin-diagnostics.md)).

## Pre-release stance: foundation over blast radius

**Review this section before the first stable Harniverse release; an RC tag does not retire it.** Where no compatibility commitment exists, prefer the correct foundation over speculative shims: rename or repackage and update every reference together. Explicit durable-format commitments still apply.

## Durable formats

Product versions, SQLite `SCHEMA_VERSION`, and session format versions are independent. SQLite schema versions are monotonic. `SESSION_FORMAT_VERSION` remains `0` under the permanent additive-only policy enforced by `pnpm run verify-session-contract-digest`; structural breaking changes are disallowed. Document additive claims and their verification in the owning Agent Note when updating the digest baseline.

## Repository orientation

Package responsibilities live in [packages/README.md](packages/README.md); subtree rules live in their `AGENTS.md` files. [vendor/README.md](vendor/README.md) governs pinned Cordis.

## Commands

```sh
pnpm install            # pnpm workspaces, node ^22.19 || >=24
pnpm run clean           # remove build outputs and safe residue
pnpm run test            # full build, then vitest unit tests
pnpm run test:coverage   # CI coverage gate: per-file 100% on packages/*/*/src
pnpm run test:e2e        # real-API tests; self-skip without DEEPSEEK_API_KEY
pnpm run test:snapshot   # keyless replay; filter with -t <name>
pnpm run test:snapshot:record  # re-record expected outputs (needs key)
pnpm run typecheck
pnpm run lint
pnpm run duplication     # cross-file TypeScript clone detection
pnpm run build           # tsc emits lib/types, tsdown bundles runtime
pnpm run hygiene         # package/static gates
pnpm run check:windows-wine  # known Windows failure only; needs wine
pnpm run doc-sync        # all documentation gates; leaf list in scripts/run-gates.ts
pnpm run website:build   # VitePress build and dead-link check
pnpm dsh --profile headless "task"  # source task; needs a model credential
pnpm run demo:cordis     # live plugin demo; needs a key
pnpm run demo:acp        # ACP automation server; needs DEEPSEEK_API_KEY
```

### Run relevant checks locally

Use [dsh-pre-push-checks](.agents/skills/dsh-pre-push-checks/SKILL.md) before pushes; report commands run. Validate after `gh stack sync`; do not merge before checks pass.

- Completion includes `pnpm run build`; use `pnpm run test` for build-before-unit ordering. Use `pnpm run test:unit` only for build-dependent gates or focused diagnosis.
- Build/export changes require `pnpm run clean && pnpm run build`; incremental builds can hide failures behind stale `lib/` artifacts.
- Match evidence to the surface: focused tests for behavior, snapshots for visible output, `doc-sync` for docs, built checks for published paths, and real-API e2e for providers.
- Never run full-suite gates locally (`doc-sync`, `test`, `test:coverage`, `website:build`), foreground or background: they have starved the owner's live services. CI owns exhaustive checks; full rehearsal only by explicit owner request.
- Never run repo-wide lint locally (`pnpm run lint`, `lint:contracts-ready`, or `run-oxlint.ts .`): type-aware whole-repo resolution exhausts host memory (incident: 2026-09-30, killed by owner). Lint only the changed files with an explicit path list (`pnpm exec tsx scripts/run-oxlint.ts <files>`); CI owns the full sweep.
- `test:coverage`, not `test`, is the CI coverage gate ([testing policy](docs/testing.md)).

## Secrets and configuration

Real-API tests and demos read provider credentials and root `.env`; never commit them. `cordis.yml` permits `!!js` (never `!js`) only under plugin `config` and entry `disabled`; conditional composition otherwise uses overlays ([primer](docs/cordis-primer.md#loader-configuration)). [testing.md](docs/testing.md) owns key policy.

## Conventions

- Keep the inherited `@deepseek-ai/dsh-<name>` namespace unless an approved distribution change replaces it. Vendored packages are rescoped and private; every harness package declares `@deepseek-ai/cordis` as peer plus dev dependency.
- ESM everywhere. Use package names across packages and `.ts` for local relative imports. Config subprocesses run built `lib/`; source regressions use their declared launcher. Bare config plugins appear in their resolver manifest's dependencies ([development](docs/development.md#typescript-project-layout)).
- **Registrations are effects:** every contribution uses `ctx.effect()` / `ctx.on()`; a registry's `register()` returns its disposer.
- Runtime invariants assert owned event/data relationships, not service presence, metadata, effects, or fixed examples. Without one, use an explained empty companion ([package rules](packages/AGENTS.md)).
- Typed events use declaration merging and documented dispatch modes. Session events are required-on-read unless `ignorable`; changes follow the durable-format policy above.
- Closed unions end in `assertNever`; extensible unions use a documented default.
- Waterfall listeners call `next()` to delegate; returning without it short-circuits the chain ([semantics](docs/cordis-primer.md#cordis-waterfall-semantics)).
- **Model-visible means logged:** anything reaching a model request is reconstructable from the Session log; new model-visible input requires a session event.
- New behavior uses documented plugin extension points. Changing `agent-loop` requires updating [architecture.md](docs/architecture.md).
- A capability seam comprises Definition, Provider, and Consumer roles; split only independently evolving roles ([glossary](docs/glossary.md#capability-seam)).
- Prefer maintained dependencies when they delete owned code and tests. Resolve defaults explicitly in the owning implementation.
- Deployment choices are validated plugin `Config`; protocol constants and security invariants stay fixed. Misconfiguration fails at the earliest resolvable point.
- Brand opaque cross-boundary ids. Trust typed same-process values; validate parser/config, queued, model/tool JSON, durable/file, worker, process, and wire inputs.
- Source and artifact planes never mix: static checks resolve `src`; built consumers declare their `lib/` dependency. Each package uses one compiler aggregate except `api/remotes`; repo-wide programs seed a Host or Client face.
- An empty `catch` names what it swallows and why; keep its `try` to one statement. Do not comment on facts obvious from code. Prefer symmetry for parallel values.
- Follow the [coding guidelines](docs/coding-guidelines.md) for rules that hold across features; review says whether each applies.
- Tests describe behavior; change obsolete behavior with its tests. Non-trivial changes include an Agent Note; archives are frozen ([scope](.agents/notes/README.md#when-to-write-one)).
- Non-trivial model-, protocol-, or user-visible changes update a keyless snapshot through a real composition; package/mock tests do not replace assembled behavior ([testing policy](docs/testing.md)).
- Decide a tool's UI render intent with its design ([tool cookbook](docs/cookbook/adding-a-tool.md)). Plan unit, e2e, and snapshot evidence for capability seams and lifecycle/output changes.
- Choose PR history deliberately. Split independent changes; fix the introducing PR before propagation. Rewrites use `--force-with-lease`, stop on remote movement, and never use raw `--force` ([rationale](.agents/notes/implemented/process/2026-08-02-native-github-stacks-and-optional-rebases.md)).
- Labels use one `kind/*`, every material `area/*`, and a native Issue Type ([taxonomy](.agents/notes/implemented/process/2026-08-08-unified-github-label-taxonomy.md)).
- TODO markers use `FIXME`, `TODO`, and `XXX` by urgency ([semantics](docs/development.md#todo-markers)). Files end with exactly one newline; `git diff --cached --check` gates whitespace.

## Defensive patterns

Read [docs/defensive-patterns.md](docs/defensive-patterns.md) before lifecycle, concurrency, subprocess, or teardown work.

## Type safety and documentation

Everything compiles under `strict: true`; every remaining `any` explains why narrowing is infeasible. Modules and exports have concise JSDoc for non-obvious contracts; function-like exports document parameters and non-void returns.

Comments and docs state current contracts, not reasoning, control-flow narration, review history, or code restatement. Keep rationale in Agent Notes and enforce invariants in a top-level gate. Use [dsh-prose-standard](.agents/skills/dsh-prose-standard/SKILL.md).

Docs accompany code changes: update affected README and JSDoc contracts together. Routine bilingual work follows [docs/AGENTS.md](docs/AGENTS.md); only explicit user invocation may run `dsh-translate-docs`.

## Editing these instructions

Treat an `AGENTS.md` change as a standalone task: show the complete draft and obtain explicit approval before editing. `CLAUDE.md` symlinks it at root, `packages/`, and `examples/`; edit the real file. Link detailed owners and condense before raising a budget.

## Upstream and vendoring policy

For an official DSH sync, record the source revision and integration decisions in its owning Agent Note, reconcile affected Harniverse contracts, and update their documentation. Update pinned `vendor/` packages through [vendor/README.md](vendor/README.md) and reconcile local modifications. Run the relevant local checks and build; CI owns exhaustive verification as specified above.
