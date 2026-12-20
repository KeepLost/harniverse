/**
 * Real OS accounts against the host admission service (layer P/E): two unprivileged uids, one socket directory per account,
 * and a join racing free starts. Runs only where the suite may switch uids; the Linux CI lane requires that it ran.
 */
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { HostAccountId, NetworkId, NetworkNodeId, NetworkOpId } from '@deepseek-ai/dsh-network-governance'
import { writeInstanceIdentity } from '@deepseek-ai/dsh-peer-protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { command, detach, identity, join as joinOperation, newOpId } from '../../network-governance/tests/harness.ts'
import { startRequest } from '../src/admit.ts'
import { runHostAdmission, type HostDaemon } from '../src/daemon.ts'
import { HostClient, socketPath } from '../src/protocol.ts'
import type { Placeholder, StartVerdict } from '../src/types.ts'
import { commit, slotFor, tree } from './harness.ts'

const MANAGED = 61_001
const FREE = 61_002
/** Set by the Linux CI lane: the suite fails instead of skipping when it cannot switch uids. */
const LANE_ENV = 'DSH_REQUIRE_ACCOUNT_LANE'

const canSwitch = process.platform === 'linux' && process.getuid?.() === 0 && spawnSync('setpriv', ['--trueuid', '--reuid', String(MANAGED)], { stdio: 'ignore' }).error === undefined
if (!canSwitch && process.env[LANE_ENV] === '1') {
  throw new Error(`host admission account lane: ${LANE_ENV} is set but this process cannot switch to uid ${String(MANAGED)}`)
}

const roots: string[] = []
const daemons: HostDaemon[] = []

afterEach(async () => {
  while (daemons.length) await daemons.pop()?.close()
  while (roots.length) await rm(roots.pop() as string, { recursive: true, force: true })
})

/** The kernel identity of one test account. */
const accountOf = (uid: number): HostAccountId => brandString<HostAccountId>(`uid:${String(uid)}`)

/** Speak one raw request to a socket as another uid and print the answer. */
const SPEAK = [
  "const net = require('node:net')",
  'const [path, rawRequest, hold] = process.argv.slice(1)',
  'const request = JSON.parse(rawRequest)',
  // A child reports its own real process generation, so the host sees it exactly as a booting entry would.
  "if (request.method === 'host.start') request.params.generation = { pid: process.pid, bootNonce: 'lane', startedAt: require('node:fs').readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ')[19] }",
  'const socket = net.createConnection(path)',
  "socket.on('connect', () => { socket.write(`${JSON.stringify(request)}\\n`) })",
  "let buffer = ''",
  "socket.on('data', (chunk) => {",
  "  buffer += chunk.toString('utf8')",
  "  const end = buffer.indexOf('\\n')",
  '  if (end < 0) return',
  '  process.stdout.write(`${buffer.slice(0, end)}\n`)',
  '  socket.end()',
  '  setTimeout(() => { process.exit(0) }, Number(hold))',
  '})',
  "socket.on('error', (error) => { process.stdout.write(`${JSON.stringify({ error: error.code })}\n`); process.exit(0) })",
].join(';')

/** A copy of this Node binary the unprivileged accounts can execute. */
async function nodeFor(directory: string): Promise<string> {
  const node = join(directory, 'node')
  copyFileSync(process.execPath, node)
  await chmod(node, 0o755)
  return node
}

/** One request sent as another account: its parsed answer, and the child's exit when it holds the connection open. */
interface Spoken {
  readonly answer: Promise<Record<string, unknown>>
  readonly exited: Promise<void>
}

/** Run one request as one account; the child keeps running for `holdMs` after it answered. */
function asUid(node: string, uid: number, socket: string, request: unknown, holdMs = 0): Spoken {
  const child = spawn('setpriv', ['--reuid', String(uid), '--regid', String(uid), '--clear-groups', node, '-e', SPEAK, socket, JSON.stringify(request), String(holdMs)])
  let out = ''
  let answered = false
  let answer: (value: Record<string, unknown>) => void = () => {}
  const exited = new Promise<void>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', () => { resolve() })
  })
  const settled = new Promise<Record<string, unknown>>((resolve) => { answer = resolve })
    .catch((error: unknown) => { throw error })
  child.stdout.on('data', (chunk) => {
    out += (chunk as Buffer).toString('utf8')
    if (answered || !out.includes('\n')) return
    answered = true
    try {
      const wire = JSON.parse(out.slice(0, out.indexOf('\n'))) as Record<string, unknown> & { value?: unknown; rejection?: unknown }
      // The wire envelope is unwrapped so a test reads the same shape the in-process client resolves or rejects with.
      answer('ok' in wire ? (wire.ok ? wire.value as Record<string, unknown> : { rejection: wire.rejection }) : wire)
    } catch (error) {
      child.kill()
      throw new Error(`uid ${String(uid)} answered ${JSON.stringify(out)}`, { cause: error })
    }
  })
  void exited.then(() => {
    if (!answered) throw new Error(`uid ${String(uid)} exited without answering: ${JSON.stringify(out)}`)
  })
  return { answer: settled, exited }
}

