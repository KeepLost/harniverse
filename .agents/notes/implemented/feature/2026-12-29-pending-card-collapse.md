# Agent Note: Pending-interaction cards collapse in place

Status: implemented

English | [中文](2026-12-29-pending-card-collapse.zh.md)

## Problem

The three pending-interaction cards of the Web composer seat — the question card and the plan-review card of `ui-user-questions`, and `ui-conversation`'s approval panel — occupy the whole composer while the request waits. A long approval command or a multi-question batch caps at 60vh, so the card covers the end of the transcript precisely when the user wants to read the last assistant message before deciding, or to scroll back through history for context. The only way to reclaim the space was to answer or dismiss, and the question card's close cancels the whole wait as `ASK_CANCELLED`, taking every draft with it.

## Decision

Every pending card collapses in place and expands again, through one shared shell: `PendingCardDisclosure` in [`ui-primitives`](../../../../packages/client/ui-primitives/README.md), the package the three cards already render their chrome from. A card passes its notice summary, the expand label, and a render function; the shell hands back `{ collapsed, controlsId, toggle }` and the card binds its own collapse control in its own chrome — beside close on the question header, at the strip's trailing edge on the plan-review and approval cards. The control is an ordinary button with `aria-expanded` and `aria-controls`; no keyboard shortcut exists yet.

Collapse is presentation only. The card stays mounted behind `hidden`, so React state — option selections, custom-text drafts, the current question index, the approval panel's one-shot latch — survives untouched; the seat shrinks to a one-line notice carrying the expand entry, and the freed height returns to the transcript because the seat is flow content of the conversation scrollport. Collapsing emits nothing: no answer, skip, cancel, allow, or deny reaches the carrier, and the request keeps waiting. The question card's close keeps its `ASK_CANCELLED` meaning; the two controls are distinct.

The collapsed state is component-local React state in the shell. Nothing in the existing architecture persists presentation state for these cards — the composer chain currency carries only the pending carriers and the session, and drafts are already view-local — so the smallest consistent option is the same tier: the state ends with the request (each card keys its flow by the carrier's rpcId), survives nothing else, writes no session event, and never reaches the Host.

Scroll ownership is untouched. ChatView's `ResizeObserver` already watches the composer seat and follows the floor only while the reader is pinned; a reader in history keeps position and ownership across both the shrink and the growth, which the browser delivers as a resize rather than reader input. No scroll code changed.

Focus follows the toggle: it moves to the expand entry on collapse and back to the control that collapsed the card on expand.

## Alternatives considered

**Hold the state in the composer chain owner (`ui-conversation`) and carry it in the currency.** Rejected: the owner would have to render one notice for every card kind, and it cannot name the plan-review card — that distinction lives in `ui-user-questions`' `planReviewOf`, which the owner cannot import. Hiding the elected entry from the owner also needs the owner to know which entry the chain elected, which only the chain knows.

**A value export from `ui-conversation` that `ui-user-questions` imports.** Rejected: cross-package imports of another plugin's symbols are forbidden outside the slot system and ctx services; `ui-primitives` is the sanctioned home for a presentational piece every feature package already depends on.

**Unmount the card while collapsed and lift drafts into a store.** Rejected: a store for state that must survive nothing beyond the mounted card is a new persistence tier for no consumer, and lifting every draft field out of the flow components is a far larger diff than hiding a mounted subtree.

**Reuse the question card's close for collapse.** Rejected: close cancels the whole wait as `ASK_CANCELLED`; collapsing must lose nothing and answer nothing, so it needs its own control.

**Fold the notice into `ui-conversation`'s composer seat and style it on the seat's geometry.** Rejected for the same reason as the owner-held state: the notice's copy belongs to the card that was collapsed, and a seat-level element cannot tell which card that was without the chain's election.

**Extract the whole shared takeover card.** Not done, as in [the plan-review decision](2026-07-30-plan-review-presentation-intent.md): the cards agree on tokens and geometry, not on content. This decision extracts exactly the part they now share — the collapse shell — and leaves each card's body its own.

## Consequences

A reader can put any pending card away, read the transcript, and bring the same request back with nothing lost; the host sees nothing of it. The cost is one more control per card chrome and a shell whose render-prop children must keep stable element types so the hidden card's state survives — true for all three cards, which render plain DOM elements under the shell.

The collapsed notice is one quiet line for every kind; it does not borrow the approval strip's tint, because the shell cannot know the kind. A later keyboard shortcut can call the same `toggle` without touching the state model.

Near the floor, a collapse lets the browser clamp the scroll to the new floor, exactly as any composer resize does today; the reader keeps ownership (ChatView attributes no reader input to the clamp) but the content under the viewport edge moves. This is the existing composer-resize behavior, not a new one.

## Testing

`ui-primitives` pins the shell: expanded renders no notice, collapse hides the mounted card and moves focus to the expand entry, expand restores the card and returns focus. `ui-user-questions` pins both cards through the composer entry — collapse emits nothing on the carrier, the hidden card keeps the custom draft and the question index, the restored plan card still answers — and both locales. `ui-conversation` pins the same for the approval panel and characterizes the scroll contract: a composer-seat resize follows the floor while pinned and leaves position and ownership with a reader in history.

The Web e2e lanes collapse and expand each card before answering (`question-composer`, `approval-composer`, `plan-review`), asserting the hidden card, the one-line notice, the shrunken seat, and that no tool result or decision reached the host; the question lane re-compares the restored card against its composed golden. The chat-scroll lane collapses and expands a pending question card while the reader is in history and asserts the anchor and the away-from-bottom ownership across both gestures. The waiting goldens of all three cards gained the collapse control.
