import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import WebRuntime, { WebError } from '../src/index.ts'
import type {
  WebProvider,
  WebFetchProvider,
  WebFetchResult,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
} from '../src/types.ts'

/** A scripted search provider for contract tests. */
function makeSearchProvider(
  id: string,
  available: boolean,
  search: (request: WebSearchRequest) => Promise<WebSearchResult>,
): WebSearchProvider {
  return { id, available: () => available, search: request => search(request) }
}

function makeFetchProvider(id: string, available: boolean, result: WebFetchResult): WebFetchProvider {
  return { id, available: () => available, fetch: () => Promise.resolve(result) }
}

const available = true
const unavailable = false

const originalSearchProvider = process.env.DSH_WEB_SEARCH_PROVIDER

afterEach(() => {
  if (originalSearchProvider === undefined) delete process.env.DSH_WEB_SEARCH_PROVIDER
  else process.env.DSH_WEB_SEARCH_PROVIDER = originalSearchProvider
})

function searchResult(marker: string, overrides: Partial<WebSearchResult> = {}): WebSearchResult {
  return { content: marker, sources: [], truncated: false, ...overrides }
}

function fetchResult(marker: string): WebFetchResult {
  return { url: 'https://example.com', statusCode: 200, body: { kind: 'text', content: marker }, truncated: false }
}

/** Mount a WebRuntime on a fresh root context with the given config. */
async function mountWeb(config: ConstructorParameters<typeof WebRuntime>[1] = {}): Promise<{ ctx: Context; web: WebRuntime }> {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, config)
  return { ctx, web: ctx.web }
}

describe('WebRuntime registration', () => {
  it('registers a search provider and unregisters it via the returned disposer', async () => {
    const { web } = await mountWeb({ searchProvider: 'exa' })

    const dispose = web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    await expect(web.search({ query: 'q' })).resolves.toMatchObject({ content: 'exa' })

    dispose()
    await expect(web.search({ query: 'q' })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_CONFIGURED_MISSING' }))
  })

  it('throws WEB_DUPLICATE_PROVIDER on a duplicate search id', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    expect(() => web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa')))))
      .toThrow(expect.objectContaining({ code: 'WEB_DUPLICATE_PROVIDER' }))
  })

  it('keeps search and fetch id namespaces independent', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('shared', available, () => Promise.resolve(searchResult('shared'))))
    expect(() => web.registerFetchProvider(makeFetchProvider('shared', available, fetchResult('shared')))).not.toThrow()
  })

  it('rejects aggregate providers that declare no capability', async () => {
    const { web } = await mountWeb()
    expect(() => web.registerProvider({ id: 'invalid' }))
      .toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_INVALID' }))
  })

  it('lists fetch-only providers using a detached capability set in registration order', async () => {
    const { web } = await mountWeb()
    web.registerFetchProvider(makeFetchProvider('zeta', available, fetchResult('zeta')))
    web.registerFetchProvider(makeFetchProvider('alpha', available, fetchResult('alpha')))
    expect(web.listProviders()).toEqual([
      { id: 'zeta', capabilities: ['fetch'], available: ['fetch'], descriptions: {} },
      { id: 'alpha', capabilities: ['fetch'], available: ['fetch'], descriptions: {} },
    ])
  })

  it('registers one provider across search and fetch and lists its capabilities', async () => {
    const { web } = await mountWeb({ searchProvider: 'shared', fetchProvider: 'shared' })
    const provider: WebProvider = {
      id: 'shared',
      search: makeSearchProvider('shared', available, () => Promise.resolve(searchResult('search'))),
      fetch: makeFetchProvider('shared', available, fetchResult('fetch')),
    }
    web.registerProvider(provider)

    expect(web.listProviders('search')).toEqual([{ id: 'shared', capabilities: ['fetch', 'search'], available: ['fetch', 'search'], descriptions: {} }])
    expect(web.listProviders('fetch')).toEqual([{ id: 'shared', capabilities: ['fetch', 'search'], available: ['fetch', 'search'], descriptions: {} }])
    await expect(web.search({ query: 'q' })).resolves.toMatchObject({ content: 'search' })
    await expect(web.fetch({ url: 'https://example.com' })).resolves.toMatchObject({ body: { content: 'fetch' } })
  })

  it('disposes provider registrations when the contributing fiber is disposed (HMR safety)', async () => {
    const { ctx, web } = await mountWeb()
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      inner.web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    }, { inject: ['web'] }))
    await expect(web.search({ query: 'q', provider: 'exa' })).resolves.toMatchObject({ content: 'exa' })
    await fiber.dispose()
    await expect(web.search({ query: 'q', provider: 'exa' })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_CONFIGURED_MISSING' }))
  })
})

