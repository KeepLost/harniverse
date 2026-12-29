# @deepseek-ai/dsh-client-ui-user-questions

English | [中文](README.zh.md)

Web question feature plugin: its browser half registers the `question` entry in the conversation-owned `conversation.composer` keyed slot. Its host half is empty on purpose — mounting `dsh-tool-ask-user` there put the tool in the registry's GLOBAL layer, which merges into every agent regardless of the preset that composed it, so a two-tool benchmark preset really presented three. Rendering a question is a host UI capability; having the tool is an agent capability, so the `tool-ask-user` row belongs to the presets that want it (and to the TUI composition, which has no presets).

The component renders one question at a time with progress navigation, single- and multi-select choices, recommendation badges derived from label suffixes, and custom answers; a submitted answer names each selected option without its recommendation suffix, unless another option of the question already uses that text. A multi-select draft keeps its selected labels while the user opens or edits the custom answer, so its submitted item may carry both `selected` and `custom`; a single-select custom answer remains exclusive. Question detail reuses the assistant-output `MarkdownText` primitive, including its GFM rendering and untrusted-content policy. The capped card keeps its title, navigation, and submission actions fixed while long detail and choices share an internal scroll region. Single-select choices advance immediately, and Enter submits once every question is answered or skipped; Enter during IME composition confirms the input candidate without advancing. It submits one structured answer batch for the whole request: “Skip this question” retains other drafts and emits the existing blank `{ selected: [] }` shape for that item, while close rejects the whole wait as `ASK_CANCELLED`.

A request whose single question declares a presentation intent renders as that intent's own surface instead. `plan-review` — set by `dsh-plan-mode` on the `exit_plan_mode` review — takes the waiting-approval card shape: a `Plan review` strip, the plan as the scrolling markdown body, the question text as the card's accessible name, and one decision row of `Chat about it` / `Refuse` / `Approve`. Approve and Refuse answer with the asker's own option labels (the intent names which label approves, so the verdict never rides option order) and keep the asker's descriptions as tooltips; `Chat about it` rejects the wait as `ASK_CANCELLED`, returning the composer so the user can say what they want instead. The card claims a request only when it can send every answer that request allows: one question, the intent declared, the plan present as `detail`, the named approve label offered, and a binary single choice (at most one option besides approve, not multi-select). Anything else — no intent, a batch of several questions, a missing plan, an approve label naming no option, a third option, a multi-select decision — stays on the generic flow, which can express it. An intent changes the layout, never which answers are reachable.

Selection state is local to a component keyed by the request rpcId. A replay with the same id preserves a still-mounted draft, while `question/resolved` from the host removes the composer. The host remains authoritative: successful HTTP delivery does not remove pending state locally.

Either card collapses in place through the shared `PendingCardDisclosure` shell of [`ui-primitives`](../ui-primitives/README.md): the header's collapse control (the strip's trailing control on the plan card) hides the whole card behind a one-line notice carrying an `Expand` entry, and the freed height returns to the transcript. Collapse is view-local and emits nothing — the request keeps waiting, and close on the question flow still cancels the whole wait as `ASK_CANCELLED` — while the card stays mounted behind the notice, so expanding restores the same request with its selections, custom-text drafts, and current question index. The state lives in the shell and ends with the request; it is never persisted or sent to the Host.

Long question text previews under a three-line CSS clamp with an aria-labeled expand/collapse control; option descriptions wrap as their own block with the same per-row disclosure, and every expansion resets when the step pager navigates. A question without options stays answerable through the custom answer, and no question length hides the submission control.

Answered batches stay visible in the transcript: the plugin registers the `question-reply` conversation chat node, which pairs a settled `ask_user_question` call with its complete answer batch and renders a right-aligned user-style bubble — collapsible with a compact answer summary, copy-to-clipboard, and the settle time. The node hides while the call is pending and never renders a partial batch.

Composer chrome copy (pager, buttons, placeholders, validation feedback) is bilingual: the plugin registers zh/en dictionaries under the `question` namespace of `dsh-client-locale` and hands the entry its bound translator plus the locale snapshot source through the inject face, so a locale switch re-renders a mounted composer. Question and option text arrives from the model and renders verbatim; carrier failure messages also display untranslated.

## Keyboard shortcuts

The plan-review and question cards mark their collapse buttons with `data-pending-toggle=""`, so the application command `conversation.pendingToggle` (Alt+Shift+E; Cmd+Option+E on macOS) presses the shown card's own button and leaves the toggle state with the card. See the [application shortcuts Agent Note](../../../.agents/notes/implemented/feature/2026-12-29-application-shortcuts.md).

## Model Experience

Indirectly, through `dsh-tool-ask-user`; that package owns the model-visible tool schema and structured result.

#### KV Cache effect

No direct invalidation; `dsh-tool-ask-user` owns the model-visible tool call and result.

## Known Limitations and Deferred Work

- **Unsubmitted drafts are not durable** — reconnect resync or a full page reload restores the host-owned pending request with the same rpcId, but a composer unmount resets local option and custom-text drafts, and the card's collapsed state is the same view-local kind: it ends with the request.
- **One request owns the composer at a time** — later pending requests remain in the session snapshot and become visible after the earlier request resolves.
