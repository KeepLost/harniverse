/**
 * T26: the entry log of a node. Every command a local entry outside any agent run asks for is recorded before it is
 * signed; while the medium cannot hold the record the command is refused and nothing is signed, and a command from an
 * agent run commits as before. A read over a period names every gap it cannot account for and never answers a
 * pseudo-empty history: across a window of failed appends, a damaged log, a restart, and a medium it cannot read.
 */
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  enrollBirth,
  signMessage,
  type BirthPlan,
  type NetworkAdmissionId,
  type NetworkEdgeId,
  type NetworkOpId,
  type NetworkOperation,
  type ReserveRequest,
  type SignedDecision,
  type SlotPort,
} from '@deepseek-ai/dsh-network-governance'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BIRTH_ACCOUNT, LATER, identity, ticket } from '../../network-governance/tests/harness.ts'
import { accepted, boot, cleanup, rooted, storedTables, temporary, type Rig } from './harness.ts'
import { ENTRY_FAULT_ENV } from './support/faulty-json.ts'

const NOW = 1_800_000_000_000
const OWNER = { entry: 'caller', caller: { principal: 'uid:1000', auth: 'home-lease' } } as const
const REGISTER: NetworkOperation = { type: 'endpoint.register', endpointId: 'https://api.example' }
const RELEASE: NetworkOperation = { type: 'endpoint.release', endpointId: 'https://api.example', reason: 'retired' }
const ABORT: NetworkOperation = { type: 'op.abort', reason: 'superseded' }
const FULL = 'scripted fault: the entry log medium is full'
const EDGE = brandString<NetworkEdgeId>('11111111-2222-4333-8444-555555555555')
const ADMISSION = brandString<NetworkAdmissionId>('99999999-8888-4777-8666-555544443333')
const RUN = { entry: 'session', session: { id: 's-1', seq: 7 } } as const

/** An agent run the authority derives a session entry from while one is active. */
interface Runs {
  active(session: { readonly id: string; readonly seq: number } | undefined): void
  bind(ctx: Context): void
}

/** The agents service as far as the authority reads it: the initiator of the run that is active, if any. */
function runs(): Runs {
  let session: { readonly id: string; readonly seq: number } | undefined
  return {
    active: (next) => { session = next },
    bind: (ctx) => {
      ctx.provide('agents', { currentInitiator: () => session === undefined ? undefined : { session } } as never)
    },
  }
}

/** The stored entry log of one home, keyed by position. */
async function logOf(home: string): Promise<Record<string, Record<string, unknown>>> {
  return (await storedTables(home)).entries ?? {}
}

/** Rewrite the stored records of one home while no authority holds them. */
async function damage(
  home: string, mutate: (entries: Record<string, Record<string, unknown>>) => void,
): Promise<void> {
  const path = join(home, 'storages', 'network_authority.json')
  const document = JSON.parse(await readFile(path, 'utf8')) as { tables: { entries: Record<string, Record<string, unknown>> } }
  mutate(document.tables.entries)
  await writeFile(path, JSON.stringify(document, null, 2))
}

/** One recorded `op.abort` a home submitted outside any run, as the log holds it. */
function abortOf(rig: Rig, seq: number, step: number, opId: NetworkOpId): Record<string, unknown> {
  return {
    kind: 'entry', seq, at: NOW + step * 1_000, networkId: rig.networkId, principal: rig.root.nodeId, auth: 'identity-key',
    opId, request: { type: 'op.abort', ids: {} },
  }
}

/**
 * A birth this home authors over its own authority, the way a birth path builds it: the plan hands its command to
 * `recordEntry` before it signs. Reports what was signed, reserved, and activated, beside the order of the first two.
 */
