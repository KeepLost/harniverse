# @deepseek-ai/dsh-tool-hooks

English | [中文](README.zh.md)

Model-facing hook management at three scopes: `hook_add`, `hook_remove`, and `hook_list` install, remove, and list hooks that live at `session` (this conversation only, held in the session log and inherited by subagents), `workspace` (every session in the repository, held in the nearest existing project hook file from the session directory up to the repository root), or `global` (every session for this user) scope — without the model ever seeing a file path or the Claude-Code dialect.

A hook is a shell command that runs automatically at a lifecycle point (before or after a tool call, on each submitted prompt, at session start, at the turn-stop boundary, or at subagent open/close) and can gate, enrich, or observe the agent: deny or ask-approve a call, inject context, or just log. Every scope takes effect from the next matching event — mid-conversation, no reload. Runs at `pre_tool`, `post_tool`, `prompt_submit`, and `stop` land in the session log as `hook/invoked` + `hook/result`; the detached lifecycle points do not.

Hooks can be added or removed only in a supervised session. The executor folds the session layer at every hook point ahead of every file source (the specificity order `session → user → project → plugin → policy`). An unsupervised session is where hooks constrain the agent instead of serving it: `hook_add` and `hook_remove` refuse every scope there and name the system rule, never a user decision, so a conversation running unattended cannot re-arm, disable, or edit its own gates. Session hooks remain durable session state (`hook/config` snapshot events, last event wins).

The model-facing surface stays dialect-free: plain event names (`pre_tool`, `prompt_submit`, …), an optional `matcher`, the command, and a simple stdout contract (`{"action":"deny"|"ask"|"allow","reason":…}`, `{"context":"text"}`). A `matcher` selects `pre_tool` and `post_tool` by tool name and `session_start` by source: a plain name such as `bash` or `bash|pwsh` matches exactly, anything else is an unanchored regular expression. Each managed entry stores the real command under a `run` field (session entries pass it inline on the adapter's argv) and runs through one generated adapter (`tool-hooks-adapter.mjs` under `$DSH_HOME/hooks`, content-guarded) that hands the command the portable event name on stdin (`hook_event_name` is `pre_tool`, never `PreToolUse`) and translates the simple contract into the dialect's `hookSpecificOutput` envelope. Exiting with code 2 also blocks, with stderr as the reason; any other non-zero exit is a non-blocking error. Hand-written entries in the same files keep running untouched and list under positional names (`pre_tool#1`); foreign root keys are preserved on every rewrite, which is atomic (temp file + rename).

## Config

```ts
import type { Config } from '@deepseek-ai/dsh-tool-hooks'
const config: Config = {
  maxHooks: 256,
}
```

## Composition

- Requires `ctx.tools` and `ctx.hookExecutor`, which [`@deepseek-ai/dsh-hooks-claude-code`](../hooks-claude-code/README.md) publishes: the tools wait for the executor, so a composition never offers hooks that would not run. Every call needs an agent-backed session, and the workspace scope additionally needs a session workspace directory.
- `hook_add`/`hook_remove` are exclusive (they rewrite one store); `hook_list` is concurrency-safe.
- Mounted with the bridge in the `hooks` group of the `standard`, `cordis`, and `code` agent presets, inside the `hookExecutor` realm. `maxHooks` bounds the total hook groups — managed plus foreign — kept in each scope's store (default 256): the session fold, the workspace file, and the global file each carry their own count.

## Model Experience

### Tool schemas

#### What the model sees

The model sees the [three generated hook schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-hooks): `hook_add`, `hook_remove`, and the read-only `hook_list` contract. An install carries a stable `name`, one of seven plain `event` values, a `scope` of `session` (the default), `workspace`, or `global`, an optional `matcher`, the `command`, and an optional `timeout_seconds`; no file paths or dialect terms appear anywhere. The schema text states that hooks change only in a supervised session.

#### Token effect

Three fixed schemas are sent on each request while the plugin is mounted.

#### KV Cache effect

Prefix-stable while tool visibility and definitions are unchanged.

### Tool results

#### What the model sees

Each call returns one JSON document. A session change reports the scope, the added or removed hook's view, and the effect note (`runs from the next matching event; an in-flight invocation is unaffected`). A workspace or global change adds `approved`: `true` when the file keeps running; `false` with a note when the file had changed since the user approved it, in which case none of its hooks run until the user runs `/hooks approve`. `hook_list` groups the hooks as `session` (with a `changeable` gate state), `workspace` (with its `approved` state), and `global`. A refusal is system-voiced and tells the model to report the wanted change to the user: `blocked by the system: hooks can be added or removed only in a supervised session …`.

#### Token effect

Results are small fixed-shape documents; `maxHooks` bounds how large each scope's listing can grow.

#### KV Cache effect

Append-only result text follows the reusable request prefix and does not invalidate earlier cache entries.

## Known Limitations and Deferred Work

- Managed entries add one `node` process per hook invocation through the adapter; hand-written dialect entries run unchanged and pay nothing.
- Approval binds a whole file — a hand edit anywhere in an approved file unapproves every hook in it until the user runs `/hooks approve` again.
- Subagent inheritance seeds once at start; later parent changes do not propagate to running children, and a child that already carries any `hook/config` event is never re-seeded.
- Hook commands run through the host shell service's quoting rules; paths with embedded double quotes remain pathological, as they already were for hand-written hooks.
