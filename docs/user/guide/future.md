# Using Future mode

English | [中文](future.zh.md)

Future mode is the Standard-mode agent with its tools reached through a small SDK instead of a flat tool list. The model writes TypeScript programs and calls tools as `await tools.files.read({ file_path })`, `await tools.shell.bash({ command, description })`, or `await tools.jobs.output({ job_id })`; `inspect(tools)` lists what the session may use and `inspect(tools.files)` shows one module's members. Every session owns a tool plan: the set of tools it may reach, and how. You pick a plan when the session starts, and nothing else about the session changes — same preset rows, same permission policy, same skills.

## What a plan decides

A plan names every tool the session may use and how it is reached:

- **resident** — declared up front in the model's context, called through the SDK.
- **demand** — the directory introduces the module. Use `inspect` for function declarations or call a known path in a program.
- **disabled** — not reachable at all; a call naming it fails and never asks for approval.

A tool the model reaches through a program is presented by its declaration and a short guide written for program callers: what it returns and the mistakes to avoid. The usage guidance a tool ships for direct calls ("use the read tool") reaches the request only for a tool marked **Native**.

A tool no plan names is disabled, so a tool installed later never enters an existing session on its own. **Native** makes a tool direct-only and removes it from the SDK.

## Starting a session

1. In the new-session view, click the Agent preset chip beside the workspace picker and choose **Future mode**.
1. The session starts on the **Development** tool plan, the one shipped: files, shell, jobs, and todos declared up front; compaction direct; web, sessions, subagents, goals, schedules, and the rest on demand. You can change any member of the plan afterwards (below).
1. The session opens as usual. Send your first message as you normally would.

Future mode needs the PTC runtime with its restricted evaluation unit (`@deepseek-ai/dsh-ptc-runtime-node`, loaded by the Web profile). On a deployment without it the plan is offered as unavailable, and a session that would need it is refused with the reason rather than started with a different tool set.

## What to know

- **The plan is the session's copy.** Editing or deleting a preset later does not change a session that already started, and a session's plan is never written back. A resumed or forked session restores the plan its log records.
- **Programs run in a restricted guest.** A program has exactly the tools the plan enables, `inspect`, and nothing else: no host files, processes, network, or Node modules, a memory limit, and a deadline that includes approval waits. Stopping discards program variables; completed tool effects persist.
- **Direct calls follow the Native flag.** Calling a tool the plan only reaches through the SDK fails with a message that names the SDK route; the model corrects itself on the next request.
- **Programs can only append context.** `run_code` can add text or images. `context_compact` replaces earlier history and can only be direct or disabled. Restoring an older session makes enabled compaction direct-only.
- **Subagents get their own copy.** A child that inherits the parent's composition starts on the parent's plan; a child on a named preset starts on that preset's default plan.

## Changing the plan of a running session

Once a session has sent its first message, its header shows the plan's name beside the preset. Click it to open the tool plan editor:

- **Template** re-imports the shipped plan and drops your member changes; re-importing while nothing differs means no change.
- Each member sits under its SDK module with a reach: **Off**, **On demand**, **Always listed**, or **Native · direct calls only**. A tool the plan never named is listed as Off and can be enabled here; a tool that is not installed on this host is marked and stays off.
- **Reset module** drops the changes made to one module's members.
- The summary line says what the draft does — how many members it enables, disables, or can no longer find, and whether the model's tool header changes — and the host previews every change before **Apply** enables.

A change applies from the next request; a tool still running finishes first. If the plan moved while you were drafting — another window changed it — the editor keeps the committed plan and offers a re-read. A session that is open but has not sent a message yet cannot change its plan: the editor says so until the first message attaches it.

## From the command line

`dsh --profile headless --tool-plan <plan> "task"` starts the one-shot session on the shipped plan (`development`). Under `--json` a `toolPlan` row follows the `session` row with the template, revision, and member states in effect. The flag is refused together with `--session-id`: a resumed session keeps the plan it records.

## What is not here yet

Future mode is not the default for new sessions, and the plan cannot be changed before a session's first message. The old Standard, PTC, and Creator modes stay available until a later breaking change removes them.
