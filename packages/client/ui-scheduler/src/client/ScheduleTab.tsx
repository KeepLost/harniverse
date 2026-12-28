import { useCallback, useEffect, useRef, useState } from 'react'
import type { ScheduleRecord, ScheduleRun, SchedulerRule } from '@deepseek-ai/dsh-scheduler/client'
import type { SessionId, SessionListState } from '@deepseek-ai/dsh-client-runtime/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { InjectFace, PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-dashboard/client'
import type { ScheduleEditorVerbs } from './ScheduleEditorDrawer.tsx'
import { ScheduleEditorDrawer } from './ScheduleEditorDrawer.tsx'
import type { ScheduleTickSource } from './ScheduleListAction.tsx'
import { formatDue, NS } from './locales.ts'
import css from './ScheduleTab.module.css'

/** Remote verbs bound to the management tab. */
export interface ScheduleTabActions extends ScheduleEditorVerbs {
  /** Read the system zone from the Host when the editor opens. */
  systemTimeZone: () => Promise<RemoteResult<string>>
  /** Read every stored schedule, earliest due first. */
  listAll: () => Promise<RemoteResult<readonly ScheduleRecord[]>>
  /** Read one schedule's newest-first run history. */
  runsOf: (id: string) => Promise<RemoteResult<readonly ScheduleRun[]>>
}

/** The tab's inject face: the global Remote verbs plus the shared change tick. */
export type ScheduleTabFace = ScheduleTabActions & { hooks: { scheduleTick: ScheduleTickSource } }

/** Full props composed by the dashboard.center.tab slot. */
export type ScheduleTabProps =
  PropsRuntime<'dashboard.center.tab'>
  & InjectFace<ScheduleTabFace>
  & PropsLocale<typeof NS>

/** Drawer target: creation, or one record under edit. */
type Editor = { systemZone: string; record?: ScheduleRecord } | undefined

/** Session display label: title plus a short id tail for unambiguous jumps. */
function sessionLabelOf(byId: SessionListState['byId']): (id: SessionId) => string {
  return (id: SessionId) => {
    const title = byId[id]?.displayTitle
    return title === undefined ? `#${id.slice(0, 8)}` : `${title} (#${id.slice(0, 8)})`
  }
}

/** Bound-destination summary of one record for the table cell. */
function targetSummary(record: ScheduleRecord, sessionLabel: (id: SessionId) => string, t: TranslateNS<typeof NS>): string {
  if (record.target.kind === 'session') return `${t('target.session')} · ${sessionLabel(record.target.sessionId)}`
  if (record.target.kind === 'job') return record.jobSessionId === undefined
    ? t('target.job')
    : `${t('target.job')} · ${sessionLabel(record.jobSessionId)}`
  return `${t('target.current')} · ${sessionLabel(record.createdBy.sessionId)}`
}

