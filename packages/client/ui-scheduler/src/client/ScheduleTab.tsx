import { useCallback, useEffect, useRef, useState } from 'react'
import type { ScheduleRecord, ScheduleRun, SchedulerRule } from '@deepseek-ai/dsh-scheduler/client'
import type { SessionId, SessionListState } from '@deepseek-ai/dsh-client-runtime/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { InjectFace, PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-dashboard/client'
import type { ScheduleEditorVerbs } from './ScheduleEditorDrawer.tsx'
import { ScheduleEditorDrawer, targetSummary } from './ScheduleEditorDrawer.tsx'
import type { ScheduleTickSource } from './ScheduleListAction.tsx'
import { formatDue, formatInstant, NS } from './locales.ts'
import css from './ScheduleTab.module.css'

/** Remote verbs bound to the management tab. */
export interface ScheduleTabActions extends ScheduleEditorVerbs {
  /** Read the system zone from the Host when the editor opens. */
  systemTimeZone: () => Promise<RemoteResult<string>>
  /** Read every stored schedule, earliest due first. */
  listAll: () => Promise<RemoteResult<readonly ScheduleRecord[]>>
  /** Deliver a job into a new session. */
  runNow: (id: string) => Promise<RemoteResult<ScheduleRun>>
}

/** The tab's inject face: the global Remote verbs plus the shared change tick. */
export type ScheduleTabFace = ScheduleTabActions & { hooks: { scheduleTick: ScheduleTickSource } }

/** Full props composed by the dashboard.center.tab slot. */
export type ScheduleTabProps =
  PropsRuntime<'dashboard.center.tab'>
  & InjectFace<ScheduleTabFace>
  & PropsLocale<typeof NS>

/** Drawer target: creation, or one record under edit. */
type Editor = { systemZone: string; record?: ScheduleRecord; copy?: ScheduleRecord } | undefined

/** Session display label: title plus a short id tail for unambiguous jumps. */
function sessionLabelOf(byId: SessionListState['byId']): (id: SessionId) => string {
  return (id: SessionId) => {
    const title = byId[id]?.displayTitle
    return title === undefined ? `#${id.slice(0, 8)}` : `${title} (#${id.slice(0, 8)})`
  }
}

/** Human summary of one rule. */
function ruleSummary(rule: SchedulerRule, t: TranslateNS<typeof NS>): string {
  if (rule.kind === 'after') return t('rule.after', { minutes: String(rule.delayMs / 60_000) })
  if (rule.kind === 'every') return t('rule.every', { minutes: String(rule.intervalMs / 60_000) })
  if (rule.kind === 'weekly') {
    const days = t('days').split(' ')
    const label = rule.weekdays.length === 7 ? t('kind.daily') : rule.weekdays.map(day => days[day - 1]).join(' ')
    return `${label} ${rule.time} · ${rule.timeZone}`
  }
  if (rule.kind === 'at') return formatInstant(new Date(rule.at), rule.timeZone, t)
  return t(`kind.${rule.kind}`) + ' · ' + rule.expression + ' · ' + rule.timeZone
}

/**
 * The schedules management tab of the dashboard: every stored schedule in
 * one table (id, prompt, bound session, rule, due moments, status, latest
 * delivery), a create/edit drawer, and the pause/resume and delete verbs
 * over the global Remote surface. The table re-reads on mount, on request,
 * after every mutation, and on every scheduler change the Host forwards, so
 * a schedule stored, edited, dispatched, or removed elsewhere shows up
 * unaided; a finished reconnect re-reads too, since the events of a
 * disconnected gap are not replayed.
 * @param props - dashboard tab currency, the Remote verbs, the change tick, and the translator.
 * @returns the management tab surface.
 */
