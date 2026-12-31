# Using Future mode

English | [中文](future.zh.md)

Future mode is the Standard-mode agent with its tools reached through a small SDK instead of a flat tool list. The model writes one TypeScript program per step and calls tools as `await hv.files.read({ path })`, `await hv.shell.bash({ command })`, or `await hv.jobs.output({ job_id })`; `inspect(hv)` lists what the session may use and `inspect(hv.files)` shows one module's members. Every session owns a tool plan: the set of tools it may reach, and how. You pick a plan when the session starts, and nothing else about the session changes — same preset rows, same permission policy, same skills.

## What a plan decides

A plan names every tool the session may use and how it is reached:

- **resident** — declared up front in the model's context, called through the SDK.
- **demand** — reachable after the model looks it up with `inspect`; nothing about it is in the request until then.
- **disabled** — not reachable at all; a call naming it fails and never asks for approval.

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

## What is not here yet

Changing a plan inside a running session has no editor in the Web UI, Headless cannot select a plan, and Future mode is not the default for new sessions. Until those land, start a new session to change plan.
