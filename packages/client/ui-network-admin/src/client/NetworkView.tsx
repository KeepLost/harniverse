import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  AuthorityStatus, EntryGap, NetworkAuditPage, NetworkAuditRequest, NetworkNodeRow, NetworkOverview,
  NetworkRelationRequest, NetworkRelationResult,
} from '@deepseek-ai/dsh-network-authority/types'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { NS } from './locales.ts'
import { issueText, refusalText } from './issues.ts'
import css from './network.module.css'

/** The observable tick shared through the hooks compartment: every forwarded network event bumps it. */
export interface NetworkTickSource {
  getSnapshot(): number
  subscribe(listener: () => void): () => void
}

/** The owner verbs the host network namespace exposes behind the administer capability. */
export interface NetworkActions {
  overview: () => Promise<RemoteResult<NetworkOverview>>
  relation: (input: NetworkRelationRequest) => Promise<RemoteResult<NetworkRelationResult>>
  audit: (input: NetworkAuditRequest) => Promise<RemoteResult<NetworkAuditPage>>
  create: (input: {}) => Promise<RemoteResult<AuthorityStatus>>
}

export type NetworkViewProps =
  PropsRuntime<'dashboard.center.tab'>
  & InjectFace<NetworkActions & { hooks: { networkTick: NetworkTickSource } }>
  & PropsLocale<typeof NS>

type Translate = NetworkViewProps['t']

/** One queue registration as the overview lists them. */
type RegistrationRow = NetworkOverview['registrations'][number]

/** One audited message as the broker serves a page. */
type AuditEntry = NetworkAuditPage['entries'][number]

/** One rule as the overview lists it. */
type RuleRow = NetworkOverview['rules'][number]

/** The relation operations a node row or a rule row offers. */
type RowOperation = 'admission.withdraw' | 'admission.readmit' | 'edge.detach' | 'node.destroy' | 'rule.revoke'

/** The request one row action submits, before the typed reason joins it. */
type RowRequest = Readonly<Omit<NetworkRelationRequest, 'reason'>> & { readonly operation: RowOperation }

/** The row action whose confirm step is open, keyed by the row it opens on. */
interface ConfirmingRelation {
  readonly rowKey: string
  readonly request: RowRequest
}

/** Placeholder for a figure the overview does not carry. */
const DASH = '—'

/** The closed network actions a rule may cover, in the kernel's order. */
const ACTIONS = [
  'child.create', 'child.join', 'free.start', 'peer.open', 'peer.use', 'queue.publish', 'queue.read', 'queue.subscribe',
  'queue.audit', 'rest.call', 'file.export', 'file.import', 'queue.create',
] as const

/** The most days an issued rule stays effective. */
const DAYS_MAX = 3650

/** Parse the days a rule stays effective; anything but a whole number from 1 to the ceiling is no draft.
 * @param days - the days as the owner typed them.
 * @returns the whole number of days, or nothing when the draft is invalid. */
