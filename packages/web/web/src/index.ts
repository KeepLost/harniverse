/**
 * Service Definition for the web access capability seam (`ctx.web`): registries and provider-selecting execution for search and
 * fetch. Duplicate ids are rejected. At execution time, an explicit provider
 * wins over the configured capability default; without either, execution fails
 * rather than selecting or falling back to another provider.
 * @module @deepseek-ai/dsh-web
 */

import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import type {
  ServedWebFetchResult,
  ServedWebSearchResult,
  WebFetchProvider,
  WebFetchRequest,
  WebProvider,
  WebProviderCapability,
  WebProviderInfo,
  WebSearchProvider,
  WebSearchRequest,
} from './types.ts'
import { WebError } from './types.ts'

export {
  WebError,
} from './types.ts'
export { assertPublicTarget, isPublicIp, parseHttpUrl } from './target-policy.ts'
export type {
  ServedWebFetchResult,
  ServedWebSearchResult,
  WebFetchBody,
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebProvider,
  WebProviderCapability,
  WebProviderDescriptions,
  WebProviderInfo,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    web: WebRuntime
  }
}

/** Selection inputs for execution-time provider resolution. */
interface Selection<P> {
  /** Explicit provider id from the operation, if any. */
  readonly requestedId?: string
  /** The configured default provider id for this capability, if any. */
  readonly configuredId?: string
  /** Capability name used in diagnostics. */
  readonly capability: WebProviderCapability
  /** Providers registered for this capability kind. */
  readonly providers: ReadonlyMap<string, P>
}

/**
 * Config for the web seam. `searchProvider` / `fetchProvider` set the capability
 * defaults; both are optional. Operational overrides such as environment
 * variables must feed these same fields rather than introduce a hidden fallback.
 */
export interface WebRuntimeConfig {
  /** Default search provider id. Omitted = require an explicit operation provider. */
  readonly searchProvider?: string
  /** Default fetch provider id. Omitted = require an explicit operation provider. */
  readonly fetchProvider?: string
}

/** Live settings owned by the WebRuntime search-provider selector. */
export interface WebSettings {
  /** Default search provider id used when a search omits its provider. */
  readonly searchProvider?: string
  /** Default fetch provider id used when a fetch omits its provider. */
  readonly fetchProvider?: string
}

/** Settings namespace for the provider-neutral WebRuntime selector. */
export const WEB_SETTINGS_NAMESPACE = settingsNamespace('web')

/** Schema exposed to settings clients for both capability defaults. */
export const WEB_SETTINGS_SCHEMA: z<WebSettings> = z.object({
  searchProvider: z.string(),
  fetchProvider: z.string(),
})

/**
 * The web access service. Registered as `ctx.web` (one instance per context).
 *
 * Selection semantics (resolved at execution time, never order-dependent):
 * - A configured id that is registered and `available()` → that provider.
 * - A configured id not registered → `WEB_PROVIDER_CONFIGURED_MISSING`.
 * - A configured id registered but unavailable →
 *   `WEB_PROVIDER_CONFIGURED_UNAVAILABLE`.
 * - No operation or configured id → `WEB_PROVIDER_DEFAULT_MISSING`.
 */
export class WebRuntime extends TypertRemoteService {
  /**
   * Provider selection config. Operational env overrides seed the SAME default
   * fields: `$DSH_WEB_SEARCH_PROVIDER` / `$DSH_WEB_FETCH_PROVIDER` are
   * equivalent to `searchProvider` / `fetchProvider`, not fallback providers.
   */
  static Config: z<WebRuntimeConfig> = z.object({
    searchProvider: z.string(),
    fetchProvider: z.string(),
  })

  private searchProviders = new Map<string, WebSearchProvider>()
  private fetchProviders = new Map<string, WebFetchProvider>()
  private searchSettings: () => WebSettings

  constructor(ctx: Context, config: WebRuntimeConfig = {}) {
    super(ctx, 'web')
    const searchProvider = config.searchProvider ?? process.env.DSH_WEB_SEARCH_PROVIDER
    const fetchProvider = config.fetchProvider ?? process.env.DSH_WEB_FETCH_PROVIDER
    const entry: WebSettings = {
      ...searchProvider === undefined ? {} : { searchProvider },
      ...fetchProvider === undefined ? {} : { fetchProvider },
    }
    this.searchSettings = () => entry
    installSettingsSection(ctx, WEB_SETTINGS_NAMESPACE, WEB_SETTINGS_SCHEMA, entry, {
      setSource: (source) => {
        this.searchSettings = source
      },
      onChange: () => {},
    })
  }

