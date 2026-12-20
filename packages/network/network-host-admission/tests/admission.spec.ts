/**
 * The host admission service and its boot-time client: registration, local IPC over real sockets, the boot binding,
 * and the execution domain.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { freeStartMessage, NetworkError, signMessage, type HostAccountId, type NetworkId, type ReservationTicket, type SignedDecision } from '@deepseek-ai/dsh-network-governance'
import { writeInstanceIdentity } from '@deepseek-ai/dsh-peer-protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { command, destroy, detach, identity, join as joinOperation, newOpId } from '../../network-governance/tests/harness.ts'
import { birthOf, commit, commitBirth, cut, slotFor, tree } from './harness.ts'
import { admitStart, currentAccount, isAlive, parseRegistration, processGeneration, readRegistration, REGISTRATION_ENV, registrationPath, startIdentity, startRequest } from '../src/admit.ts'
import { assertGovernanceComposed, bindAdmission } from '../src/boot.ts'
import { confineIfNeeded, executionDomainOf } from '../src/admit.ts'
import { runHostAdmission, type HostDaemon } from '../src/daemon.ts'
import * as Plugin from '../src/index.ts'
import { CONFINED_ENV, confinedStatus, confinementAvailable, SYSTEM_GRANTS } from '../src/landlock.ts'
import { HostClient, rejectionOf, serveHost, socketDirName, socketPath } from '../src/protocol.ts'
import { HostRefused } from '../src/registry.ts'
import { emptyHostState, fileHostStore, parseHostState } from '../src/state.ts'
import type { Placeholder, StartVerdict } from '../src/types.ts'
import { CHALLENGE_TTL_MS } from '../src/registry.ts'

const roots: string[] = []
const daemons: HostDaemon[] = []
/** The origin a network's root serves its control channel on, as the instance placing a slot knows it. */
const CONTROL_ORIGIN = 'https://root.example:8443'
/** The registry's refusal of a control origin that is not a bare `http` or `https` origin. */
const ORIGIN_DETAIL = 'the control origin must be an absolute http or https origin without a path, a query, a fragment, or credentials'

afterEach(async () => {
  while (daemons.length) await daemons.pop()?.close()
  while (roots.length) await rm(roots.pop() as string, { recursive: true, force: true })
  Reflect.deleteProperty(process.env, REGISTRATION_ENV)
})

async function root(): Promise<string> {
  // Short on purpose: a unix socket path is capped at 104 bytes on macOS, whose temp dir is already long.
  const directory = await mkdtemp(join(tmpdir(), 'ha-'))
  roots.push(directory)
  return directory
}

/** A home that already carries `who`'s identity and key. */
async function homeWith(directory: string, who: ReturnType<typeof identity>): Promise<string> {
  await mkdir(join(directory, 'peers'), { recursive: true, mode: 0o700 })
  await writeFile(join(directory, 'peers', 'identity.pem'), who.privateKeyPem, { mode: 0o600 })
  await writeInstanceIdentity(directory, {
    version: 1, instanceId: who.nodeId, displayName: 'host-admission-node', platform: 'test', arch: 'test', createdAt: new Date(0).toISOString(),
  })
  return directory
}

/** A running service over a fresh root, answering this process's own account. */
interface Serving {
  readonly directory: string
  readonly registration: string
  /** The service's public key: a tree's owner registers it so that its root honors the service's tickets. */
  readonly hostKey: string
  readonly client: HostClient
  readonly account: HostAccountId
}

async function serving(): Promise<Serving> {
  const directory = await root()
  const account = currentAccount() ?? brandString<HostAccountId>('uid:0')
  const registration = join(directory, 'registration.json')
  // The suites below prove the registry's decisions; only the execution-domain suite asks the real kernel.
  const daemon = await runHostAdmission({ stateDir: join(directory, 'state'), socketRoot: join(directory, 's'), registration, accounts: [account], confined: () => true })
  daemons.push(daemon)
  return { directory, registration, hostKey: daemon.registration.hostKey, client: new HostClient(socketPath(join(directory, 's'), account)), account }
}

/** Send one raw frame from this process and resolve with everything the service answers before it closes. */
function rawFrame(directory: string, account: HostAccountId, frame: string): Promise<string> {
  return new Promise<string>((resolve) => {
    const socket = connect(socketPath(join(directory, 's'), account))
    let buffer = ''
    socket.on('data', (chunk: Buffer) => { buffer += chunk.toString('utf8') })
    socket.on('close', () => { resolve(buffer) })
    socket.on('connect', () => { socket.write(frame) })
  })
}

/** A slot for `who` under a parent that is also its tree's root. */
function slot(who: ReturnType<typeof identity>, canonicalHome: string, account: HostAccountId): Placeholder {
  const root = identity()
  const networkId = brandString<NetworkId>(randomUUID())
  return {
    hostAccountId: account, networkId, rootId: root.nodeId, instanceId: who.nodeId, identityKey: who.publicKey, canonicalHome,
    parentId: root.nodeId, parentKey: root.publicKey, rootKey: root.publicKey, since: 0,
  }
}

/** The rejection a client call raised. */
async function refusalOf(body: () => Promise<unknown>): Promise<{ reason: string }> {
  try {
    await body()
  } catch (error) {
    if (error instanceof HostRefused) return error.rejection
    throw error
  }
  throw new Error('expected the host to refuse')
}