function birthOf(rig: Rig, initiation: BirthPlan['initiation']) {
  const authority = rig.ctx.networkAuthority
  const child = identity()
  const order: string[] = []
  const signed: string[] = []
  const reserved: ReserveRequest[] = []
  const activated: SignedDecision[] = []
  const slot: SlotPort = {
    reserve: async (request) => {
      reserved.push(request)
      return ticket({
        reservationId: randomUUID(), networkId: request.networkId, opId: request.opId, actorId: request.actorId,
        parentKey: request.parentKey, rootId: request.rootId, rootKey: request.rootKey, commandDigest: request.commandDigest,
        childId: request.childId, childKey: request.childKey, hostAccountId: request.hostAccountId,
        canonicalHome: request.canonicalHome, runningSetDigest: 'AAAA', hostGeneration: 'boot-1', expiresAt: LATER,
      })
    },
    activate: async (_ticket, record) => { activated.push(record) },
    abort: async () => {},
    prepareJoin: async () => {},
    confirmJoin: async () => {},
    release: async () => {},
  }
  const plan: BirthPlan = {
    networkId: rig.networkId, rootId: rig.root.nodeId, rootKey: rig.root.publicKey, revision: 0,
    opId: brandString<NetworkOpId>(randomUUID()), edgeId: EDGE, admissionId: ADMISSION,
    parent: { nodeId: rig.root.nodeId, publicKey: rig.root.publicKey },
    child: { nodeId: child.nodeId, publicKey: child.publicKey },
    hostAccountId: BIRTH_ACCOUNT, canonicalHome: '/srv/agents/managed', basis: 'root', parentDeath: 'survive',
    approvals: [], freeExceptions: [], initiation,
    record: async (operation, opId) => { order.push('record'); await authority.recordEntry(operation, initiation, opId) },
    sign: async (message) => { order.push('sign'); signed.push(message); return signMessage(rig.root.privateKeyPem, message) },
  }
  return { rig, authority, child, plan, order, signed, reserved, activated, enroll: () => enrollBirth(authority.rootPort(), slot, plan) }
}

afterEach(async () => {
  process.env[ENTRY_FAULT_ENV] = ''
  vi.useRealTimers()
  await cleanup()
})