function ruleDays(days: string): number | undefined {
  const trimmed = days.trim()
  if (!/^[0-9]+$/.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return parsed >= 1 && parsed <= DAYS_MAX ? parsed : undefined
}

/** Render one id shortened to its first eight characters, the full id in the title.
 * @param id - the id to render.
 * @returns the shortened id. */
function short(id: string): ReactElement {
  return <span title={id}>{id.slice(0, 8)}</span>
}

/** Format one Unix-millisecond timestamp as an ISO instant.
 * @param at - Unix milliseconds.
 * @returns the ISO 8601 instant. */
function instant(at: number): string {
  return new Date(at).toISOString()
}

/** Localize the serving mode of a bound home.
 * @param t - the localized copy face.
 * @param mode - the serving mode.
 * @returns the localized label. */
function modeLabel(t: Translate, mode: Exclude<AuthorityStatus['mode'], 'none'>): string {
  return mode === 'normal' ? t('modeNormal') : t('modeReadOnly')
}

/** Localize one node's relation; a withdrawn admission stays an attached edge.
 * @param t - the localized copy face.
 * @param relation - the relation as the host reports it.
 * @returns the localized label. */
function relationLabel(t: Translate, relation: NetworkNodeRow['relation']): string {
  return relation === 'root' ? t('relationRoot')
    : relation === 'attached' ? t('relationAttached')
      : relation === 'withdrawn' ? t('relationWithdrawn')
        : t('relationEnded')
}

/** Localize one node's life.
 * @param t - the localized copy face.
 * @param life - the life as the host reports it.
 * @returns the localized label; a destroyed node is a tombstone. */
function lifeLabel(t: Translate, life: NetworkNodeRow['life']): string {
  return life === 'live' ? t('lifeLive') : t('lifeDestroyed')
}

/** Localize the confirmation button of one row action.
 * @param t - the localized copy face.
 * @param operation - the operation the open confirm step submits.
 * @returns the localized button label. */
function confirmLabel(t: Translate, operation: RowOperation): string {
  return operation === 'admission.withdraw' ? t('confirmWithdraw')
    : operation === 'admission.readmit' ? t('confirmReadmit')
      : operation === 'edge.detach' ? t('confirmDetach')
        : operation === 'node.destroy' ? t('confirmDestroy')
          : t('confirmRevoke')
}

/** Name one rule's target: the holder's own node, or the typed object's kind and shortened id.
 * @param t - the localized copy face.
 * @param target - the target as the host reports it.
 * @param holder - the node that holds the rule.
 * @returns the localized target label. */
function ruleTargetLabel(t: Translate, target: RuleRow['scope']['targets'][number], holder: string): string {
  return target.kind === 'node' && target.id === holder ? t('targetOwnNode') : `${target.kind} ${target.id.slice(0, 8)}`
}

/** Localize why one period of the entry log accounts for nothing.
 * @param t - the localized copy face.
 * @param cause - the gap cause as the host reports it.
 * @returns the localized label. */
function gapCauseLabel(t: Translate, cause: EntryGap['cause']): string {
  return cause === 'append-failed' ? t('gapAppendFailed') : cause === 'damaged' ? t('gapDamaged') : t('gapUnreadable')
}

/** Localize one audited message's target.
 * @param t - the localized copy face.
 * @param target - the target as the broker reports it.
 * @returns the subscribers label, or the addressed instance. */
function targetLabel(t: Translate, target: AuditEntry['target']): string {
  return target === 'subscribers' ? t('targetSubscribers') : t('targetInstance', { id: target.id.slice(0, 8) })
}

export function NetworkView({ overview: load, relation, audit, create, useNetworkTick, t }: NetworkViewProps) {
  const [overview, setOverview] = useState<NetworkOverview>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [confirmingRelation, setConfirmingRelation] = useState<ConfirmingRelation>()
  const [confirmingCreate, setConfirmingCreate] = useState(false)
  const [reason, setReason] = useState('')
  const [endpoint, setEndpoint] = useState('')
  const [instance, setInstance] = useState('')
  const [releaseEndpoint, setReleaseEndpoint] = useState('')
  const [releaseReason, setReleaseReason] = useState('')
  const [auditPick, setAuditPick] = useState<RegistrationRow>()
  const [auditFrom, setAuditFrom] = useState('0')
  const [auditReason, setAuditReason] = useState('')
  const [auditPage, setAuditPage] = useState<NetworkAuditPage>()
  const [ruleHolder, setRuleHolder] = useState('')
  const [ruleActions, setRuleActions] = useState<readonly string[]>([])
  const [ruleDaysDraft, setRuleDaysDraft] = useState('30')
  const [ruleRedelegable, setRuleRedelegable] = useState(false)
  const tick = useNetworkTick(value => value)
  const refreshGeneration = useRef(0)

  const refresh = useCallback(async () => {
    const generation = ++refreshGeneration.current
    try {
      const result = await load()
      if (generation !== refreshGeneration.current) return
      if (result.ok) {
        setOverview(result.value)
        setError(undefined)
      } else {
        setError(issueText(t, result.error))
      }
    } catch (cause) {
      if (generation === refreshGeneration.current) {
        setError(cause instanceof Error ? cause.message : String(cause))
      }
    }
  }, [load, t])

  useEffect(() => {
    void refresh()
    return () => { refreshGeneration.current++ }
  }, [refresh, tick])

  /** Run one owner action behind the busy mark and refresh; the action's failure lands after the refresh, which cannot clear it.
   * @param action - the action to run; resolves to the failure text to show, or to nothing when it succeeded. */
  const run = async (action: () => Promise<string | undefined>): Promise<void> => {
    setBusy(true)
    setError(undefined)
    let failure: string | undefined
    try {
      failure = await action()
      await refresh()
    } catch (cause) {
      failure = cause instanceof Error ? cause.message : String(cause)
    } finally {
      setBusy(false)
    }
    if (failure !== undefined) setError(failure)
  }

  /** Submit one relation operation; a wire failure and an in-band refusal both land as operator copy.
   * @param request - the operation and the fields it reads.
   * @returns the failure text, or nothing when the operation committed. */
  const relate = async (request: NetworkRelationRequest): Promise<string | undefined> => {
    const result = await relation(request)
    if (!result.ok) return issueText(t, result.error)
    return result.value.ok ? undefined : refusalText(t, result.value.rejection)
  }

  /** Confirm the open row action: the typed reason is required, then the operation submits.
   * @param request - the request the open confirm step submits. */
  const confirmRelation = (request: RowRequest): void => {
    setConfirmingRelation(undefined)
    const typed = reason.trim()
    if (typed === '') {
      setError(t('reasonRequired'))
      return
    }
    void run(() => relate({ ...request, reason: typed }))
  }

  /** The inline confirm step one row swaps to: the shared reason input, the confirming button, and the way back.
   * @param operation - the operation the step confirms.
   * @param request - the request the step submits once the reason is typed. */
  const confirmStep = (operation: RowOperation, request: RowRequest) => (
    <span className={css.confirm}>
      <input
        className={css.input}
        type="text"
        aria-label={t('reasonPlaceholder')}
        placeholder={t('reasonPlaceholder')}
        value={reason}
        onChange={(event) => { setReason(event.currentTarget.value) }}
      />
      <button type="button" className={css.danger} disabled={busy} onClick={() => { confirmRelation(request) }}>{confirmLabel(t, operation)}</button>
      <button type="button" className={css.button} disabled={busy} onClick={() => { setConfirmingRelation(undefined) }}>{t('cancel')}</button>
    </span>
  )

  /** Issue the drafted rule on the root basis; an incomplete draft stays in the browser.
   * @param holder - the live node the drafted rule names as its holder; empty where no node is live. */
  const issueRule = (holder: string): void => {
    const actions = ACTIONS.filter(action => ruleActions.includes(action))
    const days = ruleDays(ruleDaysDraft)
    if (holder === '' || actions.length === 0 || days === undefined) {
      setError(t('ruleInvalid'))
      return
    }
    void run(() => relate({
      operation: 'rule.delegate',
      basis: 'root',
      rule: { holder, actions, mode: 'delegated', validUntil: Date.now() + days * 86_400_000, redelegable: ruleRedelegable },
    }))
  }

  /** Register the drafted endpoint, for the drafted instance when one is named. */
  const register = (): void => {
    const address = endpoint.trim()
    if (address === '') {
      setError(t('endpointRequired'))
      return
    }
    const target = instance.trim()
    void run(() => relate({ operation: 'endpoint.register', endpointId: address, ...(target === '' ? {} : { instanceId: target }) }))
  }

  /** Release the drafted endpoint against its drafted reason. */
  const release = (): void => {
    const address = releaseEndpoint.trim()
    const typed = releaseReason.trim()
    if (address === '' || typed === '') {
      setError(t('releaseInvalid'))
      return
    }
    void run(() => relate({ operation: 'endpoint.release', endpointId: address, reason: typed }))
  }

  /** Read the picked registration's audit body from the drafted offset, for the drafted reason. */
  const runAudit = (): void => {
    const from = /^[0-9]+$/.test(auditFrom.trim()) ? Number(auditFrom) : undefined
    const typed = auditReason.trim()
    if (auditPick === undefined || from === undefined || typed === '') {
      setError(t('auditInvalid'))
      return
    }
    void run(async () => {
      const result = await audit({ brokerId: auditPick.brokerId, queueId: auditPick.queueId, fromOffset: from, reason: typed })
      if (!result.ok) return issueText(t, result.error)
      setAuditPage(result.value)
      return undefined
    })
  }

  // The live nodes a drafted rule may name as its holder; the first one is the draft's default.
  const holders = overview?.nodes.filter(row => row.life === 'live') ?? []
  const holder = ruleHolder === '' ? holders[0]?.nodeId ?? '' : ruleHolder

  return (
    <div className={css.view} role="region" aria-label={t('viewRegion')}>
      <header className={css.header}>
        <span className={css.title}>{t('title')}</span>
        <button type="button" className={css.button} onClick={() => { void refresh() }} disabled={busy}>{t('refresh')}</button>
      </header>
      <div className={css.body}>
        {error !== undefined && <p className={css.error} role="alert">{error}</p>}
        {overview === undefined && error === undefined && <p className={css.empty}>{t('loading')}</p>}
        {overview !== undefined && overview.status.mode === 'none' && (
          <section className={css.emptyState} aria-label={t('unboundTitle')}>
            <p className={css.empty}>{t('unbound')}</p>
            <span className={css.confirm}>
              {confirmingCreate
                ? (
                  <>
                    <button type="button" className={css.danger} disabled={busy} onClick={() => {
                      setConfirmingCreate(false)
                      void run(async () => {
                        const result = await create({})
                        return result.ok ? undefined : issueText(t, result.error)
                      })
                    }}>{t('confirmCreate')}</button>
                    <button type="button" className={css.button} disabled={busy} onClick={() => { setConfirmingCreate(false) }}>{t('cancel')}</button>
                  </>
                )
                : <button type="button" className={css.button} disabled={busy} onClick={() => { setConfirmingCreate(true) }}>{t('create')}</button>}
            </span>
          </section>
        )}
        {overview !== undefined && overview.status.mode !== 'none' && (
          <>
            <section className={css.card} aria-label={t('statusSection')}>
              <h3 className={css.sectionTitle}>{t('statusSection')}</h3>
              <dl className={css.facts}>
                <dt>{t('factMode')}</dt>
                <dd>
                  <span>{modeLabel(t, overview.status.mode)}</span>
                  {overview.status.recovery !== undefined
                    && <span className={css.warn}>{overview.status.recovery.reason} · {overview.status.recovery.detail}</span>}
                </dd>
                <dt>{t('factNetwork')}</dt>
                <dd className={css.mono}>{overview.status.networkId ?? DASH}</dd>
                <dt>{t('factRoot')}</dt>
                <dd className={css.mono}>{overview.status.rootId ?? DASH}</dd>
                <dt>{t('factOrigin')}</dt>
                <dd className={css.mono}>{overview.status.controlOrigin ?? DASH}</dd>
                <dt>{t('factRevision')}</dt>
                <dd>{overview.status.revision}</dd>
                <dt>{t('factLease')}</dt>
                <dd>{overview.status.offlineLeaseMaxMs === 0 ? t('leaseNone') : t('leaseSeconds', { seconds: String(overview.status.offlineLeaseMaxMs / 1000) })}</dd>
                <dt>{t('factSuccessor')}</dt>
                <dd className={css.mono}>{overview.status.successor === undefined ? t('successorNone') : t('successorHanded', { networkId: overview.status.successor.networkId })}</dd>
                <dt>{t('factHost')}</dt>
                <dd>
                  {overview.host === undefined
                    ? t('hostAbsent')
                    : overview.host.applied
                      ? t('hostApplied', { revision: String(overview.host.watermark) })
                      : t('hostBehind', { watermark: String(overview.host.watermark), revision: String(overview.status.revision) })}
                </dd>
              </dl>
            </section>
            <section className={css.card} aria-label={t('nodesSection')}>
              <h3 className={css.sectionTitle}>{t('nodesSection')}</h3>
              <table className={css.table}>
                <thead>
                  <tr>
                    <th scope="col">{t('colNode')}</th>
                    <th scope="col">{t('colRelation')}</th>
                    <th scope="col">{t('colLife')}</th>
                    <th scope="col">{t('colKind')}</th>
                    <th scope="col">{t('colParent')}</th>
                    <th scope="col">{t('colAccount')}</th>
                    <th scope="col">{t('colDecider')}</th>
                    <th scope="col">{t('colConfirmation')}</th>
                    <th scope="col">{t('colActions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.nodes.map((row) => {
                    const { edge, admission, acknowledged } = row
                    const live = row.life === 'live'
                    const key = `node:${row.nodeId}`
                    const open = confirmingRelation?.rowKey === key ? confirmingRelation.request : undefined
                    const ask = (request: RowRequest): void => { setReason(''); setConfirmingRelation({ rowKey: key, request }) }
                    return (
                      <tr key={row.nodeId}>
                        <td>{short(row.nodeId)}</td>
                        <td>{relationLabel(t, row.relation)}</td>
                        <td>{lifeLabel(t, row.life)}</td>
                        <td>{edge === undefined ? DASH : edge.kind === 'born' ? t('kindBorn') : t('kindJoined')}</td>
                        <td>{edge === undefined ? DASH : short(edge.parentId)}</td>
                        <td>{row.hostAccountId}</td>
                        <td>{admission === undefined ? DASH : short(admission.deciderId)}</td>
                        <td>
                          <span className={css.cellStack}>
                            <span>{t('unconfirmed', { count: String(row.unconfirmed) })}</span>
                            <span>{acknowledged === undefined ? t('neverAcknowledged') : t('acknowledged', { revision: String(acknowledged.throughRevision), at: instant(acknowledged.at) })}</span>
                          </span>
                        </td>
                        <td>
                          {open === undefined
                            ? (
                              <span className={css.rowActions}>
                                {admission !== undefined && live && (
                                  <button type="button" className={css.button} disabled={busy} onClick={() => { ask({ operation: 'admission.withdraw', admissionId: admission.admissionId }) }}>{t('withdraw')}</button>
                                )}
                                {edge !== undefined && admission === undefined && live && (
                                  <button type="button" className={css.button} disabled={busy} onClick={() => { ask({ operation: 'admission.readmit', edgeId: edge.edgeId, basis: 'root' }) }}>{t('readmit')}</button>
                                )}
                                {edge?.kind === 'joined' && (
                                  <button type="button" className={css.button} disabled={busy} onClick={() => { ask({ operation: 'edge.detach', edgeId: edge.edgeId }) }}>{t('detach')}</button>
                                )}
                                {live && row.nodeId !== overview.status.rootId && (
                                  <button type="button" className={css.danger} disabled={busy} onClick={() => { ask({ operation: 'node.destroy', nodeId: row.nodeId }) }}>{t('destroy')}</button>
                                )}
                              </span>
                            )
                            : confirmStep(open.operation, open)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </section>
            <section className={css.card} aria-label={t('endpointsSection')}>
              <h3 className={css.sectionTitle}>{t('endpointsSection')}</h3>
              <table className={css.table}>
                <thead>
                  <tr>
                    <th scope="col">{t('colEndpoint')}</th>
                    <th scope="col">{t('colInstance')}</th>
                    <th scope="col">{t('colRegistered')}</th>
                    <th scope="col">{t('colReleased')}</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.endpoints.map(entry => (
                    <tr key={entry.endpointId}>
                      <td className={css.mono}>{entry.endpointId}</td>
                      <td>{entry.instanceId === undefined ? DASH : short(entry.instanceId)}</td>
                      <td>{entry.registeredRevision}</td>
                      <td>{entry.releasedRevision ?? DASH}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className={css.form}>
                <input className={css.input} type="text" aria-label={t('endpointPlaceholder')} placeholder={t('endpointPlaceholder')} value={endpoint} onChange={(event) => { setEndpoint(event.currentTarget.value) }} />
                <input className={css.input} type="text" aria-label={t('instancePlaceholder')} placeholder={t('instancePlaceholder')} value={instance} onChange={(event) => { setInstance(event.currentTarget.value) }} />
                <button type="button" className={css.button} disabled={busy} onClick={register}>{t('register')}</button>
                <input className={css.input} type="text" aria-label={t('releaseEndpointPlaceholder')} placeholder={t('releaseEndpointPlaceholder')} value={releaseEndpoint} onChange={(event) => { setReleaseEndpoint(event.currentTarget.value) }} />
                <input className={css.input} type="text" aria-label={t('releaseReasonPlaceholder')} placeholder={t('releaseReasonPlaceholder')} value={releaseReason} onChange={(event) => { setReleaseReason(event.currentTarget.value) }} />
                <button type="button" className={css.danger} disabled={busy} onClick={release}>{t('release')}</button>
              </div>
            </section>
            <section className={css.card} aria-label={t('rulesSection')}>
              <h3 className={css.sectionTitle}>{t('rulesSection')}</h3>
              {overview.rules.length === 0
                ? <p className={css.meta}>{t('rulesEmpty')}</p>
                : (
                  <table className={css.table}>
                    <thead>
                      <tr>
                        <th scope="col">{t('colRule')}</th>
                        <th scope="col">{t('colHolder')}</th>
                        <th scope="col">{t('colIssuer')}</th>
                        <th scope="col">{t('colBasis')}</th>
                        <th scope="col">{t('colEffect')}</th>
                        <th scope="col">{t('colMode')}</th>
                        <th scope="col">{t('colActions')}</th>
                        <th scope="col">{t('colTargets')}</th>
                        <th scope="col">{t('colValidUntil')}</th>
                        <th scope="col">{t('colRevoked')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.rules.map((rule) => {
                        const key = `rule:${rule.ruleId}`
                        const open = confirmingRelation?.rowKey === key ? confirmingRelation.request : undefined
                        return (
                          <tr key={rule.ruleId}>
                            <td>{short(rule.ruleId)}</td>
                            <td>{short(rule.holder)}</td>
                            <td>{short(rule.issuer)}</td>
                            <td>{rule.basis === 'root' ? rule.basis : short(rule.basis)}</td>
                            <td>{rule.effect}</td>
                            <td>{rule.mode}</td>
                            <td>{rule.scope.actions.join(', ')}</td>
                            <td>{rule.scope.targets.map(target => ruleTargetLabel(t, target, rule.holder)).join('; ')}</td>
                            <td>{instant(rule.validUntil)}</td>
                            <td>
                              {rule.revokedAt !== undefined
                                ? instant(rule.revokedAt)
                                : open === undefined
                                  ? (
                                    <button type="button" className={css.danger} disabled={busy} onClick={() => {
                                      setReason('')
                                      setConfirmingRelation({ rowKey: key, request: { operation: 'rule.revoke', ruleId: rule.ruleId } })
                                    }}>{t('revoke')}</button>
                                  )
                                  : confirmStep(open.operation, open)}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                )}
              <div className={css.form}>
                <select
                  className={css.select}
                  aria-label={t('ruleHolder')}
                  value={holder}
                  onChange={(event) => { setRuleHolder(event.currentTarget.value) }}
                >
                  {holders.map(row => <option key={row.nodeId} value={row.nodeId}>{row.nodeId.slice(0, 8)}</option>)}
                </select>
                <span className={css.meta}>{t('ruleActionsLabel')}</span>
                {ACTIONS.map(action => (
                  <label key={action} className={css.check}>
                    <input
                      type="checkbox"
                      checked={ruleActions.includes(action)}
                      onChange={() => {
                        setRuleActions(current => (current.includes(action)
                          ? current.filter(ticked => ticked !== action)
                          : [...current, action]))
                      }}
                    />
                    {action}
                  </label>
                ))}
                <input
                  className={css.input}
                  type="number"
                  aria-label={t('ruleDays')}
                  value={ruleDaysDraft}
                  onChange={(event) => { setRuleDaysDraft(event.currentTarget.value) }}
                />
                <label className={css.check}>
                  <input
                    type="checkbox"
                    checked={ruleRedelegable}
                    onChange={(event) => { setRuleRedelegable(event.currentTarget.checked) }}
                  />
                  {t('ruleRedelegable')}
                </label>
                <button type="button" className={css.button} disabled={busy} onClick={() => { issueRule(holder) }}>{t('issueRule')}</button>
              </div>
            </section>
            <section className={css.card} aria-label={t('queuesSection')}>
              <h3 className={css.sectionTitle}>{t('queuesSection')}</h3>
              <table className={css.table}>
                <thead>
                  <tr>
                    <th scope="col">{t('colBroker')}</th>
                    <th scope="col">{t('colQueue')}</th>
                    <th scope="col">{t('colRegistration')}</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.registrations.map(registration => (
                    <tr key={`${registration.brokerId}/${registration.queueId}`}>
                      <td>{short(registration.brokerId)}</td>
                      <td className={css.mono}>{registration.queueId}</td>
                      <td>
                        {registration.closedRevision === undefined
                          ? t('registrationOpen', { revision: String(registration.registeredRevision) })
                          : t('registrationClosed', { closed: String(registration.closedRevision), registered: String(registration.registeredRevision) })}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <h4 className={css.subTitle}>{t('queueSection')}</h4>
              {overview.queue === undefined
                ? <p className={css.meta}>{t('queueAbsent')}</p>
                : (
                  <ul className={css.list}>
                    {overview.queue.queues.map(figures => (
                      <li key={figures.queueId}>
                        {t('queueFigures', {
                          queue: figures.queueId, pending: String(figures.pendingDeliveries), redeliveries: String(figures.redeliveries),
                          skipped: String(figures.skipped.expired + figures.skipped.unsubscribed + figures.skipped.pathClosed),
                          expired: String(figures.skipped.expired), unsubscribed: String(figures.skipped.unsubscribed),
                          pathClosed: String(figures.skipped.pathClosed),
                          next: String(figures.nextOffset),
                        })}
                      </li>
                    ))}
                    <li>{t('inboxFigures', { pending: String(overview.queue.inboxPending), entries: String(overview.queue.inboxEntries) })}</li>
                    <li>{t('keptFigures', { kept: String(overview.queue.keptBytes), budget: String(overview.queue.diskBudgetBytes) })}</li>
                    <li>{t('retentionGaps', { count: String(overview.queue.retentionGaps) })}</li>
                  </ul>
                )}
              <h4 className={css.subTitle}>{t('transferSection')}</h4>
              {overview.transfer === undefined
                ? <p className={css.meta}>{t('transferAbsent')}</p>
                : (
                  <ul className={css.list}>
                    <li>
                      {t('transferRecords', {
                        authorized: String(overview.transfer.authorized), copying: String(overview.transfer.copying),
                        committed: String(overview.transfer.committed),
                        cancelled: String(overview.transfer.cancelled), failed: String(overview.transfer.failed),
                      })}
                    </li>
                    <li>{t('stagingFigures', { staged: String(overview.transfer.stagingBytes), expired: String(overview.transfer.expiredStagingBytes) })}</li>
                    <li>{t('heldPins', { pins: String(overview.transfer.pins) })}</li>
                    <li>{t('stagingTerm', { hours: String(overview.transfer.stagingTtlMs / 3_600_000) })}</li>
                  </ul>
                )}
            </section>
            <section className={css.card} aria-label={t('gapsSection')}>
              <h3 className={css.sectionTitle}>{t('gapsSection')}</h3>
              {overview.entryGaps.length === 0
                ? <p className={css.meta}>{t('gapsNone')}</p>
                : (
                  <ul className={css.list}>
                    {overview.entryGaps.map((gap, index) => (
                      <li key={`${gap.from}:${gap.to}:${index}`}>
                        {t('gapEntry', { cause: gapCauseLabel(t, gap.cause), from: instant(gap.from), to: instant(gap.to), detail: gap.detail })}
                      </li>
                    ))}
                  </ul>
                )}
            </section>
            <section className={css.card} aria-label={t('linksSection')}>
              <h3 className={css.sectionTitle}>{t('linksSection')}</h3>
              <table className={css.table}>
                <thead>
                  <tr>
                    <th scope="col">{t('colLink')}</th>
                    <th scope="col">{t('colLeft')}</th>
                    <th scope="col">{t('colRight')}</th>
                    <th scope="col">{t('colOpened')}</th>
                    <th scope="col">{t('colClosed')}</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.peerLinks.map(link => (
                    <tr key={link.linkId}>
                      <td>{short(link.linkId)}</td>
                      <td>{short(link.left)}</td>
                      <td>{short(link.right)}</td>
                      <td>{link.openedRevision}</td>
                      <td>{link.closedRevision === undefined ? t('linkOpen') : t('linkClosed', { revision: String(link.closedRevision), by: (link.closedBy ?? DASH).slice(0, 8) })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
            <section className={css.card} aria-label={t('auditSection')}>
              <h3 className={css.sectionTitle}>{t('auditSection')}</h3>
              <p className={css.meta}>{t('auditHint')}</p>
              <div className={css.form}>
                <select
                  className={css.select}
                  aria-label={t('auditPick')}
                  onChange={(event) => {
                    const index = event.currentTarget.value
                    setAuditPick(index === '' ? undefined : overview.registrations[Number(index)])
                  }}
                >
                  <option value="">{t('auditPick')}</option>
                  {overview.registrations.map((registration, index) => (
                    <option key={`${registration.brokerId}/${registration.queueId}`} value={String(index)}>{registration.brokerId.slice(0, 8)}/{registration.queueId}</option>
                  ))}
                </select>
                <input className={css.input} type="text" inputMode="numeric" aria-label={t('auditFrom')} placeholder={t('auditFrom')} value={auditFrom} onChange={(event) => { setAuditFrom(event.currentTarget.value) }} />
                <input className={`${css.input} ${css.inputWide}`} type="text" aria-label={t('auditReason')} placeholder={t('auditReason')} value={auditReason} onChange={(event) => { setAuditReason(event.currentTarget.value) }} />
                <button type="button" className={css.button} disabled={busy} onClick={runAudit}>{t('auditRun')}</button>
              </div>
              {auditPage !== undefined && (
                <>
                  <p className={css.meta}>
                    {t('auditRecord', {
                      caller: auditPage.audit.caller, from: String(auditPage.audit.fromOffset), to: String(auditPage.audit.toOffset),
                      at: instant(auditPage.audit.at), reason: auditPage.audit.reason, count: String(auditPage.audit.count),
                    })}
                  </p>
                  {auditPage.entries.length === 0
                    ? <p className={css.meta}>{t('auditEmpty')}</p>
                    : (
                      <table className={css.table}>
                        <thead>
                          <tr>
                            <th scope="col">{t('colOffset')}</th>
                            <th scope="col">{t('colSender')}</th>
                            <th scope="col">{t('colTarget')}</th>
                            <th scope="col">{t('colMessage')}</th>
                            <th scope="col">{t('colAccepted')}</th>
                            <th scope="col">{t('colBody')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {auditPage.entries.map(entry => (
                            <tr key={entry.offset}>
                              <td>{entry.offset}</td>
                              <td>{short(entry.sender)}</td>
                              <td>{targetLabel(t, entry.target)}</td>
                              <td className={css.mono}>{entry.messageId}</td>
                              <td>{instant(entry.acceptedAt)}</td>
                              <td className={css.mono}>{entry.body}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                </>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  )
}