  /**
   * Register a search provider. Throws {@link WebError} `WEB_DUPLICATE_PROVIDER`
   * if its id is already registered for search. Returns a disposer; disposed
   * with the calling fiber.
   * @param provider - the provider; its `id` is the registry key.
   * @returns the disposer that unregisters the provider.
   */
  registerSearchProvider(provider: WebSearchProvider): () => void {
    return this.registerProvider({
      id: provider.id,
      ...provider.title === undefined ? {} : { title: provider.title },
      ...provider.description === undefined ? {} : { description: provider.description },
      search: provider,
    })
  }

  /**
   * Register a fetch provider. Throws {@link WebError} `WEB_DUPLICATE_PROVIDER`
   * if its id is already registered for fetch. Returns a disposer; disposed
   * with the calling fiber.
   * @param provider - the provider; its `id` is the registry key.
   * @returns the disposer that unregisters the provider.
   */
  registerFetchProvider(provider: WebFetchProvider): () => void {
    return this.registerProvider({
      id: provider.id,
      ...provider.title === undefined ? {} : { title: provider.title },
      ...provider.description === undefined ? {} : { description: provider.description },
      fetch: provider,
    })
  }

  /**
   * Register one provider's available capabilities as one lifecycle unit.
   * @param provider - the aggregate provider and its optional capabilities.
   * @returns the disposer that unregisters every capability contributed by the provider.
   */
  registerProvider(provider: WebProvider): () => void {
    if (provider.search === undefined && provider.fetch === undefined) {
      throw new WebError(`web provider "${provider.id}" declares no capabilities`, 'WEB_PROVIDER_INVALID')
    }
    if (provider.search !== undefined && this.searchProviders.has(provider.id)
      || provider.fetch !== undefined && this.fetchProviders.has(provider.id)) {
      throw new WebError(`a web provider with id "${provider.id}" is already registered`, 'WEB_DUPLICATE_PROVIDER')
    }
    const searchProviders = this.searchProviders
    const fetchProviders = this.fetchProviders
    const emitChanged = (): void => { this.emitProvidersChanged() }
    const metadata = provider.title === undefined ? {} : { title: provider.title }
    // A capability's own description wins; the aggregate's serves the rest.
    const describe = (own: string | undefined): { description?: string } => {
      const description = own ?? provider.description
      return description === undefined ? {} : { description }
    }
    const dispose = this.ctx.effect(function* () {
      if (provider.search !== undefined) {
        const search = provider.search
        searchProviders.set(provider.id, {
          id: provider.id,
          ...metadata,
          ...describe(search.description),
          available: () => search.available(),
          search: (request, signal) => search.search(request, signal),
        })
      }
      if (provider.fetch !== undefined) {
        const fetch = provider.fetch
        fetchProviders.set(provider.id, {
          id: provider.id,
          ...metadata,
          ...describe(fetch.description),
          available: () => fetch.available(),
          fetch: (request, signal) => fetch.fetch(request, signal),
        })
      }
      emitChanged()
      yield () => {
        if (provider.search !== undefined) searchProviders.delete(provider.id)
        if (provider.fetch !== undefined) fetchProviders.delete(provider.id)
        emitChanged()
      }
    }, 'web.registerProvider()')
    // ctx.effect's disposer returns Promise<void>; our disposer API is
    // synchronous fire-and-forget — discard the (always-resolved) promise.
    return () => void dispose()
  }

  /**
   * List registered provider ids, capabilities, and picker metadata without
   * secrets, with the capabilities each provider reports usable right now.
   * The Remote export serves provider menus; they re-read on every
   * `web/providers-changed`.
   * @param capability - optionally limit entries to providers supporting this capability.
   * @returns detached catalog entries in registration order (search
   * registrations first, then fetch-only ids).
   */
  @Remote({ exportName: 'listProviders', requiredCapability: 'harniverse.observe' })
  listProviders(capability?: WebProviderCapability): WebProviderInfo[] {
    const capabilitiesOf = new Map<string, WebProviderCapability[]>()
    for (const id of this.searchProviders.keys()) capabilitiesOf.set(id, ['search'])
    for (const id of this.fetchProviders.keys()) {
      const current = capabilitiesOf.get(id) ?? []
      current.push('fetch')
      capabilitiesOf.set(id, current)
    }
    return [...capabilitiesOf]
      .filter(([, capabilities]) => capability === undefined || capabilities.includes(capability))
      .map(([id, capabilities]) => {
        const registered = this.searchProviders.get(id) ?? this.fetchProviders.get(id)
        const byCapability: Record<WebProviderCapability, WebSearchProvider | WebFetchProvider | undefined> = {
          search: this.searchProviders.get(id),
          fetch: this.fetchProviders.get(id),
        }
        return {
          id,
          ...registered?.title === undefined ? {} : { title: registered.title },
          descriptions: {
            ...byCapability.search?.description === undefined ? {} : { search: byCapability.search.description },
            ...byCapability.fetch?.description === undefined ? {} : { fetch: byCapability.fetch.description },
          },
          capabilities: [...capabilities].sort(),
          available: capabilities.filter(name => byCapability[name]?.available() === true).sort(),
        }
      })
  }