describe('the registration', () => {
  it('names the system path by default and an environment override otherwise', () => {
    expect(registrationPath({})).toBe('/etc/dsh/host-admission.json')
    expect(registrationPath({ [REGISTRATION_ENV]: '/elsewhere.json' })).toBe('/elsewhere.json')
    expect(registrationPath({ [REGISTRATION_ENV]: '' })).toBe('/etc/dsh/host-admission.json')
    expect(parseRegistration({ version: 1, socketRoot: '/run/x', hostKey: 'k', generation: 'g', accounts: ['uid:1'] })).toEqual({
      version: 1, socketRoot: '/run/x', hostKey: 'k', generation: 'g', accounts: ['uid:1'],
    })
  })

  it('is absent, present, malformed, or unreadable, and only the first leaves a boot unmanaged', async () => {
    const directory = await root()
    expect(await readRegistration(join(directory, 'absent.json'))).toBeUndefined()
    await writeFile(join(directory, 'bad.json'), '{"version": 2}')
    await expect(readRegistration(join(directory, 'bad.json'))).rejects.toThrow(/malformed/)
    await expect(readRegistration(directory)).rejects.toThrow()
    for (const malformed of ['x', [], { version: 1, socketRoot: '', hostKey: 'k', generation: 'g', accounts: [] }, { version: 1, socketRoot: '/r', hostKey: 'k', generation: 'g', accounts: [7] }]) {
      expect(() => parseRegistration(malformed)).toThrow()
    }
    const home = join(directory, 'home')
    expect(await admitStart({ home, registration: join(directory, 'absent.json') })).toEqual({ kind: 'unmanaged' })
    await writeFile(join(directory, 'elsewhere.json'), JSON.stringify({ version: 1, socketRoot: '/nonexistent', hostKey: 'k', generation: 'g', accounts: ['uid:4242'] }))
    expect(await admitStart({ home, registration: join(directory, 'elsewhere.json') })).toEqual({ kind: 'unmanaged' })
  })
})

