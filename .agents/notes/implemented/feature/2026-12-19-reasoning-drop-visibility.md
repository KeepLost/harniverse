# Agent Note: Reasoning-chain drops are recorded and told to the model

Status: implemented

English | [中文](2026-12-19-reasoning-drop-visibility.zh.md)

## Problem

An earlier reasoning chain can fail to reach the model in two ways, and neither left a trace in the Session log. When the request's route could not replay earlier assistant reasoning, `dsh-llm-pi-ai` appended its model-visible [degrade notice](2026-09-26-encrypted-reasoning-chain.md) and nothing else, so a user reading the session could not see that the history had been degraded. When OpenAI or Anthropic removed reasoning server-side and said so in the response, neither the model nor the log learned of it: OpenAI's report did not leave pi-ai at all, and Anthropic models that keep earlier thinking could answer a changed prefix with 400 instead of dropping the stale block. The 2026-12-19 reasoning-replay decision record set the principle — open-source models first, and a provider-specific mechanism only when it does not get in their way — and decided that every drop must be visible to the user and, when the provider caused it, to the model (D4), read from the response without changing the request (D5).

## Decision

- **One provider-neutral report.** `GenerateOptions.onReasoningDrop` is a runtime-only observer; an adapter calls it once per drop it observes while serving the request, with an `LlmReasoningDrop`: `origin: 'route'` when the request's route could not replay earlier assistant reasoning and sent it as plain assistant text (`count` is the assistant messages carrying reasoning that were degraded), `origin: 'provider'` when the provider removed reasoning and reported it (`count` is the removed items or blocks; `reasons` are the provider's codes verbatim, one per dropped item that named one). `api` names the reporting protocol. A drop carries no conversation content, and a request whose caller supplies no observer is served unchanged.
- **A log-only session event.** The loop appends each report at once as `llm/reasoning-drop`, adding `turn`, `step`, `provider`, and `model` (`LlmReasoningDropEventData`, declared in `dsh-session`). The event never enters the surface. The session invariant companion requires the open turn and step it names, the rule `llm/wire-attempt` follows. The event is required-on-read, not `ignorable`: the model-facing note is derived from the record, so a reader that skipped it could not honor what the log owes the model.
- **The note is derived from the log, never logged.** Every loop request is built through `modelRequestMessages(events, history)`: the derived history plus, when owed, one `user`-role note as the last message, with source `{ kind: 'plugin', plugin: '@deepseek-ai/dsh-agent-loop', form: 'system-injection' }` and identity `reasoning-drop-note-<seq of the last drop told>`. The note is owed exactly while a provider drop is recorded after the log snapshot the last dispatched request was assembled from — the `historyCutSeq` of the last `llm/wire-attempt` ([wire-attempt diagnostics](2026-08-27-llm-wire-attempt-diagnostics.md)). A request therefore carried the note iff `drop.seq <= historyCutSeq`, whichever log order the drop record and the wire attempt have; a wire attempt without a history cut was assembled from an empty log, so every drop follows it. Several untold drops merge into one note, which names at most 8 distinct reason codes of at most 64 characters each.
- **Route drops do not trigger the note.** The adapter's own degrade notice already explains a route drop inside the request that carries it. Every removal a provider reports is told, including the per-turn `turn_boundary` removals a provider applies to earlier turns by design.
- **Reading the providers' reports.** At the terminal `done` event the pi-ai adapter reads the assistant message's `diagnostics`. Anthropic's `anthropic_input_transformations` lists removed blocks (`thinking_dropped`) beside blocks kept despite a failed check (`thinking_mismatch_allowed`); only the removed ones count. OpenAI's `input_transformations` reaches the adapter only through the vendored pi-ai patch, whose [ledger](../bug-fix/2026-10-02-pi-ai-0-87-1-parse-once.md) records the added `openai_input_transformations` diagnostic.
- **`compat.supportsMidConvoEffort` drops instead of failing (D7).** `PiAiCompatProfile` accepts the switch for `anthropic-messages` models only, with the precedence and the protocol rule of the `openai-completions` switches; an explicit `false` overrides a catalog model's flag. On a flagged model pi-ai sends adaptive thinking with `block_binding.prefix_mismatch_behavior: "drop_block"` and the two binding betas, so Anthropic removes a thinking block that no longer matches instead of failing the request with 400 and then reports the removal as a provider drop; Anthropic reports transformations only for extended-thinking models.
- **The additive session contract.** `SESSION_FORMAT_VERSION` stays `0`: one event-type key and one payload interface are added, no existing member changes shape, and `onReasoningDrop` is runtime-only and never persisted. The regenerated baseline `docs/session-contract-digest.json` lists `llm/reasoning-drop` and names `LlmReasoningDropEventData` as its payload.

## Alternatives considered

