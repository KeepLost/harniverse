import { useCallback, useEffect, useMemo, useState } from 'react'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { GovernorOverview, SessionResourceRow } from '@deepseek-ai/dsh-governor/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { formatBytes } from './bytes.ts'
import { formatDuration } from './duration.ts'
import { NS } from './locales.ts'
import css from './GovernorResourcesTab.module.css'

/** Injected business face of the resources tab (the governor Remote verbs). */
export interface GovernorResourcesActions {
  overview: () => Promise<RemoteResult<GovernorOverview>>
  adjustQuota: (sessionId: string, memoryBytes: number | null) => Promise<RemoteResult<unknown>>
  pollMs: number
}

/** Full props composed by the dashboard.center.tab slot. */
export type GovernorResourcesTabProps =
  PropsRuntime<'dashboard.center.tab'>
  & InjectFace<GovernorResourcesActions>
  & PropsLocale<typeof NS>

type LoadState = 'loading' | 'ready' | 'error'

/** Stall rows the board lists under the host sentinels, newest first. */
const STALL_ROWS = 5

/** Label the explicit quota cell; non-shared rows always carry a quota. */
function quotaLabel(row: SessionResourceRow, t: PropsLocale<typeof NS>['t']): string {
  /* v8 ignore next 1 -- the builder sets quotaBytes exactly when an override
     exists, so shared === false implies a defined quota; 0 narrows the type. */
  return formatBytes(row.quota.quotaBytes ?? 0, t)
}

/**
 * The resources tab: one row per session with live metering, quota state,
 * breach badges, and inline quota negotiation, under the enforcement tier and
 * the global budget bar with host sentinels, including how long the Host main
 * thread was blocked over the last minute.
 * @param props - tab slot currency, the Remote verbs, and the translator.
 * @returns the resources surface.
 */
