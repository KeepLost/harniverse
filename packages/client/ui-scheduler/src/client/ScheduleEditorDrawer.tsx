import { useState, type FormEvent, type KeyboardEvent } from 'react'
import type {
  ScheduleContextMode, ScheduleCreateRemoteInput, ScheduleRecord, ScheduleRunPage, ScheduleStatus,
  ScheduleTargetKind, ScheduleUpdate, SchedulerRule,
} from '@deepseek-ai/dsh-scheduler/client'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { formatInstant, NS } from './locales.ts'
import css from './ScheduleTab.module.css'

/** Remote operations bound by the management view. */
export interface ScheduleEditorVerbs {
  /** Create one schedule attributed to the owner session's human. */
  create: (sessionId: SessionId, input: ScheduleCreateRemoteInput) => Promise<RemoteResult<ScheduleRecord>>
  createGlobal: (input: ScheduleCreateRemoteInput) => Promise<RemoteResult<ScheduleRecord>>
  preview: (rule: SchedulerRule) => Promise<RemoteResult<readonly number[]>>
  runPage: (id: string, before?: string) => Promise<RemoteResult<ScheduleRunPage>>
  /** Patch name, prompt, status, and/or rule through the global management surface. */
  update: (id: string, patch: ScheduleUpdate) => Promise<RemoteResult<ScheduleRecord | undefined>>
  /** Remove one schedule. */
  remove: (id: string) => Promise<RemoteResult<boolean>>
}

/** Editable form draft; one shape serves create and edit. */
interface Draft {
  readonly name: string
  readonly cwd: string
  readonly preset: string
  readonly modelMode: 'inherit' | 'default' | 'fixed'
  readonly provider: string
  readonly model: string
  readonly first: 'now' | 'delay' | 'at'
  readonly startInstant: string | undefined
  readonly start: string
  readonly delay: string
  readonly prompt: string
  readonly status: ScheduleStatus
  readonly kind: SchedulerRule['kind'] | 'daily'
  readonly value: string
  readonly weekdays: readonly number[]
  readonly zone: string
  readonly targetKind: ScheduleTargetKind
  readonly targetSessionId: string
  readonly contextMode: ScheduleContextMode
}

/** Props of the create/edit drawer; plain data and callbacks only. */
export interface ScheduleEditorDrawerProps {
  /** Operating system zone sampled on the Host, independent of the browser. */
  systemZone: string
  /** The record being edited, or undefined for creation. */
  record: ScheduleRecord | undefined
  /** Session that owns a created schedule's provenance. */
  ownerSessionId: SessionId | undefined
  /** Candidate sessions for the named-session target picker. */
  sessionIds: readonly SessionId[]
  /** Session display label (title plus short id) for pickers and history. */
  sessionLabel: (id: SessionId) => string
  /** Template for an unsaved copy. */
  copy?: ScheduleRecord | undefined
  /** Remote verbs bound by the management view. */
  verbs: ScheduleEditorVerbs
  /** Close the drawer without saving. */
  onClose: () => void
  /** Refresh the table after a committed mutation. */
  onSaved: () => Promise<void>
  t: TranslateNS<typeof NS>
}

const allDays = [1, 2, 3, 4, 5, 6, 7]
const workweek = allDays.slice(0, 5)

function localInput(at: string, timeZone: string): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  const parts = Object.fromEntries(formatter.formatToParts(new Date(at)).map(part => [part.type, part.value]))
  return `${parts['year']}-${parts['month']}-${parts['day']}T${parts['hour']}:${parts['minute']}`
}