describe('WebRuntime execution resolution', () => {
  it('throws WEB_PROVIDER_DEFAULT_MISSING when no default is configured', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    await expect(web.search({ query: 'q' })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_DEFAULT_MISSING' }))
  })

  it('uses an explicit provider even when the default selects another provider', async () => {
    const { web } = await mountWeb({ searchProvider: 'perplexity' })
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    web.registerSearchProvider(makeSearchProvider('perplexity', available, () => Promise.resolve(searchResult('perplexity'))))
    await expect(web.search({ query: 'q', provider: 'exa' })).resolves.toMatchObject({ content: 'exa' })
  })

  it('reports an unavailable explicit provider without using another provider', async () => {
    const { web } = await mountWeb({ searchProvider: 'exa' })
    web.registerSearchProvider(makeSearchProvider('exa', unavailable, () => Promise.resolve(searchResult('exa'))))
    web.registerSearchProvider(makeSearchProvider('perplexity', available, () => Promise.resolve(searchResult('perplexity'))))
    await expect(web.search({ query: 'q', provider: 'exa' })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE' }))
  })

  it('throws WEB_PROVIDER_CONFIGURED_MISSING for an unregistered configured id', async () => {
    const { web } = await mountWeb({ searchProvider: 'perplexity' })
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    await expect(web.search({ query: 'q' })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_CONFIGURED_MISSING' }))
  })

  it('throws WEB_PROVIDER_CONFIGURED_UNAVAILABLE for an unusable configured id', async () => {
    const { web } = await mountWeb({ searchProvider: 'exa' })
    web.registerSearchProvider(makeSearchProvider('exa', unavailable, () => Promise.resolve(searchResult('exa'))))
    await expect(web.search({ query: 'q' })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE' }))
  })

  it('does not auto-select a provider when several are registered', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    web.registerSearchProvider(makeSearchProvider('perplexity', available, () => Promise.resolve(searchResult('perplexity'))))
    await expect(web.search({ query: 'q' })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_DEFAULT_MISSING' }))
  })

  it('runs the configured provider even when another usable provider is registered', async () => {
    const { web } = await mountWeb({ searchProvider: 'perplexity' })
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    web.registerSearchProvider(makeSearchProvider('perplexity', available, () => Promise.resolve(searchResult('perplexity'))))
    await expect(web.search({ query: 'q' })).resolves.toMatchObject({ content: 'perplexity' })
  })

  it('uses DSH_WEB_SEARCH_PROVIDER when composition omits searchProvider', async () => {
    process.env.DSH_WEB_SEARCH_PROVIDER = 'exa'
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    web.registerSearchProvider(makeSearchProvider('perplexity', available, () => Promise.resolve(searchResult('perplexity'))))

    await expect(web.search({ query: 'q' })).resolves.toMatchObject({ content: 'exa' })
  })

  it('keeps explicit composition selection ahead of DSH_WEB_SEARCH_PROVIDER', async () => {
    process.env.DSH_WEB_SEARCH_PROVIDER = 'exa'
    const { web } = await mountWeb({ searchProvider: 'perplexity' })
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    web.registerSearchProvider(makeSearchProvider('perplexity', available, () => Promise.resolve(searchResult('perplexity'))))

    await expect(web.search({ query: 'q' })).resolves.toMatchObject({ content: 'perplexity' })
  })

  it('does not fall back when the default provider is unavailable', async () => {
    const { web } = await mountWeb({ searchProvider: 'perplexity' })
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    web.registerSearchProvider(makeSearchProvider('perplexity', unavailable, () => Promise.resolve(searchResult('perplexity'))))
    await expect(web.search({ query: 'q' })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE' }))
  })

  it('runs the selected provider and returns its result', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(
      searchResult('exa', { content: 'answer', sources: [{ url: 'https://a' }] }),
    )))
    const result = await web.search({ query: 'q', provider: 'exa' })
    expect(result.content).toBe('answer')
    expect(result.sources).toEqual([{ url: 'https://a' }])
  })

  it('propagates the abort signal to the provider', async () => {
    const { web } = await mountWeb()
    const seen: (AbortSignal | undefined)[] = []
    web.registerSearchProvider({
      id: 'exa',
      available: () => available,
      search: (_request, signal) => { seen.push(signal); return Promise.resolve(searchResult('exa')) },
    })
    const controller = new AbortController()
    await web.search({ query: 'q', provider: 'exa' }, controller.signal)
    expect(seen[0]).toBe(controller.signal)
  })
})

describe('WebRuntime maxResults enforcement', () => {
  it('truncates sources and sets truncated when a provider over-returns', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa', {
      sources: [{ url: 'https://1' }, { url: 'https://2' }, { url: 'https://3' }],
    }))))
    const result = await web.search({ query: 'q', provider: 'exa', maxResults: 2 })
    expect(result.sources).toHaveLength(2)
    expect(result.truncated).toBe(true)
  })

  it('leaves truncated false when within the bound', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa', {
      sources: [{ url: 'https://1' }],
    }))))
    const result = await web.search({ query: 'q', provider: 'exa', maxResults: 8 })
    expect(result.sources).toHaveLength(1)
    expect(result.truncated).toBe(false)
  })

  it('does not bound when maxResults is omitted', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa', {
      sources: [{ url: 'https://1' }, { url: 'https://2' }],
    }))))
    const result = await web.search({ query: 'q', provider: 'exa' })
    expect(result.sources).toHaveLength(2)
    expect(result.truncated).toBe(false)
  })
})