  /** Emit `web/providers-changed` without letting one broken listener veto the registration. */
  private emitProvidersChanged(): void {
    // Cordis emit uses Array.map: one synchronous throw starves later
    // listeners. Registry notifications are non-vetoing, so contain each
    // callback independently; INVARIANT-coded failures still surface.
    let invariantFailure: unknown
    for (const listener of this.ctx.events.dispatch('emit', ['web/providers-changed']) as Array<() => unknown>) {
      try {
        const returned = listener()
        if (returned != null && typeof (returned as PromiseLike<unknown>).then === 'function') {
          void Promise.resolve(returned as PromiseLike<unknown>).then(undefined, (error: unknown) => {
            this.warnProvidersListenerFailure(error)
          })
        }
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'INVARIANT') {
          invariantFailure ??= error
          continue
        }
        this.warnProvidersListenerFailure(error)
      }
    }
    if (invariantFailure !== undefined) throw invariantFailure as Error
  }

  /** Contained-listener diagnostic shared by the sync and async failure paths. */
  private warnProvidersListenerFailure(error: unknown): void {
    this.ctx.logger.warn('web: a web/providers-changed listener failed')
    this.ctx.logger.warn(error)
  }

  /**
   * Run one search through the selected provider. Resolves the provider at call
   * time with the selection rules above; throws {@link WebError} when the
   * capability cannot run. The seam enforces `request.maxResults` on the result:
   * if the provider over-returns, `sources[]` is truncated and `truncated` set.
   * The returned object is a new copy of the provider's outcome stamped with
   * the serving provider's `id`; the provider's own result is never mutated.
   * @param request - the query, optional provider id, and result limit.
   * @param signal - optional cancellation signal forwarded to the provider.
   * @returns the provider's results, capped to `request.maxResults`, plus the serving `provider` id.
   */
  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<ServedWebSearchResult> {
    const settings = this.searchSettings()
    const provider = resolveProvider({
      providers: this.searchProviders,
      ...request.provider !== undefined ? { requestedId: request.provider } : {},
      ...settings.searchProvider !== undefined ? { configuredId: settings.searchProvider } : {},
      capability: 'search',
    })
    const result = await provider.search(request, signal)
    return capSources({ ...result, provider: provider.id }, request.maxResults)
  }

  /**
   * Retrieve one URL through the selected provider. Resolves the provider at
   * call time with the selection rules above; throws {@link WebError} when the
   * capability cannot run. A non-2xx response is a result, not a throw.
   * The returned object is a new copy of the provider's outcome stamped with
   * the serving provider's `id`; the provider's own result is never mutated.
   * @param request - the URL and optional provider id.
   * @param signal - optional cancellation signal forwarded to the provider.
   * @returns the retrieval outcome plus the serving `provider` id; non-2xx responses resolve descriptively.
   */
  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<ServedWebFetchResult> {
    const settings = this.searchSettings()
    const provider = resolveProvider({
      providers: this.fetchProviders,
      ...request.provider !== undefined ? { requestedId: request.provider } : {},
      ...settings.fetchProvider !== undefined ? { configuredId: settings.fetchProvider } : {},
      capability: 'fetch',
    })
    const result = await provider.fetch(request, signal)
    return { ...result, provider: provider.id }
  }
}

interface ResolvableProvider {
  readonly id: string
  available(): boolean
}

/** Resolve the selected provider or throw the matching {@link WebError}. */
function resolveProvider<P extends ResolvableProvider>(selection: Selection<P>): P {
  const { requestedId, configuredId, providers, capability } = selection
  const selectedId = requestedId ?? configuredId
  if (selectedId !== undefined) {
    const provider = providers.get(selectedId)
    if (!provider) {
      throw new WebError(`${capability} provider "${selectedId}" is not registered; available: ${availableIds(providers) || 'none'}`, 'WEB_PROVIDER_CONFIGURED_MISSING')
    }
    if (!provider.available()) {
      throw new WebError(`${capability} provider "${selectedId}" is registered but unavailable`, 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE')
    }
    return provider
  }
  throw new WebError(
    `no default ${capability} provider is configured; pass provider explicitly (available: ${availableIds(providers) || 'none'})`,
    'WEB_PROVIDER_DEFAULT_MISSING',
  )
}

/** Format provider ids for actionable selection failures. */
function availableIds<P extends ResolvableProvider>(providers: ReadonlyMap<string, P>): string {
  return [...providers.keys()].sort().join(', ')
}

/** Enforce `maxResults` on a served search result: truncate `sources[]`, flag it, and keep every other field. */
function capSources(result: ServedWebSearchResult, maxResults: number | undefined): ServedWebSearchResult {
  if (maxResults === undefined || result.sources.length <= maxResults) return result
  return { ...result, sources: result.sources.slice(0, maxResults), truncated: true }
}

export default WebRuntime
