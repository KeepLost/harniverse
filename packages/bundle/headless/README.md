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

The shipped task interface exposes a subset of Operator operations: submit one task and observe its run, list the sessions to resume and the models to select. It issues no Grant and offers no settings, credential, authorization, peer or network management. The instance uses its configured providers and model policy. The runner caps file policies at `workspace-write`, retains read-only restrictions, and refuses every approval request without changing saved policies. Ordinary cross-session delivery tools are disabled. The OS account, installed plugins, overlays and execution environment remain trusted. Write confinement does not hide files readable by that account. Treat prompts, answers and redirected logs as private.

## Flags

| Argument | Effect |
|---|---|
| `[task...]` / `-` | Task words, or non-interactive stdin through EOF (1 MiB maximum) |
| `--session-id <id>` | Continue an existing compatible session in this directory |
| `--model <id>` | Answer with `provider/model`, or a model id under the default selection's provider |
| `--permission <mode>` | Cap file effects at `read-only`, `workspace-write` or `danger-full-access` for this run |
| `--timeout <duration>` | Cancel the run after a positive whole count of `ms`, `s`, `m` or `h`; a bare count is seconds |
| `--tool-plan <plan>` | Start the new session on a shipped tool plan: `development`, `investigation`, `cordis`, `native` or `chat` |
| `--json` / `--progress` | Newline-delimited events on stdout, or phase labels on stderr |
| `sessions` / `models` | List what this home can resume or select, as one JSON document |

`--model` passes the session's Model Profile gate; a model the profile does not admit fails before the task is submitted, and neither the default selection nor the session's recorded model is rewritten. `--permission` only narrows: the runner compares it with the session's effective mode, which is the capped deployment default for a fresh session and the session's own mode for a resumed one. A wider value is a usage error (`INVALID_PERMISSION` under `--json`); a narrower one applies to every resolution of this process, children included. Approvals are always denied; there is no flag for it. `--timeout` starts when the task is submitted. On expiry the root agent is cancelled, an `error` row with code `RUN_TIMEOUT` precedes the `final` row, and the exit is 1. None of the three controls writes a session event, a setting or a saved selection.

`--tool-plan` copies a shipped tool plan into the new session, as the `future` agent preset does on the Web surface: the session records a `tools/plan` event, the model reaches the plan's enabled tools through the `hv` SDK, and a tool the plan leaves out is refused before it runs. Under `--json` a `toolPlan` row follows the `session` row with the template, revision and member modes in effect. The flag is refused with `--session-id` (`INVALID_TOOL_PLAN`): a resumed session keeps the plan it records, whatever the flag says. Without the flag a fresh session runs planless, as before.

A task whose first word is `sessions` or `models` is a list invocation; pipe such a task through stdin.

## Listing sessions and models

`dsh --profile headless sessions` and `dsh --profile headless models` take no options, print exactly one pretty-printed JSON document on stdout and exit 0. They hold the same exclusive lease as a run, so another instance of the home must have exited, and they never start a run.

`sessions` lists every top-level session of this home whose header has no parent session, newest `createdAt` first, without opening the search index:

```json
[
  {
    "id": "session-…",
    "createdAt": 1766966400000,
    "cwd": "/work/project",
    "title": "Summarize this project"
  }
]
```

`title` is `null` when the session has none and `cwd` is `null` when the header carries none. The list does not filter by directory or compatibility; `--session-id` still refuses an incompatible session.

`models` lists the models the default Model Policy profile admits for a fresh session, sorted by provider then id, so every listed `provider/model` is accepted by `--model`. A provider whose listing fails is skipped:

```json
[
  {
    "provider": "deepseek-official",
    "id": "deepseek-v4-flash",
    "name": "DeepSeek V4 Flash"
  }
]
```

## Input and output

Task words take precedence over stdin. A lone `-` or omitted task reads non-interactive UTF-8 input through EOF (1 MiB maximum), preserving whitespace. Blank input, mixed markers and interactive reads fail. `--session-id` takes an existing `session-` identity in the original working directory. The core restores the session with its recorded model when available. Busy or incompatible roots, pending input, imported archives, child and peer sessions, and sessions requiring agent profiles are refused. An unknown id never starts a new conversation.

By default stdout receives the last nonempty assistant text of this run plus a newline. `--progress` adds phase and tool labels on stderr. Alternatively `--json` emits one JSON object per stdout line. `session` reports the id, resume flag, the chosen provider and model, and the effective mode. `status`, `tool_call`, `tool_result`, `text` and `usage` report root activity. Text and counts come from committed assistant messages; counts omit discarded attempts. Check `tool_result.exitCode` separately for a foreground Bash or PowerShell command when available. Arguments, result bodies and reasoning are omitted.

After the root and running descendants settle, the runner flushes the session. `final` carries `sessionId`, `text` and the last turn's `reason` (`null` for no terminal). A runner failure writes `error` instead; startup and argument errors can occur before the stream exists. Require exit 0 and `final.reason.kind` equal to `completed`, then verify the task independently. Failure diagnostics use stderr.

## Model Experience

None, as the runner submits a normal user message with `cli` origin and the sandbox and approval plugins supply the effective restrictions.

#### KV Cache effect

Output selection adds no prompt prefix. Resuming a session can change the runtime context and tool inventory.

## Known Limitations and Deferred Work

- One task per invocation. No live approval channel or automatic connection to another instance.
- No session history, full-text search, usage query, extra writable directory or Auto Review. The first task word cannot be a subcommand name.
- `ctx.appExit` is required. A lost stream or interrupted process does not establish completion.
