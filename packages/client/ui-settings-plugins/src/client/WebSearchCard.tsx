/** Pure presentation for the Web search selector and the selected search provider's search fields. */

import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { SelectField } from './fields.tsx'
import { PluginCard } from './PluginCard.tsx'
import type {
  BraveWebSearchState, CloudflareWebSearchState, DeepSeekWebSearchState, ExaWebSearchState,
  FirecrawlWebSearchState, KagiWebSearchState, PerplexityWebSearchState,
  TavilyWebSearchState, WebSearchCardFace, WebSearchCardState,
} from './web-search-card-controller.ts'
import type { Edit, Reset, T } from './web-card-fields.tsx'
import {
  fieldFrame, ProviderBoolean, ProviderSecret, ProviderUnavailable, ProviderValue, withRegistryOptions,
} from './web-card-fields.tsx'
import type {} from './slot-contract.ts'

/** Props the renderer binds for the Web search card. */
export type WebSearchCardProps =
  PropsRuntime<'settings.plugin.item'>
  & PropsLocale<'settings.plugins'>
  & InjectFace<WebSearchCardFace>

/**
 * Render the search selector and only the selected search provider's search
 * controls; fetch controls belong to the Web fetch card over the same state.
 * @param props - locale copy, aggregate snapshot, and staged form actions.
 * @returns the Web search card.
 */
export function WebSearchCard(props: WebSearchCardProps) {
  const { t } = props
  const state = props.useWebSearchCard(snapshot => snapshot)
  return (
    <PluginCard
      t={t}
      titleKey="webSearchTitle"
      descriptionKey="webSearchDescription"
      state={state}
      onSave={props.save}
      onDiscard={props.discard}
    >
      <SelectField
        {...fieldFrame(t)}
        id="plugin-config-web-search-provider"
        label={t('webSearchProvider')}
        hint={t('webSearchProviderHint')}
        disabled={!state.selector.writable}
        {...state.selector.searchProvider}
        options={withRegistryOptions([
          { value: 'deepseek-search-api', label: t('webSearchProviderDeepSeek') },
          { value: 'exa', label: t('webSearchProviderExa') },
          { value: 'perplexity', label: t('webSearchProviderPerplexity') },
          { value: 'tavily', label: t('webSearchProviderTavily') },
          { value: 'brave', label: t('webSearchProviderBrave') },
          { value: 'kagi', label: t('webSearchProviderKagi') },
          { value: 'cloudflare', label: t('webSearchProviderCloudflare') },
          { value: 'firecrawl', label: t('webSearchProviderFirecrawl') },
        ], state.selector.extraSearchOptions, state.selector.searchProvider.text)}
        onEdit={(text) => { props.edit('selector.searchProvider', text) }}
        onReset={() => { props.resetField('selector.searchProvider') }}
      />
      <SearchProviderFields t={t} state={state} edit={props.edit} reset={props.resetField} />
    </PluginCard>
  )
}

function SearchProviderFields(props: { t: T; state: WebSearchCardState; edit: Edit; reset: Reset }) {
  // A registry-enumerated provider owns its own configuration; this card
  // stages only the selection, so no detail pane renders for it.
  if (props.state.selectedProvider === undefined) return null
  if (props.state.selectedProvider === 'deepseek-search-api') {
    return <DeepSeekFields t={props.t} state={props.state.deepseek} edit={props.edit} reset={props.reset} />
  }
  if (props.state.selectedProvider === 'exa') {
    return <ExaFields t={props.t} state={props.state.exa} edit={props.edit} reset={props.reset} />
  }
  if (props.state.selectedProvider === 'perplexity') {
    return <PerplexityFields t={props.t} state={props.state.perplexity} edit={props.edit} reset={props.reset} />
  }
  if (props.state.selectedProvider === 'tavily') {
    return <TavilyFields t={props.t} state={props.state.tavily} edit={props.edit} reset={props.reset} />
  }
  if (props.state.selectedProvider === 'brave') {
    return <BraveFields t={props.t} state={props.state.brave} edit={props.edit} reset={props.reset} />
  }
  if (props.state.selectedProvider === 'kagi') {
    return <KagiFields t={props.t} state={props.state.kagi} edit={props.edit} reset={props.reset} />
  }
  if (props.state.selectedProvider === 'cloudflare') {
    return <CloudflareFields t={props.t} state={props.state.cloudflare} edit={props.edit} reset={props.reset} />
  }
  return <FirecrawlFields t={props.t} state={props.state.firecrawl} edit={props.edit} reset={props.reset} />
}

