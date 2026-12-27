# @deepseek-ai/dsh-web

English | [中文](README.zh.md)

The **`WebRuntime`** (`ctx.web`) defines WHAT web access the harness has — search the web, fetch a URL — over multiple providers, without binding the model contract to one vendor's API shape.

This package owns the Service Definition role of the web capability. Unlike shell/fs it spans two operations (search and fetch) on one seam, with potentially multiple providers each:

| Package | Role |
|---|---|
| `@deepseek-ai/dsh-web` (this) | Service Definition: the service, provider registries, selection policy, request/result vocabulary, the shared fetch-target policy, the `WebError` taxonomy |
| `@deepseek-ai/dsh-web-deepseek-api` | Search and fetch providers: DeepSeek Search / Fetch APIs |
| `@deepseek-ai/dsh-web-search-exa` | Search provider: Exa |
| `@deepseek-ai/dsh-web-search-perplexity` | Search provider: Perplexity |
| `@deepseek-ai/dsh-web-search-tavily` | Search provider: Tavily |
| `@deepseek-ai/dsh-web-search-brave` | Search provider: Brave |
| `@deepseek-ai/dsh-web-search-kagi` | Search provider: Kagi |
| `@deepseek-ai/dsh-web-search-cloudflare` | Search provider: Cloudflare Web Search API |
| `@deepseek-ai/dsh-web-firecrawl` | Aggregate Search and Scrape provider: Firecrawl |
| `@deepseek-ai/dsh-web-fetch-http` | Fetch provider: anonymous public HTTP(S) |
| `@deepseek-ai/dsh-tool-web` | Consumer: the model-facing `web_search` / `web_fetch` tool schemas over `ctx.web` |

Search and fetch share no request schema and no business logic, but they are deliberately one seam: `ctx.web` is a single web-access middle layer with one provider-selection policy owner, one abort/error vocabulary, and one product-facing "how this harness reaches the web" config surface. The `Search`/`Fetch` method pairs are deliberately parallel.

## Service API (`ctx.web`)

| Member | Semantics |
|---|---|
| `registerSearchProvider(provider)` / `registerFetchProvider(provider)` | Register a backend; an optional `title`/`description` on the provider reaches provider pickers and the model's provider list. Throws `WebError` `WEB_DUPLICATE_PROVIDER` on a duplicate id within that capability kind. Returns a disposer. Disposed with the calling fiber. |
| `registerProvider(provider)` | Register one provider's search and/or fetch capabilities as one lifecycle unit; its optional `title` applies to every capability it implements, each capability's own `description` wins over the aggregate's, and the aggregate's serves the rest. |
| `listProviders(capability?)` | Return non-secret registered provider entries — `id`, optional picker `title`, the `descriptions` each capability declares, `capabilities`, and `available`, the capabilities the provider reports usable right now — in registration order, optionally filtered by capability. Also a `harniverse.observe` Remote for provider menus and the model's provider list. |
| `search(request, signal?)` | Resolve the search provider and run one search. Enforces `request.maxResults` on the result (truncates `sources[]`, sets `truncated`). Resolves to a new `ServedWebSearchResult`: the provider's outcome plus `provider`, the id that served it; the provider's own result object is never mutated. Throws `WebError` when the capability cannot run. |
| `fetch(request, signal?)` | Resolve the fetch provider and retrieve one URL. Resolves to a new `ServedWebFetchResult`: the provider's outcome plus `provider`, the id that served it; the provider's own result object is never mutated. A non-2xx response is a result, not a throw. Throws `WebError` for failures to safely retrieve or represent the resource. |

Every registration and disposal emits the payload-free `web/providers-changed` cordis event (listener failures are contained and never veto the mutation); pickers re-read `listProviders()` on it. The event is forwarded to web clients verbatim.

