# Defensive patterns

English | [中文](defensive-patterns.zh.md)

Hard-won bug-class rules: each pattern below is a class of defect that actually shipped or nearly shipped here, stated as the rule that prevents its recurrence. Read this before writing lifecycle, concurrency, subprocess, or teardown code. Test-tier counterparts (real entry path, world-verification, resource ownership) are in [testing.md](testing.md).

## Report orthogonal outcomes independently

A result can be several things at once — a process can time out AND exit 0 because it trapped the signal. Surface each independent fact (`timedOut`, `signal`, `exitCode`) on its own; never nest one flag's report inside another's branch, or a caller reads a cut-short run as a clean success.

## Honor public contracts on BOTH sides

When an implementation receives several representations of one outcome, normalize them before returning through the public API. `LlmAdapter.stream()` implementations may throw or emit `finish {kind:'error'|'aborted'}`, but `LlmRuntime.stream()` exposes model-request failures only as terminal finish chunks; middleware and consumer defects remain thrown. This keeps consumers from guessing whether a caught exception came from the provider, a wrapper, chunk logging, or their own assembly. Document the normalized contract where the type is defined; exercise every source form through the real consumer.

## Async state is not synchronous state

`agent.followup()` has no per-message result; a background job's completion races turn boundaries; `reader.close()` fires for both EOF and disposal. The Web control API can fold one admitted `MessageId` into queued, claimed, discarded, or settled lifecycle state, but settlement means only that its shared turn ended. Never treat `agent/status`, `whenIdle()`, a matching `turn/end`, or the last assistant message as that follow-up's result: several queued follow-ups, steering, and injected work may share one `running` interval and one turn. An automation caller that truly owns a run must define its interval explicitly and describe selected output as interval-wide rather than causally attributed to one message. The guard cuts both ways: if the awaited transition can never occur, the wait hangs, so handle the "nothing to wait for" branch explicitly.

## Dispose must reach quiescence, not just request it

A teardown that issues kills/aborts but returns before the work stops leaves orphans. Make cleanup async and await the children's exit (kill → await `done`), and close listener/notification registries BEFORE killing so late completions stay silent.

## Contain callback exceptions in the dispatcher

A user-supplied listener that throws must not reject the promise it runs inside or starve the listeners after it. Wrap the dispatch loop in try/catch and log; one bad subscriber never breaks core lifecycle.

## Never hand untrusted output the ambient environment or predictable paths

Spawned commands start from an env that drops only `DSH_*` and proxy names: harness identity never leaks implicitly into output, `env`, or spill files, the child's network routing stays severed from the user's proxy, and user credentials pass through unredacted. Temp/spill files use a private (0700) dir, random names, and exclusive owner-only opens (`'wx'`, `0o600`) — predictable world-readable paths invite symlink races and disclosure.

## A plugin entry exports what the Loader loads

An entry is a function plugin (`name`/`inject`/`Config`/`apply`) or a service plugin (default-exported class), never mixed; beyond Service Definition and error classes other packages extend or throw, it exports no value — a value on the entry is importable API that evaluates the module without its Loader row. Keep helpers in internal modules; other packages reach behavior through a `ctx` service. [`verify-plugin-entry-exports`](../scripts/verify-plugin-entry-exports.ts) enforces this; pre-gate exports are baselined debt in [`plugin-entry-existing-exports.ts`](../scripts/plugin-entry-existing-exports.ts), and a new baseline line needs the domain owner's confirmation.

## Unlink link-shaped paths

A path that may be a symlink or Windows junction is removed with `lstatSync().isSymbolicLink()` then `unlinkSync`: unlink deletes only the link and refuses a real directory, so it never follows the link into its target. Windows `rmSync(link)` throws `ERR_FS_EISDIR` on a junction; recursive deletion may descend through one into its target. Reserve recursive `rmSync` for known real directories.