/** A home readable by its account that carries `who`'s identity. */
async function homeUnder(directory: string, name: string, who: ReturnType<typeof identity>): Promise<string> {
  const home = join(directory, name)
  await mkdir(join(home, 'peers'), { recursive: true, mode: 0o755 })
  await chmod(directory, 0o755)
  await writeInstanceIdentity(home, {
    version: 1, instanceId: who.nodeId, displayName: 'account-lane-node', platform: 'test', arch: 'test', createdAt: new Date(0).toISOString(),
  })
  return home
}

describe.skipIf(!canSwitch)('two OS accounts against the host admission service', () => {
  /** A client the root process binds to one account's socket; an unprivileged process reaches only its own. */
  function clientFor(socket: (uid: number) => string, uid: number): HostClient {
    return new HostClient(socket(uid))
  }

  async function serving(): Promise<{ directory: string; node: string; socket: (uid: number) => string; client: HostClient }> {
    // Short on purpose: a unix socket path is capped at 104 bytes on macOS, whose temp dir is already long.
    const directory = await mkdtemp(join(tmpdir(), 'hp-'))
    roots.push(directory)
    await chmod(directory, 0o755)
    const node = await nodeFor(directory)
    const socketRoot = join(directory, 's')
    daemons.push(await runHostAdmission({ stateDir: join(directory, 'state'), socketRoot, registration: join(directory, 'r.json'), accounts: [accountOf(MANAGED), accountOf(FREE)] }))
    const socket = (uid: number) => socketPath(socketRoot, accountOf(uid))
    return { directory, node, socket, client: new HostClient(socket(MANAGED)) }
  }

  const startOf = (canonicalHome: string, who?: ReturnType<typeof identity>) => ({
    canonicalHome,
    generation: { pid: process.pid, bootNonce: 'lane', startedAt: '1' },
    ...(who === undefined ? {} : { identity: { instanceId: who.nodeId, identityKey: who.publicKey } }),
  })

  it('let an account reach only its own socket directory', async () => {
    const { node, socket } = await serving()
    expect(await asUid(node, FREE, socket(MANAGED), { id: 1, method: 'host.status', params: {} }).answer).toEqual({ error: 'EACCES' })
    expect(await asUid(node, FREE, socket(FREE), { id: 1, method: 'host.status', params: {} }).answer).toMatchObject({ account: { hostAccountId: accountOf(FREE) } })
  })

  it('boot a governed home as managed and refuse every other home of that account', async () => {
    const { directory, node, socket, client } = await serving()
    const who = identity()
    const managed = await homeUnder(directory, 'managed', who)
    const placeholder: Placeholder = {
      hostAccountId: accountOf(MANAGED), networkId: brandString<NetworkId>('11111111-2222-4333-8444-555555555555'), rootId: brandString<NetworkNodeId>('11111111-2222-4333-8444-666666666666'),
      instanceId: who.nodeId, identityKey: who.publicKey,
      canonicalHome: managed, parentId: brandString<NetworkNodeId>('11111111-2222-4333-8444-777777777777'), parentKey: who.publicKey, rootKey: who.publicKey, since: 0,
    }
    const placed = await client.call('host.prepareJoin', {
      placeholder, expectedLaunches: [], freeExceptions: [], opId: brandString<NetworkOpId>('11111111-2222-4333-8444-888888888888'),
    }) as Placeholder
    expect(placed.canonicalHome).toBe(await realpath(managed))
    const verdict = (answer: Record<string, unknown>) => answer as unknown as StartVerdict | { rejection: { reason: string } }
    const speak = (id: number, params: unknown) => asUid(node, MANAGED, socket(MANAGED), { id, method: 'host.start', params }).answer
    expect((verdict(await speak(1, startOf(managed, who))) as StartVerdict).kind).toBe('managed')
    expect((verdict(await speak(2, startOf(managed, who))) as StartVerdict).kind).toBe('managed')
    expect(verdict(await speak(3, startOf(join(directory, 'other'))))).toMatchObject({ rejection: { reason: 'FREE_INSTANCE_CONFLICT' } })
    expect(verdict(await speak(4, startOf(managed, identity())))).toMatchObject({ rejection: { reason: 'IDENTITY_MISMATCH' } })
  })

  it('never let a join and two free starts of the same account all win, in either order', async () => {
    const { directory, node, socket } = await serving()
    const client = clientFor(socket, FREE)
    const slot: Placeholder = {
      hostAccountId: accountOf(FREE), networkId: brandString<NetworkId>('11111111-2222-4333-8444-777777777777'), rootId: brandString<NetworkNodeId>(identity().nodeId),
      instanceId: brandString<NetworkNodeId>(identity().nodeId), identityKey: identity().publicKey, canonicalHome: join(directory, 'slot'),
      parentId: brandString<NetworkNodeId>(identity().nodeId), parentKey: identity().publicKey, rootKey: identity().publicKey, since: 0,
    }
    const place = () => client.call('host.prepareJoin', { placeholder: slot, expectedLaunches: [], freeExceptions: [], opId: newOpId() })
    const homes = [await homeUnder(directory, 'one', identity()), await homeUnder(directory, 'two', identity())]
    const held = homes.map(home => asUid(node, FREE, socket(FREE), { id: 1, method: 'host.start', params: startOf(home) }, 2_000))
    expect((await Promise.all(held.map(child => child.answer)))).toMatchObject([{ kind: 'free' }, { kind: 'free' }])
    // Two launches hold their connections: the join sees a running set it did not read.
    await expect(place()).rejects.toMatchObject({ rejection: { reason: 'HOST_STATE_CHANGED' } })
    await Promise.all(held.map(child => child.exited))
    // Once they are gone the join wins, and every later start of that account loses.
    expect((await place() as Placeholder).canonicalHome).toBe((await startRequest(join(directory, 'slot'))).canonicalHome)
    expect(await asUid(node, FREE, socket(FREE), { id: 1, method: 'host.start', params: startOf(join(directory, 'three')) }).answer).toMatchObject({ rejection: { reason: 'FREE_INSTANCE_CONFLICT' } })
  }, 20_000)

  it('let an account confirm the join of its own slot once the root committed it, and free the slot on the root\'s abort of that join', async () => {
    const { directory, node, socket, client } = await serving()
    const base = tree()
    const child = identity()
    const managed = await homeUnder(directory, 'managed', child)
    const placeholder = slotFor(child, base.root, base.root, managed, base.state.network.networkId, accountOf(MANAGED))
    const speak = (id: number, method: string, params: unknown) => asUid(node, MANAGED, socket(MANAGED), { id, method, params }).answer
    const first = newOpId()
    const op = joinOperation(base.state, base.root, base.root, child)
    const joined = commit(base.state, base.root, command(base.state, base.root, op, { opId: first }))
    await client.call('host.prepareJoin', { placeholder, expectedLaunches: [], freeExceptions: [], opId: first })
    expect(await speak(1, 'host.confirmJoin', { decision: joined.decision })).toEqual({ confirmed: true })
    expect(await speak(2, 'host.confirmJoin', { decision: joined.decision })).toEqual({ confirmed: true })
    const confirmed = await client.call('host.status', {}) as { account: { join: unknown } }
    expect(confirmed.account.join).toEqual({ opId: first, confirmed: true })
    const left = commit(joined.state, base.root, command(joined.state, base.root, detach(op.edgeId))).decision
    expect(await client.call('host.release', { account: accountOf(MANAGED), decision: left })).toEqual({ released: true })
    // A join the root seals instead of committing frees the slot through the same account's socket.
    const second = newOpId()
    await client.call('host.prepareJoin', { placeholder, expectedLaunches: [], freeExceptions: [], opId: second })
    const abort = commit(base.state, base.root, command(base.state, base.root, { type: 'op.abort', reason: 'given up' }, { opId: second })).decision
    expect(await speak(3, 'host.release', { account: accountOf(MANAGED), decision: abort })).toEqual({ released: true })
    const freed = await client.call('host.status', {}) as { account: Record<string, unknown> }
    expect(freed.account).toEqual({
      hostAccountId: accountOf(MANAGED), requiredGovernance: false, exceptions: [], terminated: { opId: second, decision: abort },
    })
  }, 20_000)
})