function DeepSeekFields(props: { t: T; state: DeepSeekWebSearchState; edit: Edit; reset: Reset }) {
  if (!props.state.available) return <ProviderUnavailable t={props.t} />
  const common = { t: props.t, disabled: !props.state.writable, edit: props.edit, reset: props.reset }
  return (
    <>
      <ProviderSecret
        t={props.t} id="plugin-config-web-search-deepseek-key"
        label="webSearchDeepSeekApiKey" state={props.state}
        address="deepseek.apiKey" edit={props.edit}
      />
      <ProviderValue {...common} id="plugin-config-web-search-deepseek-base-url" label="webSearchBaseUrl" hint="webSearchDeepSeekBaseUrlHint" state={props.state.baseURL} address="deepseek.baseURL" />
      <ProviderValue {...common} numeric id="plugin-config-web-search-deepseek-count" label="webSearchDeepSeekCount" hint="webSearchDeepSeekCountHint" state={props.state.count} address="deepseek.count" />
      <ProviderBoolean {...common} id="plugin-config-web-search-deepseek-original-question" label="webSearchDeepSeekOriginalQuestion" hint="webSearchDeepSeekOriginalQuestionHint" state={props.state.sendOriginalQuestion} address="deepseek.sendOriginalQuestion" />
    </>
  )
}

function ExaFields(props: { t: T; state: ExaWebSearchState; edit: Edit; reset: Reset }) {
  if (!props.state.available) return <ProviderUnavailable t={props.t} />
  const common = { t: props.t, disabled: !props.state.writable, edit: props.edit, reset: props.reset }
  return (
    <>
      <ProviderSecret
        t={props.t} id="plugin-config-web-search-exa-key"
        label="webSearchExaApiKey" state={props.state}
        address="exa.apiKey" edit={props.edit}
      />
      <ProviderValue {...common} id="plugin-config-web-search-exa-base-url" label="webSearchBaseUrl" hint="webSearchBaseUrlHint" state={props.state.baseURL} address="exa.baseURL" />
      <SelectField
        {...fieldFrame(props.t)}
        id="plugin-config-web-search-exa-search-type"
        label={props.t('webSearchExaSearchType')}
        hint={props.t('webSearchExaSearchTypeHint')}
        disabled={!props.state.writable}
        {...props.state.searchType}
        options={[
          { value: 'auto', label: props.t('webSearchExaSearchTypeAuto') },
          { value: 'keyword', label: props.t('webSearchExaSearchTypeKeyword') },
          { value: 'neural', label: props.t('webSearchExaSearchTypeNeural') },
        ]}
        onEdit={(text) => { props.edit('exa.searchType', text) }}
        onReset={() => { props.reset('exa.searchType') }}
      />
      <ProviderValue {...common} numeric id="plugin-config-web-search-exa-num-results" label="webSearchExaNumResults" hint="webSearchExaNumResultsHint" state={props.state.numResults} address="exa.numResults" />
      <ProviderValue {...common} numeric id="plugin-config-web-search-exa-highlights" label="webSearchExaHighlightsPerResult" hint="webSearchExaHighlightsPerResultHint" state={props.state.highlightsPerResult} address="exa.highlightsPerResult" />
    </>
  )
}

