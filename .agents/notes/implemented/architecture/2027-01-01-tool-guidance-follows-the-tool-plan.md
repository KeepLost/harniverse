# Agent Note: Tool guidance follows the session's tool plan

Status: implemented

English | [中文](2027-01-01-tool-guidance-follows-the-tool-plan.zh.md)

> Extends [Session-owned tool plans, the `tools` SDK, and the restricted evaluation unit](2026-12-31-session-tool-plans-and-restricted-ptc.md) (the three member states and the SDK projection this note plugs into). Two decisions below no longer hold — a resident member reading its direct-call guidance, and an on-demand member carrying it for `inspect` — and are superseded by [the SDK root and guides note](2027-01-01-sdk-root-tools-and-guides.md); the gating rule for a scope that cannot reach a tool stands, and `SystemPrompt.toolGuidance` and `NavigationEntry.guidance` no longer exist.

## Problem

A tool plan promises that the model reads nothing about an on-demand tool until it looks the tool up, and nothing at all about a disabled one. The registry kept that promise for the tool list and the `tools` declarations, but not for the guidance tool plugins register: every `tool:*` prompt section rendered for every session, whatever the plan said. Measured on the shipped Web composition (characters of system prompt text, Linux):

| Session | `tool:*` sections | their size |
|---|---|---|
| `standard` | 20 | 10,364 |
| `future` / `development` | 20 — unchanged | 10,364 |
| `future` / `chat` (no tool enabled) | 18 | 9,299 |

So a pure conversation carried the policy for `workflow`, `peer`, the network tools and the rest; `development` carried guidance for twelve tools it reaches only on demand, written as "Use the web_search tool" while the request held no such tool to call; and `chat` also rendered the `tools` usage rule for an SDK it could not reach. Two plugins (`apply_patch`, `subagent`) had each written their own gate against `ctx.tools.get`, which also let an on-demand member's guidance through.

## Decision

**Name the tools; the registry gates.** `PromptSection` and `PromptContext` take `tools?: readonly string[]`: the tools the contribution is about. Assembly carries the names through (`AssembledSection.tools`, `AssembledContext.tools`), and `ToolRuntime` filters the `system-prompt/assemble` waterfall's value:

- a scope that cannot reach any named tool reads neither the tool nor the contribution — this replaces the two hand-written gates;
- a session on a tool plan reads the contribution only when a named tool is resident or native, that is, declared to the model up front;
- a composition without tool plans is unchanged.

**On demand means `inspect`.** An on-demand member's guidance is not lost: `SystemPrompt.toolGuidance(context, tool)` resolves the non-empty text of every section naming the tool, `entries(agent)` attaches it to the member as `guidance`, and the guest `describe` prints it under the member's declaration when the model inspects that member. The module listing stays as compact as before. The text travels in the program bootstrap, which the host runs and the model never reads as a prompt, so no request grows.

**Nothing enabled, nothing said.** A plan that enables no tool projects empty texts: no `tools:sdk` usage rule and no module listing.

## Alternatives considered

**Each plugin gates its own text**, as `apply_patch` and `subagent` did with `ctx.tools.get`. Every author re-derives the plan rule, and the form cannot express the on-demand case at all: a lookup that finds the definition lets its guidance through.

**Failing the assembly when a contribution names a tool no layer registers**, so a typo cannot hide guidance. The `subagent` section deliberately precedes the tool its provider registers later, and the two cases cannot be told apart at assembly time. A section hidden by a typo fails that package's own test instead.

**Carrying every guidance in the catalog and registering no sections.** It would take the usage policy away from resident tools, which the model is meant to read before it plans a step; the [tool plan note](2026-12-31-session-tool-plans-and-restricted-ptc.md) settled on declarations plus guidance up front for those.

## Consequences

| Session | `tool:*` sections | system prompt text |
|---|---|---|
| `standard` | 20 | 11,231 (unchanged) |
| `future` / `development` | 8 (the resident tools) | 31,869 → 25,224 |
| `future` / `investigation` | 3 | 16,441 → 8,745 |
| `future` / `chat` | 0 | 10,579 → 694 |

The remaining weight of a `development` prompt is the `tools:sdk` section (20,638 characters for thirteen resident declarations); which tools a template declares up front is a template decision, not this mechanism's.

The wording of an on-demand member's guidance still speaks of "the tool"; the model now reads it while calling `tools.<module>.<member>`, where the name is what `inspect` printed beside it. Rewording per package belongs to the per-package pass.

## Verification

- `dsh-system-prompt`: the names a contribution declares reach the assembly; `toolGuidance` joins the named sections in order, with the scope's own sections after the global ones.
- `dsh-tools`: an unplanned scope reads guidance for the tools it reaches and nothing for a tool nobody registers; an on-demand member's guidance leaves the prompt, rides in the catalog, and is absent once the member is resident; a context is gated the same way; a plan that enables nothing renders no SDK text.
- `navigation`: guidance prints at member inspection only, never in the system text, the context listing, or the module listing.
- Web e2e `tool-guidance` (shipped composition): a classic session reads all twenty sections; `development` reads the eight resident ones and carries `web_search`'s guidance on the member; `chat` reads none and no `tools` usage rule.
- ACP and Headless keyless snapshots: unchanged except `cordis-inspect-jsdoc`, which pins the `NavigationEntry` declaration and now carries `guidance` (refreshed keyless).