function draftOf(
  record: ScheduleRecord | undefined, sessionIds: readonly SessionId[], current: SessionId | undefined, systemZone: string,
): Draft {
  const rule = record?.rule
  const zone = (rule && 'timeZone' in rule ? rule.timeZone : undefined) ?? systemZone
  const job = record?.target.kind === 'job' ? record.target : undefined
  const model = job?.model
  const start = rule?.kind === 'every' ? rule.anchor : rule?.kind === 'rrule' ? rule.start : undefined
  return {
    name: record?.name ?? '',
    cwd: job?.cwd ?? '', preset: job?.preset ?? '',
    modelMode: typeof model === 'object' ? 'fixed' : model ?? 'default',
    provider: typeof model === 'object' ? model.provider : '',
    model: typeof model === 'object' ? model.model : '',
    prompt: record?.prompt ?? '', status: record?.status ?? 'active',
    kind: rule?.kind === 'weekly' && rule.weekdays.length === 7 ? 'daily' : rule?.kind ?? 'after',
    value: !rule ? '5' : rule.kind === 'at' ? localInput(rule.at, zone)
      : rule.kind === 'weekly' ? rule.time : 'expression' in rule ? rule.expression
        : String((rule.kind === 'every' ? rule.intervalMs : rule.delayMs) / 60_000),
    startInstant: start,
    first: start ? 'at' : 'now', start: start ? localInput(start, zone) : '', delay: '5',
    weekdays: rule?.kind === 'weekly' ? rule.weekdays : workweek,
    zone,
    targetKind: record?.target.kind ?? (current ? 'current' : 'job'),
    targetSessionId: record?.target.kind === 'session' ? record.target.sessionId : current ?? sessionIds[0] ?? '',
    contextMode: record?.contextMode ?? 'continue',
  }
}

// Sample offsets on both sides of a transition. A fold selects its earlier
// instant; a gap has no candidate that round-trips to the requested clock.
function instant(local: string, zone: string, t: ScheduleEditorDrawerProps['t']): string {
  const wall = Date.parse(local + 'Z')
  for (const shift of [-86400000, 86400000]) {
    const sample = wall + shift
    const offset = Date.parse(localInput(new Date(sample).toISOString(), zone) + 'Z') - sample
    const iso = new Date(wall - offset).toISOString()
    if (localInput(iso, zone) === local) return iso
  }
  throw new Error(t('editor.invalid'))
}

function toRule(draft: Draft, initial: Draft, t: ScheduleEditorDrawerProps['t']): SchedulerRule {
  const { kind, zone: timeZone, value } = draft
  if (kind === 'after') return { kind, delayMs: Math.round(Number(value) * 60_000) }
  if (kind === 'at') return { kind, at: value, timeZone }
  if (kind === 'cron') return { kind, expression: value.trim(), timeZone }
  const start = (): string => {
    if (draft.start === initial.start && timeZone === initial.zone && initial.startInstant) return initial.startInstant
    return instant(draft.start, timeZone, t)
  }
  if (kind === 'rrule') return { kind, expression: value.trim(), timeZone, start: start() }
  if (kind === 'every') {
    const anchor = draft.first === 'at' ? start()
      : new Date(Date.now() + (draft.first === 'delay' ? Number(draft.delay) * 60_000 : 0)).toISOString()
    return { kind, intervalMs: Math.round(Number(value) * 60_000), anchor }
  }
  return { kind: 'weekly', weekdays: kind === 'daily' ? allDays : draft.weekdays, time: value, timeZone }
}

function duration(value: string): boolean {
  return Math.round(Number(value) * 60_000) > 0 && Number(value) <= 43_200
}

function validTime(draft: Draft): boolean {
  if (draft.kind === 'every') return duration(draft.value) && Number(draft.value) >= 5
    && (draft.first !== 'at' || draft.start !== '') && (draft.first !== 'delay' || duration(draft.delay))
  if (draft.kind === 'after') return duration(draft.value)
  return draft.value.trim() !== '' && (draft.kind !== 'weekly' || draft.weekdays.length > 0)
    && (draft.kind !== 'rrule' || draft.start !== '')
}

