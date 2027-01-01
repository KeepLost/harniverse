# Using Future mode

English | [中文](future.zh.md)

Future mode is the Standard-mode agent with its tools reached through a small SDK instead of a flat tool list. The model writes one TypeScript program per step and calls tools as `await hv.files.read({ path })`, `await hv.shell.bash({ command })`, or `await hv.jobs.output({ job_id })`; `inspect(hv)` lists what the session may use and `inspect(hv.files)` shows one module's members. Every session owns a tool plan: the set of tools it may reach, and how. You pick a plan when the session starts, and nothing else about the session changes — same preset rows, same permission policy, same skills.

## What a plan decides

A plan names every tool the session may use and how it is reached:

- **resident** — declared up front in the model's context, called through the SDK.
- **demand** — reachable after the model looks it up with `inspect`; nothing about it is in the request until then.
- **disabled** — not reachable at all; a call naming it fails and never asks for approval.

The usage guidance each tool ships with follows the same rule: it is in the request up front only for a resident or native tool, and an on-demand tool carries it for `inspect`.

A tool no plan names is disabled, so a tool installed later never enters an existing session on its own. **Native** is an extra flag on top: it also lets the model call the tool directly without a program.

## Starting a session

1. In the new-session view, click the Agent preset chip beside the workspace picker and choose **Future mode**.
1. Pick the tool plan the session starts on:
   - **Development** (default) — files, shell, jobs, todos, and compaction declared up front; search, web, sessions, subagents, goals, schedules, and the rest on demand.
   - **Read-only investigation** — files and search declared, web and session reading on demand; no shell, no editing, no delegation.
   - **Development with Cordis** — Development plus the Cordis authoring tools on demand.
   - **Classic direct calls** — every Development tool declared and directly callable, for a model that works better without programs.
   - **Pure conversation** — no tools at all; the request carries none, and a tool call submitted by the model does nothing.
1. The session opens as usual. Send your first message as you normally would.

Future mode needs the PTC runtime with its restricted evaluation unit (`@deepseek-ai/dsh-ptc-runtime-node`, loaded by the Web profile). On a deployment without it every plan except Pure conversation is offered as unavailable, and a session that would need it is refused with the reason rather than started with a different tool set.

## What to know

- **The plan is the session's copy.** Editing or deleting a preset later does not change a session that already started, and a session's plan is never written back. A resumed or forked session restores the plan its log records.
- **Programs run in a restricted guest.** A program has exactly the tools the plan enables, `inspect`, and nothing else: no host files, processes, network, or Node modules, a memory limit, and a deadline that includes approval waits. Stopping a run discards everything it created.
- **Direct calls follow the Native flag.** Calling a tool the plan only reaches through the SDK fails with a message that names the SDK route; the model corrects itself on the next request.
- **Compaction from a program is queued.** `context_compact` called inside a program is accepted and runs before the next model request; its report arrives with that request.
- **Subagents get their own copy.** A child that inherits the parent's composition starts on the parent's plan; a child on a named preset starts on that preset's default plan.

## Changing the plan of a running session

Once a session has sent its first message, its header shows the plan's name beside the preset. Click it to open the tool plan editor:

- **Template** re-imports a shipped plan and drops your member changes; picking the current template means no change.
- Each member sits under its SDK module with a reach: **Off**, **On demand**, **Always listed**, or **Always listed, direct call**. A tool the plan never named is listed as Off and can be enabled here; a tool that is not installed on this host is marked and stays off.
- **Reset module** drops the changes made to one module's members.
- The summary line says what the draft does — how many members it enables, disables, or can no longer find, and whether the model's tool header changes — and the host previews every change before **Apply** enables.

A change applies from the next request; a tool still running finishes first. If the plan moved while you were drafting — another window changed it — the editor keeps the committed plan and offers a re-read. A session that is open but has not sent a message yet cannot change its plan: the editor says so until the first message attaches it.

## From the command line

`dsh --profile headless --tool-plan <plan> "task"` starts the one-shot session on a shipped plan (`development`, `investigation`, `cordis`, `native`, or `chat`). Under `--json` a `toolPlan` row follows the `session` row with the template, revision, and member states in effect. The flag is refused together with `--session-id`: a resumed session keeps the plan it records.

## What is not here yet

Future mode is not the default for new sessions, and the plan cannot be changed before a session's first message. The old Standard, PTC, and Creator modes stay available until a later breaking change removes them.