export function ScheduleTab({
  useSessions, listAll, runPage, runNow, preview, createGlobal, create, update, remove, systemTimeZone, useScheduleTick, t,
}: ScheduleTabProps) {
  const current = useSessions(state => state.current)
  const sessionIds = useSessions(state => state.ids)
  const byId = useSessions(state => state.byId)
  const sessionLabel = sessionLabelOf(byId)
  const [rows, setRows] = useState<readonly ScheduleRecord[]>([])
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('')
  const [notice, setNotice] = useState('')
  const visible = rows.filter(row => (!status || row.status === status)
    && [row.id, row.name, row.prompt].some(text => text?.toLowerCase().includes(search.trim().toLowerCase())))
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [editor, setEditor] = useState<Editor>(undefined)
  const [zoneError, setZoneError] = useState(false)
  const tick = useScheduleTick(value => value)
  const refreshGeneration = useRef(0)

  /**
   * Read the table without fetching delivery history.
   * @param background - whether a change tick prompted the read; a background read leaves the rendered table in place.
   */
  const refresh = useCallback(async (background = false): Promise<void> => {
    if (!background) setLoading(true)
    setError(false)
    const generation = ++refreshGeneration.current
    try {
      const result = await listAll()
      if (!result.ok) throw new Error(result.error.message)
      const records = [...result.value].sort((a, b) => (a.nextDue ?? Infinity) - (b.nextDue ?? Infinity))
      // A later read superseded this one while it was in flight; only the newest lands.
      if (generation !== refreshGeneration.current) return
      setRows(records)
    } catch {
      if (generation === refreshGeneration.current) setError(true)
    } finally {
      if (generation === refreshGeneration.current) setLoading(false)
    }
  }, [listAll])

  useEffect(() => {
    void refresh(true)
    return () => { refreshGeneration.current++ }
  }, [refresh, tick])

  const mutate = async (run: () => Promise<RemoteResult<unknown>>): Promise<void> => {
    setBusy(true)
    try {
      setNotice('')
      const result = await run()
      if (!result.ok) throw new Error(result.error.message)
      await refresh()
    } catch (err) {
      setNotice(t('action.failed', { error: String(err) }))
    } finally {
      setBusy(false)
    }
  }

  const openEditor = async (record?: ScheduleRecord, copy = false): Promise<void> => {
    setBusy(true)
    setZoneError(false)
    try {
      const result = await systemTimeZone()
      if (!result.ok) throw new Error(result.error.message)
      setEditor({ systemZone: result.value, ...(record === undefined ? {} : copy ? { copy: record } : { record }) })
    } catch {
      setZoneError(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className={css.view} aria-label={t('view.title')}>
      <header className={css.header}>
        <span className={css.summary}>{t('view.summary', { count: String(rows.length) })}</span>
        <input className={css.filter} type="search" aria-label={t('view.search')} placeholder={t('view.search')} value={search}
          onChange={(event) => { setSearch(event.target.value) }} />
        <select className={css.filter} aria-label={t('view.filter')} value={status}
          onChange={(event) => { setStatus(event.target.value) }}>
          <option value="">{t('view.all')}</option>
          <option value="active">{t('status.active')}</option>
          <option value="paused">{t('status.paused')}</option>
          <option value="done">{t('status.done')}</option>
        </select>
        <span className={css.headerActions}>
          <button type="button" disabled={busy || loading} onClick={() => { void refresh() }}>{t('view.refresh')}</button>
          <button type="button" disabled={busy} onClick={() => { void openEditor() }}>{t('view.create')}</button>
        </span>
      </header>
      <div className={css.body}>
        {notice && <p role="status">{notice}</p>}
        {zoneError ? <p role="alert">{t('editor.zoneError')}</p> : null}
        {loading ? <p className={css.note}>{t('view.loading')}</p> : null}
        {!loading && error ? (
          <div className={css.note}>
            <p role="alert">{t('view.error')}</p>
            <button type="button" onClick={() => { void refresh() }}>{t('view.retry')}</button>
          </div>
        ) : null}
        {!loading && !error && rows.length === 0 ? <p className={css.note}>{t('view.empty')}</p> : null}
        {!loading && !error && rows.length > 0 && visible.length === 0 ? <p className={css.note}>{t('view.none')}</p> : null}
        {!loading && !error && visible.length > 0 ? (
          <table className={css.table}>
            <thead>
              <tr>
                <th>{t('table.id')}</th>
                <th>{t('table.prompt')}</th>
                <th>{t('table.target')}</th>
                <th>{t('table.rule')}</th>
                <th>{t('table.next')}</th>
                <th>{t('table.lastRun')}</th>
                <th>{t('table.status')}</th>
                <th>{t('table.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((record) => {
                return (
                  <tr key={record.id} data-schedule-row={record.id}>
                    {/* data-label is the column header the card form prints
                        beside each value once the table stops being a grid
                        (phone rule in the sheet). */}
                    <td className={css.idCell} data-label={t('table.id')} title={record.id}>{record.id.slice(0, 8)}</td>
                    <td className={css.promptCell} data-label={t('table.prompt')} title={record.prompt}><strong>{record.name}</strong> {record.prompt}</td>
                    <td data-label={t('table.target')} title={targetSummary(record, sessionLabel, t)}>{targetSummary(record, sessionLabel, t)}</td>
                    <td data-label={t('table.rule')}>{ruleSummary(record.rule, t)}</td>
                    <td data-label={t('table.next')}>{formatDue(record, t, '—')}</td>
                    <td data-label={t('table.lastRun')}>
                      {record.lastRunAt === undefined ? t('run.none') : new Date(record.lastRunAt).toLocaleString()}
                      {record.lastError}
                    </td>
                    <td data-label={t('table.status')}><span className={record.status === 'active' ? css.statusActive : record.status === 'paused' ? css.statusPaused : css.statusDone}>{t(`status.${record.status}`)}</span></td>
                    <td className={css.actionsCell}>
                      <span className={css.rowActions}>
                        <button type="button" disabled={busy} onClick={() => { void openEditor(record) }}>{t('table.edit')}</button>
                        <button type="button" disabled={busy} onClick={() => { void openEditor(record, true) }}>{t('action.copy')}</button>
                        {record.target.kind === 'job' ? (
                          <button type="button" disabled={busy} onClick={() => { void mutate(async () => {
                            const result = await runNow(record.id)
                            if (result.ok) {
                              const run = result.value
                              setNotice(run.status === 'succeeded' ? t('action.sent', { session: sessionLabel(run.targetSessionId) })
                                : t('action.failed', { error: run.error ?? run.status }))
                            }
                            return result
                          }) }}>{t('action.run')}</button>
                        ) : null}
                        {record.status === 'done' ? null : (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => { void mutate(() => update(record.id, { status: record.status === 'paused' ? 'active' : 'paused' })) }}
                          >
                            {record.status === 'paused' ? t('action.resume') : t('action.pause')}
                          </button>
                        )}
                        <button type="button" disabled={busy} onClick={() => { void mutate(() => remove(record.id)) }}>{t('action.delete')}</button>
                      </span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        ) : null}
        {editor === undefined ? null : (
          <ScheduleEditorDrawer
            key={editor.record?.id ?? JSON.stringify(editor.copy?.id)}
            copy={editor.copy}
            record={editor.record}
            systemZone={editor.systemZone}
            ownerSessionId={current}
            sessionIds={sessionIds}
            sessionLabel={sessionLabel}
            verbs={{ create, createGlobal, preview, runPage, update, remove }}
            onClose={() => { setEditor(undefined) }}
            onSaved={refresh}
            t={t}
          />
        )}
      </div>
    </section>
  )
}
