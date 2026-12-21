// @vitest-environment jsdom
import { useEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { RemoteFailure, RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  AuthorityStatus, NetworkAuditPage, NetworkOverview, NetworkRelationRequest, NetworkRelationResult,
} from '@deepseek-ai/dsh-network-authority/types'
import { NetworkView, type NetworkViewProps } from '../src/client/NetworkView.tsx'
import type { NetworkRefusal } from '../src/client/issues.ts'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const t = makeTranslate(zh)

const T0 = Date.UTC(2026, 10, 19, 9, 0, 0)
const at = (offset = 0): string => new Date(T0 + offset).toISOString()
type NodeId = NetworkOverview['nodes'][number]['nodeId']
type NetId = NonNullable<NetworkOverview['status']['networkId']>
type EdgeId = NonNullable<NetworkOverview['nodes'][number]['edge']>['edgeId']
type AdmissionId = NonNullable<NetworkOverview['nodes'][number]['admission']>['admissionId']
type LinkId = NetworkOverview['peerLinks'][number]['linkId']
type AccountId = NetworkOverview['nodes'][number]['hostAccountId']
type RuleId = NetworkOverview['rules'][number]['ruleId']
type OpId = Extract<NetworkRelationResult, { readonly ok: true }>['receipt']['opId']
/** Type one fixture id the way the host brands it. */
const brand = <T extends string>(value: string | T): T => value as T
const ROOT = brand<NodeId>('aaaa1111-7a3d-4b8e-9f10-111111111111')
const CHILD = brand<NodeId>('bbbb2222-7a3d-4b8e-9f10-222222222222')
const JOINED = brand<NodeId>('cccc3333-7a3d-4b8e-9f10-333333333333')
const TOMB = brand<NodeId>('dddd4444-7a3d-4b8e-9f10-444444444444')
const BARE = brand<NodeId>('eeee5555-7a3d-4b8e-9f10-555555555555')
const GONE = brand<NodeId>('ffff6666-7a3d-4b8e-9f10-666666666666')
const LINKED = brand<NodeId>('abab7777-7a3d-4b8e-9f10-777777777777')
const NET = brand<NetId>('9a0b1c2d-0000-4000-8000-000000000001')
const NET2 = brand<NetId>('9a0b1c2d-0000-4000-8000-000000000002')
const OP = brand<OpId>('op-1')
const ADMISSION = brand<AdmissionId>('c1a55e00-0000-4000-8000-00000000000a')
const ADMISSION2 = brand<AdmissionId>('c1a55e00-0000-4000-8000-00000000000b')
const EDGE_BORN = brand<EdgeId>('e0b1c200-0000-4000-8000-0000000000a1')
const EDGE_JOINED = brand<EdgeId>('e0b1c200-0000-4000-8000-0000000000a2')
const EDGE_GONE = brand<EdgeId>('e0b1c200-0000-4000-8000-0000000000a3')
const EDGE_LINKED = brand<EdgeId>('e0b1c200-0000-4000-8000-0000000000a4')
const LINK1 = brand<LinkId>('1ink0000-0000-4000-8000-0000000000c1')
const LINK2 = brand<LinkId>('1ink0000-0000-4000-8000-0000000000c2')
const LINK3 = brand<LinkId>('1ink0000-0000-4000-8000-0000000000c3')
const RULE1 = brand<RuleId>('a1b2c3d4-0000-4000-8000-0000000000d1')
const RULE2 = brand<RuleId>('e5f6a7b8-0000-4000-8000-0000000000d2')
const DAY = 86_400_000

const consent = (endpointId: NodeId) => ({ endpointId, expiresAt: T0 + 60_000, signature: 'sig' })

/**
 * A bound network carrying every shape a row, a registration, a link, a gap, and a figure block can take;
 * `null` leaves the host memory out.
 */
function full(host: NetworkOverview['host'] | null = { watermark: 12, applied: true }): NetworkOverview {
  return {
    status: {
      mode: 'normal', networkId: NET, rootId: ROOT, controlOrigin: 'https://root.example', revision: 12, acks: [], offlineLeaseMaxMs: 90_000,
      successor: { networkId: NET2, rootId: CHILD, rootKey: 'key', opId: OP, digest: 'digest', phase: 'frozen' },
    },
    ...(host === null ? {} : { host }),
    nodes: [
      { nodeId: ROOT, identityKey: 'k-root', hostAccountId: brand<AccountId>('uid:0'), life: 'live', relation: 'root', unconfirmed: 0, acknowledged: { throughRevision: 12, at: T0 } },
      {
        nodeId: CHILD, identityKey: 'k-child', hostAccountId: brand<AccountId>('uid:1000'), life: 'live', relation: 'attached',
        edge: { edgeId: EDGE_BORN, parentId: ROOT, kind: 'born' }, admission: { admissionId: ADMISSION, deciderId: ROOT },
        unconfirmed: 2, acknowledged: { throughRevision: 9, at: T0 },
      },
      {
        nodeId: JOINED, identityKey: 'k-joined', hostAccountId: brand<AccountId>('uid:1001'), life: 'live', relation: 'withdrawn',
        edge: { edgeId: EDGE_JOINED, parentId: ROOT, kind: 'joined' }, unconfirmed: 3,
      },
      { nodeId: TOMB, identityKey: 'k-tomb', hostAccountId: brand<AccountId>('uid:1002'), life: 'destroyed', relation: 'ended', unconfirmed: 0, acknowledged: { throughRevision: 4, at: T0 } },
      { nodeId: BARE, identityKey: 'k-bare', hostAccountId: brand<AccountId>('uid:1003'), life: 'live', relation: 'ended', unconfirmed: 1 },
      {
        nodeId: GONE, identityKey: 'k-gone', hostAccountId: brand<AccountId>('uid:1004'), life: 'destroyed', relation: 'withdrawn',
        edge: { edgeId: EDGE_GONE, parentId: CHILD, kind: 'born' }, unconfirmed: 0,
      },
      {
        nodeId: LINKED, identityKey: 'k-linked', hostAccountId: brand<AccountId>('uid:1005'), life: 'live', relation: 'attached',
        edge: { edgeId: EDGE_LINKED, parentId: JOINED, kind: 'joined' }, admission: { admissionId: ADMISSION2, deciderId: JOINED },
        unconfirmed: 1, acknowledged: { throughRevision: 8, at: T0 },
      },
    ],
    endpoints: [
      { endpointId: 'https://api.example', ownerId: CHILD, instanceId: CHILD, registeredRevision: 3 },
      { endpointId: 'instance:9c1e2f3a-0000-4000-8000-00000000000c', ownerId: ROOT, registeredRevision: 4, releasedRevision: 5 },
    ],
    rules: [
      {
        ruleId: RULE1, holder: CHILD, effect: 'allow',
        scope: { actions: ['queue.publish', 'queue.read'], targets: [{ kind: 'node', id: CHILD }, { kind: 'subtree', id: JOINED }] },
        mode: 'delegated', limits: {}, validUntil: T0 + 30 * DAY, redelegable: true,
        issuer: ROOT, basis: 'root',
      },
      {
        ruleId: RULE2, holder: JOINED, effect: 'deny',
        scope: { actions: ['file.export'], targets: [{ kind: 'host', id: brand<AccountId>('uid:1001') }] },
        mode: 'individual', limits: { maxChildren: 2 }, validUntil: T0 + DAY, redelegable: false,
        issuer: CHILD, basis: RULE1, revokedAt: T0,
      },
    ],
    registrations: [
      { networkId: NET, brokerId: CHILD, queueId: 'jobs', registeredRevision: 3 },
      { networkId: NET, brokerId: JOINED, queueId: 'events', registeredRevision: 2, closedRevision: 6 },
    ],
    peerLinks: [
      { linkId: LINK1, left: ROOT, right: CHILD, openedRevision: 3, consent: consent(CHILD) },
      { linkId: LINK2, left: CHILD, right: JOINED, openedRevision: 2, closedRevision: 7, closedBy: JOINED, consent: consent(JOINED) },
      { linkId: LINK3, left: ROOT, right: BARE, openedRevision: 1, closedRevision: 2, consent: consent(BARE) },
    ],
    entryGaps: [
      { from: T0, to: T0 + 1000, cause: 'append-failed', detail: 'disk full' },
      { from: T0 + 2000, to: T0 + 3000, cause: 'damaged', detail: 'torn write' },
      { from: T0 + 4000, to: T0 + 5000, cause: 'unreadable', detail: 'EIO' },
    ],
    queue: {
      queues: [{ queueId: 'jobs', nextOffset: 9, pendingDeliveries: 2, redeliveries: 1, skipped: { expired: 1, unsubscribed: 0, pathClosed: 2 } }],
      inboxPending: 1, inboxEntries: 5, retentionGaps: 1, keptBytes: 4096, diskBudgetBytes: 1_048_576,
    },
    transfer: {
      authorized: 1, copying: 2, committed: 3, cancelled: 4, failed: 5,
      stagingBytes: 1024, expiredStagingBytes: 512, pins: 2, stagingTtlMs: 7_200_000,
    },
  }
}

/** A damaged authority: read-only, no network or root id, a lagging host memory, and no service or gap to show. */
function readOnly(): NetworkOverview {
  return {
    status: {
      mode: 'read-only', recovery: { reason: 'STATE_CORRUPT', detail: 'records unreadable' }, revision: 3, acks: [], offlineLeaseMaxMs: 0,
    },
    host: { watermark: 1, applied: false },
    nodes: [], endpoints: [], registrations: [], peerLinks: [], rules: [], entryGaps: [],
  }
}

/** A home bound to no network. */
function unbound(): NetworkOverview {
  return {
    status: { mode: 'none', revision: 0, acks: [], offlineLeaseMaxMs: 0 },
    nodes: [], endpoints: [], registrations: [], peerLinks: [], rules: [], entryGaps: [],
  }
}

/** One audit page as a broker answers it: a subscribers message and an instance-targeted one. */
const PAGE: NetworkAuditPage = {
  entries: [
    { offset: 3, sender: CHILD, messageId: 'msg-3', target: 'subscribers', body: 'hello', acceptedAt: T0, deliverUntil: T0 + 5000 },
    { offset: 4, sender: JOINED, messageId: 'msg-4', target: { kind: 'instance', id: LINKED }, body: 'direct', acceptedAt: T0 + 1, deliverUntil: T0 + 5000 },
  ],
  audit: { caller: ROOT, reason: 'spot check', at: T0, fromOffset: 3, toOffset: 4, count: 2 },
}

const ok = <T,>(value: T): RemoteResult<T> => ({ ok: true as const, value })
const committed = (): RemoteResult<NetworkRelationResult> =>
  ok<NetworkRelationResult>({ ok: true, replayed: false, receipt: { opId: OP, revision: 13, affectedIds: [] } })
const refused = (reason: string, detail: string): RemoteResult<NetworkRelationResult> =>
  ok<NetworkRelationResult>({ ok: false, rejection: { reason: reason as NetworkRefusal['reason'], retry: 'refresh', detail } })
/** One wire failure carrying a reason in its details, as the authority's guard raises it. */
const failed = (reason: unknown, message = `network: ${String(reason)} (wire)`): RemoteFailure => ({ code: 'network-failed', message, details: { reason } })

/** Mount the view over scripted verbs recording every call. */
function face(overrides: Record<string, unknown> = {}) {
  return {
    overview: vi.fn(async (): Promise<RemoteResult<NetworkOverview>> => ok(full())),
    relation: vi.fn(async (_input: NetworkRelationRequest): Promise<RemoteResult<NetworkRelationResult>> => committed()),
    audit: vi.fn(async (): Promise<RemoteResult<NetworkAuditPage>> => ok(PAGE)),
    create: vi.fn(async (): Promise<RemoteResult<AuthorityStatus>> => ok(full().status)),
    ...overrides,
  }
}

/** One tick source stub; `bump` moves the snapshot the view subscribes to. */
function tickSource(): { source: { getSnapshot(): number; subscribe(listener: () => void): () => void }; bump(): void } {
  const listeners = new Set<() => void>()
  let value = 0
  return {
    source: {
      getSnapshot: () => value,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    },
    bump: () => { value += 1; for (const listener of listeners) listener() },
  }
}

function mount(actions: ReturnType<typeof face>, tick = tickSource()) {
  // A minimal stand-in for the renderer-bound selector hook: it subscribes to
  // the bare source and re-renders on every published change.
  const useNetworkTick = (selector: (snapshot: number) => number): number => {
    const [snapshot, setSnapshot] = useState(tick.source.getSnapshot())
    useEffect(() => tick.source.subscribe(() => { setSnapshot(tick.source.getSnapshot()) }), [tick.source])
    return selector(snapshot)
  }
  const props = { ...actions, useNetworkTick, t } as unknown as NetworkViewProps
  return { view: render(<NetworkView {...props} />), actions, tick }
}

/** One aria-labelled region of the view. */
function region(name: string): HTMLElement {
  return screen.getByRole('region', { name })
}

/** The nodes-table row of one node, found by the full id its first cell titles. */
function nodeRow(nodeId: string): HTMLElement {
  const row = within(region(zh.nodesSection)).getAllByRole('row')
    .find(candidate => candidate.querySelector('td [title]')?.getAttribute('title') === nodeId)
  if (row === undefined) throw new Error(`no node row for ${nodeId}`)
  return row
}

/** The action buttons one node row currently offers. */
function actionsOf(nodeId: string): string[] {
  return within(nodeRow(nodeId)).queryAllByRole('button').map(button => button.textContent ?? '')
}

/** The rules-table row of one rule, found by the full id its first cell titles. */
function ruleRow(ruleId: string): HTMLElement {
  const row = within(region(zh.rulesSection)).getAllByRole('row')
    .find(candidate => candidate.querySelector('td [title]')?.getAttribute('title') === ruleId)
  if (row === undefined) throw new Error(`no rule row for ${ruleId}`)
  return row
}

/** Pin the clock the way the other specs do: only `Date` is faked, so timers keep running. */
function freezeClock(): void {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(T0))
}

