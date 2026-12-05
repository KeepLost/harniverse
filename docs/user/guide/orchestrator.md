# Using Orchestrator mode

English | [中文](orchestrator.zh.md)

Orchestrator mode is an agent that only coordinates and never does the development itself. It has no shell and no editor: it can read and search the code, but it cannot run a command or change a file. The work is done entirely by the subagents it starts; those run on **Standard mode**, with a shell, an editor, and the project's instructions.

## How it works

1. **Understand the request.** It establishes the current state with `read`, `glob`, `grep`, and web search; it asks you only about decisions that are yours to make.
1. **Break it down.** It records the task list with `todo_write`, one item per subagent, naming the files or area each one owns.
1. **Delegate.** It starts subagents with the `subagent` tool. Each one receives a self-contained brief: the goal, the scope it owns, the constraints, what done means, and what to report back. Independent subagents start together in one message.
1. **Wait.** When only waiting remains, it ends its own turn; a finished subagent wakes it with its closing message. It does not poll.
1. **Verify.** It does not take a subagent's word for done: a different subagent runs the tests, the build, or the type check and reports what it saw, or the orchestrator confirms the files itself by reading and searching. A failed check goes back to the responsible subagent.
1. **Report.** It tells you what was done, by which subagent, how it was verified, and what is left.

## Starting a session

1. In the new-session view, click the Agent preset chip beside the workspace picker and choose **Orchestrator mode**.
1. The session opens as usual. Send your first message as you normally would.
1. To review the plan before any work starts, switch the session to plan mode with the plan-mode switch in the input bar (or `/plan`): the orchestrator submits its breakdown first and delegates only after you approve it.

Subagents appear in the sidebar as child sessions; open one to see what it did.

## What to know

- **Parallel subagents share one working directory.** Subagents that change files are given separate scopes; the briefs keep those scopes apart, nothing locks them, so two subagents editing the same file can still collide.
- **Subagents cannot raise approval prompts.** Their permissions are fixed at delegation, an ask beyond them is rejected outright, and the orchestrator passes the limitation on to you. Work that needs wider permissions belongs in a session that holds them, or in this session after you widen its permission preset.
- **"Verified" means a subagent ran a check.** The orchestrator itself runs no tests and sees no diff; the report names who verified what.
- **An ordinary session opened with `session_create` does not notify the orchestrator when it finishes.** Hand the orchestrator work it must follow up on through `subagent`.

## Making it yours

Copy **Orchestrator mode** under **Settings → Agent presets**, then edit the copy's `agent.cordis.yml`:

- The `text` of the `persona` row is the orchestrator's whole working method; adapt it to your team's habits.
- The `childPreset` of the `tool-subagent` row decides which preset the subagents run on. Load a second `tool-subagent` instance under a different `toolName` to give subagent roles different presets, models, or personas; every key is described in the [`tool-subagent` README](../../../packages/subagent/tool-subagent/README.md).
- To let it run commands itself, add the `tool-bash` row from **Standard mode** — but it then stops being an agent that only coordinates.
