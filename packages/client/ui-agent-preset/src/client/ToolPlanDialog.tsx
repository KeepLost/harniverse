/**
 * The session header's tool plan button and the editor it opens.
 *
 * The button exists exactly while the session records a plan (the `toolPlan`
 * projection); the editor shows the committed state and the change being
 * drafted side by side — what the draft enables, disables, can no longer
 * find, and whether it moves the request header — and commits only what the
 * host has previewed. A session the host holds no live agent for still opens
 * the editor, with the reason it cannot change anything yet.
 */

import type { SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { Button, IconListPenOutline16, Modal, Select } from '@deepseek-ai/dsh-client-ui-primitives'
// Type-only: pulls the ui-conversation SlotMap merge (the header actions).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-agent-presets/types'
import type { ToolPlanMemberView, ToolPlanState, ToolPlanView } from './tool-plan-store.ts'
import type { ToolPlanMemberMode } from './tool-plan-store.ts'
import { toolPlanLabel } from './locales.ts'
import css from './ToolPlanDialog.module.css'

/** Registration-side business face for the button and the editor. */
export interface ToolPlanInjected {
  hooks: {
    /** Editor snapshot bound by the renderer as useToolPlan. */
    toolPlan: SnapshotStore<ToolPlanState>
  }
  /** Open one session's plan in the editor. */
  open: (sessionId: string) => Promise<void>
  /** Close the editor. */
  close: () => void
  /** Read the committed state again and drop the draft. */
  load: () => Promise<void>
  setTemplate: (template: string) => Promise<void>
  setMember: (id: string, mode: ToolPlanMemberMode, native: boolean) => Promise<void>
  resetModule: (module: string) => Promise<void>
  apply: () => Promise<void>
}

/** Full button props. */
export type ToolPlanButtonProps =
  PropsRuntime<'conversation.session.header.actions'>
  & PropsLocale<'settings.agentPreset'>
  & InjectFace<ToolPlanInjected>

/** Full editor props. */
export type ToolPlanDialogProps =
  PropsRuntime<'conversation.session.header.actions'>
  & PropsLocale<'settings.agentPreset'>
  & InjectFace<ToolPlanInjected>

/** What a member's select offers: the three modes, with the resident one also as a direct call. */
const REACH = {
  disabled: 'planReach_disabled', demand: 'planReach_demand', resident: 'planReach_resident', 'resident-native': 'planReach_native',
} as const
type Reach = keyof typeof REACH

function reachOf(member: ToolPlanMemberView): Reach {
  if (member.mode !== 'resident') return member.mode
  return member.native ? 'resident-native' : 'resident'
}

/** Members grouped by SDK module, in display order; the root module (`''`) reads as "other". */
function modulesOf(view: ToolPlanView): { module: string; members: readonly ToolPlanMemberView[] }[] {
  const groups = new Map<string, ToolPlanMemberView[]>()
  for (const member of view.members) {
    const group = groups.get(member.module)
    if (group === undefined) groups.set(member.module, [member])
    else group.push(member)
  }
  return [...groups].sort(([left], [right]) => left.localeCompare(right)).map(([module, members]) => ({ module, members }))
}

/** What the draft does to the committed selection. */
function changesOf(committed: ToolPlanView, preview: ToolPlanView) {
  const before = new Map(committed.members.map(member => [member.id, member]))
  let enabled = 0
  let disabled = 0
  let unavailable = 0
  const after = new Set(preview.members.map(member => member.id))
  for (const member of preview.members) {
    if (member.mode === 'disabled') {
      if (before.get(member.id)?.mode !== 'disabled' && before.has(member.id)) disabled++
      continue
    }
    if (!member.available) unavailable++
    if (before.get(member.id)?.mode === 'disabled' || !before.has(member.id)) enabled++
  }
  // A re-import drops every member its template never named: an enabled one is turned off.
  for (const [id, member] of before) {
    if (member.mode !== 'disabled' && !after.has(id)) disabled++
  }
  return { enabled, disabled, unavailable }
}

/**
 * Render the header button for a session that records a plan, and the editor while it is open.
 * @param props - composed slot props.
 * @returns the button and editor, or null for a session without a plan.
 */
export function ToolPlanButton(props: ToolPlanButtonProps) {
  const { sessionId, useProjection, useToolPlan, open, t } = props
  // The dialog is a modal; closing it returns focus to the trigger the opener renders.
  const plan = useProjection('toolPlan')
  const openFor = useToolPlan(state => state.status !== 'idle' ? state.sessionId : null)
  if (plan === undefined) return null
  const label = toolPlanLabel(plan.template, t)
  return (
    <>
      <button
        type="button"
        className={css.trigger}
        data-tool-plan-template={plan.template}
        title={t('planHeaderHint')}
        aria-label={`${t('planHeaderHint')}: ${label}`}
        onClick={() => { void open(sessionId) }}
      >
        <IconListPenOutline16 size={14} className={css.triggerIcon} />
        {label}
      </button>
      {openFor === sessionId ? <ToolPlanDialog {...props} /> : null}
    </>
  )
}

/**
 * Render the editor for the open session's plan.
 * @param props - composed slot props.
 * @returns the modal, or null while nothing is open.
 */
export function ToolPlanDialog(props: ToolPlanDialogProps) {
  const state = props.useToolPlan(identity)
  const { status, error, block, committed } = state
  const { close, load, apply, t } = props
  return (
    <Modal
      open={status !== 'idle'}
      onClose={close}
      title={t('planTitle')}
      closeLabel={t('close')}
      description={t('planIntro')}
      className={css.dialog as string}
      footer={(
        <>
          <Button variant="ghost" onClick={close}>{t('cancel')}</Button>
          <Button
            variant="primary"
            disabled={state.saving || state.previewing || block !== null || error !== null || (state.template === '' && state.overrides.length === 0)}
            onClick={() => { void apply() }}
          >
            {state.saving ? t('planApplying') : t('planApply')}
          </Button>
        </>
      )}
    >
      {status === 'loading' ? <p className={css.note}>{t('loading')}</p> : null}
      {status === 'error' && committed === null ? (
        <div className={css.note} role="alert">
          <p>{t('planLoadFailed')} {error}</p>
          <Button variant="outline" size="sm" onClick={() => { void load() }}>{t('retry')}</Button>
        </div>
      ) : null}
      {block === null ? null : (
        <p className={css.note} data-tool-plan-block={block}>
          {block === 'not-attached' ? t('planNotAttached') : block === 'no-plan' ? t('planNoPlan') : t('planUnavailable')}
        </p>
      )}
      {committed === null || state.preview === null ? null : <ToolPlanEditor {...props} committed={committed} preview={state.preview} />}
      {error !== null && committed !== null ? (
        <p className={css.error} role="alert" data-tool-plan-conflict={state.conflicting ? 'true' : undefined}>
          {state.conflicting ? t('planConflict') : error}
          {state.conflicting ? <Button variant="outline" size="sm" onClick={() => { void load() }}>{t('retry')}</Button> : null}
        </p>
      ) : null}
    </Modal>
  )
}

/** What the editor body needs beyond the composed slot props. */
type ToolPlanEditorProps = ToolPlanDialogProps & { committed: ToolPlanView; preview: ToolPlanView }

/**
 * The committed plan and the drafted change: the template picker, what the
 * draft does, and every member under its module with its reach.
 * @param props - composed slot props with the committed and the previewed view.
 * @returns the editor body.
 */
function ToolPlanEditor(props: ToolPlanEditorProps) {
  const { committed, preview, setTemplate, setMember, resetModule, t } = props
  const state = props.useToolPlan(identity)
  const { template, overrides } = state
  const modules = modulesOf(preview)
  const overridden = new Set(overrides.map(override => override.id))
  const dirty = template !== '' || overrides.length > 0
  const changes = dirty ? changesOf(committed, preview) : null
  return (
    <>
      <div className={css.toolbar}>
        <label className={css.templateLabel}>
          <span>{t('toolPlanChoice')}</span>
          <Select
            className={css.template}
            data-modal-autofocus
            value={template === '' ? committed.template : template}
            onChange={(event) => { void setTemplate(event.target.value === committed.template ? '' : event.target.value) }}
          >
            {committed.templates.map(id => <option key={id} value={id}>{toolPlanLabel(id, t)}</option>)}
          </Select>
        </label>
        <span className={css.revision} data-tool-plan-revision={committed.revision}>
          {t('planRevision', { revision: String(committed.revision) })}
          {committed.running ? ` · ${t('planRunning')}` : ''}
        </span>
      </div>
      {changes === null ? null : (
        <p className={css.summary} data-tool-plan-summary={[changes.enabled, changes.disabled, changes.unavailable, preview.headerChanged ? 1 : 0].join(',')}>
          {t('planChanges', {
            enabled: String(changes.enabled), disabled: String(changes.disabled), unavailable: String(changes.unavailable),
          })}
          {' '}
          {preview.headerChanged
            ? t('planHeaderChanges', { kb: (preview.bytes / 1024).toFixed(1) })
            : t('planHeaderSame')}
        </p>
      )}
      <div className={css.members}>
        {modules.map(group => (
          <section key={group.module} className={css.module} data-tool-plan-module={group.module}>
            <header className={css.moduleHeader}>
              <span className={css.moduleName}>{group.module === '' ? t('planRootModule') : `hv.${group.module}`}</span>
              {group.members.some(member => overridden.has(member.id)) ? (
                <Button variant="ghost" size="sm" onClick={() => { void resetModule(group.module) }}>
                  {t('planResetModule')}
                </Button>
              ) : null}
            </header>
            <ul className={css.list}>
              {group.members.map(member => (
                <li key={member.id} className={css.member} data-tool-plan-member={member.id}>
                  <span className={css.memberName} title={member.available ? member.id : t('planMemberUnavailable')}>
                    {member.name}
                    {member.external ? <span className={css.badge}>{t('planExternal')}</span> : null}
                    {!member.available ? <span className={css.badge}>{t('planMemberUnavailable')}</span> : null}
                  </span>
                  <Select
                    className={css.reach}
                    aria-label={`${member.name}: ${t('planReach')}`}
                    value={reachOf(member)}
                    onChange={(event) => {
                      const reach = event.target.value as Reach
                      void setMember(member.id, reach === 'resident-native' ? 'resident' : reach, reach === 'resident-native')
                    }}
                  >
                    {(Object.keys(REACH) as Reach[]).map(reach => <option key={reach} value={reach}>{t(REACH[reach])}</option>)}
                  </Select>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </>
  )
}

const identity = <T,>(value: T): T => value
