# Agent Note: A question answer may name a recommended option without its marker

Status: implemented

English | [中文](2026-12-10-question-answer-without-recommendation-marker.zh.md)

## Problem

`ask_user_question` tells the model to mark the option it recommends by appending `(Recommended)` to that label. The Web question card shows the marker as a badge and submits the selected option without it. The host admitted a selected label only when it matched an offered label verbatim, so whenever the user picked the recommended option the answer came back as `bad-response`: the card stayed open on `question response rejected: bad-response`, the question stayed pending, and the agent waited until the user dismissed the card. The marker is the tool's own instruction, so the common question failed while one without a marked option submitted normally.

Nothing connected the two sides. The card's spec asserted the stripped value, the host's spec asserted verbatim labels, and the one browser scenario that answers a question replays a recording whose options carry no marker.

## Decision

**The host admits both forms of an option label, and the card keeps the full label where the short one would be ambiguous.**

- [`questions.ts`](../../../../packages/host/apiproxy/src/api/questions.ts) lists the labels an answer may name for one option: the label itself and, when it ends with the recommendation marker, the label without it. `matchesQuestions` in [`api-proxy.ts`](../../../../packages/host/apiproxy/src/api-proxy.ts) checks each selected label against that list and resolves the answer with the labels as submitted. Nothing else in the admission moves: duplicates, labels that name no option, a marker the asker never offered, mismatched ids, and incomplete batches are still `bad-response`.
- [`QuestionComposer.tsx`](../../../../packages/client/ui-user-questions/src/client/QuestionComposer.tsx) submits the label without its marker unless another option of the question already uses that text, in which case it submits the full label. Two options that differ only by the marker thereby stay two answer values, where the unconditional strip sent the same text twice and the host read a duplicate. The upstream card follows the same rule.
- [`question-recommended-option.e2e.ts`](../../../../apps/web/tests/question-recommended-option.e2e.ts) answers a marked option through the real composer against the real host. Its fixture derives from the question-composer recording with the marker on the first option.

## Alternatives considered

**Submit the full label from the card again.** Rejected: it puts the marker back into every answer the model reads, and it leaves the ambiguity to each asker.

**Strip the marker in the host and leave the card alone.** Rejected: in the ambiguous case the card still sends one text for two options, and a multi-select answer arrives as a duplicate.

**Drop the label check from the host.** Rejected: the check is what keeps a malformed or stale answer out of a tool result, and nothing else on the wire validates it.

**Share one marker definition between the card and the host.** Rejected: the browser bundle imports no runtime from a host package, so a shared module needs a new export entry and a client dependency for one regular expression. The two definitions name each other in their JSDoc, and the host test enumerates every marker form the card strips.

## Consequences

- A recommended option can be answered from the Web card, and the answer the model reads names it without the marker.
- The marker rule lives in two packages, `ui-user-questions` and `host-apiproxy`. A new marker form must be added to both.
- An answerer that sends the full label of a marked option is admitted unchanged, and the model reads the marker in that answer.
- When two options differ only by the marker, the marked one is submitted with it, so the model can tell the two apart.

## Testing

Two host cases fail on the previous code with `bad-response` and pass with the fix; a third pins that the full label is still admitted while a marker the asker never offered, a fragment of a label, and an unknown word are refused. The card case fails on the previous code with the same text submitted twice and passes with two labels. `api/questions.ts` stays at 100 % per file.

The browser scenario fails on the previous host with no `turn/end` and the card showing the rejection, and passes with the fix under `TZ=UTC` and the local zone. In the shipped composition with a scripted model, a two-question request with marked options submitted after the fix where it had been rejected before.

## Related

- [ui-user-questions](../../../../packages/client/ui-user-questions/README.md) — the card's submitted answer values.
- [host-apiproxy](../../../../packages/host/apiproxy/README.md) — the admission every question response passes.
