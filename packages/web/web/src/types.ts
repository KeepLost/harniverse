/**
 * Vocabulary for the web capability seam (`ctx.web`). Search and fetch deliberately share one
 * seam so provider selection, cancellation, errors, and product configuration have one owner,
 * while retaining separate request and result types.
 * @module @deepseek-ai/dsh-web/types
 */

import { HarnessError } from '@deepseek-ai/dsh-llm'

/**
 * What one search-capable backend can return. `provider` selects the backend
 * through the WebRuntime; `maxResults` is a `dsh-tool-web`-layer bound passed
 * through unchanged and enforced on the way back by the seam (see
 * {@link WebSearchResult}).
 */
export interface WebSearchRequest {
  readonly query: string
  /** Optional provider id; omitted means use the WebRuntime search default. */
  readonly provider?: string
  /**
   * Upper bound on returned sources; the seam truncates to it. Omitted = no
   * bound. `dsh-tool-web` always sets it. A provider whose API supports a
   * result-count control (Exa's `numResults`) should apply it at the request
   * layer as a cost/latency optimization; the seam enforces the bound
   * regardless.
   */
  readonly maxResults?: number
}

/**
 * Normalized search outcome. `content` is optional provider-generated answer
 * text or summary (Exa and DeepSeek return none; Perplexity returns a
 * generated answer).
 * `sources[]` is the portable citation shape. `truncated` is set by the seam
 * when it cut `sources[]` down to `maxResults`.
 */
export interface WebSearchResult {
  /** Optional provider-generated answer text, search context, or summary. */
  readonly content?: string
  /** Citeable sources, already truncated to the request's `maxResults`. */
  readonly sources: readonly WebSearchSource[]
  /** True when the seam dropped sources to honor `maxResults`. */
  readonly truncated: boolean
}

/** The seam's search result: the provider's outcome and the id of the provider that served it. */
export interface ServedWebSearchResult extends WebSearchResult { readonly provider: string }

/**
 * One citeable source. A source always has a URL; `title`, `snippet`, and
 * `publishedAt` are optional because not every provider returns them — forcing
 * adapters to invent them would make the seam lie (Perplexity citations may be
 * URL-only). `dsh-tool-web` renders `title ?? hostname(url)` for display.
 */
export interface WebSearchSource {
  readonly url: string
  readonly title?: string
  readonly snippet?: string
  /** Publication/crawl timestamp as a provider-supplied ISO-8601 string. */
  readonly publishedAt?: string
}

/**
 * What one fetch-capable backend is asked to retrieve. `provider` selects the
 * backend through the WebRuntime. The request deliberately omits timeout,
 * format, prompt, and extraction controls: cancellation is a direct execution
 * argument, while presentation and higher-level LLM concerns belong outside
 * safe retrieval.
 */
export interface WebFetchRequest {
  readonly url: string
  /** Optional provider id; omitted means use the WebRuntime fetch default. */
  readonly provider?: string
}

/**
 * Normalized fetch outcome. A successful network fetch of a non-2xx response is
 * a result, not an error: the status code is part of the fetched resource
 * state. {@link WebError} is reserved for failures to safely retrieve or
 * represent the resource.
 */
export interface WebFetchResult {
  /** The final URL after allowed redirects (the request URL is in the request). */
  readonly url: string
  /** HTTP status code of the fetched response. */
  readonly statusCode: number
  /** Decoded body, classified by content kind. */
  readonly body: WebFetchBody
  /** True when the provider capped the decoded body. */
  readonly truncated: boolean
}

/** The seam's fetch result: the provider's outcome and the id of the provider that served it. */
export interface ServedWebFetchResult extends WebFetchResult { readonly provider: string }

/**
 * The decoded body of a fetched resource. A CLOSED discriminated union owned by
 * `dsh-web`: the provider decodes the kind and `dsh-tool-web` renders it, so a
 * new kind is a coordinated change across known packages, not a plugin
 * extension. Consumers `switch` on `kind` ending in `default: assertNever(...)`
 * so adding a kind breaks compilation at every consumer until handled. Each arm
 * stays its own object literal even where fields coincide, so an arm can gain
 * fields the others lack.
 */