describe('the entry log (T26)', () => {
  it('refuses a local entry while the log cannot hold it, signs nothing for it, and lets an agent run commit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    process.env[ENTRY_FAULT_ENV] = 'all'
    const run = runs()
    const rig = await rooted({ faulty: true, bind: (ctx) => { run.bind(ctx) } })
    const authority = rig.ctx.networkAuthority
    const submitted = vi.spyOn(authority, 'apply')
    await expect(authority.command(REGISTER, OWNER)).rejects.toMatchObject({ reason: 'ENTRY_LOG_UNAVAILABLE', detail: FULL })
    expect(submitted).not.toHaveBeenCalled()
    expect(await rig.status()).toMatchObject({ mode: 'normal', revision: 0 })
    expect(authority.recordAt(1)).toBeUndefined()
    expect(await logOf(rig.home)).toEqual({})
    // An agent run needs no entry record: its command commits while the log is still full.
    vi.setSystemTime(NOW + 1_000)
    run.active({ id: 's-1', seq: 7 })
    expect(accepted(await authority.command(REGISTER))).toMatchObject({
      replayed: false, receipt: { revision: 1 },
      record: { decision: { initiation: { entry: 'session', session: { id: 's-1', seq: 7 } } } },
    })
    run.active(undefined)
    expect(await logOf(rig.home)).toEqual({})
    // The read names the window that is still open instead of answering an empty history.
    vi.setSystemTime(NOW + 2_000)
    expect(authority.entries()).toEqual({
      from: 0, to: NOW + 2_000, entries: [], gaps: [{ from: NOW, to: NOW + 2_000, cause: 'append-failed', detail: FULL }],
    })
  })

  it('records each local entry in order with its time, principal, authentication method, and what it asked for', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted()
    const authority = rig.ctx.networkAuthority
    const first = accepted(await authority.command(REGISTER, OWNER))
    vi.setSystemTime(NOW + 1_000)
    const second = accepted(await authority.command(RELEASE))
    vi.setSystemTime(NOW + 2_000)
    const recorded = [
      {
        kind: 'entry', seq: 1, at: NOW, networkId: rig.networkId, principal: 'uid:1000', auth: 'home-lease', opId: first.receipt.opId,
        request: { type: 'endpoint.register', ids: { endpointId: 'https://api.example' } },
      },
      {
        kind: 'entry', seq: 2, at: NOW + 1_000, networkId: rig.networkId, principal: rig.root.nodeId, auth: 'identity-key',
        opId: second.receipt.opId, request: { type: 'endpoint.release', ids: { endpointId: 'https://api.example' } },
      },
    ]
    expect(authority.entries()).toEqual({ from: 0, to: NOW + 2_000, entries: recorded, gaps: [] })
    // The principal rides the signed command into its decision, and the reason text never reaches the log.
    expect(authority.recordAt(1)?.decision.initiation).toEqual(OWNER)
    expect(authority.recordAt(2)?.decision.initiation).toEqual({ entry: 'caller' })
    expect(JSON.stringify(recorded)).not.toContain('retired')
    // A period cuts the page; a period nothing happened in is the only way to an empty page.
    expect(authority.entries(NOW + 500, NOW + 1_500)).toEqual({ from: NOW + 500, to: NOW + 1_500, entries: [recorded[1]], gaps: [] })
    expect(authority.entries(NOW + 5_000, NOW + 6_000)).toEqual({ from: NOW + 5_000, to: NOW + 6_000, entries: [], gaps: [] })
    expect(Object.keys(await logOf(rig.home))).toEqual(['1', '2'])
    const loose = await boot(await temporary())
    expect(loose.networkAuthority.entries()).toEqual({ from: 0, to: NOW + 2_000, entries: [], gaps: [] })
  })

  it('records through recordEntry what a sequence outside command is about to sign, as it holds a command of its own', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted()
    const authority = rig.ctx.networkAuthority
    const child = identity()
    const birth: NetworkOperation = {
      type: 'child.create', edgeId: EDGE, admissionId: ADMISSION, parent: rig.root.nodeId, child: child.nodeId, childKey: child.publicKey,
      hostAccountId: BIRTH_ACCOUNT, parentDeath: 'survive', basis: 'root', approvals: [], freeExceptions: [],
    }
    const opId = brandString<NetworkOpId>(randomUUID())
    await expect(authority.recordEntry(birth, OWNER, opId)).resolves.toBeUndefined()
    vi.setSystemTime(NOW + 1_000)
    const own = brandString<NetworkOpId>(randomUUID())
    await authority.recordEntry(REGISTER, { entry: 'caller' }, own)
    expect(authority.entries()).toEqual({
      from: 0, to: NOW + 1_000, gaps: [],
      entries: [
        {
          kind: 'entry', seq: 1, at: NOW, networkId: rig.networkId, principal: 'uid:1000', auth: 'home-lease', opId,
          request: { type: 'child.create', ids: { edgeId: EDGE, admissionId: ADMISSION, parent: rig.root.nodeId, child: child.nodeId, hostAccountId: 'uid:9000' } },
        },
        {
          kind: 'entry', seq: 2, at: NOW + 1_000, networkId: rig.networkId, principal: rig.root.nodeId, auth: 'identity-key', opId: own,
          request: { type: 'endpoint.register', ids: { endpointId: 'https://api.example' } },
        },
      ],
    })
    // The record commits nothing by itself, and a home that registered no network has no log to write.
    expect(await rig.status()).toMatchObject({ revision: 0 })
    const loose = await boot(await temporary())
    await expect(loose.networkAuthority.recordEntry(REGISTER, { entry: 'caller' }, own)).rejects.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' })
  })

  it('records nothing through recordEntry for a command from an agent run, while the same log refuses a local entry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    process.env[ENTRY_FAULT_ENV] = 'all'
    const rig = await rooted({ faulty: true })
    const authority = rig.ctx.networkAuthority
    const opId = brandString<NetworkOpId>(randomUUID())
    await expect(authority.recordEntry(REGISTER, RUN, opId)).resolves.toBeUndefined()
    expect(await logOf(rig.home)).toEqual({})
    expect(authority.entries()).toEqual({ from: 0, to: NOW, entries: [], gaps: [] })
    await expect(authority.recordEntry(REGISTER, OWNER, opId)).rejects.toMatchObject({ reason: 'ENTRY_LOG_UNAVAILABLE', detail: FULL })
    expect(authority.entries()).toEqual({ from: 0, to: NOW, entries: [], gaps: [{ from: NOW, to: NOW, cause: 'append-failed', detail: FULL }] })
  })

  it('records a birth a local entry asked for before it is signed, and refuses one while the log cannot hold it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const sound = birthOf(await rooted(), OWNER)
    expect(await sound.enroll()).toMatchObject({ kind: 'born', receipt: { opId: sound.plan.opId, revision: 1 } })
    // The entry lands under the operation id the birth then commits, and nothing is signed before it.
    expect(sound.order).toEqual(['record', 'sign'])
    expect(sound.reserved.map(request => request.opId)).toEqual([sound.plan.opId])
    expect(sound.authority.entries()).toEqual({
      from: 0, to: NOW, gaps: [],
      entries: [{
        kind: 'entry', seq: 1, at: NOW, networkId: sound.rig.networkId, principal: 'uid:1000', auth: 'home-lease',
        opId: sound.plan.opId,
        request: {
          type: 'child.create', ids: { edgeId: EDGE, admissionId: ADMISSION, parent: sound.rig.root.nodeId, child: sound.child.nodeId, hostAccountId: 'uid:9000' },
        },
      }],
    })
    expect(sound.authority.recordAt(1)?.decision).toBe(sound.activated[0]?.decision)
    process.env[ENTRY_FAULT_ENV] = 'all'
    vi.setSystemTime(NOW + 1_000)
    const full = birthOf(await rooted({ faulty: true }), OWNER)
    await expect(full.enroll()).rejects.toMatchObject({ reason: 'ENTRY_LOG_UNAVAILABLE', detail: FULL })
    // Nothing is signed for it and no slot is reserved for it: the refusal leaves the birth nowhere to reconcile.
    expect(full.order).toEqual(['record'])
    expect(full.signed).toEqual([])
    expect(full.reserved).toEqual([])
    expect(full.activated).toEqual([])
    expect(await full.rig.status()).toMatchObject({ mode: 'normal', revision: 0 })
    expect(full.authority.entries()).toEqual({ from: 0, to: NOW + 1_000, entries: [], gaps: [{ from: NOW + 1_000, to: NOW + 1_000, cause: 'append-failed', detail: FULL }] })
    // A birth from an agent run needs no entry record: it is born while the log is still full.
    vi.setSystemTime(NOW + 2_000)
    const run = birthOf(await rooted({ faulty: true }), RUN)
    expect(await run.enroll()).toMatchObject({ kind: 'born' })
    expect(run.order).toEqual(['record', 'sign'])
    expect(run.authority.entries()).toEqual({ from: 0, to: NOW + 2_000, entries: [], gaps: [] })
  })

  it('closes a window of failed appends with a persisted marker once the log takes records again, and keeps it across a restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    process.env[ENTRY_FAULT_ENV] = 'all'
    const rig = await rooted({ faulty: true })
    const authority = rig.ctx.networkAuthority
    await expect(authority.command(REGISTER, OWNER)).rejects.toMatchObject({ reason: 'ENTRY_LOG_UNAVAILABLE' })
    vi.setSystemTime(NOW + 1_000)
    // The marker cannot land while the medium stays full: the window reaches on.
    await expect(authority.command(REGISTER, OWNER)).rejects.toMatchObject({ reason: 'ENTRY_LOG_UNAVAILABLE' })
    process.env[ENTRY_FAULT_ENV] = 'entries'
    vi.setSystemTime(NOW + 2_000)
    // The marker lands and the entry behind it does not: a second window opens.
    await expect(authority.command(REGISTER, OWNER)).rejects.toMatchObject({ reason: 'ENTRY_LOG_UNAVAILABLE' })
    const first = { from: NOW, to: NOW + 2_000, cause: 'append-failed', detail: FULL }
    vi.setSystemTime(NOW + 2_500)
    expect(authority.entries()).toEqual({
      from: 0, to: NOW + 2_500, entries: [], gaps: [first, { from: NOW + 2_000, to: NOW + 2_500, cause: 'append-failed', detail: FULL }],
    })
    process.env[ENTRY_FAULT_ENV] = ''
    vi.setSystemTime(NOW + 3_000)
    const landed = accepted(await authority.command(REGISTER, OWNER))
    const windows = [first, { from: NOW + 2_000, to: NOW + 3_000, cause: 'append-failed', detail: FULL }]
    const entry = {
      kind: 'entry', seq: 6, at: NOW + 3_000, networkId: rig.networkId, principal: 'uid:1000', auth: 'home-lease',
      opId: landed.receipt.opId, request: { type: 'endpoint.register', ids: { endpointId: 'https://api.example' } },
    }
    expect(authority.entries()).toEqual({ from: 0, to: NOW + 3_000, entries: [entry], gaps: windows })
    // Two markers and one entry are on the medium; the positions the failed appends consumed are not mistaken for losses.
    expect(Object.keys(await logOf(rig.home))).toEqual(['3', '5', '6'])
    await rig.ctx.fiber.dispose()
    const back = await boot(rig.home, { authority: { hostAccountId: 'uid:1000' } })
    vi.setSystemTime(NOW + 10_000)
    expect(back.networkAuthority.entries()).toEqual({ from: 0, to: NOW + 10_000, entries: [entry], gaps: windows })
    // A new entry continues past every position the log spent.
    vi.setSystemTime(NOW + 11_000)
    await back.networkAuthority.command(ABORT)
    expect(Object.keys(await logOf(rig.home))).toEqual(['3', '5', '6', '7'])
  })

  it('reports records the medium lost or cannot read as gaps beside the entries that survived, and never overwrites them', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted()
    const committed: NetworkOpId[] = []
    for (const step of [0, 1, 2, 3]) {
      vi.setSystemTime(NOW + step * 1_000)
      committed.push(accepted(await rig.ctx.networkAuthority.command(ABORT)).receipt.opId)
    }
    await rig.ctx.fiber.dispose()
    await damage(rig.home, (entries) => {
      delete entries['2']
      entries['4'] = { kind: 'entry', seq: 'unreadable' }
      entries['x'] = { kind: 'entry' }
    })
    const back = await boot(rig.home, { authority: { hostAccountId: 'uid:1000' } })
    vi.setSystemTime(NOW + 10_000)
    const lost = { from: NOW, to: NOW + 2_000, cause: 'damaged', detail: 'records 2 are missing or unreadable' }
    expect(back.networkAuthority.entries()).toEqual({
      from: 0, to: NOW + 10_000,
      entries: [abortOf(rig, 1, 0, committed[0]!), abortOf(rig, 3, 2, committed[2]!)],
      gaps: [lost, { from: NOW + 2_000, to: NOW + 10_000, cause: 'damaged', detail: 'records 4, x are missing or unreadable' }],
    })
    // The unreadable tail stays where it is while the log goes on past it.
    vi.setSystemTime(NOW + 11_000)
    await back.networkAuthority.command(ABORT)
    expect(Object.keys(await logOf(rig.home))).toEqual(['1', '3', '4', '5', 'x'])
    vi.setSystemTime(NOW + 12_000)
    // Once a later record stands behind it, a damaged reach closes at that record's time instead of the read's.
    expect(back.networkAuthority.entries().gaps).toEqual([
      lost,
      { from: NOW + 2_000, to: NOW + 11_000, cause: 'damaged', detail: 'records 4 are missing or unreadable' },
      { from: NOW + 11_000, to: NOW + 12_000, cause: 'damaged', detail: 'records x are missing or unreadable' },
    ])
  })

  it('reports a log it cannot read as one gap over the whole period, never as an empty history', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const rig = await rooted()
    const authority = rig.ctx.networkAuthority
    await authority.command(ABORT)
    // The medium is closed under the authority: the read names the whole period as unreadable.
    await rig.ctx.fiber.dispose()
    const unreadable = { cause: 'unreadable', detail: 'network-authority: the medium is not open' }
    expect(authority.entries()).toEqual({ from: 0, to: NOW, entries: [], gaps: [{ from: 0, to: NOW, ...unreadable }] })
    expect(authority.entries(NOW - 10, NOW - 5)).toEqual({
      from: NOW - 10, to: NOW - 5, entries: [], gaps: [{ from: NOW - 10, to: NOW - 5, ...unreadable }],
    })
  })
})