**Comparing credentials to predict a binding mismatch (D1).** Rejected: OpenAI binds an encrypted chain to the model family, the organization, or the user, so changing a key without changing the organization changes nothing, and a mismatch upstream judges by identity is dropped upstream regardless. The harness takes no countermeasure.

**Replaying an encrypted chain across models (D3).** Rejected: not every upstream accepts one, and Gemini's tool-call signatures are dropped on a model switch the same way. Same-model replay stays verbatim (D2); a switch drops the chain and degrades it to text.

**Closed-source request rewrites that preserve the prefix (D5).** Rejected: no appended effort change, no tool change, and no request reshaping to keep a prefix stable. Compaction, `/plan`, and effort changes all alter the prefix; closed-source models may lose reasoning after them, and open-source models are unaffected.

**Telling the model only about unexpected removals.** Rejected by the owner's decision: every reported removal is told, so a provider that removes earlier-turn reasoning on every turn (`turn_boundary`) triggers the note on every later request.

**Also telling route drops through the note.** Rejected: the request that carries a route drop already ends with the adapter's degrade notice, so a note on the next request would repeat it.

**Deciding whether the note was told by log order.** Rejected: where an adapter reports a drop relative to its wire attempt is the adapter's business — pi-ai reports before the attempt is recorded — so event order cannot say which request could have carried the note. The history cut names the log snapshot a request was assembled from, which is exactly that fact.

**Logging the note as a durable message.** Rejected: the note reports a fact that the next request settles once. A logged message would stay in history and be resent on every later request; deriving the note on every build gives it a one-request lifetime and gives a resumed session the same behavior.

**Leaving Anthropic to fail with 400.** Rejected: the switch follows the same principle as the rest of the decision, acts only on `anthropic-messages`, and leaves open-source models untouched.

## Consequences

- A drop is visible in the log to anything that reads `session/event`, and the model is told once per provider removal. The web Trajectory inspector lists each recorded drop under the request that reported it.
- A `turn_boundary` provider gets the note on every later turn, each costing its own short text.
- A dispatched request retires the note whether or not the model read it: when the first request after a drop fails on the wire, its recorded `llm/wire-attempt` still counts as the telling and the note is not repeated.
- On a model carrying `supportsMidConvoEffort`, pi-ai fixes the request-level effort to `high`, never sends a temperature, and no longer lets `off` disable thinking; a hand-declared model's selected effort is ignored, and nothing verifies that the endpoint accepts the binding controls. Earlier assistant messages' thinking-level markers are not replayed, because the adapter's replay state does not carry them.
- Only an adapter that calls `onReasoningDrop` reports drops: `dsh-llm-pi-ai` does, `dsh-llm-deepseek` does not.
- The request-reconstruction invariant of [reconstructable requests](../architecture/2026-07-05-reconstructable-requests.md) rebuilds each loop request through `modelRequestMessages(events, session.deriveMessages())`, so a request that omits an owed note, repeats a retired one, or carries an invented one fails the check.
- A harness older than this change refuses a log that contains `llm/reasoning-drop`, as the [session-log version mechanism](../architecture/2026-08-10-session-log-version-mechanism.md) prescribes for any unknown non-ignorable event.

## Testing

The wire tests are the keyless form of the packet-capture probes the decision was reached on (D6).

- `packages/llm/llm-pi-ai/tests/reasoning-drop.spec.ts` drives the adapter against a mock server: the same model replays the encrypted reasoning item; a switched model sends none, gets the degrade notice, and reports one route drop; Anthropic transformations yield one provider drop that counts only `thinking_dropped`; OpenAI `input_transformations` yield provider drops, also on a reply cut off at the output cap; a request without the observer reports nothing.
- `packages/core/agent-loop/tests/reasoning-drop.spec.ts` pins the durable record with its turn, step, provider, and model outside the surface, and the note riding exactly the next request as its last message whichever of the drop record and the wire attempt is logged first, again for each later removal, never after a route drop, and once for a resumed session whose last recorded fact is the drop.
- `packages/core/agent-loop/tests/reasoning-drop-note.spec.ts` pins `modelRequestMessages` as a function of the log: when the note is owed and when it is retired, that route drops are ignored, the merge of several drops into one note, and the bound of eight reasons of 64 characters.
- `packages/core/agent-loop/tests/invariant.spec.ts` and `request-reconstruction.spec.ts` pin that the reconstruction invariant accepts exactly the derived note and that each request rebuilds byte-equal from the log alone.
- `packages/core/session/tests/invariant.spec.ts` pins that the event must name the open turn and step.
- `packages/llm/llm-pi-ai/tests/catalog.spec.ts` and `config.spec.ts` pin the switch's protocol rule, its precedence, and the explicit `false` override.
- `verify-session-contract-digest` compares the source declarations against `docs/session-contract-digest.json`; the baseline change for this decision is the one added event type.
