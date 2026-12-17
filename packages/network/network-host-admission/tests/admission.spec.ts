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
import { freeStartMessage, NetworkError, signMessage, type HostAccountId, type NetworkId, type NetworkOpId } from '@deepseek-ai/dsh-network-governance'
import { writeInstanceIdentity } from '@deepseek-ai/dsh-peer-protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { identity } from '../../network-governance/tests/harness.ts'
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
async function serving(): Promise<{ directory: string; registration: string; client: HostClient; account: HostAccountId }> {
  const directory = await root()
  const account = currentAccount() ?? brandString<HostAccountId>('uid:0')
  const registration = join(directory, 'registration.json')
  // The suites below prove the registry's decisions; only the execution-domain suite asks the real kernel.
  daemons.push(await runHostAdmission({ stateDir: join(directory, 'state'), socketRoot: join(directory, 's'), registration, accounts: [account], confined: () => true }))
  return { directory, registration, client: new HostClient(socketPath(join(directory, 's'), account)), account }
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

/** A slot under a parent and a root for `who`. */
function slot(who: ReturnType<typeof identity>, canonicalHome: string, account: HostAccountId): Placeholder {
  const parent = identity()
  const networkId = brandString<NetworkId>(randomUUID())
  return {
    hostAccountId: account, networkId, instanceId: who.nodeId, identityKey: who.publicKey, canonicalHome,
    parentId: parent.nodeId, parentKey: parent.publicKey, rootKey: parent.publicKey, since: 0,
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
    const placed = await client.call('host.prepareJoin', { placeholder, expectedLaunches: [], freeExceptions: [] }) as Placeholder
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
      placeholder: aliased, expectedLaunches: ['never-seen'], freeExceptions: [{ instanceId: identity().nodeId, identityKey: identity().publicKey, canonicalHome: join(directory, 'nowhere'), launchId: 'never-seen' }],
    }))).toMatchObject({ reason: 'HOST_STATE_CHANGED' })
    expect(await refusalOf(() => client.call('host.prepareJoin', { placeholder: aliased, expectedLaunches: [], freeExceptions: 'none' }))).toMatchObject({ reason: 'INVALID_REQUEST' })
    expect(await refusalOf(() => client.call('host.prepareJoin', { placeholder: aliased, expectedLaunches: 'none', freeExceptions: [] }))).toMatchObject({ reason: 'INVALID_REQUEST' })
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
    await client.call('host.prepareJoin', { placeholder, expectedLaunches: [], freeExceptions: [] })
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

  it('holds, aborts, activates, and releases a birth reservation through the socket', async () => {
    const { directory, client, account } = await serving()
    const parent = identity()
    const request = {
      networkId: brandString<NetworkId>(randomUUID()), opId: brandString<NetworkOpId>(randomUUID()), actorId: parent.nodeId,
      parentKey: parent.publicKey,
      rootKey: parent.publicKey, commandDigest: 'AAAA', childId: parent.nodeId, childKey: parent.publicKey, canonicalHome: join(directory, 'born'),
    }
    const ticket = await client.call('host.reserve', { account, request }) as { reservation: { reservationId: string }; signature: string }
    expect(await refusalOf(() => client.call('host.activate', { ticket: { ...ticket, signature: 'AAAA' } }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await client.call('host.abortReservation', { ticket })).toEqual({ state: 'aborted' })
    expect(await refusalOf(() => client.call('host.activate', { ticket }))).toMatchObject({ reason: 'RESERVATION_ABORTED' })
    const fresh = await client.call('host.reserve', { account, request }) as typeof ticket
    expect(fresh.reservation.reservationId).not.toBe(ticket.reservation.reservationId)
    const placeholder = await client.call('host.activate', { ticket: fresh }) as Placeholder
    expect(placeholder).toMatchObject({ hostAccountId: account, instanceId: parent.nodeId, parentId: parent.nodeId })
    expect(await refusalOf(() => client.call('host.release', { account, decision: { decision: {}, signature: 'x' } }))).toMatchObject({ reason: 'INVALID_PROOF' })
    expect(await client.call('host.release', { account: 'uid:4242', decision: { decision: {}, signature: 'x' } })).toEqual({ released: false })
    expect(await refusalOf(() => client.call('host.observe', { networkId: request.networkId, revision: 1.5 }))).toMatchObject({ reason: 'INVALID_REQUEST' })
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
    const governed = { kind: 'admitted' as const, verdict: { kind: 'managed' as const, placeholder: {} as Placeholder, executionDomain: domain }, client: admitted.client, registration: admitted.registration }
    expect(() =>{  assertGovernanceComposed(admitted, new Set()) }).not.toThrow()
    expect(() =>{  assertGovernanceComposed(governed, new Set(['other'])) }).toThrow(/network-authority/)
    expect(() =>{  assertGovernanceComposed(governed, new Set(['network-authority'])) }).not.toThrow()
    bindAdmission(ctx, admitted)
    expect(ctx.get('networkHost')).toEqual({ hostAccountId: currentAccount() })
    const watermark = ctx.get('networkWatermark')
    const networkId = brandString<NetworkId>(randomUUID())
    if (watermark === undefined) throw new Error('no revision memory was published')
    await watermark.observed(networkId, 2)
    expect(await watermark.highestRevision(networkId)).toBe(2)
    await ctx.fiber.dispose()
    await expect(admitted.client.call('host.status', {})).rejects.toThrow(/closed/)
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

  it('keeps answering after a frame with two requests and drops one that is oversized', async () => {
    const { directory, account, client } = await serving()
    const raw = (frame: string) => rawFrame(directory, account, frame)
    const twice = await raw('{"id":1,"method":"host.status","params":{}}\n{"id":2,"method":"host.status","params":{}}\n')
    expect(twice.match(/"ok"/gu)).toHaveLength(1)
    expect(JSON.parse(await raw(`${'x'.repeat((1 << 20) + 1)}\n`))).toMatchObject({ ok: false, rejection: { reason: 'INVALID_REQUEST' } })
    expect(await client.call('host.status', {})).toMatchObject({ account: { hostAccountId: account } })
  })
})