describe('the host service over its socket', () => {
  it('records a free launch with the identity the home already carries and never mints one', async () => {
    const { directory, registration, client } = await serving()
    const who = identity()
    const home = await homeWith(join(directory, 'home-a'), who)
    const admitted = await admitStart({ home, registration })
    if (admitted.kind !== 'admitted') throw new Error('expected an admitted start')
    expect(admitted.verdict.kind).toBe('free')
    const running = await client.call('host.running', {}) as Array<{ instanceId?: string; identityKey?: string; canonicalHome: string; kind: string }>
    expect(running).toHaveLength(1)
    expect(running[0]).toMatchObject({ kind: 'free', instanceId: who.nodeId, identityKey: who.publicKey, canonicalHome: await realpath(home) })
    const bare = join(directory, 'home-b')
    await mkdir(bare, { recursive: true })
    await admitStart({ home: bare, registration })
    const request = await startRequest(bare)
    expect(request.identity).toBeUndefined()
    expect(request.generation.pid).toBe(process.pid)
    expect(isAlive(processGeneration())).toBe(true)
    expect(isAlive({ ...processGeneration(), startedAt: 'not-the-start' })).toBe(false)
    expect(isAlive({ pid: process.pid, bootNonce: 'n' })).toBe(false)
    const status = await client.call('host.status', {}) as { launches: Array<{ canonicalHome: string }> }
    expect(status.launches).toHaveLength(1)
    expect(status.launches[0]?.canonicalHome).toBe(await realpath(bare))
    expect(socketDirName('uid:1000')).toBe('uid_1000')
  })

  it('answers a malformed request as invalid and an unknown socket as unavailable', async () => {
    const { directory, client } = await serving()
    expect(await refusalOf(() => client.call('host.start', {}))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await refusalOf(() => client.call('host.start', 'x'))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await refusalOf(() => client.call('host.reserve', { account: 'not-a-uid', request: {} }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await refusalOf(() => client.call('host.release', { account: 'uid:1' }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await refusalOf(() => client.call('host.observe', { networkId: 7 }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await refusalOf(() => client.call('host.abortReservation', { ticket: 'x' }))).toMatchObject({ reason: 'INVALID_PROOF' })
    await writeFile(join(directory, 'dead.json'), JSON.stringify({ version: 1, socketRoot: join(directory, 'v'), hostKey: 'k', generation: 'g', accounts: [currentAccount()] }))
    await expect(admitStart({ home: directory, registration: join(directory, 'dead.json') })).rejects.toThrow(/HOST_UNAVAILABLE/)
    client.close()
    await expect(client.call('host.status', {})).rejects.toThrow(/closed/)
  })

  it('refuses to come up over a corrupt state file and says so instead of reading an empty host', async () => {
    const directory = await root()
    const stateDir = join(directory, 'state')
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(stateDir, 'host-state.json'), '{"version": 1, "generation": "g", "accounts": [], "launches": {}, "reservations": {}, "challenges": {}, "watermarks": {}}')
    await expect(runHostAdmission({ stateDir, socketRoot: join(directory, 's'), registration: join(directory, 'r.json'), accounts: [brandString<HostAccountId>('uid:1')] })).rejects.toThrow(/host admission state/)
    const store = fileHostStore(join(directory, 'absent', 'state.json'))
    expect(store.load()).toMatchObject({ version: 1 })
    await store.save(emptyHostState('kept'))
    expect(store.load().generation).toBe('kept')
    for (const malformed of [null, { version: 2, generation: 'g' }, { ...emptyHostState('g'), watermarks: { a: -1 } }, { ...emptyHostState('g'), challenges: { a: { challenge: 'b', expiresAt: 1 } } }, { ...emptyHostState('g'), reservations: { a: { reservation: { reservationId: 'b' }, state: 'x' } } }]) {
      expect(() => parseHostState(malformed)).toThrow(/host admission state/)
    }
  })

  it('treats every dispatcher defect as an unavailable host and closes cleanly', async () => {
    const directory = await root()
    const server = await serveHost({
      socketRoot: join(directory, 's'), accounts: [brandString<HostAccountId>('uid:7')], ownerOf: () => undefined,
      dispatch: async () => { throw new Error('registry exploded') },
    })
    const client = new HostClient(socketPath(join(directory, 's'), brandString<HostAccountId>('uid:7')))
    expect(await refusalOf(() => client.call('host.status', {}))).toEqual({ reason: 'HOST_UNAVAILABLE', detail: 'registry exploded', retry: 'reconnect' })
    expect(rejectionOf(new Error('x'))).toMatchObject({ reason: 'HOST_UNAVAILABLE' })
    expect(rejectionOf('x')).toMatchObject({ reason: 'HOST_UNAVAILABLE', detail: 'x' })
    expect(rejectionOf(new NetworkError('INVALID_PROOF', 'bad'))).toEqual({ reason: 'INVALID_PROOF', detail: 'bad', retry: 'never' })
    await server.close()
    await expect(client.call('host.status', {})).rejects.toThrow(/HOST_UNAVAILABLE/)
  })
})

/** A socket server that answers every request with one fixed line. */
async function garbage(answer: string): Promise<{ client: HostClient; close(): Promise<void> }> {
  const directory = await root()
  const path = join(directory, 'g.sock')
  const server = createServer((socket) => { socket.end(answer) })
  await new Promise<void>((resolve) => { server.listen(path, resolve) })
  return { client: new HostClient(path), close: async () => { server.close() } }
}

describe('the client against a broken service', () => {
  it('reports a malformed, oversized, misaligned, or missing answer as an unavailable host', async () => {
    const malformed = await garbage('not json\n')
    await expect(malformed.client.call('host.status', {})).rejects.toThrow(/malformed answer/)
    await malformed.close()
    const oversized = await garbage(`${'x'.repeat((1 << 20) + 1)}\n`)
    await expect(oversized.client.call('host.status', {})).rejects.toThrow(/oversized/)
    await oversized.close()
    const misaligned = await garbage('{"id":99,"ok":true,"value":1}\n')
    await expect(misaligned.client.call('host.status', {})).rejects.toThrow(/misaligned/)
    await misaligned.close()
    const silent = await garbage('')
    await expect(silent.client.call('host.status', {})).rejects.toThrow(/HOST_UNAVAILABLE/)
    await silent.close()
    const notAnAnswer = await garbage('[]\n')
    await expect(notAnAnswer.client.call('host.status', {})).rejects.toThrow(/misaligned/)
    await notAnAnswer.close()
  })
})

describe('a governed account', () => {
  it('boots its pinned home as managed, also through a directory alias, and refuses every other home without a ticket', async () => {
    const { directory, client, account } = await serving()
    const registration = join(directory, 'registration.json')
    const who = identity()
    const managed = await homeWith(join(directory, 'managed'), who)
    const placeholder = slot(who, managed, account)
    const placed = await client.call('host.prepareJoin', { placeholder, expectedLaunches: [], freeExceptions: [], opId: newOpId() }) as Placeholder
    expect(placed).toEqual({ ...placeholder, canonicalHome: await realpath(managed), since: placed.since })
    expect(typeof placed.since).toBe('number')
    const admitted = await admitStart({ home: managed, registration })
    if (admitted.kind !== 'admitted' || admitted.verdict.kind !== 'managed') throw new Error('expected a managed start')
    expect(admitted.verdict.placeholder).toEqual(placed)
    expect(admitted.verdict.executionDomain.readOnly).toEqual(expect.arrayContaining([...SYSTEM_GRANTS]))
    expect(admitted.verdict.executionDomain.readWrite).toEqual([await realpath(managed), '/dev/null'])
    const withOrigin = await admitStart({ home: managed, registration, process: { node: process.execPath, anchor: join(directory, 'install'), directory: join(directory, 'work') } })
    if (withOrigin.kind !== 'admitted' || withOrigin.verdict.kind !== 'managed') throw new Error('expected a managed start')
    expect(withOrigin.verdict.executionDomain).toEqual({
      kind: 'landlock',
      readOnly: [...SYSTEM_GRANTS, process.execPath.replace(/\/[^/]+$/u, ''), join(directory, 'install')],
      readWrite: [await realpath(managed), join(directory, 'work'), '/dev/null'],
    })
    const alias = join(directory, 'alias')
    await symlink(managed, alias)
    expect((await admitStart({ home: alias, registration }))).toMatchObject({ kind: 'admitted', verdict: { kind: 'managed' } })
    await expect(admitStart({ home: join(directory, 'unmanaged'), registration })).rejects.toThrow(/FREE_INSTANCE_CONFLICT/)
    // A caller may name homes through aliases; the service records them the way the kernel does.
    const aliased = { ...placeholder, canonicalHome: join(directory, 'nowhere') }
    expect(await refusalOf(() => client.call('host.prepareJoin', {
      placeholder: aliased, expectedLaunches: ['never-seen'], freeExceptions: [{ instanceId: identity().nodeId, identityKey: identity().publicKey, canonicalHome: join(directory, 'nowhere'), launchId: 'never-seen' }], opId: newOpId(),
    }))).toMatchObject({ reason: 'HOST_STATE_CHANGED' })
    expect(await refusalOf(() => client.call('host.prepareJoin', { placeholder: aliased, expectedLaunches: [], freeExceptions: 'none', opId: newOpId() }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await refusalOf(() => client.call('host.prepareJoin', { placeholder: aliased, expectedLaunches: 'none', freeExceptions: [], opId: newOpId() }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    await writeFile(join(managed, 'peers', 'identity.pem'), identity().privateKeyPem)
    await expect(admitStart({ home: managed, registration })).rejects.toThrow(/IDENTITY_MISMATCH/)
  })

  it('admits one more free process per parent-signed ticket, exactly once, and keeps the watermarks', async () => {
    const { directory, client, account } = await serving()
    const registration = join(directory, 'registration.json')
    const who = identity()
    const parent = identity()
    const managed = await homeWith(join(directory, 'managed'), who)
    const placeholder = { ...slot(who, managed, account), parentKey: parent.publicKey }
    await client.call('host.prepareJoin', { placeholder, expectedLaunches: [], freeExceptions: [], opId: newOpId() })
    const free = identity()
    const freeHome = await homeWith(join(directory, 'free'), free)
    await expect(admitStart({ home: freeHome, registration })).rejects.toThrow(/FREE_INSTANCE_CONFLICT/)
    const { challenge } = await client.call('host.challenge', {}) as { challenge: string; expiresAt: number }
    const body = {
      ticketId: randomUUID(), challenge, hostAccountId: account, instanceId: free.nodeId,
      // The issuer names the home exactly as a boot reports it: the ticket is signed content the host never rewrites.
      canonicalHome: (await startRequest(freeHome)).canonicalHome,
      expiresAt: Date.now() + CHALLENGE_TTL_MS / 2,
    }
    const ticket = { ...body, signature: signMessage(parent.privateKeyPem, freeStartMessage(body)) }
    const exception = await admitStart({ home: freeHome, registration, freeStart: ticket })
    if (exception.kind !== 'admitted' || exception.verdict.kind !== 'exception') throw new Error('expected an exception start')
    expect(exception.verdict.executionDomain.readWrite).toContain(await realpath(freeHome))
    await expect(admitStart({ home: freeHome, registration, freeStart: ticket })).rejects.toThrow(/DENIED/)
    const networkId = placeholder.networkId
    expect(await client.call('host.watermark', { networkId })).toBe(0)
    await client.call('host.observe', { networkId, revision: 3 })
    await client.call('host.observe', { networkId, revision: 1 })
    expect(await client.call('host.watermark', { networkId })).toBe(3)
    const view = await client.call('host.status', {}) as { account: { requiredGovernance: boolean }; launches: unknown[] }
    expect(view.account.requiredGovernance).toBe(true)
    expect(view.launches).toHaveLength(1)
  })

  it('holds, aborts, activates, and releases a birth reservation through the socket once the root committed it', async () => {
    const { directory, client, account, hostKey } = await serving()
    const birth = birthOf(tree([{ hostAccountId: account, hostKey }]), account)
    const request = { ...birth.request, canonicalHome: join(directory, 'born') }
    expect(await refusalOf(() => client.call('host.reserve', { account, request: { ...request, rootId: 'the-root' } }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await refusalOf(() => client.call('host.reserve', { account, request: { ...request, freeExceptions: undefined } }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await refusalOf(() => client.call('host.reserve', { account, request: { ...request, freeExceptions: [{ instanceId: birth.child.nodeId }] } }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    const ticket = await client.call('host.reserve', { account, request }) as ReservationTicket
    // The service keeps the wall clock: its ticket expires ten real minutes after, so the root verifies against the same clock.
    const decision = commitBirth({ ...birth, ticket }, Date.now())
    expect(await refusalOf(() => client.call('host.activate', { ticket }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await refusalOf(() => client.call('host.activate', { ticket, decision: {} }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await refusalOf(() => client.call('host.activate', { decision }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await refusalOf(() => client.call('host.activate', { ticket: { ...ticket, signature: 'AAAA' }, decision }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await refusalOf(() => client.call('host.activate', { ticket, decision: { decision: ticket, signature: 'AAAA' } }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await client.call('host.abortReservation', { ticket })).toEqual({ state: 'aborted' })
    expect(await refusalOf(() => client.call('host.activate', { ticket, decision }))).toMatchObject({ reason: 'RESERVATION_ABORTED' })
    const fresh = await client.call('host.reserve', { account, request }) as ReservationTicket
    expect(fresh.reservation.reservationId).not.toBe(ticket.reservation.reservationId)
    const placeholder = await client.call('host.activate', { ticket: fresh, decision: commitBirth({ ...birth, ticket: fresh }, Date.now()) }) as Placeholder
    expect(placeholder).toMatchObject({
      hostAccountId: account, rootId: birth.root.nodeId, instanceId: birth.child.nodeId, parentId: birth.root.nodeId,
    })
    expect(await refusalOf(() => client.call('host.confirmJoin', { decision }))).toMatchObject({ reason: 'NOT_PLACEHELD' })
    expect(await refusalOf(() => client.call('host.release', { account, decision: { decision: {}, signature: 'x' } }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await refusalOf(() => client.call('host.release', { account, decision: { decision: {}, signature: 7 } }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await client.call('host.release', { account: 'uid:4242', decision: { decision: {}, signature: 'x' } })).toEqual({ released: false })
    expect(await refusalOf(() => client.call('host.observe', { networkId: request.networkId, revision: 1.5 }))).toMatchObject({ reason: 'INVALID_REQUEST' })
  })

  it('confirms a placed slot through the socket once the root committed its join, and clears it on the decision that ends the relation', async () => {
    const { directory, client, account, hostKey } = await serving()
    const base = tree([{ hostAccountId: account, hostKey }])
    const child = identity()
    const managed = await homeWith(join(directory, 'managed'), child)
    const placeholder = slotFor(child, base.root, base.root, managed, base.state.network.networkId, account)
    const opId = newOpId()
    const op = joinOperation(base.state, base.root, base.root, child)
    const joined = commit(base.state, base.root, command(base.state, base.root, op, { opId }))
    const request = { placeholder, expectedLaunches: [], freeExceptions: [], opId }
    expect(await refusalOf(() => client.call('host.confirmJoin', { decision: joined.decision }))).toMatchObject({ reason: 'NOT_PLACEHELD' })
    expect(await refusalOf(() => client.call('host.prepareJoin', { ...request, opId: 'not-an-operation-id' }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await refusalOf(() => client.call('host.prepareJoin', { ...request, placeholder: { ...placeholder, rootId: base.root.publicKey } }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await refusalOf(() => client.call('host.prepareJoin', { ...request, freeExceptions: [{ instanceId: child.nodeId, identityKey: child.publicKey, canonicalHome: managed }] }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    const placed = await client.call('host.prepareJoin', request) as Placeholder
    expect(placed).toMatchObject({ rootId: base.root.nodeId, canonicalHome: await realpath(managed) })
    for (const malformed of [{}, { decision: 'x' }, { decision: { decision: joined.decision.decision } }, { decision: { decision: 7, signature: 'x' } }]) {
      expect(await refusalOf(() => client.call('host.confirmJoin', malformed))).toMatchObject({ reason: 'INVALID_REQUEST' })
    }
    expect(await refusalOf(() => client.call('host.confirmJoin', { decision: { ...joined.decision, signature: 'AAAA' } }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await client.call('host.confirmJoin', { decision: joined.decision })).toEqual({ confirmed: true })
    expect(await client.call('host.confirmJoin', { decision: joined.decision })).toEqual({ confirmed: true })
    const view = await client.call('host.status', {}) as { account: { join: unknown } }
    expect(view.account.join).toEqual({ opId, confirmed: true })
    // The root sealed the operation id only before it committed the join: that record says nothing about this slot any more.
    const abort = commit(base.state, base.root, command(base.state, base.root, { type: 'op.abort', reason: 'given up' }, { opId })).decision
    expect(await refusalOf(() => client.call('host.release', { account, decision: abort }))).toMatchObject({ reason: 'INVALID_PROOF' })
    const left = commit(joined.state, base.root, command(joined.state, base.root, detach(op.edgeId))).decision
    expect(await client.call('host.release', { account, decision: left })).toEqual({ released: true })
    expect(await refusalOf(() => client.call('host.confirmJoin', { decision: joined.decision }))).toMatchObject({ reason: 'NOT_PLACEHELD' })
  })

  it('frees a placed slot through the socket on the root\'s abort of the join it waits on', async () => {
    const { directory, client, account, hostKey } = await serving()
    const base = tree([{ hostAccountId: account, hostKey }])
    const child = identity()
    const managed = await homeWith(join(directory, 'managed'), child)
    const placeholder = slotFor(child, base.root, base.root, managed, base.state.network.networkId, account)
    const opId = newOpId()
    await client.call('host.prepareJoin', { placeholder, expectedLaunches: [], freeExceptions: [], opId })
    const abort = commit(base.state, base.root, command(base.state, base.root, { type: 'op.abort', reason: 'given up' }, { opId })).decision
    expect(await client.call('host.release', { account: 'uid:4242', decision: abort })).toEqual({ released: false })
    expect(await client.call('host.release', { account, decision: abort })).toEqual({ released: true })
    const view = await client.call('host.status', {}) as { account: Record<string, unknown> }
    expect(view.account).toEqual({
      hostAccountId: account, requiredGovernance: false, exceptions: [], terminated: { opId, decision: abort },
    })
  })

  it('carries a control origin from the wire into the slot beside the decision that confirmed or activated it, and refuses one that is not an origin', async () => {
    const { directory, client, account, hostKey } = await serving()
    const base = tree([{ hostAccountId: account, hostKey }])
    // A join: the placed slot carries the origin, and the confirmed slot keeps the root's decision beside it.
    const child = identity()
    const managed = await homeWith(join(directory, 'managed'), child)
    const originSlot = slotFor(child, base.root, base.root, managed, base.state.network.networkId, account)
    const placeholder = { ...originSlot, controlOrigin: CONTROL_ORIGIN }
    const opId = newOpId()
    const op = joinOperation(base.state, base.root, base.root, child)
    const joined = commit(base.state, base.root, command(base.state, base.root, op, { opId }))
    const request = { placeholder, expectedLaunches: [], freeExceptions: [], opId }
    for (const malformed of ['', 'root.example', 'https://user:secret@root.example', 'https://root.example/control', 7]) {
      expect(await refusalOf(() => client.call('host.prepareJoin', { ...request, placeholder: { ...placeholder, controlOrigin: malformed } })))
        .toEqual({ reason: 'INVALID_REQUEST', detail: ORIGIN_DETAIL, retry: 'never' })
    }
    const placed = await client.call('host.prepareJoin', request) as Placeholder
    expect(placed).toEqual({ ...placeholder, canonicalHome: await realpath(managed), since: placed.since })
    expect(await client.call('host.confirmJoin', { decision: joined.decision })).toEqual({ confirmed: true })
    const confirmed = await client.call('host.status', {}) as { account: { placeholder: Placeholder } }
    expect(confirmed.account.placeholder).toEqual({ ...placed, admission: joined.decision })
    const left = commit(joined.state, base.root, command(joined.state, base.root, detach(op.edgeId))).decision
    expect(await client.call('host.release', { account, decision: left })).toEqual({ released: true })
    // A birth: the reservation keeps the origin beside its ticket, and the activated slot carries it with the decision.
    const birth = birthOf(tree([{ hostAccountId: account, hostKey }]), account)
    const reserve = { ...birth.request, canonicalHome: join(directory, 'born'), controlOrigin: CONTROL_ORIGIN }
    expect(await refusalOf(() => client.call('host.reserve', { account, request: { ...reserve, controlOrigin: 'https://root.example/?since=1' } })))
      .toEqual({ reason: 'INVALID_REQUEST', detail: ORIGIN_DETAIL, retry: 'never' })
    expect((await client.call('host.status', {}) as { reservations: unknown[] }).reservations).toEqual([])
    const ticket = await client.call('host.reserve', { account, request: reserve }) as ReservationTicket
    expect(await client.call('host.status', {}) as { reservations: Array<{ controlOrigin?: string }> }).toMatchObject({ reservations: [{ controlOrigin: CONTROL_ORIGIN }] })
    const decision = commitBirth({ ...birth, ticket }, Date.now())
    const activated = await client.call('host.activate', { ticket, decision }) as Placeholder
    expect(activated).toMatchObject({
      hostAccountId: account, rootId: birth.root.nodeId, instanceId: birth.child.nodeId, parentId: birth.root.nodeId,
      controlOrigin: CONTROL_ORIGIN, admission: decision,
    })
  })

  it('moves a placed slot to another network through the socket, and keeps a destroyed root\'s disposal list to read back', async () => {
    const { directory, client, account } = await serving()
    const loose = cut()
    const home = join(directory, 'member')
    await mkdir(home, { recursive: true })
    const placeholder = slotFor(loose.c, loose.a, loose.root, home, loose.state.network.networkId, account)
    await client.call('host.prepareJoin', { placeholder, expectedLaunches: [], freeExceptions: [], opId: newOpId() })
    const successor = {
      networkId: loose.split.networkId, rootId: loose.a.nodeId, rootKey: loose.a.publicKey,
      parentId: loose.a.nodeId, parentKey: loose.a.publicKey,
    }
    const request = { decision: loose.ended, successor, proof: loose.adopted }
    expect(await refusalOf(() => client.call('host.rebind', { ...request, successor: { ...successor, parentId: 'the-parent' } }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await refusalOf(() => client.call('host.rebind', { ...request, proof: {} }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    const moved = await client.call('host.rebind', { ...request, successor: { ...successor, controlOrigin: CONTROL_ORIGIN } }) as Placeholder
    expect(moved).toEqual({
      ...placeholder, canonicalHome: await realpath(home), networkId: loose.split.networkId, rootId: loose.a.nodeId,
      rootKey: loose.a.publicKey, since: moved.since, controlOrigin: CONTROL_ORIGIN, admission: loose.adopted,
    })
    // The slot moved once: the old domain's decision moves it no second time.
    expect(await refusalOf(() => client.call('host.rebind', request))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await client.call('host.status', {})).toMatchObject({ account: { placeholder: moved } })
    // A destroyed root hands its disposal list over; the children that come back online read it, and read null where none is kept.
    const own = tree()
    const destroyed = commit(own.state, own.root, command(own.state, own.root, destroy(own.root.nodeId))).decision
    expect(await refusalOf(() => client.call('host.custody', { rootKey: own.root.publicKey, decision: loose.ended }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await refusalOf(() => client.call('host.custody', { rootKey: 'k', decision: {} }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await client.call('host.custody', { rootKey: own.root.publicKey, decision: destroyed })).toEqual({ networkId: own.state.network.networkId })
    expect(await client.call('host.custodyRead', { networkId: own.state.network.networkId })).toEqual(destroyed)
    expect(await refusalOf(() => client.call('host.custodyRead', { networkId: 7 }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await client.call('host.custodyRead', { networkId: brandString<NetworkId>(randomUUID()) })).toBeNull()
  })
})

describe('what a boot publishes', () => {
  it('is nothing for an unmanaged start, the account and the revision memory for an admitted one, and the governance row is mandatory for a governed one', async () => {
    const ctx = new Context()
    bindAdmission(ctx, { kind: 'unmanaged' })
    expect(ctx.get('networkHost')).toBeUndefined()
    const { directory, registration } = await serving()
    const admitted = await admitStart({ home: join(directory, 'home'), registration })
    if (admitted.kind !== 'admitted') throw new Error('expected an admitted start')
    const domain = { kind: 'landlock' as const, readOnly: [], readWrite: [] }
    const parent = identity()
    const who = identity()
    const placeholder: Placeholder = {
      hostAccountId: currentAccount() ?? brandString<HostAccountId>('uid:0'), networkId: brandString<NetworkId>(randomUUID()),
      instanceId: who.nodeId, identityKey: who.publicKey, canonicalHome: join(directory, 'home'),
      parentId: parent.nodeId, parentKey: parent.publicKey, rootId: parent.nodeId, rootKey: parent.publicKey, since: 0,
    }
    const governed = { kind: 'admitted' as const, verdict: { kind: 'managed' as const, placeholder, executionDomain: domain }, client: admitted.client, registration: admitted.registration }
    expect(() =>{  assertGovernanceComposed(admitted, []) }).not.toThrow()
    expect(() =>{  assertGovernanceComposed(governed, [{ id: 'other' }]) }).toThrow(/network-authority/)
    expect(() =>{  assertGovernanceComposed(governed, [{ id: 'network-authority', disabled: true }]) }).toThrow(/network-authority/)
    expect(() =>{  assertGovernanceComposed(governed, [{ id: 'network-authority' }]) }).not.toThrow()
    bindAdmission(ctx, admitted)
    expect(ctx.get('networkHost')).toEqual({ hostAccountId: currentAccount(), launch: 'free' })
    const watermark = ctx.get('networkWatermark')
    const networkId = brandString<NetworkId>(randomUUID())
    if (watermark === undefined) throw new Error('no revision memory was published')
    await watermark.observed(networkId, 2)
    expect(await watermark.highestRevision(networkId)).toBe(2)
    await ctx.fiber.dispose()
    await expect(admitted.client.call('host.status', {})).rejects.toThrow(/closed/)
    // A managed start also publishes the network its slot names, from which its authority binds the home.
    const managed = new Context()
    bindAdmission(managed, governed)
    expect(managed.get('networkHost')).toEqual({
      hostAccountId: currentAccount(), launch: 'managed', slot: { networkId: placeholder.networkId, rootId: placeholder.rootId, rootKey: placeholder.rootKey },
    })
    await managed.fiber.dispose()
    // A slot that carries the root's control origin and the identity's enrollment credential publishes both.
    const credential = { decision: { opId: 'a-root-decision' }, signature: 'sig' } as unknown as SignedDecision
    const provisioned = new Context()
    bindAdmission(provisioned, {
      ...governed, verdict: { ...governed.verdict, placeholder: { ...placeholder, controlOrigin: CONTROL_ORIGIN, admission: credential } },
    })
    expect(provisioned.get('networkHost')).toEqual({
      hostAccountId: currentAccount(), launch: 'managed',
      slot: {
        networkId: placeholder.networkId, rootId: placeholder.rootId, rootKey: placeholder.rootKey,
        controlOrigin: CONTROL_ORIGIN, admission: credential,
      },
    })
    await provisioned.fiber.dispose()
  })

  it('is a restricted client plugin when a provider is installed for this account, and nothing otherwise', async () => {
    const { registration } = await serving()
    const bare = new Context()
    await bare.plugin(Plugin, { registration: join(registration, '..', 'absent.json') })
    expect(bare.get('networkHostClient')).toBeUndefined()
    await bare.fiber.dispose()
    const ctx = new Context()
    await ctx.plugin(Plugin, { registration })
    const client = ctx.get('networkHostClient')
    if (client === undefined) throw new Error('no client was published')
    expect(await client.call('host.watermark', { networkId: brandString<NetworkId>(randomUUID()) })).toBe(0)
    await ctx.fiber.dispose()
    await expect(client.call('host.watermark', { networkId: brandString<NetworkId>(randomUUID()) })).rejects.toThrow(/closed/)
  })
})

describe('the execution domain', () => {
  it('is only claimed where the kernel enforces it; where it is, a confined command writes only inside its grants', async () => {
    expect(SYSTEM_GRANTS).toContain('/proc')
    if (!confinementAvailable()) {
      // Without a launcher nothing is ever run: the status is the launcher's own failure, not the command's.
      const anywhere = { kind: 'landlock' as const, readOnly: [...SYSTEM_GRANTS], readWrite: ['/dev/null'] }
      expect(confinedStatus(anywhere, process.env, [process.execPath, '-e', 'process.exit(0)'])).toBe(125)
      return
    }
    const directory = await root()
    const inside = join(directory, 'inside')
    await mkdir(inside, { recursive: true })
    const report = join(inside, 'report.json')
    const probe = [
      "const fs = require('node:fs')",
      "let outside = 'written'",
      `try { fs.writeFileSync(${JSON.stringify(join(directory, 'outside.txt'))}, 'out') } catch (error) { outside = error.code }`,
      `fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({ outside, confined: process.env[${JSON.stringify(CONFINED_ENV)}] ?? 'none' }))`,
    ].join(';')
    const env = { ...process.env }
    Reflect.deleteProperty(env, CONFINED_ENV)
    const domain = { kind: 'landlock' as const, readOnly: [...SYSTEM_GRANTS, process.execPath.replace(/\/[^/]+$/u, '')], readWrite: [inside, '/dev/null'] }
    const status = confinedStatus(domain, env, [process.execPath, '-e', probe])
    expect(status).toBe(0)
    expect(JSON.parse(await readFile(report, 'utf8'))).toEqual({ outside: 'EACCES', confined: 'landlock' })
    await expect(readFile(join(directory, 'outside.txt'))).rejects.toThrow()
    expect(confinedStatus(domain, env, [join(directory, 'missing-executable')])).toBe(125)
  })
})

describe('the edges of the client surface', () => {
  it('reads no start identity for a pid the kernel does not list, and a registration for another account binds nothing', async () => {
    expect(currentAccount()).toMatch(/^uid:\d+$/u)
    expect(startIdentity(999_999_999)).toBeUndefined()
    const directory = await root()
    await writeFile(join(directory, 'r.json'), JSON.stringify({ version: 1, socketRoot: join(directory, 'v'), hostKey: 'k', generation: 'g', accounts: ['uid:4242'] }))
    const ctx = new Context()
    await ctx.plugin(Plugin, { registration: join(directory, 'r.json') })
    expect(ctx.get('networkHostClient')).toBeUndefined()
    await ctx.fiber.dispose()
    const daemon = await runHostAdmission({
      stateDir: join(directory, 'state'), socketRoot: join(directory, 's'), registration: join(directory, 'r2.json'),
      accounts: [currentAccount() ?? brandString<HostAccountId>('uid:0')], confined: () => true,
    })
    daemons.push(daemon)
    expect(daemon.state().version).toBe(1)
    expect(daemon.registration.accounts).toEqual([currentAccount()])
    expect(JSON.parse(await readFile(join(directory, 'r2.json'), 'utf8'))).toEqual(daemon.registration)
  })

  it('answers a request that is not JSON with an invalid-request rejection and drops an oversized one', async () => {
    const { directory, account } = await serving()
    const raw = (frame: string) => rawFrame(directory, account, frame)
    expect(JSON.parse(await raw('garbage\n'))).toMatchObject({ ok: false, rejection: { reason: 'INVALID_REQUEST' } })
    const second = new HostClient(socketPath(join(directory, 's'), account))
    expect(await second.call('host.status', {})).toMatchObject({ account: { hostAccountId: account } })
    await expect(admitStart({ home: directory, registration: join(directory, 'none'), freeStart: {} })).resolves.toEqual({ kind: 'unmanaged' })
  })

  it('confines an admitted start exactly once: never without a domain, never inside a domain, and by re-running the entry otherwise', async () => {
    expect(executionDomainOf({ kind: 'free', launchId: 'x' })).toBeUndefined()
    expect(() =>{  confineIfNeeded({ kind: 'unmanaged' }) }).not.toThrow()
    const free = { kind: 'admitted' as const, verdict: { kind: 'free' as const, launchId: 'x' }, client: new HostClient('/nonexistent'), registration: { version: 1 as const, socketRoot: '/', hostKey: 'k', generation: 'g', accounts: [] } }
    expect(() =>{  confineIfNeeded(free) }).not.toThrow()
    const domain = { kind: 'landlock' as const, readOnly: [...SYSTEM_GRANTS], readWrite: ['/dev/null'] }
    const governed = { ...free, verdict: { kind: 'exception' as const, launchId: 'x', executionDomain: domain } }
    expect(() =>{  confineIfNeeded(governed, { ...process.env, [CONFINED_ENV]: 'landlock' }) }).not.toThrow()
    if (!confinementAvailable()) return
    const directory = await root()
    const script = join(directory, 'confine.ts')
    await writeFile(script, [
      "import { confine } from ${JSON.stringify(join(import.meta.dirname, '..', 'src', 'landlock.ts'))}",
      "confine({ kind: 'landlock', readOnly: ['/usr', '/lib', '/lib64', '/bin', '/proc'], readWrite: ['/dev/null'] }, process.env)",
    ].join('\n'))
    const child = spawnSync(process.execPath, ['--import', 'tsx', script], { encoding: 'utf8' })
    // The re-run entry is this script inside the domain: it asks for its own confinement again, sees the marker, and exits normally.
    expect(child.stderr).not.toContain('landlock-run:')
    expect(child.stderr).not.toContain('exec failed')
  })
})

describe('the service over odd accounts and states', () => {
  it('answers an account it cannot chown for, restarts over an existing key, and accepts a launch without a start identity', async () => {
    const directory = await root()
    const stateDir = join(directory, 'state')
    const options = { stateDir, socketRoot: join(directory, 's'), registration: join(directory, 'r.json'), accounts: ['sid:5' as HostAccountId], confined: () => true }
    const first = await runHostAdmission(options)
    const key = first.registration.hostKey
    await first.close()
    daemons.push(await runHostAdmission(options))
    expect(daemons.at(-1)?.registration.hostKey).toBe(key)
    const client = new HostClient(socketPath(join(directory, 's'), brandString<HostAccountId>('sid:5')))
    const verdict = await client.call('host.start', { canonicalHome: join(directory, 'home'), generation: { pid: process.pid, bootNonce: 'n' } }) as StartVerdict
    expect(verdict.kind).toBe('free')
    const plugin = new Context()
    process.env[REGISTRATION_ENV] = join(directory, 'absent.json')
    await plugin.plugin(Plugin)
    expect(plugin.get('networkHostClient')).toBeUndefined()
    await plugin.fiber.dispose()
    for (const malformed of [
      { ...emptyHostState('g'), accounts: { a: { hostAccountId: 'b', requiredGovernance: false, exceptions: [] } } },
      { ...emptyHostState('g'), accounts: { a: { hostAccountId: 'a', requiredGovernance: 'no', exceptions: [] } } },
      { ...emptyHostState('g'), launches: { a: { launchId: 'a', canonicalHome: '/x', generation: { pid: 1.5, bootNonce: 'n' } } } },
      { ...emptyHostState('g'), launches: { a: { launchId: 'b', canonicalHome: '/x', generation: { pid: 1, bootNonce: 'n' } } } },
      { ...emptyHostState('g'), reservations: { a: { state: 'spent', reservation: { reservationId: 'a' } } } },
      { ...emptyHostState('g'), challenges: { a: { challenge: 'a', expiresAt: 'soon' } } },
      { ...emptyHostState('g'), watermarks: { a: 'soon' } },
      { ...emptyHostState('g'), launches: [] },
      { ...emptyHostState('g'), launches: { a: null } },
    ]) {
      expect(() => parseHostState(malformed)).toThrow(/host admission state/)
    }
    await writeFile(join(directory, 'broken.json'), 'not json')
    expect(() => fileHostStore(join(directory, 'broken.json')).load()).toThrow()
    expect(parseHostState({ ...emptyHostState('g'), watermarks: { a: 3 } }).watermarks.a).toBe(3)
    expect(() => parseHostState({ ...emptyHostState('g'), challenges: { a: { challenge: 'b', expiresAt: 1 } } })).toThrow(/host admission state/)
    expect(parseHostState({ ...emptyHostState('g'), challenges: { a: { challenge: 'a', expiresAt: 1 } } }).challenges.a?.expiresAt).toBe(1)
  })

  it('refuses a stored slot, termination, disposal list, or reservation whose members are malformed, and reads whole ones back', () => {
    const rootId = '11111111-2222-4333-8444-555555555555'
    const opId = '11111111-2222-4333-8444-666666666666'
    const held = { rootId: rootId }
    const account = (extra: Record<string, unknown>): Record<string, unknown> => ({ hostAccountId: 'a', requiredGovernance: true, exceptions: [], ...extra })
    const reservation = (extra: Record<string, unknown>): Record<string, unknown> => ({ state: 'pending', ...extra })
    const kept = { instanceId: 'i', identityKey: 'k', canonicalHome: '/h' }
    for (const malformed of [
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: 'x' }) } },
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: {} }) } },
      { ...emptyHostState('g'), accounts: { a: account({ join: { opId: opId, confirmed: false } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: { rootId: 'root' } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: held, join: 'x' }) } },
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: held, join: { opId: 'no', confirmed: false } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: held, join: { opId: opId, confirmed: 'yes' } }) } },
      { ...emptyHostState('g'), reservations: { r: reservation({ reservation: { reservationId: 'r' } }) } },
      { ...emptyHostState('g'), reservations: { r: reservation({ reservation: { reservationId: 'r', rootId: 'root' }, exceptions: [] }) } },
      { ...emptyHostState('g'), reservations: { r: reservation({ reservation: { reservationId: 'r', rootId: rootId }, exceptions: 'none' }) } },
      { ...emptyHostState('g'), reservations: { r: reservation({ reservation: { reservationId: 'r', rootId: rootId }, exceptions: ['x', null] }) } },
      { ...emptyHostState('g'), reservations: { r: reservation({ reservation: { reservationId: 'r', rootId: rootId }, exceptions: [kept] }) } },
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: { ...held, controlOrigin: 'root' } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: { ...held, controlOrigin: 7 } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: { ...held, controlOrigin: 'https://root.example/control' } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: { ...held, admission: 'x' } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: { ...held, admission: null } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: { ...held, admission: [] } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: { ...held, admission: { decision: 'x', signature: 'sig' } } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: { ...held, admission: { decision: null, signature: 'sig' } } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: { ...held, admission: { decision: [], signature: 'sig' } } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ placeholder: { ...held, admission: { decision: {}, signature: 7 } } }) } },
      { ...emptyHostState('g'), reservations: { r: reservation({ reservation: { reservationId: 'r', rootId: rootId }, exceptions: [], controlOrigin: 'root' }) } },
      { ...emptyHostState('g'), accounts: { a: account({ terminated: { opId: 'no', decision: { decision: {}, signature: 'sig' } } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ terminated: { opId: opId, decision: 'x' } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ terminated: { opId: opId, decision: { decision: {}, signature: 7 } } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ terminated: { opId: opId, decision: { decision: null, signature: 'sig' } } }) } },
      { ...emptyHostState('g'), accounts: { a: account({ terminated: 'x' }) } },
      { ...emptyHostState('g'), custody: 'x' },
      { ...emptyHostState('g'), custody: { n: 'x' } },
      { ...emptyHostState('g'), custody: { n: { decision: {}, signature: 7 } } },
      { ...emptyHostState('g'), custody: { n: { decision: 'x', signature: 'sig' } } },
    ]) {
      expect(() => parseHostState(malformed)).toThrow(/host admission state/)
    }
    // An older file carries neither member; a newer one carries both, and each loads as it was written.
    const credential = { decision: { opId: 'a-root-decision' }, signature: 'sig' }
    const whole = parseHostState({
      ...emptyHostState('g'),
      accounts: {
        a: account({ placeholder: { ...held, controlOrigin: 'https://root.example', admission: credential }, join: { opId: opId, confirmed: true } }),
        b: { hostAccountId: 'b', requiredGovernance: false, exceptions: [], terminated: { opId: opId, decision: credential } },
      },
      custody: { [rootId]: credential },
      reservations: {
        r: reservation({ reservation: { reservationId: 'r', rootId: rootId }, exceptions: [{ ...kept, launchId: '7:boot' }], controlOrigin: 'http://127.0.0.1:8080' }),
      },
    })
    expect(whole.accounts.a?.join).toEqual({ opId: opId, confirmed: true })
    expect(whole.accounts.a?.placeholder).toEqual({ rootId: rootId, controlOrigin: 'https://root.example', admission: credential })
    expect(whole.accounts.b?.terminated).toEqual({ opId: opId, decision: credential })
    expect(whole.custody).toEqual({ [rootId]: credential })
    expect(whole.reservations.r?.controlOrigin).toBe('http://127.0.0.1:8080')
    expect(whole.reservations.r?.exceptions).toEqual([{ ...kept, launchId: '7:boot' }])
    const older = parseHostState({
      ...emptyHostState('g'),
      accounts: { a: account({ placeholder: held, join: { opId: opId, confirmed: false } }) },
      reservations: { r: reservation({ reservation: { reservationId: 'r', rootId: rootId }, exceptions: [] }) },
    })
    expect(older.accounts.a?.placeholder).toEqual({ rootId: rootId })
    expect(older.reservations.r).not.toHaveProperty('controlOrigin')
  })

  it('keeps answering after a frame with two requests and drops one that is oversized', async () => {
    const { directory, account, client } = await serving()
    const raw = (frame: string) => rawFrame(directory, account, frame)
    const twice = await raw('{"id":1,"method":"host.status","params":{}}\n{"id":2,"method":"host.status","params":{}}\n')
    expect(twice.match(/"ok"/gu)).toHaveLength(1)
    expect(JSON.parse(await raw(`${'x'.repeat((1 << 20) + 1)}\n`))).toMatchObject({ ok: false, rejection: { reason: 'INVALID_REQUEST' } })
    expect(await client.call('host.status', {})).toMatchObject({ account: { hostAccountId: account } })
  })
})
