/** Pure presentation for the Web fetch selector and the selected fetch provider's fetch fields. */

import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { SelectField } from './fields.tsx'
import { PluginCard } from './PluginCard.tsx'
import type {
  DeepSeekWebSearchState, FirecrawlWebSearchState, WebSearchCardFace, WebSearchCardState,
} from './web-search-card-controller.ts'
import type { Edit, Reset, T } from './web-card-fields.tsx'
import {
  fieldFrame, ProviderBoolean, ProviderSecret, ProviderUnavailable, ProviderValue, withRegistryOptions,
} from './web-card-fields.tsx'
import type {} from './slot-contract.ts'

/** Props the renderer binds for the Web fetch card; the same face the search card reads. */
export type WebFetchCardProps =
  PropsRuntime<'settings.plugin.item'>
  & PropsLocale<'settings.plugins'>
  & InjectFace<WebSearchCardFace>

/**
 * Render the fetch selector and only the selected fetch provider's controls
 * over the state the search card shares: one staged form, one Save.
 * @param props - locale copy, aggregate snapshot, and staged form actions.
 * @returns the Web fetch card.
 */
export function WebFetchCard(props: WebFetchCardProps) {
  const { t } = props
  const state = props.useWebSearchCard(snapshot => snapshot)
  return (
    <PluginCard
      t={t}
      titleKey="webFetchTitle"
      descriptionKey="webFetchDescription"
      state={state}
      onSave={props.save}
      onDiscard={props.discard}
    >
      <SelectField
        {...fieldFrame(t)}
        id="plugin-config-web-fetch-provider"
        label={t('webSearchFetchProvider')}
        hint={t('webSearchFetchProviderHint')}
        disabled={!state.selector.writable}
        {...state.selector.fetchProvider}
        options={withRegistryOptions([
          { value: 'http', label: t('webSearchFetchProviderHttp') },
          { value: 'deepseek-fetch-api', label: t('webSearchFetchProviderDeepSeek') },
          { value: 'firecrawl', label: t('webSearchFetchProviderFirecrawl') },
        ], state.selector.extraFetchOptions, state.selector.fetchProvider.text)}
        onEdit={(text) => { props.edit('selector.fetchProvider', text) }}
        onReset={() => { props.resetField('selector.fetchProvider') }}
      />
      {state.fetchProviderAvailable === false
        ? <p role="status">{t('webFetchProviderUnavailable')}</p>
        : null}
      <FetchProviderFields t={t} state={state} edit={props.edit} reset={props.resetField} />
    </PluginCard>
  )
}

function FetchProviderFields(props: { t: T; state: WebSearchCardState; edit: Edit; reset: Reset }) {
  // The direct provider owns no live settings section, and a registry-enumerated
  // provider owns its own configuration; neither renders a detail pane.
  if (props.state.selectedFetchProvider === 'http') return <p>{props.t('webFetchHttpNote')}</p>
  if (props.state.selectedFetchProvider === 'deepseek-fetch-api') {
    return <DeepSeekFetchFields t={props.t} state={props.state.deepseek} edit={props.edit} reset={props.reset} />
  }
  if (props.state.selectedFetchProvider === 'firecrawl') {
    return <FirecrawlFetchFields t={props.t} state={props.state.firecrawl} edit={props.edit} reset={props.reset} />
  }
  return null
}

function DeepSeekFetchFields(props: { t: T; state: DeepSeekWebSearchState; edit: Edit; reset: Reset }) {
  if (!props.state.available) return <ProviderUnavailable t={props.t} />
  return (
    <>
      <ProviderSecret
        t={props.t} id="plugin-config-web-fetch-deepseek-key"
        label="webSearchDeepSeekApiKey" state={props.state}
        address="deepseek.apiKey" edit={props.edit}
      />
      <ProviderValue
        t={props.t} disabled={!props.state.writable} edit={props.edit} reset={props.reset}
        id="plugin-config-web-fetch-deepseek-base-url" label="webSearchBaseUrl" hint="webSearchDeepSeekBaseUrlHint"
        state={props.state.baseURL} address="deepseek.baseURL"
      />
    </>
  )
}

function FirecrawlFetchFields(props: { t: T; state: FirecrawlWebSearchState; edit: Edit; reset: Reset }) {
  if (!props.state.available) return <ProviderUnavailable t={props.t} />
  const common = { t: props.t, disabled: !props.state.writable, edit: props.edit, reset: props.reset }
  return (
    <>
      <ProviderSecret
        t={props.t} id="plugin-config-web-fetch-firecrawl-key"
        label="webSearchFirecrawlApiKey" state={props.state}
        address="firecrawl.apiKey" edit={props.edit}
      />
      <ProviderValue {...common} id="plugin-config-web-fetch-firecrawl-base-url" label="webSearchBaseUrl" hint="webSearchBaseUrlHint" state={props.state.baseURL} address="firecrawl.baseURL" />
      <ProviderValue {...common} numeric id="plugin-config-web-fetch-firecrawl-max-chars" label="webSearchFirecrawlMaxChars" hint="webSearchFirecrawlMaxCharsHint" state={props.state.maxChars} address="firecrawl.maxChars" />
      <ProviderBoolean {...common} id="plugin-config-web-fetch-firecrawl-enable" label="webFetchFirecrawlEnable" hint="webFetchFirecrawlEnableHint" state={props.state.enableFetch} address="firecrawl.enableFetch" />
    </>
  )
}
