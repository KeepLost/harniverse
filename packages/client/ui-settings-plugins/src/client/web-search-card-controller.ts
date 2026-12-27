/** Aggregate staged form for the Web selectors and their provider settings. */

import type { IApiClient } from '@deepseek-ai/dsh-client-connection/client'
import { createSnapshotStore, type SettingsScope, type SettingsScopeSnapshot, type SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import {
  CardForm, booleanField, dynamicSelectField, positiveIntegerField, selectField, textField,
  type CardActions, type CardFieldState, type CardShell,
} from './card-form.ts'

/** Provider-neutral selector namespace. */
export const WEB_NS = 'web'
/** DeepSeek provider settings namespace. */
export const WEB_SEARCH_DEEPSEEK_NS = 'web-deepseek-api'
/** Exa provider settings namespace. */
export const WEB_SEARCH_EXA_NS = 'web-search-exa'
/** Perplexity provider settings namespace. */
export const WEB_SEARCH_PERPLEXITY_NS = 'web-search-perplexity'
/** Tavily provider settings namespace. */
export const WEB_SEARCH_TAVILY_NS = 'web-search-tavily'
/** Brave provider settings namespace. */
export const WEB_SEARCH_BRAVE_NS = 'web-search-brave'
/** Kagi provider settings namespace. */
export const WEB_SEARCH_KAGI_NS = 'web-search-kagi'
/** Cloudflare provider settings namespace. */
export const WEB_SEARCH_CLOUDFLARE_NS = 'web-search-cloudflare'
/** Firecrawl provider settings namespace shared by search and fetch. */
export const WEB_FIRECRAWL_NS = 'web-firecrawl'

/** Provider ids accepted by the Web runtime selector. */
export const WEB_SEARCH_PROVIDER_IDS = [
  'deepseek-search-api', 'exa', 'perplexity', 'tavily', 'brave', 'kagi', 'cloudflare', 'firecrawl',
] as const
/** A selectable Web search provider id. */
export type WebSearchProviderId = typeof WEB_SEARCH_PROVIDER_IDS[number]
/** Provider ids accepted by the Web fetch selector. */
export const WEB_FETCH_PROVIDER_IDS = ['http', 'deepseek-fetch-api', 'firecrawl'] as const
/** A selectable Web fetch provider id. */
export type WebFetchProviderId = typeof WEB_FETCH_PROVIDER_IDS[number]

const API_KEY_FIELD = 'apiKey'

/** Live Web selector settings. */
export interface WebSettings { searchProvider?: string; fetchProvider?: string }

/** Live DeepSeek Web search settings. */
export interface DeepSeekWebSearchSettings {
  apiKeyEnv?: string
  baseURL?: string
  count?: number
  sendOriginalQuestion?: boolean
}

/** Live Exa Web search settings. */
export interface ExaWebSearchSettings {
  apiKeyEnv?: string
  baseURL?: string
  searchType?: 'auto' | 'keyword' | 'neural'
  numResults?: number
  highlightsPerResult?: number
}

/** Live Perplexity Web search settings. */
export interface PerplexityWebSearchSettings {
  apiKeyEnv?: string
  baseURL?: string
  model?: string
  maxTokens?: number
  searchRecency?: 'day' | 'week' | 'month' | 'year'
}

/** Live Tavily Web search settings. */
export interface TavilyWebSearchSettings {
  apiKeyEnv?: string
  baseURL?: string
  includeRawContent?: boolean
  maxResults?: number
}

/** Live Brave Web search settings. */
export interface BraveWebSearchSettings {
  apiKeyEnv?: string
  baseURL?: string
  maxResults?: number
}

/** Live Kagi Web search settings. */
export interface KagiWebSearchSettings {
  apiKeyEnv?: string
  baseURL?: string
}

/** Live Cloudflare Web search settings. */
export interface CloudflareWebSearchSettings {
  apiKeyEnv?: string
  accountId?: string
  gatewayId?: string
  engine?: 'ceramic' | 'exa' | 'linkup'
  byokAlias?: string
  baseURL?: string
  snippetMaxChars?: number
}

/** Live Firecrawl Web search and fetch settings. */
export interface FirecrawlWebSearchSettings {
  apiKeyEnv?: string
  baseURL?: string
  includeSearchContent?: boolean
  searchContentMaxChars?: number
  maxChars?: number
  /** Whether Firecrawl's remote Scrape may serve as a fetch route; read live at every selection. */
  enableFetch?: boolean
}

interface CredentialState {
  ref: string
  configured: boolean
  writable: boolean
  generation: number
}

interface ProviderCredentialState extends CardShell {
  apiKey: CardFieldState
  apiKeyConfigured: boolean
  apiKeyWritable: boolean
}

/** Selector form projected into the aggregate card. */
export interface WebSearchSelectorState extends CardShell {
  searchProvider: CardFieldState
  fetchProvider: CardFieldState
  /** Registry-enumerated search providers beyond the first-party set. */
  extraSearchOptions: readonly WebProviderOptionEntry[]
  /** Registry-enumerated fetch providers beyond the first-party set. */
  extraFetchOptions: readonly WebProviderOptionEntry[]
}

/** DeepSeek provider form projected into the aggregate card. */
export interface DeepSeekWebSearchState extends ProviderCredentialState {
  baseURL: CardFieldState
  count: CardFieldState
  sendOriginalQuestion: CardFieldState
}

/** Exa provider form projected into the aggregate card. */
export interface ExaWebSearchState extends ProviderCredentialState {
  baseURL: CardFieldState
  searchType: CardFieldState
  numResults: CardFieldState
  highlightsPerResult: CardFieldState
}

/** Perplexity provider form projected into the aggregate card. */
export interface PerplexityWebSearchState extends ProviderCredentialState {
  baseURL: CardFieldState
  model: CardFieldState
  maxTokens: CardFieldState
  searchRecency: CardFieldState
}

/** Tavily provider form projected into the aggregate card. */
export interface TavilyWebSearchState extends ProviderCredentialState {
  baseURL: CardFieldState
  includeRawContent: CardFieldState
  maxResults: CardFieldState
}

/** Brave provider form projected into the aggregate card. */
export interface BraveWebSearchState extends ProviderCredentialState {
  baseURL: CardFieldState
  maxResults: CardFieldState
}

/** Kagi provider form projected into the aggregate card. */
export interface KagiWebSearchState extends ProviderCredentialState {
  baseURL: CardFieldState
}

/** Cloudflare provider form projected into the aggregate card. */
export interface CloudflareWebSearchState extends ProviderCredentialState {
  accountId: CardFieldState
  gatewayId: CardFieldState
  engine: CardFieldState
  byokAlias: CardFieldState
  baseURL: CardFieldState
  snippetMaxChars: CardFieldState
}

/** Firecrawl provider form projected into the aggregate card. */
export interface FirecrawlWebSearchState extends ProviderCredentialState {
  baseURL: CardFieldState
  includeSearchContent: CardFieldState
  searchContentMaxChars: CardFieldState
  maxChars: CardFieldState
  enableFetch: CardFieldState
}

/** One Host-registered provider the selector menus list beyond the first-party set. */
export interface WebProviderOptionEntry {
  readonly id: string
  readonly title?: string
  readonly description?: string
  readonly capabilities: readonly ('search' | 'fetch')[]
  /** The capabilities the Host reports usable right now, a subset of `capabilities`. */
  readonly available: readonly ('search' | 'fetch')[]
}

/** Host provider registry the selector menus enumerate and re-read on change. */
export interface WebProviderDirectory {
  /** Read the registered providers; rejection keeps the last good listing. */
  list(): Promise<readonly WebProviderOptionEntry[]>
}

/** Complete state rendered by the Web search and fetch cards. */
export interface WebSearchCardState extends CardShell {
  selectedProvider: WebSearchProviderId | undefined
  selectedFetchProvider: WebFetchProviderId | undefined
  /**
   * Whether the Host registry reports the selected fetch provider usable;
   * undefined until a listing arrives, so the first-party menus carry no verdict.
   */
  fetchProviderAvailable: boolean | undefined
  selector: WebSearchSelectorState
  deepseek: DeepSeekWebSearchState
  exa: ExaWebSearchState
  perplexity: PerplexityWebSearchState
  tavily: TavilyWebSearchState
  brave: BraveWebSearchState
  kagi: KagiWebSearchState
  cloudflare: CloudflareWebSearchState
  firecrawl: FirecrawlWebSearchState
}

/** The registration-side face injected into the Web search card. */
export interface WebSearchCardFace extends CardActions {
  hooks: { webSearchCard: SnapshotStore<WebSearchCardState> }
}

/** Settings scopes aggregated by the Web search card. */
export interface WebSearchScopes {
  selector: SettingsScope<WebSettings>
  deepseek: SettingsScope<DeepSeekWebSearchSettings>
  exa: SettingsScope<ExaWebSearchSettings>
  perplexity: SettingsScope<PerplexityWebSearchSettings>
  tavily: SettingsScope<TavilyWebSearchSettings>
  brave: SettingsScope<BraveWebSearchSettings>
  kagi: SettingsScope<KagiWebSearchSettings>
  cloudflare: SettingsScope<CloudflareWebSearchSettings>
  firecrawl: SettingsScope<FirecrawlWebSearchSettings>
}

/** Owns the selector, all provider drafts, and provider credential reads. */
export class WebSearchCardController {
  private readonly selectorForm: CardForm<WebSettings>
  private readonly deepseekForm: CardForm<DeepSeekWebSearchSettings>
  private readonly exaForm: CardForm<ExaWebSearchSettings>
  private readonly perplexityForm: CardForm<PerplexityWebSearchSettings>
  private readonly tavilyForm: CardForm<TavilyWebSearchSettings>
  private readonly braveForm: CardForm<BraveWebSearchSettings>
  private readonly kagiForm: CardForm<KagiWebSearchSettings>
  private readonly cloudflareForm: CardForm<CloudflareWebSearchSettings>
  private readonly firecrawlForm: CardForm<FirecrawlWebSearchSettings>
  private readonly store: SnapshotStore<WebSearchCardState>
  private readonly credentials: Record<WebSearchProviderId, CredentialState> = {
    'deepseek-search-api': credential('DEEPSEEK_API_KEY'),
    exa: credential('EXA_API_KEY'),
    perplexity: credential('PERPLEXITY_API_KEY'),
    tavily: credential('TAVILY_API_KEY'),
    brave: credential('BRAVE_API_KEY'),
    kagi: credential('KAGI_API_KEY'),
    cloudflare: credential('CLOUDFLARE_API_TOKEN'),
    firecrawl: credential('FIRECRAWL_API_KEY'),
  }
  /** Last good Host registry listing; the first-party set renders until one arrives. */
  private directoryEntries: readonly WebProviderOptionEntry[] = []
  private saving = false

  /**
   * @param scopes - the selector and provider settings scopes.
   * @param api - wire face used for write-only provider credentials.
   * @param directory - Host provider registry the selector menus enumerate.
   */
  constructor(
    private readonly scopes: WebSearchScopes,
    private readonly api: Pick<IApiClient, 'credentials'>,
    private readonly directory: WebProviderDirectory,
  ) {
    this.selectorForm = new CardForm(scopes.selector, [
      dynamicSelectField('searchProvider', () => this.acceptedProviderIds('search')),
      dynamicSelectField('fetchProvider', () => this.acceptedProviderIds('fetch')),
    ])
    this.deepseekForm = new CardForm(
      scopes.deepseek,
      [
        textField('baseURL'), positiveIntegerField('count'), booleanField('sendOriginalQuestion'),
      ],
      [{ field: API_KEY_FIELD, write: value => this.writeKey('deepseek-search-api', value) }],
    )
    this.exaForm = new CardForm(
      scopes.exa,
      [
        textField('baseURL'), selectField('searchType', ['auto', 'keyword', 'neural']),
        positiveIntegerField('numResults'), positiveIntegerField('highlightsPerResult'),
      ],
      [{ field: API_KEY_FIELD, write: value => this.writeKey('exa', value) }],
    )
    this.perplexityForm = new CardForm(
      scopes.perplexity,
      [
        textField('baseURL'), textField('model'), positiveIntegerField('maxTokens'),
        selectField('searchRecency', ['day', 'week', 'month', 'year']),
      ],
      [{ field: API_KEY_FIELD, write: value => this.writeKey('perplexity', value) }],
    )
    this.tavilyForm = new CardForm(
      scopes.tavily,
      [
        textField('baseURL'), booleanField('includeRawContent'), positiveIntegerField('maxResults'),
      ],
      [{ field: API_KEY_FIELD, write: value => this.writeKey('tavily', value) }],
    )
    this.braveForm = new CardForm(
      scopes.brave,
      [textField('baseURL'), positiveIntegerField('maxResults')],
      [{ field: API_KEY_FIELD, write: value => this.writeKey('brave', value) }],
    )
    this.kagiForm = new CardForm(
      scopes.kagi,
      [textField('baseURL')],
      [{ field: API_KEY_FIELD, write: value => this.writeKey('kagi', value) }],
    )
    this.cloudflareForm = new CardForm(
      scopes.cloudflare,
      [
        textField('accountId'), textField('gatewayId'),
        selectField('engine', ['ceramic', 'exa', 'linkup']), textField('byokAlias'),
        textField('baseURL'), positiveIntegerField('snippetMaxChars'),
      ],
      [{ field: API_KEY_FIELD, write: value => this.writeKey('cloudflare', value) }],
    )
    this.firecrawlForm = new CardForm(
      scopes.firecrawl,
      [
        textField('baseURL'), booleanField('includeSearchContent'),
        positiveIntegerField('searchContentMaxChars'), positiveIntegerField('maxChars'),
        booleanField('enableFetch'),
      ],
      [{ field: API_KEY_FIELD, write: value => this.writeKey('firecrawl', value) }],
    )

    this.store = createSnapshotStore(this.projection())
    for (const form of this.forms()) form.subscribe(() => { this.publish() })
    for (const provider of WEB_SEARCH_PROVIDER_IDS) {
      this.scope(provider).subscribe(() => { void this.readCredential(provider) })
      void this.readCredential(provider)
    }
    void this.readDirectory()
  }

  /** Re-read the Host provider registry; the menus re-compose from the next publish. */
  providersChanged(): void {
    void this.readDirectory()
  }

  private async readDirectory(): Promise<void> {
    let entries: readonly WebProviderOptionEntry[]
    try {
      entries = await this.directory.list()
    } catch (_directoryUnavailable) {
      // Keep the last good listing; the first-party menus stay usable offline.
      return
    }
    this.directoryEntries = entries
    this.publish()
  }

  /** Registry ids registered for one capability, in registration order. */
  private registeredIds(capability: 'search' | 'fetch'): readonly string[] {
    return this.directoryEntries.flatMap(entry => entry.capabilities.includes(capability) ? [entry.id] : [])
  }

  /** Values the selector accepts: first-party ids plus registry-enumerated ids. */
  private acceptedProviderIds(capability: 'search' | 'fetch'): readonly string[] {
    return [...new Set([
      ...(capability === 'search' ? WEB_SEARCH_PROVIDER_IDS : WEB_FETCH_PROVIDER_IDS),
      ...this.registeredIds(capability),
    ])]
  }

  /**
   * Build the face injected into the card slot.
   * @returns the aggregate snapshot and staged actions.
   */
  inject(): WebSearchCardFace {
    return {
      hooks: { webSearchCard: this.store },
      edit: (address, text) => { this.addressActions(address).edit(addressField(address), text) },
      resetField: (address) => { this.addressActions(address).resetField(addressField(address)) },
      save: () => { void this.save() },
      discard: () => {
        for (const form of this.forms()) form.actions().discard()
      },
    }
  }

  /**
   * Save selector and provider forms in fixed order. Writes are non-transactional:
   * successful forms settle while each failed form retains its own drafts.
   * @returns settlement after the selector and all provider forms have attempted their writes.
   */
  async save(): Promise<void> {
    const shells = this.forms().map(form => form.shell())
    if (this.saving || shells.every(shell => !shell.dirty) || shells.some(shell => shell.invalid)) return
    this.saving = true
    this.publish()
    try {
      for (const form of this.forms()) await form.save()
    } finally {
      this.saving = false
      this.publish()
    }
  }

  /**
   * Refresh providers currently addressing a changed credential reference.
   * @param ref - credential reference reported by the Host.
   */
  refreshCredential(ref: string): void {
    for (const provider of WEB_SEARCH_PROVIDER_IDS) {
      if (this.ref(provider) === ref) void this.readCredential(provider)
    }
  }

  private projection(): WebSearchCardState {
    const selector = this.selectorState()
    const selectedProvider = providerId(selector.searchProvider.text)
    const selectedFetchProvider = fetchProviderId(selector.fetchProvider.text)
    const deepseek = this.deepseekState()
    const exa = this.exaState()
    const perplexity = this.perplexityState()
    const tavily = this.tavilyState()
    const brave = this.braveState()
    const kagi = this.kagiState()
    const cloudflare = this.cloudflareState()
    const firecrawl = this.firecrawlState()
    // A registry-enumerated selection owns no first-party form; only the
    // selector addresses it, so no detail pane projects for it.
    const selected = selectedProvider === undefined ? undefined
      : selectedProvider === 'deepseek-search-api'
        ? deepseek
        : selectedProvider === 'exa' ? exa
          : selectedProvider === 'perplexity' ? perplexity
            : selectedProvider === 'tavily' ? tavily
              : selectedProvider === 'brave' ? brave
                : selectedProvider === 'kagi' ? kagi
                  : selectedProvider === 'cloudflare' ? cloudflare : firecrawl
    // The fetch card edits the selected fetch provider's vendor form; `http`
    // owns no settings section.
    const fetchForm = selectedFetchProvider === 'deepseek-fetch-api' ? deepseek
      : selectedFetchProvider === 'firecrawl' ? firecrawl : undefined
    const selectedProviders = [
      ...selected !== undefined ? [selected] : [],
      ...fetchForm !== undefined && fetchForm !== selected ? [fetchForm] : [],
    ]
    const forms = [selector, deepseek, exa, perplexity, tavily, brave, kagi, cloudflare, firecrawl]
    return {
      available: selector.available,
      writable: selector.writable || selectedProviders.some(provider => (
        provider.available && (provider.writable || provider.apiKeyWritable)
      )),
      dirty: forms.some(form => form.dirty),
      invalid: forms.some(form => form.invalid),
      saving: this.saving,
      failed: forms.some(form => form.failed),
      selectedProvider,
      selectedFetchProvider,
      fetchProviderAvailable: this.fetchProviderUsable(selectedFetchProvider),
      selector,
      deepseek,
      exa,
      perplexity,
      tavily,
      brave,
      kagi,
      cloudflare,
      firecrawl,
    }
  }

  private selectorState(): WebSearchSelectorState {
    const extra = (capability: 'search' | 'fetch'): readonly WebProviderOptionEntry[] => {
      const firstParty: readonly string[] = capability === 'search' ? WEB_SEARCH_PROVIDER_IDS : WEB_FETCH_PROVIDER_IDS
      return this.directoryEntries.flatMap(entry =>
        entry.capabilities.includes(capability) && !firstParty.includes(entry.id) ? [entry] : [])
    }
    return {
      ...this.selectorForm.shell(),
      searchProvider: this.selectorForm.field('searchProvider'),
      fetchProvider: this.selectorForm.field('fetchProvider'),
      extraSearchOptions: extra('search'),
      extraFetchOptions: extra('fetch'),
    }
  }

  private deepseekState(): DeepSeekWebSearchState {
    return {
      ...this.providerShell('deepseek-search-api', this.deepseekForm),
      baseURL: this.deepseekForm.field('baseURL'),
      count: this.deepseekForm.field('count'),
      sendOriginalQuestion: this.deepseekForm.field('sendOriginalQuestion'),
    }
  }

  private exaState(): ExaWebSearchState {
    return {
      ...this.providerShell('exa', this.exaForm),
      baseURL: this.exaForm.field('baseURL'),
      searchType: this.exaForm.field('searchType'),
      numResults: this.exaForm.field('numResults'),
      highlightsPerResult: this.exaForm.field('highlightsPerResult'),
    }
  }

  private perplexityState(): PerplexityWebSearchState {
    return {
      ...this.providerShell('perplexity', this.perplexityForm),
      baseURL: this.perplexityForm.field('baseURL'),
      model: this.perplexityForm.field('model'),
      maxTokens: this.perplexityForm.field('maxTokens'),
      searchRecency: this.perplexityForm.field('searchRecency'),
    }
  }

  private tavilyState(): TavilyWebSearchState {
    return {
      ...this.providerShell('tavily', this.tavilyForm),
      baseURL: this.tavilyForm.field('baseURL'),
      includeRawContent: this.tavilyForm.field('includeRawContent'),
      maxResults: this.tavilyForm.field('maxResults'),
    }
  }

  private braveState(): BraveWebSearchState {
    return {
      ...this.providerShell('brave', this.braveForm),
      baseURL: this.braveForm.field('baseURL'),
      maxResults: this.braveForm.field('maxResults'),
    }
  }

  private kagiState(): KagiWebSearchState {
    return {
      ...this.providerShell('kagi', this.kagiForm),
      baseURL: this.kagiForm.field('baseURL'),
    }
  }

  private cloudflareState(): CloudflareWebSearchState {
    return {
      ...this.providerShell('cloudflare', this.cloudflareForm),
      accountId: this.cloudflareForm.field('accountId'),
      gatewayId: this.cloudflareForm.field('gatewayId'),
      engine: this.cloudflareForm.field('engine'),
      byokAlias: this.cloudflareForm.field('byokAlias'),
      baseURL: this.cloudflareForm.field('baseURL'),
      snippetMaxChars: this.cloudflareForm.field('snippetMaxChars'),
    }
  }

  private firecrawlState(): FirecrawlWebSearchState {
    return {
      ...this.providerShell('firecrawl', this.firecrawlForm),
      baseURL: this.firecrawlForm.field('baseURL'),
      includeSearchContent: this.firecrawlForm.field('includeSearchContent'),
      searchContentMaxChars: this.firecrawlForm.field('searchContentMaxChars'),
      maxChars: this.firecrawlForm.field('maxChars'),
      enableFetch: this.firecrawlForm.field('enableFetch'),
    }
  }

  /**
   * The Host registry's verdict on the selected fetch provider. A listing that
   * carries the provider answers through its usable capabilities; a listing
   * that omits it says it is not usable; no listing yet says nothing.
   */
  private fetchProviderUsable(selected: WebFetchProviderId | undefined): boolean | undefined {
    if (this.directoryEntries.length === 0) return undefined
    return this.directoryEntries
      .find(entry => entry.id === selected)?.available.includes('fetch') ?? false
  }

  private providerShell<T>(provider: WebSearchProviderId, form: CardForm<T>): ProviderCredentialState {
    const state = this.credentials[provider]
    return {
      ...form.shell(),
      apiKey: form.field(API_KEY_FIELD),
      apiKeyConfigured: state.configured,
      apiKeyWritable: state.writable,
    }
  }

  private forms(): readonly [
    CardForm<WebSettings>, CardForm<DeepSeekWebSearchSettings>,
    CardForm<ExaWebSearchSettings>, CardForm<PerplexityWebSearchSettings>,
    CardForm<TavilyWebSearchSettings>, CardForm<BraveWebSearchSettings>,
    CardForm<KagiWebSearchSettings>, CardForm<CloudflareWebSearchSettings>,
    CardForm<FirecrawlWebSearchSettings>,
  ] {
    return [
      this.selectorForm, this.deepseekForm, this.exaForm, this.perplexityForm,
      this.tavilyForm, this.braveForm, this.kagiForm, this.cloudflareForm, this.firecrawlForm,
    ]
  }

  private addressActions(address: string): CardActions {
    const prefix = addressPrefix(address)
    if (prefix === 'selector') return this.selectorForm.actions()
    if (prefix === 'deepseek') return this.deepseekForm.actions()
    if (prefix === 'exa') return this.exaForm.actions()
    if (prefix === 'perplexity') return this.perplexityForm.actions()
    if (prefix === 'tavily') return this.tavilyForm.actions()
    if (prefix === 'brave') return this.braveForm.actions()
    if (prefix === 'kagi') return this.kagiForm.actions()
    if (prefix === 'cloudflare') return this.cloudflareForm.actions()
    if (prefix === 'firecrawl') return this.firecrawlForm.actions()
    throw new Error(`web search card has no form ${prefix}`)
  }

  private scope(provider: WebSearchProviderId): SettingsScope<{ apiKeyEnv?: string }> {
    if (provider === 'deepseek-search-api') {
      return this.scopes.deepseek
    }
    if (provider === 'exa') return this.scopes.exa
    if (provider === 'perplexity') return this.scopes.perplexity
    if (provider === 'tavily') return this.scopes.tavily
    if (provider === 'brave') return this.scopes.brave
    if (provider === 'kagi') return this.scopes.kagi
    if (provider === 'cloudflare') return this.scopes.cloudflare
    return this.scopes.firecrawl
  }

  private ref(provider: WebSearchProviderId): string {
    return refOf(this.scope(provider).getSnapshot(), defaultRef(provider))
  }

  /**
   * Read one provider's credential status from the Host.
   *
   * Only the latest read of a provider publishes, so a newer status is never
   * overwritten. A superseded read still answers its caller: it describes the
   * same reference as stored after whatever write prompted it, which is what
   * a key write needs to learn.
   * @param provider - the provider whose current reference is read.
   * @returns whether the reference is configured per this read; false when the read failed.
   */
  private async readCredential(provider: WebSearchProviderId): Promise<boolean> {
    const ref = this.ref(provider)
    const previous = this.credentials[provider]
    const generation = previous.generation + 1
    this.credentials[provider] = {
      ref,
      configured: previous.ref === ref ? previous.configured : false,
      writable: previous.ref === ref ? previous.writable : true,
      generation,
    }
    if (previous.ref !== ref) this.publish()

    let response: Awaited<ReturnType<IApiClient['credentials']['describe']>>
    try {
      response = await this.api.credentials.describe({ refs: [ref] })
    } catch (_credentialReadFailure) {
      return false
    }
    const view = response.result.ok ? response.result.value.credentials[ref] : undefined
    const current = this.credentials[provider]
    if (response.result.ok && current.generation === generation && current.ref === ref && this.ref(provider) === ref) {
      this.credentials[provider] = {
        ref,
        configured: view?.configured ?? false,
        writable: view?.writable ?? true,
        generation,
      }
      this.publish()
    }
    return view?.configured === true
  }

  /**
   * Write one provider's key, then read back whether the Host holds it.
   * @param provider - the provider whose current reference receives the key.
   * @param value - the staged key text.
   * @returns whether the Host accepted the write and reports the reference configured.
   */
  private async writeKey(provider: WebSearchProviderId, value: string): Promise<boolean> {
    const ref = this.ref(provider)
    let accepted = false
    try {
      const response = await this.api.credentials.set({ ref, value })
      accepted = response.result.ok
    } catch (_credentialWriteFailure) {
      // A refresh still publishes the authoritative status after transport failure.
    }
    const configured = await this.readCredential(provider)
    return accepted && configured && this.ref(provider) === ref
  }

  private publish(): void {
    this.store.set(this.projection())
  }
}

function credential(ref: string): CredentialState {
  return { ref, configured: false, writable: true, generation: 0 }
}

function defaultRef(provider: WebSearchProviderId): string {
  if (provider === 'deepseek-search-api') return 'DEEPSEEK_API_KEY'
  if (provider === 'exa') return 'EXA_API_KEY'
  if (provider === 'perplexity') return 'PERPLEXITY_API_KEY'
  if (provider === 'tavily') return 'TAVILY_API_KEY'
  if (provider === 'brave') return 'BRAVE_API_KEY'
  if (provider === 'kagi') return 'KAGI_API_KEY'
  if (provider === 'cloudflare') return 'CLOUDFLARE_API_TOKEN'
  return 'FIRECRAWL_API_KEY'
}

function refOf(snapshot: SettingsScopeSnapshot<{ apiKeyEnv?: string }>, fallback: string): string {
  const declared = snapshot.value?.apiKeyEnv
  return declared !== undefined && declared.length > 0 ? declared : fallback
}

function providerId(value: string): WebSearchProviderId | undefined {
  const firstParty = WEB_SEARCH_PROVIDER_IDS.find(provider => provider === value)
  if (firstParty !== undefined) return firstParty
  // An empty draft falls back to the first-party default; any concrete id the
  // first-party set does not contain — registered or stale — addresses no
  // first-party form, and the menu keeps it visible for re-selection.
  return value === '' ? 'deepseek-search-api' : undefined
}

function fetchProviderId(value: string): WebFetchProviderId | undefined {
  const firstParty = WEB_FETCH_PROVIDER_IDS.find(provider => provider === value)
  if (firstParty !== undefined) return firstParty
  return value === '' ? 'http' : undefined
}

function addressPrefix(address: string): string {
  const separator = address.indexOf('.')
  if (separator <= 0 || separator === address.length - 1) {
    throw new Error(`web search field address is ambiguous: ${address}`)
  }
  return address.slice(0, separator)
}

function addressField(address: string): string {
  addressPrefix(address)
  return address.slice(address.indexOf('.') + 1)
}