export type WebFetchBody =
  | { readonly kind: 'html'; readonly content: string }
  | { readonly kind: 'text'; readonly content: string }

/**
 * A search-capable backend. Registered with `ctx.web.registerSearchProvider`.
 * `id` is a stable string, unique within the search capability kind.
 */
export interface WebSearchProvider {
  readonly id: string
  /** Display title for provider pickers; omitted entries name themselves by id. */
  readonly title?: string
  /**
   * One line from the model's perspective: what the backend does, what it
   * costs, and where the request goes. Provider pickers and the model's
   * capability provider list both show it; omitted entries appear by id alone.
   */
  readonly description?: string
  /** Cheap local usability check; must not make network calls. */
  available(): boolean
  /** Run one search; honor `signal` for cancellation. */
  search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>
}

/**
 * A fetch-capable backend. Registered with `ctx.web.registerFetchProvider`.
 * `id` is a stable string, unique within the fetch capability kind.
 */
export interface WebFetchProvider {
  readonly id: string
  /** Display title for provider pickers; omitted entries name themselves by id. */
  readonly title?: string
  /** One line from the model's perspective; see {@link WebSearchProvider.description}. */
  readonly description?: string
  /** Cheap local usability check; must not make network calls. */
  available(): boolean
  /** Retrieve one URL; honor `signal` for cancellation. */
  fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult>
}

/** Capability names exposed by one aggregate Web provider. */
export type WebProviderCapability = 'search' | 'fetch'

/** The description one capability serves, keyed by capability name. */
export type WebProviderDescriptions = Readonly<Partial<Record<WebProviderCapability, string>>>

/** One provider's optional Web capabilities, registered as one lifecycle unit. */
export interface WebProvider {
  /** Stable provider id, unique within each capability it implements. */
  readonly id: string
  /** Display title for provider pickers; shared by every capability it implements. */
  readonly title?: string
  /** Description for every capability that declares none of its own. */
  readonly description?: string
  /** Search implementation, when this provider supports search. */
  readonly search?: Omit<WebSearchProvider, 'id' | 'title'>
  /** Fetch implementation, when this provider supports fetch. */
  readonly fetch?: Omit<WebFetchProvider, 'id' | 'title'>
}

/** Non-secret provider catalog entry exposed to discovery surfaces. */
export interface WebProviderInfo {
  readonly id: string
  /** Picker title carried by the registration; absent when the provider offered none. */
  readonly title?: string
  /** Each capability's description, present only when that capability's registration declared one. */
  readonly descriptions: WebProviderDescriptions
  readonly capabilities: readonly WebProviderCapability[]
  /**
   * The capabilities this provider reports usable right now, a subset of
   * `capabilities`. Read at listing time through each capability's
   * `available()`, so an aggregate provider may serve one capability and not
   * the other. Discovery surfaces advertise only these; it is the same cheap
   * local check selection applies, not a health or reachability promise.
   */
  readonly available: readonly WebProviderCapability[]
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * The provider topology changed: a search or fetch provider registered or
     * unregistered. This payload-free registry notification fires at each
     * commit point (including registration disposal); consumers re-read
     * `listProviders()` for the new state. Observer failures are contained
     * and cannot veto the registry mutation.
     * @mode emit
     */
    'web/providers-changed'(): void
  }
}

/**
 * Typed web error with a machine-routable, open-string `code` and chained `cause`.
 * Consumers must tolerate provider-specific codes. Shared codes cover unavailable,
 * missing, unusable, ambiguous, or duplicate providers, cancellation, and provider failure;
 * the local fetch provider additionally distinguishes invalid or blocked URLs, redirects,
 * size and timeout limits, and unsupported content types. Tool execution exposes the code in
 * structured error metadata.
 */
export class WebError extends HarnessError {}