/** Human summary of one rule. */
function ruleSummary(rule: SchedulerRule, t: TranslateNS<typeof NS>): string {
  if (rule.kind === 'after') return t('rule.after', { minutes: String(Math.max(1, Math.round(rule.delayMs / 60_000))) })
  if (rule.kind === 'every') return t('rule.every', { minutes: String(Math.max(1, Math.round(rule.intervalMs / 60_000))) })
  if (rule.kind === 'weekly') {
    const days = t('days').split(' ')
    const label = rule.weekdays.length === 7 ? t('kind.daily') : rule.weekdays.map(day => days[day - 1]).join(' ')
    return `${label} ${rule.time} · ${rule.timeZone}`
  }
  return rule.timeZone === undefined ? new Date(rule.at).toLocaleString()
    : `${new Date(rule.at).toLocaleString(undefined, { timeZone: rule.timeZone })} · ${rule.timeZone}`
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
  useSessions, listAll, runsOf, create, update, remove, systemTimeZone, useScheduleTick, t,
}: ScheduleTabProps) {
  const current = useSessions(state => state.current)
  const sessionIds = useSessions(state => state.ids)
  const byId = useSessions(state => state.byId)
  const sessionLabel = sessionLabelOf(byId)
  const [rows, setRows] = useState<readonly ScheduleRecord[]>([])
  const [runsById, setRunsById] = useState<Record<string, readonly ScheduleRun[]>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [editor, setEditor] = useState<Editor>(undefined)
  const [zoneError, setZoneError] = useState(false)
  const tick = useScheduleTick(value => value)
  const refreshGeneration = useRef(0)

  /**
   * Read the table and each row's newest runs.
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
      const histories = await Promise.all(records.map(async (record) => {
        const runs = await runsOf(record.id)
        return [record.id, runs.ok ? runs.value.slice(0, 5) : []] as const
      }))
      // A later read superseded this one while it was in flight; only the newest lands.
      if (generation !== refreshGeneration.current) return
      setRows(records)
      setRunsById(Object.fromEntries(histories))
    } catch {
      if (generation === refreshGeneration.current) setError(true)
    } finally {
      if (generation === refreshGeneration.current) setLoading(false)
    }
  }, [listAll, runsOf])

  useEffect(() => {
    void refresh(true)
    return () => { refreshGeneration.current++ }
  }, [refresh, tick])

  const mutate = async (run: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    try {
      await run()
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  // A created schedule needs an owning session for provenance; prefer the
  // current one, else the first known session.
  const ownerSessionId: SessionId | undefined = current ?? sessionIds[0]

  const openEditor = async (record?: ScheduleRecord): Promise<void> => {
    setBusy(true)
    setZoneError(false)
    try {
      const result = await systemTimeZone()
      if (!result.ok) throw new Error(result.error.message)
      setEditor({ systemZone: result.value, ...(record === undefined ? {} : { record }) })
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
        <span className={css.headerActions}>
          <button type="button" disabled={busy || loading} onClick={() => { void refresh() }}>{t('view.refresh')}</button>
          <button type="button" disabled={busy} onClick={() => { void openEditor() }}>{t('view.create')}</button>
        </span>
      </header>
      <div className={css.body}>
        {zoneError ? <p role="alert">{t('editor.zoneError')}</p> : null}
        {loading ? <p className={css.note}>{t('view.loading')}</p> : null}
        {!loading && error ? (
          <div className={css.note}>
            <p role="alert">{t('view.error')}</p>
            <button type="button" onClick={() => { void refresh() }}>{t('view.retry')}</button>
          </div>
        ) : null}
        {!loading && !error && rows.length === 0 ? <p className={css.note}>{t('view.empty')}</p> : null}
        {!loading && !error && rows.length > 0 ? (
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
              {rows.map((record) => {
                const lastRun = runsById[record.id]?.[0]
                return (
                  <tr key={record.id} data-schedule-row={record.id}>
                    {/* data-label is the column header the card form prints
                        beside each value once the table stops being a grid
                        (phone rule in the sheet). */}
                    <td className={css.idCell} data-label={t('table.id')} title={record.id}>{record.id.slice(0, 8)}</td>
                    <td className={css.promptCell} data-label={t('table.prompt')} title={record.prompt}>{record.prompt}</td>
                    <td data-label={t('table.target')} title={targetSummary(record, sessionLabel, t)}>{targetSummary(record, sessionLabel, t)}</td>
                    <td data-label={t('table.rule')}>{ruleSummary(record.rule, t)}</td>
                    <td data-label={t('table.next')}>{formatDue(record, t, '—')}</td>
                    <td data-label={t('table.lastRun')}>
                      {lastRun === undefined ? t('run.none') : (
                        <span title={sessionLabel(lastRun.targetSessionId)}>
                          {t(lastRun.status === 'succeeded' ? 'run.succeeded' : lastRun.status === 'skipped' ? 'run.skipped' : 'run.failed', { time: new Date(lastRun.attemptedAt).toLocaleString() })}
                          {' · '}
                          {sessionLabel(lastRun.targetSessionId)}
                        </span>
                      )}
                    </td>
                    <td data-label={t('table.status')}><span className={record.status === 'active' ? css.statusActive : record.status === 'paused' ? css.statusPaused : css.statusDone}>{t(`status.${record.status}`)}</span></td>
                    <td className={css.actionsCell}>
                      <span className={css.rowActions}>
                        <button type="button" disabled={busy} onClick={() => { void openEditor(record) }}>{t('table.edit')}</button>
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
            record={editor.record}
            systemZone={editor.systemZone}
            ownerSessionId={ownerSessionId}
            sessionIds={sessionIds}
            sessionLabel={sessionLabel}
            /* v8 ignore next -- refresh writes a history entry for every rendered row. */
            runs={editor.record === undefined ? [] : (runsById[editor.record.id] ?? [])}
            verbs={{ create, update, remove }}
            onClose={() => { setEditor(undefined) }}
            onSaved={refresh}
            t={t}
          />
        )}
      </div>
    </section>
  )
}
