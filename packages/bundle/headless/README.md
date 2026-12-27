# `@deepseek-ai/dsh-headless`

English | [中文](README.zh.md)

Run one local task through [base](../base/README.md) and exit. The [bundle](cordis.patch.yml) mounts no Web Host, listener or browser. The [launcher](../../../apps/cli/reference/README.md) retains host admission and exclusive home and profile leases. Stop Web before using the same home.

```sh
dsh --profile headless "Summarize this project"
dsh --profile headless --json - < task.md > run.jsonl
dsh --profile headless --progress --session-id "$SID" "Continue the review"
```

## Local access

Use a private directory you own and fully control. An explicit `DSH_HOME` must exist. The default `~/.dsh` can be created on first use. On POSIX the root requires mode `0700`; on Windows the launcher checks the current user SID and private ACL using Windows PowerShell. Incompatible ownership or permissions stop startup. The launcher never repairs permissions. Use separate OS accounts and homes for mutually untrusted workloads.

The shipped task interface exposes a subset of Operator operations: submit one task and observe its run. It issues no Grant and offers no settings, credential, authorization, peer or network management. The instance uses its configured providers and model policy. The runner caps file policies at `workspace-write`, retains read-only restrictions, and refuses approval requests without changing saved policies. Ordinary cross-session delivery tools are disabled. The OS account, installed plugins, overlays and execution environment remain trusted. Write confinement does not hide files readable by that account. Treat prompts, answers and redirected logs as private.

## Input and output

Task words take precedence over stdin. A lone `-` or omitted task reads non-interactive UTF-8 input through EOF (1 MiB maximum), preserving whitespace. Blank input, mixed markers and interactive reads fail. `--session-id` takes an existing `session-` identity in the original working directory. The core restores the session with its recorded model when available. Busy or incompatible roots, pending input, imported archives, child and peer sessions, and sessions requiring agent profiles are refused. An unknown id never starts a new conversation.

By default stdout receives the last nonempty assistant text of this run plus a newline. `--progress` adds phase and tool labels on stderr. Alternatively `--json` emits one JSON object per stdout line. `session` reports the id, resume flag, model and effective mode. `status`, `tool_call`, `tool_result`, `text` and `usage` report root activity. Text and counts come from committed assistant messages; counts omit discarded attempts. Check `tool_result.exitCode` separately for a foreground Bash or PowerShell command when available. Arguments, result bodies and reasoning are omitted.

After the root and running descendants settle, the runner flushes the session. `final` carries `sessionId`, `text` and the last turn's `reason` (`null` for no terminal). A runner failure writes `error` instead; startup and argument errors can occur before the stream exists. Require exit 0 and `final.reason.kind` equal to `completed`, then verify the task independently. Failure diagnostics use stderr.

## Model Experience

None, as the runner submits a normal user message with `cli` origin and the sandbox and approval plugins supply the effective restrictions.

#### KV Cache effect

Output selection adds no prompt prefix. Resuming a session can change the runtime context and tool inventory.

## Known Limitations and Deferred Work

- One task per invocation. No live approval channel or automatic connection to another instance.
- `ctx.appExit` is required. A lost stream or interrupted process does not establish completion.