describe('served results name their provider', () => {
  it('returns a new search result stamped with the serving provider and leaves the provider result untouched', async () => {
    const { web } = await mountWeb({ searchProvider: 'perplexity' })
    const served = Object.freeze(searchResult('perplexity'))
    web.registerSearchProvider(makeSearchProvider('perplexity', available, () => Promise.resolve(served)))

    const result = await web.search({ query: 'q' })

    expect(result).toEqual({ content: 'perplexity', sources: [], truncated: false, provider: 'perplexity' })
    expect(result).not.toBe(served)
    expect(Object.hasOwn(served, 'provider')).toBe(false)
  })

  it('keeps the serving provider on a result the seam capped to maxResults', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(Object.freeze(searchResult('exa', {
      sources: [{ url: 'https://1' }, { url: 'https://2' }, { url: 'https://3' }],
    })))))

    const result = await web.search({ query: 'q', provider: 'exa', maxResults: 2 })

    expect(result).toEqual({
      content: 'exa', sources: [{ url: 'https://1' }, { url: 'https://2' }], truncated: true, provider: 'exa',
    })
  })

  it('names the explicitly requested provider and, without one, the configured default', async () => {
    const { web } = await mountWeb({ searchProvider: 'perplexity' })
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    web.registerSearchProvider(makeSearchProvider('perplexity', available, () => Promise.resolve(searchResult('perplexity'))))

    const explicit = await web.search({ query: 'q', provider: 'exa' })
    const byDefault = await web.search({ query: 'q' })

    expect(explicit.provider).toBe('exa')
    expect(byDefault.provider).toBe('perplexity')
  })

  it('returns a new fetch result stamped with the serving provider', async () => {
    const { web } = await mountWeb()
    const served = Object.freeze(fetchResult('http'))
    web.registerFetchProvider(makeFetchProvider('http', available, served))

    const result = await web.fetch({ url: 'https://example.com', provider: 'http' })

    expect(result).toEqual({
      url: 'https://example.com', statusCode: 200, body: { kind: 'text', content: 'http' }, truncated: false, provider: 'http',
    })
    expect(result).not.toBe(served)
    expect(Object.hasOwn(served, 'provider')).toBe(false)
  })
})

describe('WebRuntime fetch capability', () => {
  it('resolves and runs the fetch provider independently of search', async () => {
    const { web } = await mountWeb()
    web.registerFetchProvider(makeFetchProvider('http', available, fetchResult('http')))
    const result = await web.fetch({ url: 'https://example.com', provider: 'http' })
    expect(result.body.content).toBe('http')
    expect(result.statusCode).toBe(200)
  })

  it('throws WEB_PROVIDER_UNAVAILABLE for fetch when no fetch provider is registered', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    await expect(web.fetch({ url: 'https://example.com' })).rejects.toThrow(
      expect.objectContaining({ code: 'WEB_PROVIDER_DEFAULT_MISSING' }),
    )
  })
})

