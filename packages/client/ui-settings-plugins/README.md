# dsh-client-ui-settings-plugins

English | [中文](README.zh.md)

The **Plugins** settings section and its **Plugin configuration** tab. The section owns the heading and compact tab chrome; feature plugins contribute pages through `settings.plugins.tab`. This package's own tab shows one expandable card per Host plugin whose configuration a user owns. A card shows the plugin's name and what it governs; expanding it in place reveals hand-written controls bound to that plugin's settings namespace, each field marking whether the user overrode it and offering a reset back to the value the deployment composed. The section registers its own nav glyph into the keyed `settings.nav.icon` slot under the section id `plugins`.

## What appears here

A card renders only when its namespace is both registered by a live Host plugin and served to the browser. A deployment that does not compose the owning plugin — or serves the namespace to no client — renders nothing for it rather than an empty or disabled card, so the configurable tab reflects what this deployment actually runs.

The first batch covers the shell executor (`bash`), the agent loop's tool-call parallelism (`agent-loop`), the global automatic compaction threshold (`compaction`), the session-title model (`session-title-llm`), and two Web cards — search and fetch — over the search and fetch defaults (`web`) plus DeepSeek (`web-deepseek-api`), Exa (`web-search-exa`), Perplexity (`web-search-perplexity`), Tavily (`web-search-tavily`), Brave (`web-search-brave`), Kagi (`web-search-kagi`), Cloudflare (`web-search-cloudflare`), and Firecrawl (`web-firecrawl`) settings. The compaction card renders ratios as integer percentages: for example, `80` is stored as `0.8`; blank leaves each Agent Profile's threshold in control.

The session-title card offers one selector: follow the session model (the default), or one fixed model from the `llm.models` catalog, grouped by provider and re-read on forwarded `llm/adapters-updated` and `settings/document-updated` events. A stored model the catalog no longer lists stays selectable under its own name so the choice is never silently renamed. When the shown fixed model's provider differs from the provider the Model Policy's default Profile starts new sessions on, the card says the first user message will be sent to that provider.

## Extension point

The section declares `settings.plugins.tab`, a root list slot whose labels become ordered tabs. It keeps a tab mounted after its first selection, so local drafts and read-only snapshots survive tab switches. The package registers its own `configurable` contribution, which declares the nested `settings.plugin.item` list slot. A plugin that ships a browser half registers its own card into that nested slot and owns its controls; this package neither enumerates namespaces nor renders a form it was not given. Both levels follow the contribution's `order`.

## Writes

A card stages what the user types and writes it only when they save. Each control renders staged text, so what is on screen is exactly what a save would store; **Discard** drops the drafts, and a card holding unsaved edits says so on its header even while collapsed. A reset stages the composed default rather than writing immediately, and a draft the field does not accept blocks the save instead of being dropped.

Saving writes each staged field through the client settings scope, which fences every write with the namespace revision it read, so a form that has drifted from the document is refused rather than overwriting a concurrent change. The Web search and Web fetch cards keep all provider forms alive over one staged form while each renders only its own selector and its selected provider's controls for that capability — Firecrawl's search fields on the search card, its fetch limit and the live `enableFetch` switch on the fetch card, the direct HTTP provider as a description — so hidden drafts survive provider switches. An edit in either card marks both unsaved, and the explicitly non-transactional save either card runs goes through the selector, DeepSeek, Exa, Perplexity, Tavily, Brave, Kagi, Cloudflare, and Firecrawl forms in that order, settles successful forms, retains each failed form's drafts, and reports any partial failure. The fetch card also says when the Host registry reports the selected fetch provider not usable right now. The Host is the only authority on whether a value was accepted — its validators own the constraints no schema can express — so each form reads its section back afterwards.

A key control starts blank and renders as `autocomplete="new-password"` so browsers do not autofill saved login passwords. A key can also be written from another surface — the Models page addresses the same reference — which changes no settings section, so the card independently tracks each provider's current reference and re-reads only matching references on forwarded `credentials/updated` events. Firecrawl's search and fetch capabilities share one `FIRECRAWL_API_KEY` reference and one staged key; when both cards select Firecrawl, each renders that one control.

A field's presence in the raw user layer — not its value — is what marks it overridden; a reset clears that field so it re-inherits the composition layer.

A control whose value spans several stored fields is a unit: its draft text is the whole value, empty clears, and a save performs exactly one write for it. The session-title model is such a unit because the Host refuses a `provider` without a `model`: selecting or clearing a model sends both fields in one `settings.mutate`, fenced by the namespace revision, and the accepted view folds back into the shared settings description so the card re-seeds from what the Host holds. A refused or failed write keeps the draft and reports the failure like any other field. Secret-role fields never ride a response, so a key control starts blank, reports only whether one is configured, and writes through the credentials domain rather than the settings section; a blank draft writes nothing and keeps the stored key.

## Model Experience

None, as the section renders a browser configuration UI; the values it writes reach a model only through the plugins that own them, each documenting that effect itself.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **Only host-plane plugins appear** — a plugin an agent preset mounts carries its configuration inline in that preset's `agent.cordis.yml` and cannot register a settings namespace at all (a second session mounting the same preset would fail on a duplicate registration), so this section lists nothing for it. Editing those values remains the preset editor's job.
- **Exposure is a Host allowlist, not a plugin declaration** — a namespace absent from the api-proxy's allowlist answers `settings-not-exposed` even when its owner registered it, so a plugin distributed outside this repository cannot surface its own configuration here without a change in `packages/host/apiproxy`.
- **The shell card follows the composed executor** — the POSIX and PowerShell executor families share the `bash` namespace because a host composes exactly one of them, so the served schema differs by platform (PowerShell adds `pwshPath`) even though the card edits the same two fields on both, and a deployment composing neither shows no card.
- **The cross-provider notice reads the default session model** — the settings page is root-scoped and no settings namespace carries which model an open session currently uses, so the notice compares the fixed model's provider with the provider of the Model Policy's default Profile default target (a Route contributes its first target). When that Profile is unrestricted or names no target, the page cannot know the session's provider and shows no notice; a session that switched model or Profile after creation is not reflected here.
- **The empty line counts registered cards, not visible ones** — a card whose namespace this deployment does not expose renders nothing, but still counts, so a deployment that exposes none shows an empty list rather than the empty line. The count is also read once, because the renderer caches a root entry's inject face; a card registered later does not raise it.