export function GovernorResourcesTab({ overview: fetchOverview, adjustQuota, pollMs, t }: GovernorResourcesTabProps) {
  const [state, setState] = useState<LoadState>('loading')
  const [overview, setOverview] = useState<GovernorOverview | undefined>(undefined)
  const [quotaDrafts, setQuotaDrafts] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    const result = await fetchOverview()
    if (!result.ok) {
      setState('error')
      return
    }
    setOverview(result.value)
    setState('ready')
  }, [fetchOverview])

  useEffect(() => {
    void refresh()
    const poll = setInterval(() => { void refresh() }, pollMs)
    return () => { clearInterval(poll) }
  }, [refresh, pollMs])

  const mutate = useCallback(async (run: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await run()
      await refresh()
    } finally {
      setBusy(false)
    }
  }, [refresh])

  const rows = overview?.sessions ?? []
  const budget = overview?.globalLimitBytes ?? null
  const liveRss = overview?.liveRssBytes ?? 0
  const globalPct = budget !== null && budget > 0
    ? Math.min(100, Math.round(liveRss / budget * 100))
    : 0

  return (
    <div className={css.tabBody}>
      <div className={css.tabToolbar}>
        {overview !== undefined ? <span className={css.tier}>{t(`tier.${overview.tier}` as const)}</span> : <span />}
        <button type="button" className={css.button} onClick={() => { void refresh() }}>{t('view.refresh')}</button>
      </div>
      {overview !== undefined ? (
        budget !== null ? (
          <div className={css.global}>
            <span>{t('global.usage', { used: formatBytes(overview.liveRssBytes, t), limit: formatBytes(budget, t) })}</span>
            <span className={css.bar} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={globalPct}>
              <span className={css.barFill} style={{ width: `${globalPct}%` }} />
            </span>
            {overview.hostFreeBytes !== undefined ? <span>{t('host.free', { free: formatBytes(overview.hostFreeBytes, t) })}</span> : null}
            {overview.hostNetRxBytes !== undefined && overview.hostNetTxBytes !== undefined
              ? <span>{t('host.net', { rx: formatBytes(overview.hostNetRxBytes, t), tx: formatBytes(overview.hostNetTxBytes, t) })}</span>
              : null}
            <span>{t('host.loop', { max: formatDuration(overview.hostLoop.maxStallMs, t), stalled: formatDuration(overview.hostLoop.stalledMs, t) })}</span>
          </div>
        ) : (
          <div className={css.global}>
            <span>{t('global.disabled')}</span>
            {overview.hostFreeBytes !== undefined ? <span>{t('host.free', { free: formatBytes(overview.hostFreeBytes, t) })}</span> : null}
            {overview.hostNetRxBytes !== undefined && overview.hostNetTxBytes !== undefined
              ? <span>{t('host.net', { rx: formatBytes(overview.hostNetRxBytes, t), tx: formatBytes(overview.hostNetTxBytes, t) })}</span>
              : null}
            <span>{t('host.loop', { max: formatDuration(overview.hostLoop.maxStallMs, t), stalled: formatDuration(overview.hostLoop.stalledMs, t) })}</span>
          </div>
        )
      ) : null}
      {overview !== undefined && overview.hostLoop.stalls.length > 0 ? (
        <ul className={css.stalls} aria-label={t('host.stalls')}>
          {overview.hostLoop.stalls.slice(0, STALL_ROWS).map((stall, index) => (
            <li key={index}>{t('host.stall', { time: new Date(stall.at).toLocaleTimeString(), blocked: formatDuration(stall.blockedMs, t) })}</li>
          ))}
        </ul>
      ) : null}
      {state === 'loading' ? <p className={css.note}>{t('view.loading')}</p> : null}
      {state === 'error' ? (
        <p className={css.note}>
          {t('view.error')}
          <button type="button" className={css.button} onClick={() => { void refresh() }}>{t('view.retry')}</button>
        </p>
      ) : null}
      {state === 'ready' && rows.length === 0 ? <p className={css.note}>{t('view.empty')}</p> : null}
      {state === 'ready' && rows.length > 0 ? (
        <table className={css.table}>
          <thead>
            <tr>
              <th scope="col">{t('table.session')}</th>
              <th scope="col">{t('table.commands')}</th>
              <th scope="col">{t('table.cpu')}</th>
              <th scope="col">{t('table.memory')}</th>
              <th scope="col">{t('table.quota')}</th>
              <th scope="col">{t('table.breaches')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(row => (
              <SessionRow
                key={row.sessionId}
                row={row}
                busy={busy}
                draft={quotaDrafts[row.sessionId] ?? ''}
                onDraft={(value) => { setQuotaDrafts(current => ({ ...current, [row.sessionId]: value })) }}
                onApply={() => {
                  const draft = quotaDrafts[row.sessionId] ?? ''
                  const mib = Number(draft)
                  const bytes = draft.trim().length === 0 || !Number.isFinite(mib) || mib <= 0 ? null : Math.round(mib * 1024 * 1024)
                  void mutate(() => adjustQuota(row.sessionId, bytes))
                }}
                onClear={() => { void mutate(() => adjustQuota(row.sessionId, null)) }}
                t={t}
              />
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  )
}

/** Props of one board row. */
interface SessionRowProps {
  readonly row: SessionResourceRow
  readonly busy: boolean
  readonly draft: string
  readonly onDraft: (value: string) => void
  readonly onApply: () => void
  readonly onClear: () => void
  readonly t: PropsLocale<typeof NS>['t']
}

/** One session rendered as a process row. */
function SessionRow({ row, busy, draft, onDraft, onApply, onClear, t }: SessionRowProps) {
  const limit = row.quota.effectiveLimitBytes
  const pct = useMemo(() => {
    const ratio = limit !== null && limit > 0 ? row.rssBytes / limit : 0
    return Math.min(100, Math.round(ratio * 100))
  }, [row.rssBytes, limit])
  return (
    <tr>
      <td className={css.session} title={row.sessionId}>{row.sessionId}</td>
      <td>{row.commands}</td>
      <td>{row.cpuTicks}</td>
      <td>
        <div className={css.memoryCell}>
          <span>{limit !== null ? `${formatBytes(row.rssBytes, t)} / ${formatBytes(limit, t)}` : formatBytes(row.rssBytes, t)}</span>
          <span className={css.bar} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
            <span className={pct >= 90 ? css.barFillHot : css.barFill} style={{ width: `${pct}%` }} />
          </span>
        </div>
      </td>
      <td>
        <div className={css.quotaCell}>
          <span>
            {row.quota.shared
              ? (limit !== null ? t('quota.shared') : t('quota.unlimited'))
              : quotaLabel(row, t)}
          </span>
          <input
            className={css.quotaInput}
            type="number"
            min={1}
            placeholder={t('quota.set')}
            value={draft}
            disabled={busy}
            onChange={(event) => { onDraft(event.target.value) }}
          />
          <button type="button" className={css.button} disabled={busy} onClick={onApply}>{t('quota.apply')}</button>
          {!row.quota.shared
            ? <button type="button" className={css.button} disabled={busy} onClick={onClear}>{t('quota.clear')}</button>
            : null}
        </div>
      </td>
      <td>
        {row.breaches.length === 0 ? '—' : row.breaches.map((breach, index) => (
          <span key={index} className={css.breach} title={String(breach.at)}>{t(`breach.${breach.kind}` as const)}</span>
        ))}
      </td>
    </tr>
  )
}
