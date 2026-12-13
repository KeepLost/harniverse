# @deepseek-ai/dsh-sandbox-policy-git

English | [中文](README.zh.md)

Grants a Session whose directory is a linked Git worktree write access to the Git directory the worktree shares with its repository. A linked worktree keeps its index, its `HEAD`, and the repository's objects and refs in that directory, usually `<repository>/.git`, which lies outside the worktree; under `workspace-write` the [sandbox policy](../sandbox-policy/README.md) bounds a Session by its immutable header directory, so without the grant `git add` and `git commit` are denied there. The grant is runtime-only: it is never stored with the Session.

## Behavior

### What a Session may write

While a Session's header directory is the top-level directory of a linked worktree, the plugin registers that repository's Git directory through `ctx.sandboxPolicy.registerWritableRoot`, under the rules of that method: the grant applies to that Session only, to operations that resolve their policy afterwards, and never to other Sessions or agentless calls. The grant covers the whole Git directory, including `hooks`, `config`, and the administration directories of the repository's other worktrees; a Git command the user later runs outside the sandbox executes hooks and configured programs found there, as it does for a Session in the main checkout, whose root contains the same directory.

### When the layout is read

The plugin reads the layout once, when an Agent that drives the Session is created, which includes startup, resume, clear, and compaction. `agent/created` listeners are not awaited, so the registration lands shortly after the creation announcement; a read never fails the Agent, and a layout it cannot read is reported as a warning. Disposing the Agent or unloading the plugin removes the registration; a read still in flight then registers nothing, and the unload waits for it.

### Which directories qualify

The files in a Session's directory are writable by the Session, so its `.git` file alone grants nothing. A directory qualifies only when the Git directory itself names it as a worktree, in the layout `git worktree add` writes:

1. `<directory>/.git` is a regular file with a `gitdir:` line that resolves to an existing `<common>/worktrees/<name>`.
2. `<common>/worktrees/<name>/commondir` resolves to `<common>`.
3. `<common>/worktrees/<name>/gitdir` resolves to `<directory>/.git`.
4. `<common>` neither contains the directory nor lies inside it.
5. `<common>` holds a `HEAD` file, an `objects` directory, and a `refs` directory.
6. `<common>/worktrees/<name>` lies in no directory the deployment or another plugin already lets the Session write, unless that directory is the Git directory this plugin granted the Session. Pointer files the Session can write prove nothing about the directory above them, so the plugin neither grants `<X>` through a writable `<X>/worktrees/<name>` nor widens a configured grant of one administration directory to the whole Git directory.

Absolute and relative pointers, a worktree of a bare repository, and a worktree nested inside another worktree qualify. The main checkout needs no grant. A subdirectory of a worktree and a submodule checkout do not qualify.

### Failures

A layout that cannot be read grants nothing, and neither does a pointer file larger than 8192 bytes. The plugin logs one warning naming the directory, and the next Agent created for a Session in that directory reads the layout again.

## Composition

Mount this plugin beside `fs` and `sandboxPolicy` providers; it has no configuration. The base bundle mounts it as the `sandbox-policy-git` row, so every shipped composition that keeps that row grants write access to the shared Git directory of a session opened in a linked worktree.

```yaml
- name: '@deepseek-ai/dsh-sandbox-policy-git'
```

## Model Experience

### Additional writable directory in the policy context

#### What the model sees

While the grant is registered and the Session's mode is `workspace-write`, the `sandbox:policy` context that [`dsh-sandbox-policy`](../sandbox-policy/README.md) contributes lists the repository's Git directory under `Additional writable directories`, beside the session workspace. The plugin contributes no text of its own.

#### Token effect

One directory path inside the policy context for as long as the grant is registered; nothing when the Session's directory is not a linked worktree.

#### KV Cache effect

A registration changes the policy context once, when the read of the layout completes, and the sandbox policy owns the resulting context change. The plugin appends no messages and rewrites no retained history.

## Known Limitations and Deferred Work

- **The grant covers the whole Git directory** — `hooks`, `config`, and the administration directories of the repository's other worktrees become writable, because the registration interface accepts directories and the execution policy has no deny list.
- **Top-level directory only** — a Session whose directory is a subdirectory of a worktree, or a submodule checkout, receives no grant.
- **Read once per Agent** — a Git directory that disappears after the Agent was created stays registered until the Agent is disposed, and the Session's confined operations fail with `SANDBOX_INVALID_ROOT` until then.
- **Asynchronous registration** — an operation that resolves its policy before the read of the layout completes holds no grant.
- **Earlier permissions** — the forgery check compares the pointer files with what the Session can write now; files planted while the Session could write more, under `danger-full-access` or from another directory before the Session was opened here, pass it.
- **Regular entries** — a Git directory whose `HEAD`, `objects`, or `refs` is a symbolic link does not qualify.
- **Windows** — the plugin registers nothing on Windows, where process confinement ignores additional writable directories; Git commands that write the repository from a worktree Session need an approved escalation or `danger-full-access` there.
- **Sessions without an Agent or a directory** — only Sessions of live Agents whose header names a directory receive a grant.
