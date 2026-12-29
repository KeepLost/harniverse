# Agent Note: Turn-end file-edit navigation in the Web chat

Status: implemented

English | [中文](2026-12-29-turn-edit-navigation.zh.md)

## Problem

A turn that keeps editing the same file leaves the reader scrolling the chat to find one particular edit and the tool diff it produced. Upstream's workspace snapshot and file capture cover some Shell-made changes, but tool execution has to wait for the baseline snapshot, and Harniverse ranks Agent execution speed and long-session memory above repository scanning. The produced-files row already knew every file a turn's mutation tools touched, but only as one chip per path: the order of the edits behind a file, and the Tool call that made each one, were folded away.

## Decision

**Aggregate what the loaded window already folded, by file, and navigate to the original Tool call.** Nothing scans the repository, copies files, or stores a diff; pure Shell changes stay outside the vocabulary, and long-term tracing stays with Git.

- `deliverablesDefinition` records every successful mutation as a `ProducedEdit`: the settlement seq, the path, and the Tool `callId`. `editsForClosing` groups those by path in first-seen order, each file's edits in settlement order; `producedForClosing` derives its paths from the same grouping.
- `TurnEdits` renders under the produced lane as one collapsed summary — `Edits: N · Files: M` — that expands into a row per file: the chip, the edit count, and a numbered button per edit carrying only its `callId`. Files (six) and per-file edits (ten) arrive in batches whose **More** control adds the next batch, so a turn with hundreds of edits mounts a bounded list until the reader asks for more. Nothing constructs a DiffBlock or mounts edit details.
- `TurnTailOwnerProps.revealCall(callId)` is the chat view's one programmatic scroll that hands follow ownership to the reader. It finds the mounted row anchored at `call:<callId>`, scrolls it to a 16px top margin unless it is already visible, records the delivery in the scroll ledger, publishes the resulting at-bottom state and saved position exactly as a reader scroll would, and flashes the row's seat with a one-shot CSS animation. It returns false when no mounted row carries the call, never loads older history, and never switches views.
- A false return leaves the reader in place with a status note. Entries are not disabled up front: whether a row is mounted is known only at the seat, and every listed edit comes from the loaded window by construction.
- A turn whose `turn/start` lies outside the loaded window matches with `partial: true`. The assembler folds nothing for a startless turn, so no count could be complete: the tail shows the partial note instead of every lane, and the closing prose keeps no mention vocabulary.

## Alternatives considered

**Upstream workspace snapshot and file capture.** It covers Shell edits, but tool execution waits on the baseline snapshot and the Host pays a scan per turn for a feature the reader uses right after a turn ends. Rejected in favor of the existing mutation vocabulary.

**A synthesized net diff per file.** It hides which call made which change, while the reader's need is to find one edit and see its diff. The original tool diff is reused instead.

**A central review page or a trajectory jump.** `inspectCall` switches to the trajectory tab, which the reader did not ask for, and a separate page duplicates the chat. Rejected.

**Auto-paging to find an unmounted target.** Clicking would read unbounded history against the restore-on-demand constraints, while targets come from the loaded window by construction. A status note answers the rare miss.

**Saving a return position or a back control.** The reader returns to the floor with the existing back-to-bottom control. A second position memory adds state for nothing.

**Routing the reveal through the details store.** The store persists; a transient flash would rehydrate on reload. The nonce lives in ChatView's local state, and the overlay's end is observed through a native `animationend` listener because the synthetic event is not relied on.

## Consequences

The fold stores one more string per edit and stays linear in the turn's edits; a click costs one anchor scan and no history read. Sub-calls nested under a program row never appear, consistent with the produced vocabulary they derive from. The oldest loaded turn of a long session carries one note where it carried nothing, and loading earlier history completes it.

## Testing

`packages/client/ui-deliverables/tests/produced-files.client.spec.tsx` pins the fold's `callId`, grouping order and closing cutoff, the partial claim, the collapsed and expanded list, batched **More** for files and edits, locate requests with their `callId`, the unlocated note and its clearing, and the undefined mention vocabulary of a partial turn. `packages/client/ui-conversation/tests/chat-view.client.spec.tsx` pins the reveal scroll to the margin, the released follow with its saved position and back-to-bottom control, the seat-only flash that leaves on `animationend` and replays for a new request, the untouched position for a visible row, the false answer for an unknown call, and zero neighbor re-renders. `apps/web/tests/produced-files.e2e.ts` drives the assembled lane: twelve writes over ten files, the batched file list, the per-file edit buttons, a click that scrolls the chat to the chosen row inside the scrollport while its disclosure stays closed, the flash, and the back-to-bottom control.
