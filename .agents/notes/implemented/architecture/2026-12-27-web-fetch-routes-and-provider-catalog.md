# Agent Note: Web fetch routes are user choices and the provider catalog describes them

Status: implemented

English | [中文](2026-12-27-web-fetch-routes-and-provider-catalog.zh.md)

## Problem

Fetch has three shipped backends — the direct HTTP provider, the DeepSeek Fetch API, and Firecrawl Scrape — but only two were usable. The base composition gated Firecrawl Scrape behind a registration-time flag with no settings surface, so the Web fetch menu offered a provider no shipped deployment registered, and choosing it made every default fetch fail with `WEB_PROVIDER_CONFIGURED_MISSING`.

The gate rested on a rationale the code did not apply consistently. It held that a remote scraper "bypasses the local public-target policy", yet the DeepSeek Fetch API — equally remote, and at the time validating nothing locally — was registered unconditionally. The local policy protects the deployment's own network vantage point: a remote scraper has no such vantage point, and Firecrawl Cloud refuses private, loopback, link-local, and metadata targets server-side on every plan with no option to turn that off. What actually distinguishes a remote fetch route is that the target URL and page pass through a third party, that it is billed per page, and that it answers without a key — facts a user and a model can weigh, not a hazard to hide behind a boot flag.

The settings card compounded the confusion: the "Web search" card owned the fetch default, showed a scrape parameter among search fields, and offered no way to turn Scrape on. The model, meanwhile, received bare provider ids with nothing to choose by.

## Decision

1. **Every fetch provider is registered; usability is read at selection time.** `web-firecrawl` always registers Scrape and composes its `available()` from the live `enableFetch` setting, so the switch takes effect on the next selection without a restart. The shipped default stays `false` — Scrape costs one credit per page and works without a key, so the model routes no fetch there until the user allows it — and the shipped fetch default stays `http`, the one route that works with no key and no cost. Both are user decisions made in the Web fetch card, not composition edits.
2. **The provider catalog carries what a choice needs.** `WebProviderInfo` gains `descriptions` (per capability: a capability's own description, else the aggregate's) and `available` (the capabilities each provider reports usable right now, read through `available()` at listing time). `dsh-tool-web` names only the usable providers, in id order so the line never moves with plugin activation timing, each as `id (description)`, and states the retry rule: a provider's result or failure is returned as is, never retried through another provider, and the model may retry once with a different listed provider. No automatic fallback is introduced; substitution would hide origin and cost.
3. **A registration's description is written from the model's perspective.** Every shipped provider declares one line — what the backend does, what it costs, where the request goes — and the same line serves provider pickers and the model's provider list.
4. **The tool's promise is provider-neutral.** "Does not bypass login, CAPTCHA, paywalls, or anti-bot protections" becomes "Login, CAPTCHA, paywall, and anti-bot handling depend on the provider", in both the `web_fetch` and `web_search` descriptions and guidance.
5. **One shared target floor applies to remote fetch providers.** `dsh-web` owns `parseHttpUrl`, `isPublicIp`, and `assertPublicTarget` (lifted from `web-fetch-http`, which keeps its DNS-pinned composition) and serves them to provider packages through its `target-policy` subpath rather than its plugin entry, which exports only what the Loader reads. Firecrawl Scrape and the DeepSeek Fetch API validate the target before dispatch: http(s) only, no embedded credentials, no non-public address literal or `localhost` name, without resolving DNS. The remote service's own network policy owns the rest; a self-hosted `baseURL` is the operator's boundary.
6. **The settings surface splits by capability over one staged form.** A "Web fetch" card joins the "Web search" card, both reading the same controller and store: the fetch card owns the fetch default, the direct provider's description, Firecrawl's fetch limit and `enableFetch` switch, and the shared DeepSeek credential and endpoint for the Fetch API, and reports when the registry lists the selected provider as not usable. An edit in either card marks both unsaved; Save on either writes the whole form, because a vendor's settings section is one scope.

This note partially supersedes [Shipped Agent Profile capability defaults](2026-08-30-agent-profile-capability-defaults.md): its Firecrawl fetch opt-in mechanism (registration gated at boot) and its stated reason (bypass of the local public-target policy) are replaced by the live `enableFetch` gate and the reasoning above; its shipped defaults — `http` as the fetch default, Scrape off — and its "not the default fetch provider" alternative remain current. It also narrows [Web provider registry and selection](2026-08-29-web-provider-registry-and-selection.md)'s "catalog is metadata only": the catalog now reports the selection-time usability verdict per capability.

## Alternatives considered

**Keep the boot-time registration gate.** It left a dead option in the fetch menu, offered no user surface, and rested on a rationale the DeepSeek Fetch provider already contradicted. Lost.

**Register Scrape as available whenever a key resolves, dropping `enableFetch`.** Firecrawl answers without a key, so availability would not track the user's intent, and the model could spend credits on scrapes the user never allowed. The explicit live switch is the one decision the user makes.

**An automatic fallback chain (HTTP first, a scraper on failure).** Substitution hides which provider answered and what it cost, contradicts "the runtime never falls back", and takes the choice away from the model. The catalog's descriptions and the explicit retry rule give the model the choice instead.

**Two separate cards with independent saves.** A vendor's settings are one scope; two forms over one scope would stage conflicting drafts. One staged form with two cards keeps the draft model intact.

**Provider-category guidance in the tool text ("a direct provider renders nothing, a scraper renders JavaScript").** `dsh-tool-web` owns no provider knowledge; the per-provider descriptions already carry it. Lost.

## Consequences

A user enables Firecrawl scraping with one switch that applies without a restart, and the model can then choose it per call with a stated trade-off. The model's provider list grows with the usable providers and their descriptions and shrinks to `none` when nothing is usable; it no longer advertises providers that would fail with `WEB_PROVIDER_CONFIGURED_UNAVAILABLE`. The two Web cards share one unsaved indicator and one Save, which a user editing both will notice. The seam owns the public-address classification, so `web-fetch-http` and the remote providers cannot drift apart; lifting it surfaced and fixed a mistyped RFC 8215 range (`64:ff9b:1::/48` was spelled `64ff:9b00:1::/48`). The catalog wire shape changed (`description` became `descriptions`, `available` was added); the settings card's registry entries follow it.

## Verification

`packages/web/web/tests/web.spec.ts` pins per-capability `available` and `descriptions` read at listing time; `target-policy.spec.ts` covers the lifted classifiers and the public-target floor. `packages/web/web-firecrawl/tests/firecrawl.spec.ts` and `settings.spec.ts` pin registration-without-availability by default, the live switch, and refusal before contacting Firecrawl; `packages/web/web-deepseek-api/tests/api.spec.ts` pins the same refusal before contacting DeepSeek. `packages/web/tool-web/tests/tool-web.spec.ts` pins the described, usability-filtered provider list and the provider-neutral handling sentence; the keyless `fresh-round-trip` and `web-fetch` snapshots carry the rendered prompt through real compositions. `packages/client/ui-settings-plugins/tests` pin the two cards over one store, the Firecrawl fetch fields with the switch, the DeepSeek shared fields on the fetch card, the registry verdict, and the routed addresses.
