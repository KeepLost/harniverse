import { useCallback, useEffect, useRef, useState } from 'react'
import type { ScheduleRecord } from '@deepseek-ai/dsh-scheduler/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { StateDot, type StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-jobs/client'
import { formatDue, NS } from './locales.ts'
import css from './ScheduleListGroup.module.css'

/** Status patch this face can apply through the scheduler Remote. */
export interface ScheduleStatusPatch {
  readonly status?: 'active' | 'paused'
}

/**
 * Injected business face of the schedule group: the scheduler Remote verbs
 * bound to this session. Callbacks from inject, live state from the refresh
 * chain — the Remote stays the single source of truth. The verbs operate
 * under the scheduler's existing management rules; listing by delivery
 * target widens no authority.
 */
export interface ScheduleListActions {
  /** Refresh the schedules delivering into this session, earliest first. */
  onRefresh: () => Promise<RemoteResult<readonly ScheduleRecord[]>>
  /** Patch one schedule's prompt and/or status. */
  onUpdate: (id: string, patch: ScheduleStatusPatch) => Promise<RemoteResult<ScheduleRecord | undefined>>
  /** Cancel one schedule. */
  onRemove: (id: string) => Promise<RemoteResult<boolean>>
}

/** The observable tick shared through the hooks compartment: every forwarded scheduler change and a finished reconnect bump it. */
export interface ScheduleTickSource {
  getSnapshot(): number
  subscribe(listener: () => void): () => void
}

/** The group's inject face: the session-bound Remote verbs plus the shared change tick. */
export type ScheduleListFace = ScheduleListActions & { hooks: { scheduleTick: ScheduleTickSource } }

/** Full props for the background-task surface's schedule group. */
export type ScheduleListGroupProps =
  PropsRuntime<'jobs.group'> & PropsLocale<typeof NS> & InjectFace<ScheduleListFace>

/** Status marker semantics for one schedule row. */
function dotState(status: ScheduleRecord['status']): StateDotState {
  switch (status) {
    case 'active': return 'ongoing'
    case 'paused': return 'warning'
    default: return 'done'
  }
}

/**
 * The 定时任务 group of the background-task surface: the schedules
 * delivering into the viewed session — its `current` records and the
 * `session` records naming it, whoever created them — each with its next
 * due moment and pause, resume, and delete. It renders nothing until the
 * scheduler Remote reports a record, so an ordinary conversation shows no
 * group for a capability it is not using. The list re-reads on mount, after
 * every mutation, and on every scheduler change the Host forwards, so a
 * schedule stored, paused, finished, or removed elsewhere follows unaided; a
 * finished reconnect re-reads too, since the events of a disconnected gap
 * are not replayed.
 * @param props - the group chrome, the namespace translator, the session-bound Remote verbs, and the change tick.
 * @returns the heading over the rows, or null when nothing delivers into this session.
 */
export function ScheduleListGroup({ groupClass, headingClass, onRefresh, onUpdate, onRemove, useScheduleTick, t }: ScheduleListGroupProps) {
  const [rows, setRows] = useState<readonly ScheduleRecord[]>([])
  const [ready, setReady] = useState(false)
  const [busyId, setBusyId] = useState<string | undefined>(undefined)
  const tick = useScheduleTick(value => value)
  const refreshGeneration = useRef(0)

  const refresh = useCallback(async () => {
    const generation = ++refreshGeneration.current
    const result = await onRefresh()
    // A later read superseded this one while it was in flight; only the newest lands.
    if (generation !== refreshGeneration.current) return
    if (result.ok) {
      setRows(result.value)
      setReady(true)
    }
  }, [onRefresh])

  useEffect(() => {
    void refresh()
    return () => { refreshGeneration.current++ }
  }, [refresh, tick])

  if (!ready || rows.length === 0) return null

  const mutate = async (id: string, run: () => Promise<unknown>): Promise<void> => {
    setBusyId(id)
    try {
      await run()
      await refresh()
    } finally {
      setBusyId(undefined)
    }
  }

  return (
    <section className={groupClass} data-group="schedules">
      <h3 className={headingClass}>{t('group.schedules')}</h3>
      <ul className={css.list} aria-label={t('list.aria')}>
        {rows.map((row) => {
          const paused = row.status === 'paused'
          const settled = row.status !== 'active' && row.status !== 'paused'
          const busy = busyId === row.id
          const due = formatDue(row, t, t('due.none'))
          return (
            <li
              key={row.id}
              className={settled ? `${css.row} ${css.rowSettled}` : css.row}
              aria-label={t('row.aria', { prompt: row.name || row.prompt })}
            >
              <StateDot state={dotState(row.status)} className={css.rowDot} />
              <span className={css.label} title={row.prompt}>{row.name || row.prompt}</span>
              <span className={css.due} title={due}>{due}</span>
              {settled
                ? null
                : (
                  <span className={css.actions}>
                    <button
                      type="button"
                      className={css.action}
                      disabled={busy}
                      onClick={() => {
                        void mutate(row.id, () => onUpdate(row.id, {
                          status: paused ? 'active' : 'paused',
                        }))
                      }}
                    >
                      {paused ? t('action.resume') : t('action.pause')}
                    </button>
                    <button
                      type="button"
                      className={css.action}
                      disabled={busy}
                      onClick={() => {
                        void mutate(row.id, () => onRemove(row.id))
                      }}
                    >
                      {t('action.delete')}
                    </button>
                  </span>
                )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
