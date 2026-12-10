# Agent Note: Program call rows in the Tool call tree

Status: implemented

English | [中文](2026-12-10-program-call-rows.zh.md)

## Problem

A `run_code` call rendered as an ordinary `Code` row: the model's description as its summary and, beneath it, every sub-call, always, however long the program ran. The row said what the program was called, not what it did. A program that read five files and a program that ran five commands looked alike until the reader scanned the sub-rows, and a long program could not be folded at all.

Upstream `deepseek-harness` gave the program call a header row titled by the activity its sub-calls share (`b4b1ef5acb`), counted the sub-calls and dropped its current-sub-call preview (`c924567454`), and shortened the activity titles (`a002c87cd9`). It opens such rows by default only inside a Verbose work-details mode, through a Chat node presentation hook (`52666e3488`, `0a36f95335`). Its long-list fold is older (`8b04316918`). This tree pins `da0d984253`.

## Decision

- **One header row per program call.** A call whose Tool has the `code` row variant — `run_code` is the only one in this tree — renders as a header above the program's own source row and its sub-call rows. A nested program gets a header of its own, and every wrapper keeps the paging and selection markers.
- **The title is what the sub-calls do.** `sharedSubCallActivity` reads a hard-coded table that names the activity of each first-party Tool of this tree: read, search, edit, commands, web, agents, plan, questions, tasks, sessions, skills, deliverables, plugins, and workflows. Sub-calls that share one activity title the header with it and lend it that activity's icon; sub-calls of different activities, a Tool the table does not name, and a program without a description take the generic `tool.title.generic` title. The title follows the sub-calls as they stream in.
- **Count and description.** From the second sub-call the header shows their count after the title (`×3`), then the description, which is the call's `description` argument alone and is drawn through the conversation's text mask. Before the first sub-call the description is the title.
- **Open by default, collapsible.** This tree has no work-details mode to decide, so the row starts open and closes from its header by click, Enter, or Space, as its owner directed. The choice is local to the row and resets when the enclosing Turn remounts it. An open row shows the chevron in its leading slot and a closed one the activity's icon, as every disclosure row in this tree does.
- **The source row does not repeat the description.** The program's own row under the header carries no summary, and still opens the program and its output.
- **A long list folds.** Above 24 sub-calls a call lists the first 20 followed by an omission row that states how many are hidden; each activation doubles the listed count, up to every sub-call. The count is local to the list, so closing and reopening the program row lists the first 20 again.
- **The state rule is the tree's.** The header keeps the description of a failed or interrupted program, announces the state to assistive technology, and takes the error or warning dot in its leading slot while closed, as every Tool row does. The failure itself reads on the source row.

## Alternatives considered

**Port the Verbose work-details mode and the Chat node presentation hook first.** Upstream's row is open by default only there and cannot be collapsed in that mode. This tree has no work-details mode and no consumer for the hook, so both would be new presentation policy built for one row. The owner's direction settles the one choice the mode would make: open by default.

**Leave the row open without a toggle.** Upstream's Verbose shape has no collapse action. Here the row is open in every mode, and a program with a hundred sub-calls would then take the transcript over with no way back; the toggle stays.

**Register a keyed `run_code` toolview for the source row (upstream's `SourceCodeRow`).** A registration replaces the generic row for that Tool everywhere and adds a plugin, a component, and a registration to say one thing: the generic row drops its summary under a header. The tree passes that one fact to its own fallback instead, so a package that registers `run_code` still takes the key over.

**Keep the first line of the program as the description when the model gave none.** The row summary falls back to it today. As a header title it reads as code, and a title is not the place for a guess: a program without a description takes the generic title.

**Let a Tool register its activity.** No Tool declares presentation metadata for the call tree today, and the activities are a closed reading vocabulary rather than Tool-owned facts. A table in the package is the smaller change; the cost is the limitation below.

**Leave every sub-call listed.** The fold is older than the rest upstream and outside the surveyed row, but with the header open by default a long program would show every sub-call at once. It rides along.

## Consequences

- A program call now reads as what it did — "Read file ×5", then the description — and the reader can fold a long one to its header and open it again.
- The activity table is hard-coded. A Tool it does not name, such as one a plugin or MCP server adds or the compaction, hook, worktree, artifact, peer, quota, and MCP-resource Tools, leaves a program that uses it on the generic title. The `sessions` activity names session management rather than upstream's "Read session", because this tree's session Tools also create, message, and unload.
- The sub-calls of a closed program row are not in the DOM, so a jump to one of them does not scroll until the row is opened.
- Verification: the activity table (`packages/client/ui-tool/tests/sub-call-activity.client.spec.ts`), the header on its own (`program-call-row.client.spec.tsx`), the tree's markers, header, and fold (`tool-call-tree.client.spec.tsx`), and the real-machinery bench over the slot registry, the renderer, and both owning applies (`chat-code-subcalls.client.spec.tsx`); each behavior was red before its change, and the fold's cases fail with the fold removed. In a real browser with zero model calls, the replayed `code-mode-round` scenario covers the generic title, the open default, and closing and reopening, and the seeded `program-call-row` scenario covers 26 sub-calls behind the omission row.
- Relationship: the [Tool presentation ownership](../architecture/2026-08-08-client-tool-presentation-ownership.md) decision stands — every level still dispatches through the one keyed slot, and the header is composition above a call's rows, not a second dispatch.