describe('WebRuntime provider directory', () => {
  it('carries registration metadata into listProviders entries in registration order', async () => {
    const { web } = await mountWeb()
    web.registerSearchProvider({
      ...makeSearchProvider('brave', available, () => Promise.resolve(searchResult('brave'))),
      title: 'Brave Search',
      description: 'Independent index, privacy first.',
    })
    web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    expect(web.listProviders('search')).toEqual([
      { id: 'brave', capabilities: ['search'], available: ['search'], descriptions: { search: 'Independent index, privacy first.' }, title: 'Brave Search' },
      { id: 'exa', capabilities: ['search'], available: ['search'], descriptions: {} },
    ])
  })

  it('emits web/providers-changed on registration and disposal with contained listener failures', async () => {
    const { ctx, web } = await mountWeb()
    const calls: string[] = []
    ctx.on('web/providers-changed', () => { throw new Error('broken listener') })
    ctx.on('web/providers-changed', () => { calls.push('heard') })
    const dispose = web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
    expect(calls).toEqual(['heard'])
    dispose()
    expect(calls).toEqual(['heard', 'heard'])
  })

  it('contains an ASYNC listener rejection instead of leaving it unhandled', async () => {
    const { ctx, web } = await mountWeb()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      // An emit listener may be an async function; its rejection cannot reach
      // the synchronous catch, so it must be contained to a warned failure.
      const rejecting = (): unknown => Promise.reject(new Error('async observer'))
      ctx.on('web/providers-changed', rejecting)
      web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa'))))
      expect(web.listProviders('search').map(provider => provider.id)).toEqual(['exa'])
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(unhandled).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledWith('web: a web/providers-changed listener failed')
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('rethrows the first INVARIANT-coded listener failure after notifying the rest', async () => {
    const { ctx, web } = await mountWeb()
    const later = vi.fn()
    ctx.on('web/providers-changed', () => {
      throw Object.assign(new Error('registry incoherent'), { code: 'INVARIANT' })
    })
    ctx.on('web/providers-changed', later)
    expect(() => web.registerSearchProvider(makeSearchProvider('exa', available, () => Promise.resolve(searchResult('exa')))))
      .toThrow('registry incoherent')
    expect(later).toHaveBeenCalledTimes(1)
  })

  it('registers a fetch provider without metadata and omits the absent keys', async () => {
    const { web } = await mountWeb()
    web.registerFetchProvider(makeFetchProvider('http', available, fetchResult('http')))
    expect(web.listProviders('fetch')).toEqual([{ id: 'http', capabilities: ['fetch'], available: ['fetch'], descriptions: {} }])
  })

  it('lists the capabilities usable right now, read at listing time', async () => {
    const { web } = await mountWeb()
    let keyConfigured = false
    let scrapeEnabled = false
    web.registerProvider({
      id: 'firecrawl',
      search: { available: () => true, search: () => Promise.resolve(searchResult('firecrawl')), description: 'Firecrawl Search.' },
      fetch: { available: () => scrapeEnabled, fetch: () => Promise.resolve(fetchResult('firecrawl')), description: 'Firecrawl Scrape.' },
    })
    web.registerProvider({
      id: 'exa',
      description: 'Exa search.',
      search: { available: () => keyConfigured, search: () => Promise.resolve(searchResult('exa')) },
    })
    const usable = () => web.listProviders().map(provider => [provider.id, provider.available])
    expect(usable()).toEqual([['firecrawl', ['search']], ['exa', []]])
    keyConfigured = true
    scrapeEnabled = true
    expect(usable()).toEqual([['firecrawl', ['fetch', 'search']], ['exa', ['search']]])
    // A capability's own description wins; the aggregate's serves the rest.
    expect(web.listProviders().map(provider => provider.descriptions)).toEqual([
      { search: 'Firecrawl Search.', fetch: 'Firecrawl Scrape.' },
      { search: 'Exa search.' },
    ])
  })

  it('re-lists through the Remote face the settings menus read', async () => {
    const { web } = await mountWeb()
    web.registerFetchProvider({
      ...makeFetchProvider('http', available, fetchResult('http')),
      title: 'Plain HTTP',
      description: 'Direct retrieval without a service.',
    })
    expect(web.listProviders('fetch')).toEqual([{
      id: 'http',
      capabilities: ['fetch'],
      available: ['fetch'],
      descriptions: { fetch: 'Direct retrieval without a service.' },
      title: 'Plain HTTP',
    }])
  })
})

describe('WebError', () => {
  it('is a HarnessError carrying its code', () => {
    const error = new WebError('boom', 'WEB_INVALID_URL')
    expect(error.code).toBe('WEB_INVALID_URL')
    expect(error.name).toBe('WebError')
  })
})