Providers register **capabilities**, not tools. `dsh-tool-web` is the only owner of model-facing names, descriptions, prompt guidance, JSON schemas, and presentation. A registration's `description` is the one line the model reads to choose a provider: what the backend does, what it costs, and where the request goes.

## Target policy

Every fetch provider validates its target through the seam before any dispatch: `parseHttpUrl` accepts http(s) only without embedded credentials (`WEB_INVALID_URL`, `WEB_BLOCKED_URL`), and `isPublicIp` classifies an address literal. A provider that hands the target to a remote service, which resolves it under its own network policy, also calls `assertPublicTarget`: it refuses a non-public address literal or a `localhost` name without resolving DNS, so an obviously non-public target never leaves for that service. The local HTTP provider composes the same functions with its DNS-pinned transport. Provider packages reach the three functions through the `@deepseek-ai/dsh-web/target-policy` subpath, which loads no plugin entry.

## Selection

Selection never depends on registration, config, or HMR order. An operation uses its explicit `provider` id when present; otherwise it uses the configured `searchProvider` or `fetchProvider` default. No default means the operation must provide an explicit id. `WebRuntime` registers a live `web` settings section containing both defaults:

| Situation | Execution |
|---|---|
| configured id registered and `available()` | runs that provider |
| configured id not registered | `WEB_PROVIDER_CONFIGURED_MISSING` |
| configured id registered but unavailable | `WEB_PROVIDER_CONFIGURED_UNAVAILABLE` |
| no operation or configured id | `WEB_PROVIDER_DEFAULT_MISSING` |

The failure branches throw `WebError`, whose structured code and provider ids in the message are the direct callers' routing data. A provider's own synchronous `available()` is a cheap local check that **must not make network calls** and cannot prove that an asynchronous credential store contains a key. A selected unavailable or keyless provider fails directly; the runtime never switches to another provider. `dsh-tool-web` never calls `available()` — it names only the `available` capabilities the catalog reports and executes through `ctx.web.search()`/`fetch()`, routing on the thrown codes, so provider selection has one owner.

## Vocabulary

`WebSearchRequest` (`query`, `provider?`, `maxResults?`) → `WebSearchResult` (`content?`, `sources[]`, `truncated`); each `WebSearchSource` has a required `url` and optional `title`/`snippet`/`publishedAt` (Perplexity citations may be URL-only). `WebFetchRequest` (`url`, `provider?`) → `WebFetchResult` (final `url`, `statusCode`, `body`, `truncated`); cancellation is a direct optional `AbortSignal` argument to `search()`/`fetch()`. `WebFetchBody` is a CLOSED discriminated union (`html` | `text`) owned here — consumers `switch` to exhaustiveness so a new kind breaks their compilation until handled. `search()` and `fetch()` resolve to `ServedWebSearchResult` and `ServedWebFetchResult`: the provider's result plus `provider`, the id of the provider that served the call, so a consumer can name the provider that answered even when the request omitted one and the configured default served it. Provider adapters keep returning `WebSearchResult`/`WebFetchResult`; the seam stamps the id onto a copy. See `src/types.ts` for the full contracts and the `WebError` code taxonomy.

## Model Experience

Indirectly, through `dsh-tool-web`, which retains bounded normalized provider data or the exact configured-provider, unavailable-provider, no-provider, multiple-provider, and `Error: <message>` failures while this registry contributes no prompt or schema itself.

#### KV Cache effect

No direct invalidation; the named consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

- **Provider-neutral search controls remain narrow** — recency, domain filters, regional hints, and search depth are deferred until multiple providers can honor them honestly ([seam Agent Note](../../../.agents/notes/implemented/architecture/2026-06-24-web-capability-seam.md)).
- **`WebFetchBody` has no `pdf` arm** — text-extractable PDF support is named deferred work; the closed union makes adding it a compile-enforced change across the three web packages.
- **Provider-backed page extraction is out of scope of `fetch()`** — a Firecrawl/Tavily-style `web_extract` capability is deferred rather than widening the fetch operation.
