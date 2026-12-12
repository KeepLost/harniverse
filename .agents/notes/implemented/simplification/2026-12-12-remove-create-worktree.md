# Agent Note: Removing `create_worktree` and the worktree service

Status: implemented

English | [中文](2026-12-12-remove-create-worktree.zh.md)

## Problem

`create_worktree` created a branch and a separate checkout inside the repository and moved the session's working directory there. Since the `working_directory` tool was [removed](../architecture/2026-11-23-remove-working-directory-tool.md), that move was the only way a session's working directory ever changed, and `bash` runs a fresh shell per call: the description's advice to return with the shell never moved the session back, so a model that followed it kept resolving relative paths, and editing files, in the new checkout without any error. Nothing removed the retained checkouts, no prompt or interface said when to use the tool, no shipped snapshot or end-to-end test called it, and the rest of its behavior was reachable with `git worktree add` and `workdir`. Upstream keeps the same tool experimental and opt-in.

## Decision

Delete `@deepseek-ai/dsh-tool-worktree` and its only consumer's dependency, the `@deepseek-ai/dsh-worktree` service, together with every reference: the `tool-worktree` rows of the `standard`, `code`, and `cordis` presets, the `worktree` and `tool-worktree` rows of the base bundle, the capability map, the tool catalog manifest, the TypeScript project references, the package manifests, and the lockfile. The [explicit worktree creation note](../../archived/feature/2026-10-27-explicit-worktree-creation.md) is archived unchanged.

The `working-directory` service stays as it was; `set()` now has no production caller. `@deepseek-ai/dsh-sandbox-policy-git` stays, and the base bundle mounts it directly as the `sandbox-policy-git` row where the worktree service used to mount it: its linked-worktree grant serves any session opened in a worktree created outside the harness.

## Alternatives considered

- **Keep the tool and correct its description.** A truthful description would say that entering a worktree is one-way for the session. That removes the surprise but keeps a one-way door, an ever-growing checkout pool, and a tool nothing asks for.
- **Keep it as a disabled, opt-in row.** A dormant row still pays catalog, schema, and review cost for a capability with no recorded use; the capability panel cannot describe it without the same one-way caveat.
- **Add a way back and a cleanup action.** Two more tools to maintain for one rarely used tool, and the session anchor would still move away from the sandbox root.

## Consequences

- The `standard`, `code`, and `cordis` presets and the base bundle send one fewer tool schema. A model that needs a separate checkout runs `git worktree add` through `bash` and addresses it with `workdir` or absolute paths; the session's working directory stays where the user opened it.
- Upstream's opt-in worktree switch is not part of this repository; absorbing it would be a separate decision.
- A checkout created before the removal stays on disk and in `git worktree list`; it is an ordinary worktree.

## Testing

- The standard-preset composition test and the shipped-composition test pin the tool list without `create_worktree`; the tool catalog generator's completeness guard no longer lists the package.
- The linked-worktree grant, the `working-directory` service, and the working-directory end-to-end fixture keep their own suites without the service.
