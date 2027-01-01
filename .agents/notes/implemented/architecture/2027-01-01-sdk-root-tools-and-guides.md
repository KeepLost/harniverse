# Agent Note: The SDK root is `tools`, and a program-reached tool is presented by its declaration and guide

Status: implemented

English | [中文](2027-01-01-sdk-root-tools-and-guides.zh.md)

> Supersedes two decisions of [Tool guidance follows the session's tool plan](2027-01-01-tool-guidance-follows-the-tool-plan.md): that a resident member reads its direct-call guidance up front, and that an on-demand member carries that guidance for `inspect`. Carries forward this note's rule that a contribution about tools a scope cannot reach is not rendered. Extends [Session-owned tool plans, the `hv` SDK, and the restricted evaluation unit](2026-12-31-session-tool-plans-and-restricted-ptc.md), whose SDK projection this note renames and re-texts.

## Problem

In a session on a tool plan the only tool on the wire is `run_code`. Yet every tool a template declared up front arrived twice: as a `tool:*` prompt section written for a direct call — "Use the read tool — not shell commands like cat, sed, head, or tail — to inspect text files" — and as an SDK declaration that repeated the shipped description, 4,300 characters of it for `bash`. The sections spoke of tools by bare name as if the model could call them, which it cannot; the owner's reading was that a model has to work out for itself that "the read tool" means a function three modules deep inside a program.

Three more facts sat beside that one. The SDK root was named `hv`, which tells a model nothing: it reached `hv.shell.bash`. The runtime installed a flat name-keyed `tools` table as well, so the same call was also `tools.bash`, and the `run_code` description said `tools.name(args)` — two spellings of one SDK, one of them undocumented. And five templates shipped, four of which nothing had measured.

Before changing the text, the form was measured: a ten-round development task over a real project, with compaction and a rebuild from the log, on seven model lines (DeepSeek, Qwen, GLM, Gemini, GPT, Claude, MiniMax) — 71 sessions, 710 rounds, 2,731 model requests. The shipped form completed 18 of 21 sessions. Declarations with a guide written for program callers and no direct-call sections completed 28 of 29 from the guide's second wording on, with every one of the 105 rounds after a compaction or rebuild passing, and the system prompt 31% shorter. Condensing the return types (5 of 7) and adding an example call (5 of 7) were both worse. No line emitted a native call to a tool in any condition: the sections were not causing misuse, only cost.

## Decision

**The root is `tools`.** The navigation bootstrap replaces the flat name-keyed `tools` binding table the runtime installs with the `tools.<module>.<member>` tree; the flat alias is gone, so the `run_code` description and the SDK now agree. Standard mode's generated flat SDK is a different presentation and is unchanged.

**A guide, declared by the provider, stands beside the declaration.** `ToolNavigation` takes `guide`: what the tool returns and the mistakes to avoid, a few sentences for a caller that has the declaration beside it. `navigation` shows the guide for a member a program reaches, the description for a member that also takes direct calls, and the description again when a provider declares no guide — which is every external MCP tool. The thirteen resident members of the shipped plan declare guides; each names the result shape it branches on and the operational pitfall its direct-call section used to carry (page a file through `next`, wait again when `job_output` returns `running`, read before editing).

**Direct-call guidance is for direct calls.** `gateToolGuidance` keeps a `tool:*` section in a planned session only when a tool it names is native. `SystemPrompt.toolGuidance` and `NavigationEntry.guidance` are removed: a section written as "use the read tool" has no reader in a session where nothing answers to `read`.

**No prompt text names a tool the model cannot call.** The file-reference section said "Use the read tool when their contents are needed"; it now reads "Read such a file when its contents are needed", which is true in every presentation. Where a guide meets the escalation arguments, it says that a call made from a program cannot escalate, which is the restricted unit's rule.

**One template ships.** `PLAN_TEMPLATES` holds `development` alone. A session edits its own copy; a composition may declare more. A session that recorded another template id restores its selection unchanged — the id is informational after the copy.

## Alternatives considered

**Keep the sections and reword each for the SDK**, as the earlier note left for a per-package pass. Every provider would write and maintain two texts about one tool, and the direct-call section stays in Standard mode. The guide is one text for one reader.

**Condensed return types.** The experiment arm that kept only the fields a caller branches on halved the `bash` declaration and completed 5 of 7 sessions against 6 of 7; the lines read files with `cat` twice as often. The return type is what a program branches on, so it stays complete.

**An example call under each declaration.** No gain (5 of 7) and 1,000 more characters per request.

**A per-model wording.** The guide's first wording failed one line on one round — a background job polled seven times until the request budget ran out — and the second spelled out what a timed-out wait means; that same line then passed. The fix is one sentence every model reads. Nothing in the data supports a branch on model family.

**Keep the other four templates until measured.** An unmeasured template is a default nobody chose; `investigation`, `cordis`, `native`, and `chat` return when a task shows they are worth their maintenance. The registry's member arithmetic is unchanged, so a composition can declare them.

## Consequences

| Session (shipped Web composition) | `tool:*` sections | system prompt text | `tools:sdk` |
|---|---|---|---|
| `standard` | 20 | 11,228 (unchanged) | — |
| `future` / `development` | 0 | 31,869 → 19,111 | 18,247 for thirteen declarations |

The `tools:sdk` section is still the bulk of a `development` prompt: 18,247 characters for thirteen declarations, most of it the argument types with a description on every field and the complete return types. Standard mode's prompt is unchanged except for the file-reference section, which now reads "Read such a file when its contents are needed" instead of naming the read tool.

On a deployment with no restricted evaluation unit the one shipped template is unavailable and a `future` session is refused with the reason; there is no planless plan to fall back to. Tools that declare no guide — the forty-nine on-demand members and every MCP tool — read their description when `inspect` lists them, which is the shipped contract and not a usage text.

The experiment's one side effect stays open: with guides, three lines (DeepSeek, Qwen, GLM) read files with shell text commands about three times as often as with the direct-call sections, in read-only checks that did not break any round. The guide keeps one imperative sentence against it; a stronger sentence measured no differently. Whether the tool-choice rule wants a place of its own is a question for real sessions, not this task.

## Verification

- `dsh-tools`: the bootstrap replaces the flat table with the module tree; a program-reached member shows its guide and never its description, a direct-call member the reverse, and a member without a guide its description; a planned session keeps a `tool:*` section only for a native member and a context is gated the same way; a plan that enables nothing renders no SDK text.
- `dsh-agent-tool-presentation`, `dsh-apiproxy`, `dsh-headless`: one template is declared, offered and accepted; a session that recorded a removed template id still restores.
- `dsh-ptc-runtime-node`: a bootstrap may rebind the `tools` namespace as a module tree.
- Web e2e `shipped-composition`: the file-reference section's text equals the shipped prompt.
- Web e2e `tool-guidance` (shipped composition): a classic session reads all twenty sections; `development` reads none, declares `tools.files.read`, `tools.shell.bash`, `tools.jobs.job_output` and `tools.todo.todo_write` with the read guide beside the first; the `job_output` guide states what a timed-out wait means, the `bash` guide says to check `exitCode` and that a program cannot escalate; and no member takes direct calls.