function PerplexityFields(props: { t: T; state: PerplexityWebSearchState; edit: Edit; reset: Reset }) {
  if (!props.state.available) return <ProviderUnavailable t={props.t} />
  const common = { t: props.t, disabled: !props.state.writable, edit: props.edit, reset: props.reset }
  return (
    <>
      <ProviderSecret
        t={props.t} id="plugin-config-web-search-perplexity-key"
        label="webSearchPerplexityApiKey" state={props.state}
        address="perplexity.apiKey" edit={props.edit}
      />
      <ProviderValue {...common} id="plugin-config-web-search-perplexity-base-url" label="webSearchBaseUrl" hint="webSearchBaseUrlHint" state={props.state.baseURL} address="perplexity.baseURL" />
      <ProviderValue {...common} id="plugin-config-web-search-perplexity-model" label="webSearchPerplexityModel" hint="webSearchPerplexityModelHint" state={props.state.model} address="perplexity.model" />
      <ProviderValue {...common} numeric id="plugin-config-web-search-perplexity-max-tokens" label="webSearchPerplexityMaxTokens" hint="webSearchPerplexityMaxTokensHint" state={props.state.maxTokens} address="perplexity.maxTokens" />
      <SelectField
        {...fieldFrame(props.t)}
        id="plugin-config-web-search-perplexity-recency"
        label={props.t('webSearchPerplexitySearchRecency')}
        hint={props.t('webSearchPerplexitySearchRecencyHint')}
        disabled={!props.state.writable}
        {...props.state.searchRecency}
        options={[
          { value: '', label: props.t('webSearchPerplexitySearchRecencyAny') },
          { value: 'day', label: props.t('webSearchPerplexitySearchRecencyDay') },
          { value: 'week', label: props.t('webSearchPerplexitySearchRecencyWeek') },
          { value: 'month', label: props.t('webSearchPerplexitySearchRecencyMonth') },
          { value: 'year', label: props.t('webSearchPerplexitySearchRecencyYear') },
        ]}
        onEdit={(text) => { props.edit('perplexity.searchRecency', text) }}
        onReset={() => { props.reset('perplexity.searchRecency') }}
      />
    </>
  )
}

function TavilyFields(props: { t: T; state: TavilyWebSearchState; edit: Edit; reset: Reset }) {
  if (!props.state.available) return <ProviderUnavailable t={props.t} />
  const common = { t: props.t, disabled: !props.state.writable, edit: props.edit, reset: props.reset }
  return (
    <>
      <ProviderSecret
        t={props.t} id="plugin-config-web-search-tavily-key"
        label="webSearchTavilyApiKey" state={props.state}
        address="tavily.apiKey" edit={props.edit}
      />
      <ProviderValue {...common} id="plugin-config-web-search-tavily-base-url" label="webSearchBaseUrl" hint="webSearchBaseUrlHint" state={props.state.baseURL} address="tavily.baseURL" />
      <ProviderBoolean {...common} id="plugin-config-web-search-tavily-raw-content" label="webSearchTavilyIncludeRawContent" hint="webSearchTavilyIncludeRawContentHint" state={props.state.includeRawContent} address="tavily.includeRawContent" />
      <ProviderValue {...common} numeric id="plugin-config-web-search-tavily-max-results" label="webSearchTavilyMaxResults" hint="webSearchTavilyMaxResultsHint" state={props.state.maxResults} address="tavily.maxResults" />
    </>
  )
}

function BraveFields(props: { t: T; state: BraveWebSearchState; edit: Edit; reset: Reset }) {
  if (!props.state.available) return <ProviderUnavailable t={props.t} />
  const common = { t: props.t, disabled: !props.state.writable, edit: props.edit, reset: props.reset }
  return (
    <>
      <ProviderSecret
        t={props.t} id="plugin-config-web-search-brave-key"
        label="webSearchBraveApiKey" state={props.state}
        address="brave.apiKey" edit={props.edit}
      />
      <ProviderValue {...common} id="plugin-config-web-search-brave-base-url" label="webSearchBaseUrl" hint="webSearchBaseUrlHint" state={props.state.baseURL} address="brave.baseURL" />
      <ProviderValue {...common} numeric id="plugin-config-web-search-brave-max-results" label="webSearchBraveMaxResults" hint="webSearchBraveMaxResultsHint" state={props.state.maxResults} address="brave.maxResults" />
    </>
  )
}

function KagiFields(props: { t: T; state: KagiWebSearchState; edit: Edit; reset: Reset }) {
  if (!props.state.available) return <ProviderUnavailable t={props.t} />
  return (
    <>
      <ProviderSecret
        t={props.t} id="plugin-config-web-search-kagi-key"
        label="webSearchKagiApiKey" state={props.state}
        address="kagi.apiKey" edit={props.edit}
      />
      <ProviderValue
        t={props.t} disabled={!props.state.writable} edit={props.edit} reset={props.reset}
        id="plugin-config-web-search-kagi-base-url" label="webSearchBaseUrl" hint="webSearchBaseUrlHint"
        state={props.state.baseURL} address="kagi.baseURL"
      />
    </>
  )
}

