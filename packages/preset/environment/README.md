# dsh-environment

English | [中文](README.zh.md)

The working-environment facts as a composable row: one static system-prompt section stating the OS and the working machine.

An [agent preset](../agent-presets/README.md) mounts this row so every agent it covers knows which machine it runs on. The section text is computed once at mount from process-stable platform facts and references no prompt variable.

## Facts and their sources

| Fact | Source |
|---|---|
| OS | coarse platform label: `Linux`, `macOS`, `Windows`; other platforms pass through raw |
| Userland | `GNU` on Linux, `BusyBox` when `/etc/alpine-release` exists, `BSD` on macOS; omitted on Windows |
| Working machine | the host name |

The row takes no configuration: every fact is a detected runtime truth, not a deployment choice. The working directory and the shell dialect change during a session, so they ride the runtime-context plane ([`dsh-working-directory`](../../session/working-directory/README.md), [`dsh-session-shell`](../../shell/session-shell/README.md)) and are not repeated in this section.

## Model Experience

### The environment-facts section

#### What the model sees

One static system-prompt section at order −90, between the harness identity and tool guidance, computed from the facts above. The prose template carries placeholder values for the detected facts, all baked at mount:

##### The section prose

```markdown
You are working on the machine <machine> (<os>[ with a <userland> userland]).
```

#### Token effect

Fixed: the section adds its constant token count to the static system prompt of every agent whose preset mounts the row.

#### KV Cache effect

The section lands in the static request prefix, so it is prefix-stable for the session's lifetime; only a process restart on a different machine or platform can change it, which starts a new deployment prefix anyway.

## Known Limitations and Deferred Work

- **Local facts only** — the section describes the machine the harness process runs on. Remote execution worlds ([`dsh-execution-descriptor`](../../sandbox/execution-descriptor/README.md)) do not yet publish platform facts; when they do, this row should read them so a remote session reports the remote OS and shell. The upgrade path is adding platform fields to the descriptor and resolving facts from the session's execution world here.
- **Machine label is the host name** — deployments that consider the host name sensitive can remove the row from their preset copy; no override configuration exists because no current consumer needs one.
