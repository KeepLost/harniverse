/** Controls and option plumbing shared by the Web search and fetch cards. */

import type { CardFieldState } from './card-form.ts'
import { SecretField, SelectField, ValueField } from './fields.tsx'
import type { PluginsSettingsLocaleKey } from './locales.ts'
import type { WebProviderOptionEntry } from './web-search-card-controller.ts'

export type T = (key: PluginsSettingsLocaleKey) => string
export type Edit = (address: string, text: string) => void
export type Reset = (address: string) => void

/**
 * Registry-enumerated options after the first-party set: each contributes its
 * title (or bare id), and a staged id neither list carries stays visible so
 * the stored selection is never silently renamed.
 * @param firstParty - the fixed, locale-labeled options.
 * @param entries - Host-registered providers beyond the first-party set.
 * @param staged - the selector's currently staged id.
 * @returns the complete select option list.
 */
export function withRegistryOptions(
  firstParty: readonly { value: string; label: string }[],
  entries: readonly WebProviderOptionEntry[],
  staged: string,
) {
  const options = [
    ...firstParty,
    ...entries.map(entry => ({ value: entry.id, label: entry.title ?? entry.id })),
  ]
  if (staged !== '' && !options.some(option => option.value === staged)) {
    options.push({ value: staged, label: staged })
  }
  return options
}

export function fieldFrame(t: T) {
  return {
    overriddenLabel: t('overridden'),
    resetLabel: t('reset'),
    invalidLabel: t('invalidNumber'),
  }
}

export function ProviderValue(props: {
  t: T
  id: string
  label: PluginsSettingsLocaleKey
  hint: PluginsSettingsLocaleKey
  state: CardFieldState
  address: string
  disabled: boolean
  numeric?: boolean
  edit: Edit
  reset: Reset
}) {
  return (
    <ValueField
      {...fieldFrame(props.t)}
      id={props.id}
      label={props.t(props.label)}
      hint={props.t(props.hint)}
      disabled={props.disabled}
      {...props.numeric === true ? { numeric: true } : {}}
      {...props.state}
      onEdit={(text) => { props.edit(props.address, text) }}
      onReset={() => { props.reset(props.address) }}
    />
  )
}

export function ProviderBoolean(props: {
  t: T
  id: string
  label: PluginsSettingsLocaleKey
  hint: PluginsSettingsLocaleKey
  state: CardFieldState
  address: string
  disabled: boolean
  edit: Edit
  reset: Reset
}) {
  return (
    <SelectField
      {...fieldFrame(props.t)}
      id={props.id}
      label={props.t(props.label)}
      hint={props.t(props.hint)}
      disabled={props.disabled}
      {...props.state}
      options={[
        { value: 'true', label: props.t('webSearchBooleanTrue') },
        { value: 'false', label: props.t('webSearchBooleanFalse') },
      ]}
      onEdit={(text) => { props.edit(props.address, text) }}
      onReset={() => { props.reset(props.address) }}
    />
  )
}

export function ProviderSecret(props: {
  t: T
  id: string
  label: PluginsSettingsLocaleKey
  state: { apiKey: CardFieldState; apiKeyConfigured: boolean; apiKeyWritable: boolean }
  address: string
  edit: Edit
}) {
  return (
    <SecretField
      id={props.id}
      label={props.t(props.label)}
      hint={props.t('webSearchApiKeyHint')}
      disabled={!props.state.apiKeyWritable}
      text={props.state.apiKey.text}
      configured={props.state.apiKeyConfigured}
      stateLabel={props.t(props.state.apiKeyConfigured ? 'webSearchApiKeySet' : 'webSearchApiKeyUnset')}
      onEdit={(text) => { props.edit(props.address, text) }}
    />
  )
}

export function ProviderUnavailable({ t }: { t: T }) {
  return <p role="status">{t('webSearchProviderUnavailable')}</p>
}