function CloudflareFields(props: { t: T; state: CloudflareWebSearchState; edit: Edit; reset: Reset }) {
  if (!props.state.available) return <ProviderUnavailable t={props.t} />
  const common = { t: props.t, disabled: !props.state.writable, edit: props.edit, reset: props.reset }
  return (
    <>
      <ProviderSecret
        t={props.t} id="plugin-config-web-search-cloudflare-key"
        label="webSearchCloudflareApiKey" state={props.state}
        address="cloudflare.apiKey" edit={props.edit}
      />
      <ProviderValue {...common} id="plugin-config-web-search-cloudflare-account-id" label="webSearchCloudflareAccountId" hint="webSearchCloudflareAccountIdHint" state={props.state.accountId} address="cloudflare.accountId" />
      <ProviderValue {...common} id="plugin-config-web-search-cloudflare-gateway-id" label="webSearchCloudflareGatewayId" hint="webSearchCloudflareGatewayIdHint" state={props.state.gatewayId} address="cloudflare.gatewayId" />
      <SelectField
        {...fieldFrame(props.t)}
        id="plugin-config-web-search-cloudflare-engine"
        label={props.t('webSearchCloudflareEngine')}
        hint={props.t('webSearchCloudflareEngineHint')}
        disabled={!props.state.writable}
        {...props.state.engine}
        options={[
          { value: 'ceramic', label: 'Ceramic.ai' },
          { value: 'exa', label: 'Exa' },
          { value: 'linkup', label: 'Linkup' },
        ]}
        onEdit={(text) => { props.edit('cloudflare.engine', text) }}
        onReset={() => { props.reset('cloudflare.engine') }}
      />
      <ProviderValue {...common} id="plugin-config-web-search-cloudflare-byok-alias" label="webSearchCloudflareByokAlias" hint="webSearchCloudflareByokAliasHint" state={props.state.byokAlias} address="cloudflare.byokAlias" />
      <ProviderValue {...common} id="plugin-config-web-search-cloudflare-base-url" label="webSearchBaseUrl" hint="webSearchBaseUrlHint" state={props.state.baseURL} address="cloudflare.baseURL" />
      <ProviderValue {...common} numeric id="plugin-config-web-search-cloudflare-snippet-max-chars" label="webSearchCloudflareSnippetMaxChars" hint="webSearchCloudflareSnippetMaxCharsHint" state={props.state.snippetMaxChars} address="cloudflare.snippetMaxChars" />
    </>
  )
}
function FirecrawlFields(props: { t: T; state: FirecrawlWebSearchState; edit: Edit; reset: Reset }) {
  if (!props.state.available) return <ProviderUnavailable t={props.t} />
  const common = { t: props.t, disabled: !props.state.writable, edit: props.edit, reset: props.reset }
  return (
    <>
      <ProviderSecret
        t={props.t} id="plugin-config-web-search-firecrawl-key"
        label="webSearchFirecrawlApiKey" state={props.state}
        address="firecrawl.apiKey" edit={props.edit}
      />
      <ProviderValue {...common} id="plugin-config-web-search-firecrawl-base-url" label="webSearchBaseUrl" hint="webSearchBaseUrlHint" state={props.state.baseURL} address="firecrawl.baseURL" />
      <ProviderBoolean {...common} id="plugin-config-web-search-firecrawl-search-content" label="webSearchFirecrawlIncludeSearchContent" hint="webSearchFirecrawlIncludeSearchContentHint" state={props.state.includeSearchContent} address="firecrawl.includeSearchContent" />
      <ProviderValue {...common} numeric id="plugin-config-web-search-firecrawl-search-content-max-chars" label="webSearchFirecrawlSearchContentMaxChars" hint="webSearchFirecrawlSearchContentMaxCharsHint" state={props.state.searchContentMaxChars} address="firecrawl.searchContentMaxChars" />
    </>
  )
}
