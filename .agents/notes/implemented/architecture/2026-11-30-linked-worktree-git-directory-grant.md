# Agent Note: Linked worktrees get a validated grant of the repository Git directory

Status: implemented

English | [中文](2026-11-30-linked-worktree-git-directory-grant.zh.md)

## Problem

The `workspace-write` boundary of a Session is the directory it was opened in (`session.header.cwd`, read by [`ctx.sandboxPolicy`](../../../../packages/sandbox/sandbox-policy/README.md)). A linked worktree stores its index, its `HEAD`, and the repository's objects and refs in the repository's Git directory, outside the worktree. A Session opened in a linked worktree therefore cannot run `git add` or `git commit` under `workspace-write`, the mode the shipped compositions pin, without an escalation for each command.

A grant derived from the worktree has a forgery risk: the Session can write every file in its directory, including the `.git` file that names the Git directory.

## Decision

The plugin `@deepseek-ai/dsh-sandbox-policy-git` (`packages/sandbox/sandbox-policy-git`) registers the shared Git directory of the worktree a Session was opened in through `ctx.sandboxPolicy.registerWritableRoot`. The worktree service mounts it, so every composition that can create worktrees has it; the sandbox policy, the working-directory service, and the sandbox providers are unchanged. The port follows the official decision (`linked-worktree-git-directory-grant`, note `2026-11-18-linked-worktree-git-directory-grant`, pin `841f76d3c5`).

The directory is granted only when a Git directory names the Session's directory as a worktree: the `.git` file points at `<common>/worktrees/<name>`, whose `commondir` resolves to `<common>` and whose `gitdir` resolves back to that `.git` file; `<common>` neither contains the Session's directory nor lies inside it; and `<common>` holds `HEAD`, `objects`, and `refs`. The plugin refuses a layout whose administration directory lies inside a directory the Session's resolved policy already lets it write, unless that directory is the Git directory this plugin already granted. On Windows the plugin registers nothing, because process confinement ignores additional directories.

The layout is read once, when an Agent that drives the Session is created, for `session.header.cwd`, and the grant ends when that Agent is disposed. Pointer files are read within an 8 KiB cap through the mounted filesystem, since the `.git` file is Session-writable input. A read that fails logs one warning and grants nothing; a read never fails the Agent.

Deviations from the official plugin: the official reads the layout at Agent creation and after every Host move in the `working-directory/access` waterfall, and ends a grant on the `workspace-root/change` event, because its boundary follows the Session's current directory. This tree's boundary is the immutable header directory, none of those seams exist here, and a Session's boundary never changes, so one read per Agent covers every case. The official awaits both read sites; this tree's `agent/created` is emitted without awaiting its listeners, so the registration lands shortly after the creation announcement.

## Alternatives considered

- **Grant only `objects`, `refs`, `logs`, and the worktree's administration directory** — rejected (official): it admits a commit and a new branch but denies `git config`, `git remote add`, and `git gc`, which lock files at the top of the Git directory.
- **Exclude `hooks` and `config` from the grant** — rejected: the registration interface accepts directories and the execution policy has no deny list; a Session in the main checkout can already write both.
- **Mount the plugin from the base composition** — rejected: a composition that mounts the worktree service without the base bundle would silently lack the grant; the service that creates worktrees owns the mount.
- **Read the layout inside the sandbox policy** — rejected (official): the policy would carry Git knowledge and an asynchronous derivation behind a synchronous `resolve`.
- **Keep the official move-tracking reads** — rejected here: they would listen for events this tree does not emit, for a boundary that does not move.

## Consequences

- A Session opened in a linked worktree can commit, branch, and stash under `workspace-write`; it can also write the repository's `hooks` and `config` and the administration directories of the repository's other worktrees, which a Git command the user runs outside the sandbox executes. The package README states this.
- A Session opened in a subdirectory of a worktree, a submodule checkout, or the main checkout receives no grant. The main checkout needs none: its Git directory lies inside its boundary.
- Files planted while a Session could write more pass the checks, and the grant then reaches a directory that party could already write at the time.
- The sandbox policy's model-visible context lists the granted directory for such Sessions; no other model-visible text changes.
- The grant is runtime-only: it is registered again by the next Agent creation and is never stored.

## Testing

`packages/sandbox/sandbox-policy-git/tests/linked-worktree.spec.ts` (real temporary Git repositories: the valid layout, a bare repository's worktree, nested and relative pointers, the main checkout, a subdirectory, a forged `.git` file, missing or mismatched `commondir`/`gitdir`, a common directory inside the checkout, an oversized pointer), `grants.spec.ts` (grant on a valid layout, the forgery rule, release on disposal, the Windows no-op), `loader-composition.spec.ts` (a test-only `cordis.yml` through the real Loader: the resolved policy and the model-visible policy text carry the directory; the worktree service mounts the plugin), and `sandbox.spec.ts` (the real Landlock backend when the host offers it, self-skipping elsewhere). `src/**` is at 100 % coverage.
