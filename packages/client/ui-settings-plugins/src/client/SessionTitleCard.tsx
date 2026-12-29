/** The session-title card: which model titles new sessions. */

import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { SelectField } from './fields.tsx'
import css from './fields.module.css'
import { PluginCard } from './PluginCard.tsx'
import { decodeSelection } from './session-title-card-controller.ts'
import type { SessionTitleCardFace } from './session-title-card-controller.ts'
import type {} from './slot-contract.ts'

/** Props the renderer binds for the session-title card. */
export type SessionTitleCardProps =
  PropsRuntime<'settings.plugin.item'>
  & PropsLocale<'settings.plugins'>
  & InjectFace<SessionTitleCardFace>

/** Render the session-title model card. */
export function SessionTitleCard(props: SessionTitleCardProps) {
  const { t } = props
  const state = props.useSessionTitleCard(snapshot => snapshot)
  const selection = decodeSelection(state.model.text)
  // A stored model the catalog no longer lists stays selectable under its own
  // name, so the stored choice is never silently renamed.
  const unlisted = selection !== undefined
    && !state.groups.some(group => group.options.some(option => option.value === state.model.text))
    ? [{
      value: state.model.text,
      label: t('sessionTitleUnlisted', { name: `${selection.provider} / ${selection.model}` }),
    }]
    : []
  return (
    <PluginCard
      t={t}
      titleKey="sessionTitleTitle"
      descriptionKey="sessionTitleDescription"
      state={state}
      onSave={props.save}
      onDiscard={props.discard}
    >
      <SelectField
        id="plugin-config-session-title-model"
        label={t('sessionTitleModel')}
        hint={t('sessionTitleModelHint')}
        overriddenLabel={t('overridden')}
        resetLabel={t('reset')}
        invalidLabel={t('sessionTitleModelHint')}
        disabled={!state.writable}
        {...state.model}
        options={[{ value: '', label: t('sessionTitleFollow') }, ...unlisted]}
        groups={state.groups}
        onEdit={(text) => { props.edit('model', text) }}
        onReset={() => { props.resetField('model') }}
      />
      {state.catalogFailed ? <p className={css.hint} role="status">{t('sessionTitleCatalogFailed')}</p> : null}
      {state.crossProvider !== undefined
        ? <p className={css.hint} role="status">{t('sessionTitleCrossProvider', { provider: state.crossProvider })}</p>
        : null}
    </PluginCard>
  )
}
