# Agent Note: Typecheck rebuilds the projects build mode reads as current

Status: implemented

English | [中文](2026-12-08-typecheck-build-state-freshness.zh.md)

## Problem

`tsc -b` reads a project as current from its root files, its configuration files and its direct references. It never looks again at the other files the last program read — a declaration reached through another package's declaration, a `paths`-mapped source, a dependency's types — and it reads a direct reference through that reference's own sources, so a reference that an earlier run rebuilt without reaching this project also passes as unchanged. A project whose only change arrived that way stays current, and the diagnostics of its own sources wait for a cold build. On TypeScript 6.0.3 this tree uses, 355 of 375 package projects read declarations from packages that are not their references.

Both holes were reproduced with the repository's compiler on a three-project workspace in the shape of the packages: `p` references `b`, `b` references `a`, and every import resolves to a package's source through `paths`. After `a` changed in a way `b` compiles through with an identical declaration, `tsc -b p` rebuilt `a` and `b` and exited `0` while `p` no longer type-checked; `--force` reported the error. After a run on `b` alone rewrote `b`'s declaration, `tsc -b p` built nothing. The official note on selecting the TypeScript compiler records the same behaviour on its side.

## Decision

**The build state is compared with the files it recorded.** [`scripts/build-state.ts`](../../../../scripts/build-state.ts) reads every project under the two aggregates, and for each file in a build state other than a root file compares the compiler's recorded version with the file on disk: the SHA-256 of the text the compiler versions, a trailing source map comment left out, as the compiler itself reads it. A differing, unknown-shape or missing file marks the project stale; a project without a build state is left to build mode, which rebuilds it; a build state whose list cannot be read fails loud.

**`typecheck` reads the state before the first build and after every build.** [`runTypecheck`](../../../../scripts/typecheck.ts) asks the build-state seam once before the host and Typert steps, then after each host-and-client pass; a stale project makes both aggregates build once more, without regenerating Typert. A tree that is still stale after three more passes is built cold, and a tree still stale after that fails.

**`build:lib` reads the state of the one aggregate it builds.** [`scripts/build-lib.ts`](../../../../scripts/build-lib.ts) takes the aggregate's command and its cold fallback from the same commands, reads the build state before the build and after it through the shared [`rebuildWhileStale`](../../../../scripts/typecheck.ts) pass, and leaves bundling to the `tsdown` step. The root `build` and `lint` build through it.

## Alternatives considered

**`--force` on every run.** Rejected: a cold build on every push for a hole that reaches few projects.

**List every transitive dependency as a tsconfig reference.** Rejected: build mode would then compare each direct reference, at the cost of a reference in every package for every declaration it reads, and nothing would cover a dependency's types.

**Compare modification times.** Rejected: build mode touches the build state of a project it reads as current behind an unchanged declaration, so the state is newer than the changed file; the content comparison is the signal that survives.

**The official route — the TypeScript 7 native compiler.** Not taken: its package has no TypeScript 6 compiler API, which this repository's gates import.

## Consequences

- One pass reads 384 build states in about two seconds on this tree; an unchanged tree builds once, as before.
- The reader reproduces the compiler's versioning of a file. A compiler that changes it invalidates every project once per run, visible as a cold `typecheck`, and a build state it cannot read stops the check with the file named.
- `build:lib:host` and `build:lib:client` build one aggregate each and read only that aggregate's build state; Typert generation stays with `typecheck`.

## Testing

[`build-state.spec.ts`](../../../../scripts/build-state.spec.ts) runs the repository's compiler on a temporary workspace: the transitive hole and the direct-reference hole are each shown with build mode exiting `0`, then closed by the invalidation with the error reported; a current tree, a project without build state and an unreadable state are left alone; a configuration that cannot be read fails loud; a build state without a file list is rejected. [`typecheck.spec.ts`](../../../../scripts/typecheck.spec.ts) pins the orchestration: the seam is read before the first build and after each pass, a stale tree builds the aggregates again without Typert, a failing repeated host build stops the passes, a tree that stays stale is built cold and then fails, and a cold build that makes the tree current passes. [`build-lib.spec.ts`](../../../../scripts/build-lib.spec.ts) pins the single-aggregate build: one build over a current tree, a failed first build's exit code, the repeated and cold passes, and a failing repeated build.

## Related

- [Development guide](../../../../docs/development.md) — the TypeScript project layout the build states describe.
- [Core guidelines of DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — the compiler-selection note that recorded the behaviour.