/** The bound network's loaded marker: the successor line of the status card. */
const loaded = (): Promise<HTMLElement> => screen.findByText(zh.successorHanded.replace('{networkId}', NET2))

/** Open one node row's confirm step and type a reason. */
function ask(nodeId: string, button: string, reason: string): void {
  fireEvent.click(within(nodeRow(nodeId)).getByRole('button', { name: button }))
  fireEvent.change(screen.getByPlaceholderText(zh.reasonPlaceholder), { target: { value: reason } })
}

describe('instance network view', () => {
  it('renders the status card, every table, the figures, the gaps, and the audit hint of a bound network', async () => {
    mount(face())
    await loaded()
    const status = within(region(zh.statusSection))
    expect(status.getByText(zh.modeNormal)).toBeDefined()
    expect(status.getByText(NET)).toBeDefined()
    expect(status.getByText(ROOT)).toBeDefined()
    expect(status.getByText('https://root.example')).toBeDefined()
    expect(status.getByText('12')).toBeDefined()
    expect(status.getByText(zh.leaseSeconds.replace('{seconds}', '90'))).toBeDefined()
    expect(status.getByText(zh.hostApplied.replace('{revision}', '12'))).toBeDefined()
    expect(status.queryByText(zh.leaseNone)).toBeNull()

    expect(within(nodeRow(ROOT)).getByText(zh.relationRoot)).toBeDefined()
    expect(within(nodeRow(CHILD)).getByText(zh.relationAttached)).toBeDefined()
    expect(within(nodeRow(JOINED)).getByText(zh.relationWithdrawn)).toBeDefined()
    expect(within(nodeRow(TOMB)).getByText(zh.relationEnded)).toBeDefined()
    expect(within(nodeRow(TOMB)).getByText(zh.lifeDestroyed)).toBeDefined()
    expect(within(nodeRow(ROOT)).getAllByText(zh.lifeLive)).toHaveLength(1)
    expect(within(nodeRow(CHILD)).getByText(zh.kindBorn)).toBeDefined()
    expect(within(nodeRow(JOINED)).getByText(zh.kindJoined)).toBeDefined()
    expect(within(nodeRow(ROOT)).getAllByText('—')).toHaveLength(3)
    expect(within(nodeRow(CHILD)).getByText('uid:1000')).toBeDefined()
    expect(within(nodeRow(CHILD)).getAllByText(ROOT.slice(0, 8))).toHaveLength(2)
    expect(within(nodeRow(CHILD)).getByText(zh.unconfirmed.replace('{count}', '2'))).toBeDefined()
    expect(within(nodeRow(CHILD)).getByText(zh.acknowledged.replace('{revision}', '9').replace('{at}', at()))).toBeDefined()
    expect(within(nodeRow(JOINED)).getByText(zh.neverAcknowledged)).toBeDefined()
    expect(nodeRow(CHILD).querySelector('td [title]')?.getAttribute('title')).toBe(CHILD)
    expect(actionsOf(ROOT)).toEqual([])
    expect(actionsOf(CHILD)).toEqual([zh.withdraw, zh.destroy])
    expect(actionsOf(JOINED)).toEqual([zh.readmit, zh.detach, zh.destroy])
    expect(actionsOf(TOMB)).toEqual([])
    expect(actionsOf(BARE)).toEqual([zh.destroy])
    expect(actionsOf(GONE)).toEqual([])
    expect(actionsOf(LINKED)).toEqual([zh.withdraw, zh.detach, zh.destroy])

    const endpoints = within(region(zh.endpointsSection))
    expect(endpoints.getByText('https://api.example')).toBeDefined()
    expect(endpoints.getByText(CHILD.slice(0, 8))).toBeDefined()
    expect(endpoints.getByText('instance:9c1e2f3a-0000-4000-8000-00000000000c')).toBeDefined()
    expect(endpoints.getAllByText('—')).toHaveLength(2)

    const queues = within(region(zh.queuesSection))
    expect(queues.getByText('jobs')).toBeDefined()
    expect(queues.getByText(zh.registrationOpen.replace('{revision}', '3'))).toBeDefined()
    expect(queues.getByText(zh.registrationClosed.replace('{closed}', '6').replace('{registered}', '2'))).toBeDefined()
    expect(queues.getByText(zh.queueFigures.replace('{queue}', 'jobs').replace('{pending}', '2').replace('{redeliveries}', '1')
      .replace('{skipped}', '3').replace('{expired}', '1').replace('{unsubscribed}', '0').replace('{pathClosed}', '2').replace('{next}', '9'))).toBeDefined()
    expect(queues.getByText(zh.inboxFigures.replace('{pending}', '1').replace('{entries}', '5'))).toBeDefined()
    expect(queues.getByText(zh.keptFigures.replace('{kept}', '4096').replace('{budget}', '1048576'))).toBeDefined()
    expect(queues.getByText(zh.retentionGaps.replace('{count}', '1'))).toBeDefined()
    expect(queues.getByText(zh.transferRecords.replace('{authorized}', '1').replace('{copying}', '2').replace('{committed}', '3')
      .replace('{cancelled}', '4').replace('{failed}', '5'))).toBeDefined()
    expect(queues.getByText(zh.stagingFigures.replace('{staged}', '1024').replace('{expired}', '512'))).toBeDefined()
    expect(queues.getByText(zh.heldPins.replace('{pins}', '2'))).toBeDefined()
    expect(queues.getByText(zh.stagingTerm.replace('{hours}', '2'))).toBeDefined()

    const gaps = within(region(zh.gapsSection))
    expect(gaps.getByText(zh.gapEntry.replace('{cause}', zh.gapAppendFailed).replace('{from}', at()).replace('{to}', at(1000)).replace('{detail}', 'disk full'))).toBeDefined()
    expect(gaps.getByText(zh.gapEntry.replace('{cause}', zh.gapDamaged).replace('{from}', at(2000)).replace('{to}', at(3000)).replace('{detail}', 'torn write'))).toBeDefined()
    expect(gaps.getByText(zh.gapEntry.replace('{cause}', zh.gapUnreadable).replace('{from}', at(4000)).replace('{to}', at(5000)).replace('{detail}', 'EIO'))).toBeDefined()

    const links = within(region(zh.linksSection))
    expect(links.getByText(zh.linkOpen)).toBeDefined()
    expect(links.getByText(zh.linkClosed.replace('{revision}', '7').replace('{by}', JOINED.slice(0, 8)))).toBeDefined()
    expect(links.getByText(zh.linkClosed.replace('{revision}', '2').replace('{by}', '—'))).toBeDefined()
    expect(within(region(zh.auditSection)).getByText(zh.auditHint)).toBeDefined()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('renders a read-only authority with its recovery, absent ids, a lagging host memory, no service, and no gap', async () => {
    mount(face({ overview: vi.fn(async (): Promise<RemoteResult<NetworkOverview>> => ok(readOnly())) }))
    await screen.findByText(zh.modeReadOnly)
    const status = within(region(zh.statusSection))
    expect(status.getByText('STATE_CORRUPT · records unreadable')).toBeDefined()
    expect(status.getAllByText('—')).toHaveLength(3)
    expect(status.getByText(zh.leaseNone)).toBeDefined()
    expect(status.getByText(zh.successorNone)).toBeDefined()
    expect(status.getByText(zh.hostBehind.replace('{watermark}', '1').replace('{revision}', '3'))).toBeDefined()
    expect(screen.getByText(zh.queueAbsent)).toBeDefined()
    expect(screen.getByText(zh.transferAbsent)).toBeDefined()
    expect(screen.getByText(zh.gapsNone)).toBeDefined()
    expect(within(region(zh.nodesSection)).queryByRole('button')).toBeNull()
    const rules = within(region(zh.rulesSection))
    expect(rules.getByText(zh.rulesEmpty)).toBeDefined()
    expect(rules.queryByRole('option')).toBeNull()
  })

  it('says no host admission provider is bound when the overview carries no host memory', async () => {
    mount(face({ overview: vi.fn(async (): Promise<RemoteResult<NetworkOverview>> => ok(full(null))) }))
    await loaded()
    expect(screen.getByText(zh.hostAbsent)).toBeDefined()
  })

  it('offers the network creation on an unbound home behind a confirm step', async () => {
    const actions = face({ overview: vi.fn(async (): Promise<RemoteResult<NetworkOverview>> => ok(unbound())) })
    mount(actions)
    expect(await screen.findByText(zh.unbound)).toBeDefined()
    expect(screen.getByRole('region', { name: zh.unboundTitle })).toBeDefined()
    expect(screen.queryByRole('region', { name: zh.statusSection })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh.create }))
    fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
    expect(actions.create).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: zh.create }))
    fireEvent.click(screen.getByRole('button', { name: zh.confirmCreate }))
    await waitFor(() => { expect(actions.create).toHaveBeenCalledWith({}) })
    await waitFor(() => { expect(actions.overview).toHaveBeenCalledTimes(2) })
  })

  it('surfaces a refused, a thrown, and a non-Error creation', async () => {
    mount(face({ overview: vi.fn(async () => ok(unbound())), create: vi.fn(async (): Promise<RemoteResult<AuthorityStatus>> => ({ ok: false, error: failed('STATE_CORRUPT') })) }))
    await screen.findByText(zh.unbound)
    fireEvent.click(screen.getByRole('button', { name: zh.create }))
    fireEvent.click(screen.getByRole('button', { name: zh.confirmCreate }))
    expect((await screen.findByRole('alert')).textContent).toBe(zh.reasonStateCorrupt)
    cleanup()
    mount(face({ overview: vi.fn(async () => ok(unbound())), create: vi.fn(async (): Promise<RemoteResult<AuthorityStatus>> => { throw new Error('root key unreadable') }) }))
    await screen.findByText(zh.unbound)
    fireEvent.click(screen.getByRole('button', { name: zh.create }))
    fireEvent.click(screen.getByRole('button', { name: zh.confirmCreate }))
    expect((await screen.findByRole('alert')).textContent).toBe('root key unreadable')
    cleanup()
    mount(face({ overview: vi.fn(async () => ok(unbound())), create: vi.fn(async (): Promise<RemoteResult<AuthorityStatus>> => { throw 'sealed' }) }))
    await screen.findByText(zh.unbound)
    fireEvent.click(screen.getByRole('button', { name: zh.create }))
    fireEvent.click(screen.getByRole('button', { name: zh.confirmCreate }))
    expect((await screen.findByRole('alert')).textContent).toBe('sealed')
  })

  it('withdraws an open admission through the reason and confirm step, which only the addressed row swaps', async () => {
    const actions = face()
    mount(actions)
    await loaded()
    fireEvent.click(within(nodeRow(CHILD)).getByRole('button', { name: zh.withdraw }))
    expect(actionsOf(CHILD)).toEqual([zh.confirmWithdraw, zh.cancel])
    expect(actionsOf(JOINED)).toEqual([zh.readmit, zh.detach, zh.destroy])
    // An empty reason keeps the operation from leaving the browser.
    fireEvent.click(within(nodeRow(CHILD)).getByRole('button', { name: zh.confirmWithdraw }))
    expect((await screen.findByRole('alert')).textContent).toBe(zh.reasonRequired)
    expect(actions.relation).not.toHaveBeenCalled()
    expect(actionsOf(CHILD)).toEqual([zh.withdraw, zh.destroy])
    ask(CHILD, zh.withdraw, '  left the team  ')
    fireEvent.click(within(nodeRow(CHILD)).getByRole('button', { name: zh.confirmWithdraw }))
    await waitFor(() => { expect(actions.relation).toHaveBeenCalledWith({ operation: 'admission.withdraw', admissionId: ADMISSION, reason: 'left the team' }) })
    expect(screen.queryByRole('alert')).toBeNull()
    await waitFor(() => { expect(actions.overview).toHaveBeenCalledTimes(2) })
  })

  it('cancels a started destruction and leaves the Remote untouched', async () => {
    const actions = face()
    mount(actions)
    await loaded()
    ask(BARE, zh.destroy, 'retired')
    expect(actionsOf(BARE)).toEqual([zh.confirmDestroy, zh.cancel])
    fireEvent.click(within(nodeRow(BARE)).getByRole('button', { name: zh.cancel }))
    expect(actionsOf(BARE)).toEqual([zh.destroy])
    expect(actions.relation).not.toHaveBeenCalled()
  })

  it('re-admits a withdrawn edge under the root basis', async () => {
    const actions = face()
    mount(actions)
    await loaded()
    ask(JOINED, zh.readmit, 'back on the team')
    fireEvent.click(within(nodeRow(JOINED)).getByRole('button', { name: zh.confirmReadmit }))
    await waitFor(() => {
      expect(actions.relation).toHaveBeenCalledWith({ operation: 'admission.readmit', edgeId: EDGE_JOINED, basis: 'root', reason: 'back on the team' })
    })
  })

  it('detaches a joined edge', async () => {
    const actions = face()
    mount(actions)
    await loaded()
    ask(LINKED, zh.detach, 'moved elsewhere')
    fireEvent.click(within(nodeRow(LINKED)).getByRole('button', { name: zh.confirmDetach }))
    await waitFor(() => { expect(actions.relation).toHaveBeenCalledWith({ operation: 'edge.detach', edgeId: EDGE_LINKED, reason: 'moved elsewhere' }) })
  })

  it('destroys a live node that is not the root', async () => {
    const actions = face()
    mount(actions)
    await loaded()
    ask(BARE, zh.destroy, 'retired')
    fireEvent.click(within(nodeRow(BARE)).getByRole('button', { name: zh.confirmDestroy }))
    await waitFor(() => { expect(actions.relation).toHaveBeenCalledWith({ operation: 'node.destroy', nodeId: BARE, reason: 'retired' }) })
  })

  it('marks the view busy while an operation is in flight', async () => {
    let finish: ((value: RemoteResult<NetworkRelationResult>) => void) | undefined
    const actions = face({ relation: vi.fn(() => new Promise<RemoteResult<NetworkRelationResult>>((resolve) => { finish = resolve })) })
    mount(actions)
    await loaded()
    const refresh = (): HTMLButtonElement => screen.getByRole('button', { name: zh.refresh }) as HTMLButtonElement
    ask(BARE, zh.destroy, 'retired')
    fireEvent.click(within(nodeRow(BARE)).getByRole('button', { name: zh.confirmDestroy }))
    await waitFor(() => { expect(refresh().disabled).toBe(true) })
    // Every action of every row is disabled while the operation is pending, the row's own swap included.
    const pending = within(region(zh.nodesSection)).getAllByRole('button') as HTMLButtonElement[]
    expect(pending.map(button => button.disabled)).toEqual([true, true, true, true, true, true, true, true, true])
    finish?.(committed())
    await waitFor(() => { expect(refresh().disabled).toBe(false) })
    expect(actionsOf(CHILD)).toEqual([zh.withdraw, zh.destroy])
    expect(actionsOf(BARE)).toEqual([zh.destroy])
  })

  it('surfaces an in-band refusal with the host detail, a wire failure, and a thrown operation', async () => {
    const actions = face({ relation: vi.fn(async (): Promise<RemoteResult<NetworkRelationResult>> => refused('STALE_REVISION', 'expected 12')) })
    mount(actions)
    await loaded()
    ask(BARE, zh.destroy, 'retired')
    fireEvent.click(within(nodeRow(BARE)).getByRole('button', { name: zh.confirmDestroy }))
    expect((await screen.findByRole('alert')).textContent).toBe(`${zh.reasonStaleRevision} (expected 12)`)
    cleanup()
    const denied = face({ relation: vi.fn(async (): Promise<RemoteResult<NetworkRelationResult>> => ({ ok: false, error: failed('DENIED') })) })
    mount(denied)
    await loaded()
    ask(BARE, zh.destroy, 'retired')
    fireEvent.click(within(nodeRow(BARE)).getByRole('button', { name: zh.confirmDestroy }))
    expect((await screen.findByRole('alert')).textContent).toBe(zh.reasonDenied)
    cleanup()
    const thrown = face({ relation: vi.fn(async (): Promise<RemoteResult<NetworkRelationResult>> => { throw new Error('socket closed') }) })
    mount(thrown)
    await loaded()
    ask(BARE, zh.destroy, 'retired')
    fireEvent.click(within(nodeRow(BARE)).getByRole('button', { name: zh.confirmDestroy }))
    expect((await screen.findByRole('alert')).textContent).toBe('socket closed')
    cleanup()
    const raw = face({ relation: vi.fn(async (): Promise<RemoteResult<NetworkRelationResult>> => { throw 'raw refusal' }) })
    mount(raw)
    await loaded()
    ask(BARE, zh.destroy, 'retired')
    fireEvent.click(within(nodeRow(BARE)).getByRole('button', { name: zh.confirmDestroy }))
    expect((await screen.findByRole('alert')).textContent).toBe('raw refusal')
  })

  it('registers and releases endpoints through the form, refusing an incomplete one', async () => {
    const actions = face()
    mount(actions)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: zh.register }))
    expect((await screen.findByRole('alert')).textContent).toBe(zh.endpointRequired)
    expect(actions.relation).not.toHaveBeenCalled()
    fireEvent.change(screen.getByPlaceholderText(zh.endpointPlaceholder), { target: { value: ' https://new.example ' } })
    fireEvent.click(screen.getByRole('button', { name: zh.register }))
    await waitFor(() => { expect(actions.relation).toHaveBeenCalledWith({ operation: 'endpoint.register', endpointId: 'https://new.example' }) })
    fireEvent.change(screen.getByPlaceholderText(zh.instancePlaceholder), { target: { value: 'inst-7' } })
    fireEvent.click(screen.getByRole('button', { name: zh.register }))
    await waitFor(() => { expect(actions.relation).toHaveBeenCalledWith({ operation: 'endpoint.register', endpointId: 'https://new.example', instanceId: 'inst-7' }) })
    fireEvent.click(screen.getByRole('button', { name: zh.release }))
    expect((await screen.findByRole('alert')).textContent).toBe(zh.releaseInvalid)
    fireEvent.change(screen.getByPlaceholderText(zh.releaseEndpointPlaceholder), { target: { value: 'https://old.example' } })
    fireEvent.click(screen.getByRole('button', { name: zh.release }))
    expect(screen.getByRole('alert').textContent).toBe(zh.releaseInvalid)
    expect(actions.relation).toHaveBeenCalledTimes(2)
    fireEvent.change(screen.getByPlaceholderText(zh.releaseReasonPlaceholder), { target: { value: 'retired' } })
    fireEvent.click(screen.getByRole('button', { name: zh.release }))
    await waitFor(() => { expect(actions.relation).toHaveBeenCalledWith({ operation: 'endpoint.release', endpointId: 'https://old.example', reason: 'retired' }) })
  })

  it('lists every rule with its columns between the endpoints and the queues, the holder\u2019s own node as target, and the revoked state', async () => {
    mount(face())
    await loaded()
    const before = region(zh.rulesSection).compareDocumentPosition(region(zh.queuesSection))
    const after = region(zh.endpointsSection).compareDocumentPosition(region(zh.rulesSection))
    expect(before & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(after & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const rules = within(region(zh.rulesSection))
    for (const column of [zh.colRule, zh.colHolder, zh.colIssuer, zh.colBasis, zh.colEffect, zh.colMode, zh.colActions, zh.colTargets,
      zh.colValidUntil, zh.colRevoked]) {
      expect(rules.getByText(column)).toBeDefined()
    }
    const inForce = within(ruleRow(RULE1))
    expect(ruleRow(RULE1).querySelector('td [title]')?.getAttribute('title')).toBe(RULE1)
    expect(inForce.getByText(CHILD.slice(0, 8))).toBeDefined()
    expect(inForce.getByText(ROOT.slice(0, 8))).toBeDefined()
    expect(inForce.getByText('root')).toBeDefined()
    expect(inForce.getByText('allow')).toBeDefined()
    expect(inForce.getByText('delegated')).toBeDefined()
    expect(inForce.getByText('queue.publish, queue.read')).toBeDefined()
    expect(inForce.getByText(`${zh.targetOwnNode}; subtree ${JOINED.slice(0, 8)}`)).toBeDefined()
    expect(inForce.getByText(at(30 * DAY))).toBeDefined()
    expect(inForce.getAllByRole('button').map(button => button.textContent)).toEqual([zh.revoke])
    const revoked = within(ruleRow(RULE2))
    expect(revoked.getByText('deny')).toBeDefined()
    expect(revoked.getByText('individual')).toBeDefined()
    expect(revoked.getByText('file.export')).toBeDefined()
    expect(revoked.getByText('host uid:1001')).toBeDefined()
    expect(revoked.getByText(at(DAY))).toBeDefined()
    expect(revoked.getByText(at())).toBeDefined()
    expect(revoked.getByText(RULE1.slice(0, 8))).toBeDefined()
    expect(ruleRow(RULE2).querySelectorAll('td [title]')[3]?.getAttribute('title')).toBe(RULE1)
    expect(revoked.queryAllByRole('button')).toEqual([])
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('issues the drafted rule on the root basis, with the actions in the kernel\u2019s order and a validity computed from the days', async () => {
    freezeClock()
    const actions = face()
    mount(actions)
    await loaded()
    const form = () => within(region(zh.rulesSection))
    // Thirteen closed actions and the redelegation switch; nothing is ticked by default, and the first live node holds.
    expect(form().getAllByRole('checkbox')).toHaveLength(14)
    expect(form().queryAllByRole('checkbox', { checked: true })).toEqual([])
    // The first live node is the holder the draft starts from.
    expect(form().getAllByRole('option', { selected: true }).map(option => option.textContent)).toEqual([ROOT.slice(0, 8)])
    fireEvent.change(form().getByRole('combobox', { name: zh.ruleHolder }), { target: { value: CHILD } })
    fireEvent.click(form().getByRole('checkbox', { name: 'rest.call' }))
    fireEvent.click(form().getByRole('checkbox', { name: 'queue.publish' }))
    fireEvent.change(form().getByRole('spinbutton', { name: zh.ruleDays }), { target: { value: '45' } })
    fireEvent.click(form().getByRole('checkbox', { name: zh.ruleRedelegable }))
    fireEvent.click(form().getByRole('button', { name: zh.issueRule }))
    await waitFor(() => {
      expect(actions.relation).toHaveBeenCalledWith({
        operation: 'rule.delegate',
        basis: 'root',
        rule: { holder: CHILD, actions: ['queue.publish', 'rest.call'], mode: 'delegated', validUntil: T0 + 45 * DAY, redelegable: true },
      })
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('issues with the defaults: the first live node holds, thirty days, and no redelegation', async () => {
    freezeClock()
    const actions = face()
    mount(actions)
    await loaded()
    // A ticked action leaves the draft again when it is unticked.
    fireEvent.click(within(region(zh.rulesSection)).getByRole('checkbox', { name: 'queue.read' }))
    fireEvent.click(within(region(zh.rulesSection)).getByRole('checkbox', { name: 'file.export' }))
    expect(within(region(zh.rulesSection)).getAllByRole('checkbox', { name: 'file.export', checked: true })).toHaveLength(1)
    fireEvent.click(within(region(zh.rulesSection)).getByRole('checkbox', { name: 'file.export' }))
    fireEvent.click(within(region(zh.rulesSection)).getByRole('button', { name: zh.issueRule }))
    await waitFor(() => {
      expect(actions.relation).toHaveBeenCalledWith({
        operation: 'rule.delegate',
        basis: 'root',
        rule: { holder: ROOT, actions: ['queue.read'], mode: 'delegated', validUntil: T0 + 30 * DAY, redelegable: false },
      })
    })
  })

  it('keeps an invalid rule draft in the browser with the validation copy', async () => {
    const actions = face()
    mount(actions)
    await loaded()
    const form = () => within(region(zh.rulesSection))
    const days = () => form().getByRole('spinbutton', { name: zh.ruleDays })
    const issue = () => fireEvent.click(form().getByRole('button', { name: zh.issueRule }))
    // No action is ticked.
    issue()
    expect((await screen.findByRole('alert')).textContent).toBe(zh.ruleInvalid)
    fireEvent.click(form().getByRole('checkbox', { name: 'queue.read' }))
    for (const draft of ['', 'soon', '0', '3651']) {
      fireEvent.change(days(), { target: { value: draft } })
      issue()
      expect(screen.getByRole('alert').textContent).toBe(zh.ruleInvalid)
    }
    expect(actions.relation).not.toHaveBeenCalled()
    cleanup()
    // A home without a live node has no holder to name.
    const bare = face({ overview: vi.fn(async (): Promise<RemoteResult<NetworkOverview>> => ok(readOnly())) })
    mount(bare)
    await screen.findByText(zh.modeReadOnly)
    fireEvent.click(within(region(zh.rulesSection)).getByRole('checkbox', { name: 'queue.read' }))
    fireEvent.click(within(region(zh.rulesSection)).getByRole('button', { name: zh.issueRule }))
    expect((await screen.findByRole('alert')).textContent).toBe(zh.ruleInvalid)
    expect(bare.relation).not.toHaveBeenCalled()
  })

  it('revokes a rule through the reason and confirm step, which cancel keeps', async () => {
    const actions = face()
    mount(actions)
    await loaded()
    fireEvent.click(within(ruleRow(RULE1)).getByRole('button', { name: zh.revoke }))
    expect(within(ruleRow(RULE1)).getAllByRole('button').map(button => button.textContent)).toEqual([zh.confirmRevoke, zh.cancel])
    // The other rows keep their buttons while one confirm step is open.
    expect(actionsOf(CHILD)).toEqual([zh.withdraw, zh.destroy])
    fireEvent.click(within(ruleRow(RULE1)).getByRole('button', { name: zh.cancel }))
    expect(within(ruleRow(RULE1)).getByRole('button', { name: zh.revoke })).toBeDefined()
    expect(actions.relation).not.toHaveBeenCalled()
    fireEvent.click(within(ruleRow(RULE1)).getByRole('button', { name: zh.revoke }))
    fireEvent.click(within(ruleRow(RULE1)).getByRole('button', { name: zh.confirmRevoke }))
    expect((await screen.findByRole('alert')).textContent).toBe(zh.reasonRequired)
    expect(within(ruleRow(RULE1)).getByRole('button', { name: zh.revoke })).toBeDefined()
    expect(actions.relation).not.toHaveBeenCalled()
    fireEvent.click(within(ruleRow(RULE1)).getByRole('button', { name: zh.revoke }))
    fireEvent.change(screen.getByPlaceholderText(zh.reasonPlaceholder), { target: { value: '  scope widened  ' } })
    fireEvent.click(within(ruleRow(RULE1)).getByRole('button', { name: zh.confirmRevoke }))
    await waitFor(() => { expect(actions.relation).toHaveBeenCalledWith({ operation: 'rule.revoke', ruleId: RULE1, reason: 'scope widened' }) })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('lands a refused revocation as copy with the host detail', async () => {
    const actions = face({ relation: vi.fn(async (): Promise<RemoteResult<NetworkRelationResult>> => refused('STALE_REVISION', 'expected 12')) })
    mount(actions)
    await loaded()
    fireEvent.click(within(ruleRow(RULE1)).getByRole('button', { name: zh.revoke }))
    fireEvent.change(screen.getByPlaceholderText(zh.reasonPlaceholder), { target: { value: 'scope widened' } })
    fireEvent.click(within(ruleRow(RULE1)).getByRole('button', { name: zh.confirmRevoke }))
    expect((await screen.findByRole('alert')).textContent).toBe(`${zh.reasonStaleRevision} (expected 12)`)
    expect(actions.relation).toHaveBeenCalledWith({ operation: 'rule.revoke', ruleId: RULE1, reason: 'scope widened' })
  })

  it('reads one registration\u2019s audit body for a typed reason and renders the record and the entries', async () => {
    const actions = face()
    mount(actions)
    await loaded()
    const auditRegion = () => region(zh.auditSection)
    expect(within(auditRegion()).getByRole('option', { name: `${JOINED.slice(0, 8)}/events` })).toBeDefined()
    const run = () => fireEvent.click(within(auditRegion()).getByRole('button', { name: zh.auditRun }))
    // Nothing is picked: the read stays in the browser.
    run()
    expect((await screen.findByRole('alert')).textContent).toBe(zh.auditInvalid)
    fireEvent.change(within(auditRegion()).getByRole('combobox', { name: zh.auditPick }), { target: { value: '' } })
    run()
    expect(screen.getByRole('alert').textContent).toBe(zh.auditInvalid)
    expect(actions.audit).not.toHaveBeenCalled()
    fireEvent.change(within(auditRegion()).getByRole('combobox', { name: zh.auditPick }), { target: { value: '1' } })
    fireEvent.change(screen.getByPlaceholderText(zh.auditFrom), { target: { value: 'soon' } })
    fireEvent.change(screen.getByPlaceholderText(zh.auditReason), { target: { value: 'monthly review' } })
    run()
    expect(screen.getByRole('alert').textContent).toBe(zh.auditInvalid)
    expect(actions.audit).not.toHaveBeenCalled()
    fireEvent.change(screen.getByPlaceholderText(zh.auditFrom), { target: { value: '7' } })
    fireEvent.change(screen.getByPlaceholderText(zh.auditReason), { target: { value: '  ' } })
    run()
    expect(actions.audit).not.toHaveBeenCalled()
    fireEvent.change(screen.getByPlaceholderText(zh.auditReason), { target: { value: 'monthly review' } })
    run()
    await waitFor(() => { expect(actions.audit).toHaveBeenCalledWith({ brokerId: JOINED, queueId: 'events', fromOffset: 7, reason: 'monthly review' }) })
    expect(await within(auditRegion()).findByText(zh.auditRecord.replace('{caller}', ROOT).replace('{from}', '3').replace('{to}', '4')
      .replace('{at}', at()).replace('{reason}', 'spot check').replace('{count}', '2'))).toBeDefined()
    const entries = within(auditRegion()).getAllByRole('row').map(row => row.textContent)
    expect(entries).toEqual([
      `${zh.colOffset}${zh.colSender}${zh.colTarget}${zh.colMessage}${zh.colAccepted}${zh.colBody}`,
      `3${CHILD.slice(0, 8)}${zh.targetSubscribers}msg-3${at()}hello`,
      `4${JOINED.slice(0, 8)}${zh.targetInstance.replace('{id}', LINKED.slice(0, 8))}msg-4${at(1)}direct`,
    ])
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('renders an empty audit page, a refused read, and a thrown one', async () => {
    const empty = { entries: [], audit: { caller: ROOT, reason: 'quiet', at: T0, fromOffset: 0, toOffset: 0, count: 0 } } as unknown as NetworkAuditPage
    const actions = face({ audit: vi.fn(async (): Promise<RemoteResult<NetworkAuditPage>> => ok(empty)) })
    mount(actions)
    await loaded()
    const auditRegion = () => region(zh.auditSection)
    fireEvent.change(within(auditRegion()).getByRole('combobox', { name: zh.auditPick }), { target: { value: '0' } })
    fireEvent.change(screen.getByPlaceholderText(zh.auditReason), { target: { value: 'quiet check' } })
    fireEvent.click(within(auditRegion()).getByRole('button', { name: zh.auditRun }))
    expect(await within(auditRegion()).findByText(zh.auditEmpty)).toBeDefined()
    expect(actions.audit).toHaveBeenCalledWith({ brokerId: CHILD, queueId: 'jobs', fromOffset: 0, reason: 'quiet check' })
    cleanup()
    const denied = face({ audit: vi.fn(async (): Promise<RemoteResult<NetworkAuditPage>> => ({ ok: false, error: failed('DENIED', 'network: DENIED (no network queue service)') })) })
    mount(denied)
    await loaded()
    fireEvent.change(screen.getByRole('combobox', { name: zh.auditPick }), { target: { value: '0' } })
    fireEvent.change(screen.getByPlaceholderText(zh.auditReason), { target: { value: 'spot check' } })
    fireEvent.click(screen.getByRole('button', { name: zh.auditRun }))
    expect((await screen.findByRole('alert')).textContent).toBe(zh.reasonDenied)
    cleanup()
    const thrown = face({ audit: vi.fn(async (): Promise<RemoteResult<NetworkAuditPage>> => { throw new Error('broker gone') }) })
    mount(thrown)
    await loaded()
    fireEvent.change(screen.getByRole('combobox', { name: zh.auditPick }), { target: { value: '0' } })
    fireEvent.change(screen.getByPlaceholderText(zh.auditReason), { target: { value: 'spot check' } })
    fireEvent.click(screen.getByRole('button', { name: zh.auditRun }))
    expect((await screen.findByRole('alert')).textContent).toBe('broker gone')
  })

  it('surfaces overview failures as the alert line instead of the loading note', async () => {
    const actions = face({ overview: vi.fn(async (): Promise<RemoteResult<NetworkOverview>> => ({ ok: false, error: failed('AUTHORITY_UNAVAILABLE') })) })
    mount(actions)
    expect((await screen.findByRole('alert')).textContent).toBe(zh.reasonAuthorityUnavailable)
    expect(screen.queryByText(zh.loading)).toBeNull()
    expect(screen.queryByRole('region', { name: zh.statusSection })).toBeNull()
    cleanup()
    mount(face({ overview: vi.fn(async (): Promise<RemoteResult<NetworkOverview>> => { throw new Error('socket send failed') }) }))
    expect((await screen.findByRole('alert')).textContent).toBe('socket send failed')
    cleanup()
    mount(face({ overview: vi.fn(async (): Promise<RemoteResult<NetworkOverview>> => { throw 'listing refused' }) }))
    expect((await screen.findByRole('alert')).textContent).toBe('listing refused')
  })

  it('shows the loading note first and clears a failed load on demand', async () => {
    let failFirst = true
    const actions = face({
      overview: vi.fn(async (): Promise<RemoteResult<NetworkOverview>> => {
        if (failFirst) {
          failFirst = false
          return { ok: false, error: failed('AUTHORITY_UNAVAILABLE') }
        }
        return ok(full())
      }),
    })
    mount(actions)
    expect(screen.getByText(zh.loading)).toBeDefined()
    expect((await screen.findByRole('alert')).textContent).toBe(zh.reasonAuthorityUnavailable)
    fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
    await loaded()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(actions.overview).toHaveBeenCalledTimes(2)
  })

  it('re-reads the overview when the network-event tick moves', async () => {
    const actions = face()
    const { tick } = mount(actions)
    await loaded()
    tick.bump()
    await waitFor(() => { expect(actions.overview).toHaveBeenCalledTimes(2) })
    fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
    await waitFor(() => { expect(actions.overview).toHaveBeenCalledTimes(3) })
  })

  it('drops a stale overview when a newer refresh already answered', async () => {
    let releaseFirst: ((value: RemoteResult<NetworkOverview>) => void) | undefined
    let failFirst: ((cause: unknown) => void) | undefined
    const first = new Promise<RemoteResult<NetworkOverview>>((resolve, reject) => {
      releaseFirst = resolve
      failFirst = reject
    })
    const fresh = (origin: string): NetworkOverview => ({ ...full(), status: { ...full().status, controlOrigin: origin } })
    const calls: Array<Promise<RemoteResult<NetworkOverview>>> = []
    const actions = face({
      overview: vi.fn(async (): Promise<RemoteResult<NetworkOverview>> => {
        const result = calls.shift()
        if (result !== undefined) return await result
        return ok(fresh('https://fresh.example'))
      }),
    })
    calls.push(first)
    const { tick } = mount(actions)
    tick.bump()
    await screen.findByText('https://fresh.example')
    failFirst?.('stale refusal')
    // The stale rejection arrived after a newer refresh answered, so its error is dropped too.
    await waitFor(() => { expect(screen.queryByText('stale refusal')).toBeNull() })
    const second = new Promise<RemoteResult<NetworkOverview>>((resolve) => { releaseFirst = resolve })
    calls.push(second)
    tick.bump()
    // Flush between bumps so React delivers each tick as its own effect run.
    await new Promise((resolve) => { setTimeout(resolve, 10) })
    tick.bump()
    await waitFor(() => { expect(screen.queryByText('https://fresh.example')).not.toBeNull() })
    releaseFirst?.(ok(fresh('https://stale.example')))
    // Let the stale resolution run its continuation before asserting it never landed.
    await new Promise((resolve) => { setTimeout(resolve, 10) })
    expect(screen.queryByText('https://stale.example')).toBeNull()
  })
})
