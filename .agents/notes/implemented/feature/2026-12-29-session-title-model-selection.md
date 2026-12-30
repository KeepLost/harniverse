# Agent Note: Session title model selection

Status: implemented

English | [中文](2026-12-29-session-title-model-selection.zh.md)

## Problem

Session titles are produced by the model-backed providers over the [`session-title` capability](2026-07-21-log-backed-session-titles.md), and their route was a deployment concern only: the shared helper preferred the session's own model-policy target and consulted the composition's `provider`/`model` pair only when no policy route existed. A user who wanted cheaper or faster titles — a small model on the same provider, or a different provider — had to edit the composition, and nothing in the product exposed that choice. The composition pair was also unreachable from the settings page, because the title plugin read its `Config` once at `apply` and never again.

## Decision

- **The pair is the fixed model and wins.** In `@deepseek-ai/dsh-session-title-llm`, a paired `provider`/`model` is the fixed title model: every title request targets it without resolving the session's logical target. Without the pair the route follows the session exactly as before — the policy's first concrete target, else the logged `request/header` route.
- **Authorization, then refusal without a second model.** A fixed model is checked against the session's effective Model Profile through `ModelPolicyService.profileOf()` and `allowsConcrete()`. A denied fixed model rejects before the `session/title-llm-request` record and before any dispatch; a fixed model whose provider lacks an adapter, whose provider rejects it, or whose call fails rejects through the ordinary failure path. In every case the session keeps the fallback title the title service already logged, and no other model is tried. The check runs in the helper, so it holds whether or not `model-policy-fallback` is mounted.
- **The settings namespace is the composition entry's user layer.** `registerSessionTitleLlmProvider()` installs `installSettingsSection()` for the `session-title-llm` namespace with the validated entry as base layer and `resolveSessionTitleLlmConfig` as the `validate` hook, so a stored section obeys the same limits, unknown-key refusal, and pairing rule as the entry and every request reads the live section. The session-title service accepts one provider, so both provider plugins share the namespace without registering it twice. Without a settings service the entry is the configuration.
- **One selector in the plugin configuration card.** `@deepseek-ai/dsh-client-ui-settings-plugins` ships a sixth card over that namespace: follow the session model (the default), or one fixed model from `llm.models`, grouped by provider, re-read on `llm/adapters-updated` and `settings/document-updated`. A stored model the catalog no longer lists stays selectable under its own name.
- **The unit control.** `CardForm` gains a unit spec for a control whose value spans several stored fields: its draft text is the whole value, empty clears, and a save performs exactly one write. The title selector writes or clears `provider` and `model` in one `settings.mutate`, because the Host refuses a half pair, and folds the accepted view back into the shared settings description. Restore-to-default clears both fields through the card's ordinary reset.
- **The cross-provider notice reads the default session model.** The settings page is root-scoped and no settings namespace carries an open session's current model, so the notice compares the fixed model's provider with the provider of the Model Policy default Profile's default target (a Route contributes its first target). An unrestricted default names no provider and shows no notice.
- **Unchanged by design.** The independent title system prompt, the first-valid-user-text source, thinking disabled where the adapter supports it, the 256-token output cap, and the 60 s timeout stay as they are; there is no reasoning-effort control, no per-session title model, no bulk re-titling, and no shared auxiliary-model service — compaction and subagents keep their own selection. The `session/title-llm-request` event needs no new field: its `route` is the exact route used, and the settings document or composition entry names whether that route was fixed.

## Alternatives considered

- **Keep the session target ahead of the pair and add a second key** — rejected because it would leave two ways to say "use this model" with different precedence, and because the product decision makes the user's explicit choice win.
- **Store the fixed model as one new key** — rejected because the existing `provider`/`model` pair already is the composition's spelling, and a parallel key would need its own precedence rule against that pair.
- **Let the client write the two fields through two `scope.set` calls** — rejected because the Host validates pairing on every write, so the first call would be refused; relaxing the Host rule instead would let a hand-edited document strand the owner on a half pair.
- **Extend `SettingsScope` with a multi-op write** — rejected as a cross-package contract change for one consumer; the Model Policy page already writes through `api.settings` with the shared describe face, which the title card follows.
- **A generic auxiliary-model service shared by titles, compaction, and subagents** — rejected by the product decision: the selection semantics, authorization, and failure handling of each differ, and none but titles has a user-facing control today.
- **Pre-check adapter availability before recording the request** — rejected because catalog membership is advisory and a provider may accept an unlisted model; the recorded dispatch attempt is the honest audit and the failure path already keeps the fallback.

## Consequences

- A user picks the title model once, globally, from the catalog; the choice affects later title requests only and never retitles a past session.
- A Profile entry that pins a reasoning effort does not admit the effort-less title request, so such a fixed model is refused and the fallback stands; the helper offers no effort control and the README says so.
- The `session-title-llm` package depends on `@deepseek-ai/dsh-settings`, and the `session-title-llm` namespace must be on the api-proxy's Web allowlist before the card renders; the card renders nothing where the namespace is not exposed.
- `CardForm` carries a third spec kind; a future control that spans several fields with a cross-field Host rule reuses the unit spec instead of hand-rolling a form.

## Verification

- `packages/session/session-title-llm/tests/llm.spec.ts` — the fixed pair targets its model without consulting the session target; a fixed model outside the session profile rejects before dispatch with no request record and no other request; a fixed model the profile admits dispatches. The first two were confirmed RED against the previous precedence.
- `packages/session/session-title-llm/tests/settings.spec.ts` — the namespace exposes the entry as base layer; a stored pair routes the next request; a half pair, an empty route string, and a below-floor limit are refused with the last good section standing; no settings service, a detached provider, and provider unload each keep or release the entry and the namespace. Confirmed RED with the section wiring removed.
- `packages/client/ui-settings-plugins/tests/stores.client.spec.ts` — the unit control seeds from the resolved section, marks the user layer, writes one set or one clear, and keeps a refused draft; the controller encodes and decodes pairs, writes both fields in one mutation with the revision fence, folds the accepted view, keeps the last good catalog, and derives the cross-provider notice from the policy document.
- `packages/client/ui-settings-plugins/tests/section.client.spec.tsx` and `fields.client.spec.tsx` — the card renders the follow option, provider groups, the unlisted stored model, the notice, and the failed-catalog line; `SelectField` renders `<optgroup>` groups.
- The keyless ACP scenario `session-title-after-turn` records a `session/title-llm-request` whose route is the composition's fixed pair; the coordinator reruns that lane after integration.