/** One drawer over the management table: create or edit one schedule. */
export function ScheduleEditorDrawer({
  record, ownerSessionId, sessionIds, sessionLabel, copy, verbs, onClose, onSaved, t, systemZone,
}: ScheduleEditorDrawerProps) {
  const [initial] = useState(() => {
    const draft = draftOf(record ?? copy, sessionIds, ownerSessionId, systemZone)
    if (copy?.target.kind === 'current' && copy.createdBy.sessionId !== ownerSessionId) {
      return { ...draft, targetKind: 'session' as const, targetSessionId: copy.createdBy.sessionId }
    }
    return draft
  })
  const [draft, setDraft] = useState<Draft>(initial)
  const [browserZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone)
  const [zoneChoice, setZoneChoice] = useState(initial.zone === systemZone ? 'system' : initial.zone)
  const calendar = draft.kind === 'daily' || draft.kind === 'weekly'
  const expression = draft.kind === 'cron' || draft.kind === 'rrule'
  const hasStart = draft.kind === 'rrule' || (draft.kind === 'every' && draft.first === 'at')
  const zoned = calendar || draft.kind === 'at' || expression || hasStart
  const changed = draft.kind !== initial.kind || draft.value !== initial.value || (zoned && draft.zone !== initial.zone)
    || (hasStart && draft.start !== initial.start)
    || (draft.kind === 'every' && draft.first !== initial.first)
    || (draft.kind === 'weekly' && draft.weekdays.join() !== initial.weekdays.join())
  const source = record ?? copy
  const rule = (): SchedulerRule => !changed && source ? source.rule : toRule(draft, initial, t)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const editing = record !== undefined
  // A finished one-shot cannot be rescheduled; the host rejects rule edits.
  const ruleLocked = record !== undefined && record.status === 'done'
  const [history, setHistory] = useState<ScheduleRunPage>()
  const [historyError, setHistoryError] = useState('')
  const [loading, setLoading] = useState(false)
  const load = async (id: string): Promise<void> => {
    setLoading(true)
    setHistoryError('')
    try {
      const result = await verbs.runPage(id, history?.cursor)
      if (!result.ok) throw new Error(result.error.message)
      setHistory({ ...result.value, runs: [...(history?.runs ?? []), ...result.value.runs] })
    } catch (error) {
      setHistoryError(String(error))
    } finally {
      setLoading(false)
    }
  }
  const valid = draft.prompt.trim() !== ''
    && draft.name.length <= 120
    && (editing || draft.targetKind !== 'current' || ownerSessionId !== undefined)
    && (draft.targetKind !== 'job' || draft.modelMode !== 'fixed' || (draft.provider.trim() !== '' && draft.model.trim() !== ''))
    && validTime(draft)
    && draft.prompt.trim().length <= 8_000
    && (editing || draft.targetKind !== 'session' || sessionIds.includes(draft.targetSessionId as SessionId))

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!valid || busy) return
    setBusy(true)
    setFailure(undefined)
    try {
      if (record === undefined) {
        const target: ScheduleCreateRemoteInput['target'] = draft.targetKind === 'session'
          ? { kind: 'session', sessionId: draft.targetSessionId as SessionId }
          : draft.targetKind === 'current' ? { kind: 'current' } : {
            kind: 'job',
            ...(draft.cwd.trim() && { cwd: draft.cwd.trim() }),
            ...(draft.preset.trim() && { preset: draft.preset.trim() }),
            ...(draft.modelMode !== 'inherit' && { model: draft.modelMode === 'default' ? 'default' : {
              provider: draft.provider.trim(), model: draft.model.trim(),
            } }),
          }
        const input: ScheduleCreateRemoteInput = {
          ...(draft.name.trim() && { name: draft.name.trim() }),
          prompt: draft.prompt, rule: rule(), target, contextMode: target.kind === 'job' ? 'fresh' : draft.contextMode,
        }
        const result = (target.kind === 'current' || target.kind === 'job' && draft.modelMode === 'inherit') && ownerSessionId !== undefined
          ? await verbs.create(ownerSessionId, input) : await verbs.createGlobal(input)
        if (!result.ok) throw new Error(result.error.message)
      } else {
        const patch: ScheduleUpdate = {
          ...(draft.name !== initial.name ? { name: draft.name.trim() } : {}),
          ...(draft.prompt !== record.prompt ? { prompt: draft.prompt } : {}),
          ...(draft.status !== record.status ? { status: draft.status } : {}),
          ...(!ruleLocked && changed ? { rule: rule() } : {}),
        }
        if (Object.keys(patch).length > 0) {
          const result = await verbs.update(record.id, patch)
          if (!result.ok) throw new Error(result.error.message)
        }
      }
      onClose()
      await onSaved()
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (): Promise<void> => {
    /* v8 ignore next -- the delete control only renders for an edited record. */
    if (record === undefined || busy) return
    setBusy(true)
    setFailure(undefined)
    try {
      const result = await verbs.remove(record.id)
      if (!result.ok) throw new Error(result.error.message)
      onClose()
      await onSaved()
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
    }
  }

  return (
    <div className={css.drawer} role="dialog" aria-label={t(editing ? 'editor.editTitle' : 'editor.createTitle')} onKeyDown={onKeyDown}>
      <header className={css.drawerHeader}>
        <span className={css.drawerTitle}>{t(editing ? 'editor.editTitle' : 'editor.createTitle')}</span>
        {record === undefined ? null : record.id}
      </header>
      <form className={css.drawerBody} onSubmit={(event) => { void submit(event) }}>
        <label className={css.field}>
          {t('editor.name')}
          <input maxLength={120} value={draft.name} disabled={busy}
            onChange={(event) => { setDraft({ ...draft, name: event.target.value }) }} />
        </label>
        <label className={css.field}>
          {t('editor.prompt')}
          <textarea
            required
            maxLength={8_000}
            value={draft.prompt}
            disabled={busy}
            onChange={(event) => { setDraft({ ...draft, prompt: event.target.value }) }}
          />
        </label>
        <label className={css.field}>
          {t('editor.target')}
          {record === undefined
            ? (
              <select
                value={draft.targetKind}
                disabled={busy}
                onChange={(event) => { setDraft({ ...draft, targetKind: event.target.value as ScheduleTargetKind }) }}
              >
                <option disabled={ownerSessionId === undefined} value="current">{t('target.current')}</option>
                <option value="job">{t('target.job')}</option>
                <option value="session">{t('target.session')}</option>
              </select>
            )
            : <span className={css.lockedValue}>{targetSummary(record, sessionLabel, t)}</span>}
        </label>
        {!editing && draft.targetKind === 'job' ? (
          <>
            <small>{t(draft.modelMode === 'inherit' ? 'editor.sessionHint' : 'editor.jobHint')}</small>
            {(['cwd', 'preset'] as const).map(key => <label key={key} className={css.field}>
              {t(`editor.${key}`)}
              <input disabled={busy} value={draft[key]}
                onChange={(event) => { setDraft({ ...draft, [key]: event.target.value }) }} />
            </label>)}
            <label className={css.field}>
              {t('editor.modelMode')}
              <select disabled={busy} value={draft.modelMode}
                onChange={(event) => { setDraft({ ...draft, modelMode: event.target.value as Draft['modelMode'] }) }}>
                <option value="default">{t('editor.default')}</option>
                {ownerSessionId && <option value="inherit">{t('editor.inherit')}</option>}
                <option value="fixed">{t('editor.fixed')}</option>
              </select>
            </label>
            {draft.modelMode === 'fixed' && (['provider', 'model'] as const).map(key => <label key={key} className={css.field}>
              {t(`editor.${key}`)}
              <input required disabled={busy} value={draft[key]}
                onChange={(event) => { setDraft({ ...draft, [key]: event.target.value }) }} />
            </label>)}
          </>
        ) : null}
        {!editing && draft.targetKind === 'session' ? (
          <label className={css.field}>
            {t('editor.targetSession')}
            <select
              required
              value={draft.targetSessionId}
              disabled={busy || sessionIds.length === 0}
              onChange={(event) => { setDraft({ ...draft, targetSessionId: event.target.value }) }}
            >
              {!sessionIds.includes(draft.targetSessionId as SessionId)
                ? <option value={draft.targetSessionId}>{t('editor.noSession')}</option> : null}
              {sessionIds.map(id => <option key={id} value={id}>{sessionLabel(id)}</option>)}
            </select>
          </label>
        ) : null}
        <label className={css.field}>
          {t('editor.rule')}
          {ruleLocked
            ? <span className={css.lockedValue}>{t('editor.ruleLocked')}</span>
            : (
              <select
                value={draft.kind}
                disabled={busy}
                onChange={(event) => {
                  const kind = event.target.value as Draft['kind']
                  const value = kind === initial.kind ? initial.value : kind === 'at' || kind === 'cron' || kind === 'rrule' ? ''
                    : kind === 'daily' || kind === 'weekly' ? calendar ? draft.value : '09:00' : '5'
                  setDraft({ ...draft, kind, value })
                }}
              >
                <option value="after">{t('kind.after')}</option>
                <option value="at">{t('kind.at')}</option>
                <option value="every">{t('kind.every')}</option>
                <option value="daily">{t('kind.daily')}</option>
                <option value="weekly">{t('kind.weekly')}</option>
                <option value="cron">{t('kind.cron')}</option>
                <option value="rrule">{t('kind.rrule')}</option>
              </select>
            )}
        </label>
        {!ruleLocked && draft.kind === 'weekly' ? (
          <fieldset className={css.weekdays} disabled={busy}>
            <legend>{t('editor.days')}</legend>
            <div>
              {t('days').split(' ').map((label, index) => {
                const day = index + 1
                const selected = draft.weekdays.includes(day)
                return <button key={day} type="button" aria-pressed={selected} onClick={() => {
                  const weekdays = selected ? draft.weekdays.filter(item => item !== day) : [...draft.weekdays, day].sort()
                  setDraft({ ...draft, weekdays })
                }}>{label}</button>
              })}
            </div>
            <div>
              <button type="button" onClick={() => { setDraft({ ...draft, weekdays: workweek }) }}>{t('editor.workweek')}</button>
              <button type="button" onClick={() => { setDraft({ ...draft, weekdays: [6, 7] }) }}>{t('editor.weekend')}</button>
            </div>
          </fieldset>
        ) : null}
        {!ruleLocked ? (
          <label className={css.field}>
            {expression ? t(draft.kind === 'cron' ? 'kind.cron' : 'kind.rrule') : calendar ? t('editor.clock') : draft.kind === 'after' ? t('editor.after') : draft.kind === 'every' ? t('editor.every') : t('editor.at')}
            <input
              required
              type={expression ? 'text' : calendar ? 'time' : draft.kind === 'at' ? 'datetime-local' : 'number'}
              min={draft.kind === 'every' ? '5' : draft.kind === 'after' ? '0' : undefined}
              max={draft.kind === 'every' || draft.kind === 'after' ? '43200' : undefined}
              step={calendar || draft.kind === 'at' ? '60' : 'any'}
              value={draft.value}
              disabled={busy}
              onChange={(event) => { setDraft({ ...draft, value: event.target.value }) }}
            />
          </label>
        ) : null}
        {!ruleLocked && draft.kind === 'every' ? (
          <>
            <small>{t('editor.intervalHint')}</small>
            <label className={css.field}>{t('editor.first')}
              <select disabled={busy} value={draft.first}
                onChange={(event) => { setDraft({ ...draft, first: event.target.value as Draft['first'] }) }}>
                <option value="now">{t('editor.now')}</option>
                <option value="delay">{t('editor.delay')}</option>
                <option value="at">{t('editor.start')}</option>
              </select>
            </label>
            {draft.first === 'delay' && <label className={css.field}>{t('editor.firstDelay')}
              <input disabled={busy} required type="number" step="any" value={draft.delay}
                onChange={(event) => { setDraft({ ...draft, delay: event.target.value }) }} />
            </label>}
          </>
        ) : null}
        {!ruleLocked && hasStart && <label className={css.field}>{t('editor.start')}
          <input required disabled={busy} type="datetime-local" value={draft.start}
            onChange={(event) => { setDraft({ ...draft, start: event.target.value }) }} />
        </label>}
        {!ruleLocked && zoned ? (
          <label className={css.field}>
            {t('editor.zone')}
            <select disabled={busy} value={zoneChoice} onChange={(event) => {
              const choice = event.target.value
              setZoneChoice(choice)
              setDraft({ ...draft, zone: choice === 'system' ? systemZone : choice === 'browser' ? browserZone : choice })
            }}>
              <option value="system">{t('editor.system', { zone: systemZone })}</option>
              <option value="browser">{t('editor.browser', { zone: browserZone })}</option>
              {[...new Set(['UTC', initial.zone, ...Intl.supportedValuesOf('timeZone')])].map(zone => <option key={zone} value={zone}>{zone}</option>)}
            </select>
          </label>
        ) : null}
        {!ruleLocked && <Preview
          key={JSON.stringify([draft.kind, draft.value, draft.first, draft.start, draft.delay, draft.weekdays, draft.zone])}
          valid={validTime(draft)} rule={rule} preview={verbs.preview} zone={zoned ? draft.zone : systemZone} t={t} />}
        {!ruleLocked && calendar ? <small>{t('editor.zoneHint')}</small> : null}
        {draft.targetKind !== 'job' && <label className={css.field}>
          {t('editor.context')}
          {record === undefined
            ? (
              <select
                value={draft.contextMode}
                disabled={busy}
                onChange={(event) => { setDraft({ ...draft, contextMode: event.target.value as ScheduleContextMode }) }}
              >
                <option value="continue">{t('editor.context.continue')}</option>
                <option value="fresh">{t('editor.context.fresh')}</option>
              </select>
            )
            : <span className={css.lockedValue}>{t(record.contextMode === 'fresh' ? 'editor.context.fresh' : 'editor.context.continue')}</span>}
        </label>}
        {editing ? (
          <label className={css.field}>
            {t('editor.status')}
            <select
              value={draft.status}
              disabled={busy}
              onChange={(event) => { setDraft({ ...draft, status: event.target.value as ScheduleStatus }) }}
            >
              <option value="active">{t('status.active')}</option>
              <option value="paused">{t('status.paused')}</option>
              <option value="done">{t('status.done')}</option>
            </select>
          </label>
        ) : null}
        {editing ? (
          <div className={css.history}>
            {!history || history.hasMore ? <button type="button" disabled={loading} onClick={() => { void load(record.id) }}>
              {t(history ? 'editor.older' : 'editor.history')}
            </button> : null}
            {historyError && <span role="alert">{historyError}</span>}
            {!history ? null : history.runs.length === 0 ? <span className={css.historyEmpty}>{t('run.none')}</span> : (
              <ul className={css.historyList}>
                {history.runs.map(run => (
                  <li key={run.id} className={css.historyRow}>
                    <span className={run.status === 'failed' ? css.runFail : css.runOk}>
                      {t(run.status === 'succeeded' ? 'run.succeeded' : run.status === 'skipped' ? 'run.skipped' : 'run.failed', { time: new Date(run.attemptedAt).toLocaleString() })}
                    </span>
                    <span>{t(run.trigger === 'manual' ? 'run.manual' : 'run.scheduled')}</span>
                    {run.turn !== undefined && <span>{t('run.turn', { turn: String(run.turn) })}</span>}
                    <span className={css.historyTarget} title={run.targetSessionId}>{sessionLabel(run.targetSessionId)}</span>
                    {run.error === undefined ? null : <span className={css.runFail}>{run.error}</span>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
        {failure === undefined ? null : <p className={css.formError} role="alert">{t('editor.failure', { error: failure })}</p>}
        <div className={css.drawerActions}>
          <button type="submit" disabled={busy || !valid}>{t('editor.save')}</button>
          <button type="button" disabled={busy} onClick={onClose}>{t('editor.cancel')}</button>
          {editing ? <button type="button" className={css.danger} disabled={busy} onClick={() => { void remove() }}>{t('action.delete')}</button> : null}
        </div>
      </form>
    </div>
  )
}

function Preview({ valid, rule, preview, zone, t }: {
  valid: boolean
  rule: () => SchedulerRule
  preview: ScheduleEditorVerbs['preview']
  zone: string
  t: ScheduleEditorDrawerProps['t']
}) {
  const [times, setTimes] = useState<readonly number[]>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const read = async (): Promise<void> => {
    setPending(true)
    setError('')
    setTimes(undefined)
    try {
      const result = await preview(rule())
      if (!result.ok) throw new Error(result.error.message)
      setTimes(result.value)
    } catch (err) {
      setError(String(err))
    } finally {
      setPending(false)
    }
  }
  return <div className={css.history}>
    <button disabled={!valid || pending} type="button" onClick={() => { void read() }}>{t('editor.preview')}</button>
    {error && <span role="alert">{error}</span>}
    {times && (times.length === 0 ? <small>{t('editor.noRuns')}</small> : <ol>
      {times.slice(0, 3).map(time => <li key={time}>{formatInstant(new Date(time), zone, t)}</li>)}
    </ol>)}
  </div>
}

/** Summarize a target without treating an old job session as a binding.
 * @param record - Stored schedule.
 * @param sessionLabel - Session title formatter.
 * @param t - Schedule translator.
 * @returns Destination label for the table and drawer.
 */
export function targetSummary(record: ScheduleRecord, sessionLabel: (id: SessionId) => string, t: TranslateNS<typeof NS>): string {
  const { target } = record
  if (target.kind === 'session') return t('target.session') + ' · ' + sessionLabel(target.sessionId)
  if (target.kind === 'job') {
    const model = target.model
    return [t('target.job'), target.cwd, target.preset, typeof model === 'object' ? model.provider + '/' + model.model : model].filter(Boolean).join(' · ')
  }
  return t('target.current') + ' · ' + sessionLabel(record.createdBy.sessionId)
}
