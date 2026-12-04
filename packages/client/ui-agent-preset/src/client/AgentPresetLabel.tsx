/**
 * The session header's agent-preset label.
 *
 * Read-only by construction: a session's composition is fixed once its
 * conversation starts, and a header is only worth reading after that. Offering
 * a control here would promise a switch the host refuses; naming what the
 * session runs is the honest affordance, and the choice itself lives on the
 * new-session screen ({@link AgentPresetSeat}).
 *
 * A preset's rows may keep a qualifier for the session — the `presetDetail`
 * projection, which for ACP mode names the external agent — and the label
 * reads it after the preset's name.
 */

import { useEffect } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { IconAgentPresetOutline16 } from '@deepseek-ai/dsh-client-ui-primitives'
// Type-only: pulls the ui-conversation SlotMap merge (the header actions).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { AgentPresetSettingsState } from './settings-store.ts'
import { presetDisplayText } from './locales.ts'
import css from './AgentPresetLabel.module.css'

/** Registration-side business face for the header label. */
export interface AgentPresetLabelInjected {
  hooks: {
    /** Roster snapshot bound by the renderer as useAgentPresets. */
    agentPresets: SnapshotStore<AgentPresetSettingsState>
  }
  /** Read the roster, so the label can show a name rather than an id. */
  load: () => Promise<void>
}

/** Full component props. */
export type AgentPresetLabelProps =
  PropsRuntime<'conversation.session.header.actions'>
  & PropsLocale<'settings.agentPreset'>
  & InjectFace<AgentPresetLabelInjected>

/**
 * Render this session's agent-preset name beside its title.
 * @param props - composed slot props.
 * @returns the label, or null when the session records no preset.
 */
export function AgentPresetLabel({
  sessionId, useSessions, useProjection, useAgentPresets, load, t,
}: AgentPresetLabelProps) {
  const preset = useSessions(state => state.byId[sessionId]?.agentProfile)
  const detail = useProjection('presetDetail')
  const options = useAgentPresets(state => state.options)
  const rosterStatus = useAgentPresets(state => state.status)

  useEffect(() => {
    // Deployments that compose no presets never label anything, so the roster
    // is only worth a request once a session reports one.
    if (preset !== undefined) void load()
  }, [preset, load])

  if (preset === undefined) return null

  const option = options.find(entry => entry.id === preset)
  // A roster that has not completed says nothing honest yet: painting the
  // raw id here would flash the slug mid-load (and land it in goldens
  // captured under load). Only a settled roster that genuinely lacks the
  // preset — deployment drift — names the session by its id of record.
  const rosterSettled = rosterStatus !== 'idle' && rosterStatus !== 'loading'
  if (option === undefined && !rosterSettled) return null
  const text = option === undefined ? undefined : presetDisplayText(option, t)
  return (
    <span
      className={css.label}
      data-agent-preset-label={preset}
      title={text?.description ?? t('headerHint')}
    >
      <IconAgentPresetOutline16 size={14} className={css.icon} />
      {text?.name ?? preset}
      {detail === undefined ? null : ` · ${detail}`}
    </span>
  )
}
