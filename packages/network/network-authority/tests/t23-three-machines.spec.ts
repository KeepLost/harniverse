/**
 * Acceptance row T23 (layer E, separate OS accounts): three instances under three real kernel accounts investigate one
 * test order in parallel. The order machine is the root of the network, the broker of its queue, and the coordinator of
 * its transfers; the message machine hands a replay sample to the accounting machine; only the accounting machine holds
 * the rule that writes. The three exchange evidence without sharing login credentials, a replayed sample is booked once,
 * the top level records version and digest itself without a task object, and the root reads the messages and the
 * transfer receipt back afterwards. The vitest parent runs as root and reaches each account through `setpriv`.
 * Each machine is a harness process that boots the real composition from source; the published entry path has its own
 * built-artifact suites. Where the accounts cannot switch, or cannot read this tree, the suite skips, except in the
 * account lane, which fails instead.
 */
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { chmod, chown, mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { NetworkState, SignedDecision } from '@deepseek-ai/dsh-network-governance'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { InboxEntry, QueueAuditPage, QueueRef } from '../../network-queue/src/types.ts'
import type { TransferReceipt, TransferStatus } from '../../network-transfer/src/types.ts'

const ORDER = 61_011
const MESSAGE = 61_012
const ACCOUNTING = 61_013
const ACCOUNTS = [ORDER, MESSAGE, ACCOUNTING] as const
/** Set by the Linux CI lane: the suite fails instead of skipping when it cannot switch uids. */
const LANE_ENV = 'DSH_REQUIRE_ACCOUNT_LANE'

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const under = (uid: number, ...command: string[]): boolean => {
  const probe = spawnSync('setpriv', ['--reuid', String(uid), '--regid', String(uid), '--clear-groups', ...command], { stdio: 'ignore' })
  return probe.error === undefined && probe.status === 0
}
const canSwitch = process.platform === 'linux' && process.getuid?.() === 0 && ACCOUNTS.every(uid => under(uid, 'true'))
const ENTRY = join(repoRoot, 'package.json')

/** What one account meets on its way to the tree's manifest: `readable`, or the first path it cannot enter or read. */
const WALK = [
  'const fs = require("node:fs"); const path = require("node:path");',
  `let dir = path.dirname(${JSON.stringify(ENTRY)});`,
  'const chain = []; while (dir !== "/") { chain.push(dir); dir = path.dirname(dir); }',
  'for (const step of chain.reverse()) { try { fs.accessSync(step, fs.constants.X); } catch { process.stdout.write(step); process.exit(0); } }',
  `try { fs.accessSync(${JSON.stringify(ENTRY)}); } catch (error) { process.stdout.write(error.path ?? ${JSON.stringify(ENTRY)}); process.exit(0); }`,
  'process.stdout.write("readable");',
].join(' ')

/**
 * Ask one account what it meets on its way to the tree the machines boot from. The Node binary is copied into a
 * directory every account enters, so only the tree's own path decides: a checkout behind a directory only root enters
 * cannot serve the machines.
 * @param uid - the kernel account to ask.
 * @returns what the account met.
 */
function reach(uid: number): string {
  const directory = mkdtempSync(join(tmpdir(), 'hv-t23-probe-'))
  const node = join(directory, 'node')
  try {
    copyFileSync(process.execPath, node)
    chmodSync(directory, 0o755)
    chmodSync(node, 0o755)
    return (spawnSync('setpriv', ['--reuid', String(uid), '--regid', String(uid), '--clear-groups', node, '-e', WALK], { encoding: 'utf8' })).stdout.trim()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const closedAt = canSwitch ? ACCOUNTS.map(uid => reach(uid)).find(answer => answer !== 'readable') : undefined
const canRun = canSwitch && closedAt === undefined
if (!canRun && process.env[LANE_ENV] === '1') {
  const why = canSwitch ? `cannot let uids ${ACCOUNTS.map(String).join(', ')} read the repository${closedAt === undefined ? '' : `: the way stops at ${closedAt}`}` : `cannot switch to uids ${ACCOUNTS.map(String).join(', ')}`
  throw new Error(`three machines account lane: ${LANE_ENV} is set but this process ${why}`)
}

const machineEntry = fileURLToPath(new URL('./support/machine.ts', import.meta.url))
/** How long one machine may take to answer one request. */
const DEADLINE_MS = 90_000
/** The test order the three machines investigate. */
const ORDER_ID = 'O-1'
/** The file name of the order's sample, at its source and at its destination. */
const SAMPLE = `${ORDER_ID}.sample`
const MESSAGE_ACTIONS = ['queue.publish', 'queue.subscribe', 'queue.read']
const ACCOUNTING_ACTIONS = ['queue.subscribe', 'queue.read', 'file.export', 'file.import']
/** The standing rule of the order machine as the root: it brokers, audits, and coordinates, and holds no collection. */
const ROOT_ACTIONS = ['queue.create', 'queue.publish', 'queue.read', 'queue.subscribe', 'queue.audit', 'file.export', 'file.import']
const RAW = 'raw sample of O-1: the quick brown fox jumps over the lazy dog 0123456789\n'.repeat(160)
const BUSINESS_GRANT = /^network-business-[0-9a-f-]{36}$/u
/** The record sets a committed projection holds, besides the cursor a node accounts with. */
const CLOSED_SETS = ['network', 'nodes', 'edges', 'admissions', 'rules', 'hosts', 'peerLinks', 'endpoints', 'registrations', 'decisions']

/** One answer line of the machine protocol. */
interface Answer {
  readonly id: number
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: string
  readonly reason?: string
}

/** One machine under its own account: the directories it owns and the child process that answers for it. */
interface Machine {
  readonly name: string
  readonly uid: number
  readonly directory: string
  readonly home: string
  /** One request; rejects naming the typed refusal, a child that went away, or a deadline that passed. */
  call<T = unknown>(op: string, args?: Record<string, unknown>): Promise<T>
  /** One request answered the way the machine answered it, refusal included. */
  attempt(op: string, args?: Record<string, unknown>): Promise<Answer>
  /** Kill the child and resolve once it is gone. */
  stop(): Promise<void>
}

/** The identity a machine minted for itself and the `child.join` it proposed. */
interface Prepared {
  readonly childId: string
  readonly childKey: string
  /** The machine's own signature over the join it proposed. */
  readonly consent: { readonly signature: string }
  readonly operation: Record<string, unknown>
  readonly origin: string
}

interface Created {
  readonly networkId: string
  readonly rootId: string
  readonly rootKey: string
  readonly origin: string
}

interface Bound {
  readonly childId: string
  readonly origin: string
}

interface Digest {
  readonly size: number
  readonly sha256: string
}

interface FileStat extends Digest {
  readonly ino: number
  readonly mtimeMs: number
  readonly ctimeMs: number
}

interface LedgerLine {
  readonly seq: number
  readonly order: string
  readonly messageId: string
  readonly sender: string
  readonly name: string
  readonly sha256: string
  readonly size: number
}

interface Ledger {
  readonly appended: number
  readonly lines: readonly LedgerLine[]
}

const machines = new Map<number, Machine>()
let base: string | undefined

/** A copy of this Node binary the unprivileged accounts can execute: the real one stands where they cannot enter. */
async function nodeFor(directory: string): Promise<string> {
  const node = join(directory, 'node')
  copyFileSync(process.execPath, node)
  await chmod(node, 0o755)
  return node
}

/** The machine of one account; a request before its launch is the test's own defect. */
function machine(uid: number): Machine {
  const found = machines.get(uid)
  if (found === undefined) throw new Error(`the machine of uid ${String(uid)} was not launched`)
  return found
}

/** A child's stderr, quoted line by line so that a stack it printed never passes for this test's own stack. */
function quoted(stderr: string): string {
  const lines = stderr.split('\n').filter(line => line !== '')
  return lines.length === 0 ? '(nothing)\n' : lines.map(line => `| ${line}\n`).join('')
}

/**
 * Launch one machine under its own kernel account from the repository's source, with the least environment it needs.
 * @param name - what the machine is called in failure messages.
 * @param uid - the kernel account it runs under.
 * @param directory - the directory the account owns; its home, its files, and its temporary files all land there.
 * @param node - the Node binary the account can execute.
 * @returns the machine.
 */
function launch(name: string, uid: number, directory: string, node: string): Machine {
  const child = spawn('setpriv', ['--reuid', String(uid), '--regid', String(uid), '--clear-groups', node, '--import', import.meta.resolve('tsx/esm'), machineEntry, directory], {
    cwd: repoRoot,
    env: { PATH: process.env.PATH ?? '', HOME: directory, TMPDIR: directory, NO_COLOR: '1', TSX_TSCONFIG_PATH: join(repoRoot, 'tsconfig.json') },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => { stderr += chunk })
  // A child that went away breaks its input pipe; the request waiting on it hears of the exit instead.
  child.stdin.on('error', () => undefined)
  const waiting = new Map<number, (answer: Answer) => void>()
  createInterface({ input: child.stdout }).on('line', (line) => {
    let answer: Answer
    try {
      answer = JSON.parse(line) as Answer
    } catch {
      // Whatever the child printed beside the protocol joins its diagnostics.
      stderr += `${line}\n`
      return
    }
    const settle = waiting.get(answer.id)
    if (settle !== undefined) {
      waiting.delete(answer.id)
      settle(answer)
    }
  })
  let exit: string | undefined
  const diagnostics = (): string => `; its stderr:\n${quoted(stderr)}`
  /** The message every request answers once the child is gone; it settles the requests already waiting. */
  const gone: Promise<string> = new Promise<string>((resolve) => {
    child.on('error', (error) => { resolve(`${name} could not be launched: ${error.message}`) })
    child.on('close', (code, signal) => { resolve(`${name} exited (${signal ?? `code ${String(code)}`})${diagnostics()}`) })
  }).then((failure) => {
    exit = failure
    for (const [id, settle] of waiting) {
      waiting.delete(id)
      settle({ id, ok: false, error: failure })
    }
    return failure
  })
  let sequence = 0
  let tail: Promise<unknown> = Promise.resolve()
  const attempt = (op: string, args: Record<string, unknown> = {}): Promise<Answer> => {
    const request = tail.then(async (): Promise<Answer> => {
      const id = ++sequence
      if (exit !== undefined) return { id, ok: false, error: exit }
      const answered = new Promise<Answer>((resolve) => {
        const timer = setTimeout(() => {
          waiting.delete(id)
          resolve({ id, ok: false, error: `${name} did not answer ${op} within ${String(DEADLINE_MS)} ms${diagnostics()}` })
        }, DEADLINE_MS)
        waiting.set(id, (answer) => {
          clearTimeout(timer)
          resolve(answer)
        })
      })
      child.stdin.write(`${JSON.stringify({ id, op, args })}\n`)
      return await Promise.race([answered, gone.then(failure => ({ id, ok: false as const, error: failure }))])
    })
    tail = request.then(() => undefined, () => undefined)
    return request
  }
  return {
    name,
    uid,
    directory,
    home: join(directory, 'home'),
    attempt,
    async call<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
      const answer = await attempt(op, args)
      if (!answer.ok) {
        throw new Error(`${name} refused ${op}: ${answer.error ?? 'without a message'}${answer.reason === undefined ? '' : ` [${answer.reason}]`}`)
      }
      return answer.value as T
    },
    async stop(): Promise<void> {
      child.kill('SIGKILL')
      await gone
    },
  }
}

/** The transfer collections each machine serves: only the accounting machine writes, the message machine only exports. */
function collectionsOf(uid: number, directory: string): Record<string, string> {
  if (uid === MESSAGE) return { samples: join(directory, 'samples'), incoming: join(directory, 'incoming') }
  return uid === ACCOUNTING ? { incoming: join(directory, 'incoming') } : {}
}

/** A base64 line of one PKCS#8 identity key that no other key shares: the second line lies wholly inside the key's own octets. */
function fingerprint(pem: string): string {
  const body = pem.split('\n').filter(line => line !== '' && !line.startsWith('-----'))
  return body[1] ?? body[0] ?? ''
}

/** Every regular file under one directory. */
async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true })
  return entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
}

/** Stop every machine and remove what the test created. */
async function release(): Promise<void> {
  await Promise.all([...machines.values()].map(member => member.stop()))
  machines.clear()
  if (base !== undefined) await rm(base, { recursive: true, force: true })
  base = undefined
}

describe.skipIf(!canRun)('T23: three machines under three accounts exchange one order\'s evidence', () => {
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'hv-t23-'))
    await chmod(base, 0o755)
    const node = await nodeFor(base)
    for (const uid of ACCOUNTS) {
      const directory = join(base, String(uid))
      await mkdir(directory, { mode: 0o700 })
      await chown(directory, uid, uid)
    }
    const launched: readonly (readonly [number, string])[] = [[ORDER, 'the order machine'], [MESSAGE, 'the message machine'], [ACCOUNTING, 'the accounting machine']]
    for (const [uid, name] of launched) machines.set(uid, launch(name, uid, join(base, String(uid)), node))
    const boot = (member: Machine): Promise<unknown> =>
      member.call('boot', { collections: collectionsOf(member.uid, member.directory), root: member.uid === ORDER })
    try {
      // The root serves on the port it reserved, so it listens before the others ask the kernel for a free one.
      await boot(machine(ORDER))
      await Promise.all([machine(MESSAGE), machine(ACCOUNTING)].map(boot))
    } catch (error) {
      await release()
      throw error
    }
  }, 180_000)

  afterAll(release, 60_000)

  it('share no credential, write only where the rule allows, book a replayed sample once, and leave the audit to the root', async () => {
    const order = machine(ORDER)
    const message = machine(MESSAGE)
    const accounting = machine(ACCOUNTING)
    const everyone = [order, message, accounting]
    // 1. The order machine creates the network; the other two join it through the real two-step and register their addresses.
    const network = await order.call<Created>('root.create', { actions: ROOT_ACTIONS })
    const joinThrough = async (member: Machine): Promise<{ prepared: Prepared; decision: SignedDecision; bound: Bound }> => {
      const prepared = await member.call<Prepared>('join.prepare', { networkId: network.networkId, parent: network.rootId })
      const { decision } = await order.call<{ decision: SignedDecision }>('root.join', { operation: prepared.operation })
      const bound = await member.call<Bound>('bind', {
        decision, networkId: network.networkId, rootId: network.rootId, rootKey: network.rootKey, controlOrigin: network.origin,
      })
      return { prepared, decision, bound }
    }
    const joinedMessage = await joinThrough(message)
    const joinedAccounting = await joinThrough(accounting)
    const messageId = joinedMessage.prepared.childId
    const accountingId = joinedAccounting.prepared.childId
    expect(new Set([network.rootKey, joinedMessage.prepared.childKey, joinedAccounting.prepared.childKey]).size).toBe(3)
    for (const { prepared, decision } of [joinedMessage, joinedAccounting]) {
      expect(decision.decision).toMatchObject({
        operation: 'child.join', actor: network.rootId, subject: prepared.childId,
        delta: {
          kind: 'admission.opened',
          edge: { parentId: network.rootId, childId: prepared.childId, kind: 'joined', state: 'attached', evidence: { kind: 'consent', signatures: [prepared.consent.signature] } },
          node: { identityKey: prepared.childKey },
        },
      })
    }
    // The root grants: the message machine publishes, subscribes, and reads; only the accounting machine also moves files.
    await order.call('rule', { holder: messageId, actions: MESSAGE_ACTIONS })
    await order.call('rule', { holder: accountingId, actions: ACCOUNTING_ACTIONS })
    await Promise.all([message, accounting].map(member => member.call('sync')))
    expect((await accounting.call<{ snapshot: NetworkState }>('topology')).snapshot.nodes).toHaveLength(3)

    // 2. All three machines hold the order: the order machine broadcasts it with its raw sample, and each reads its own inbox.
    const { queueRef } = await order.call<{ queueRef: QueueRef }>('create-queue', { queueId: 'orders' })
    await Promise.all([message, accounting].map(member => member.call('sync')))
    await Promise.all(everyone.map(member => member.call('subscribe', { queueRef })))
    const orderBody = JSON.stringify({ kind: 'order', order: ORDER_ID, item: 'replay sample', quantity: 1 })
    expect(await order.call('publish', { queueRef, messageId: `order:${ORDER_ID}`, body: orderBody })).toEqual({ offset: 0 })
    expect(await order.call('publish', { queueRef, messageId: `sample:${ORDER_ID}:raw`, body: RAW })).toEqual({ offset: 1 })
    await order.call('flush')
    const inboxes = await Promise.all(everyone.map(member => member.call<{ entries: InboxEntry[] }>('inbox')))
    for (const { entries } of inboxes) {
      expect(entries.map(entry => [entry.messageId, entry.sender, entry.body])).toEqual([[`order:${ORDER_ID}`, network.rootId, orderBody], [`sample:${ORDER_ID}:raw`, network.rootId, RAW]])
    }

    // 3. The message machine keeps the raw sample in its export collection and announces it to the accounting machine.
    const written = await message.call<Digest>('fs.write', { collection: 'samples', path: SAMPLE, body: RAW })
    const announcement = JSON.stringify({ kind: 'sample', order: ORDER_ID, name: SAMPLE, sha256: written.sha256, size: written.size })
    const announce = { queueRef, messageId: `sample:${ORDER_ID}`, body: announcement, target: { kind: 'instance', id: accountingId } }
    const held = [SAMPLE, `${SAMPLE}.dsh-transfer.json`].sort()
    const landing = join(accounting.directory, 'incoming')
    const landedPath = join(landing, SAMPLE)
    const statLanded = async (): Promise<FileStat> => await accounting.call<FileStat>('fs.stat', { path: landedPath })
    const announcements = async (): Promise<InboxEntry[]> =>
      (await accounting.call<{ entries: InboxEntry[] }>('inbox')).entries.filter(entry => entry.messageId === `sample:${ORDER_ID}`)
    const announced = await message.call('publish', announce)
    await order.call('flush')
    expect(await announcements()).toMatchObject([{ sender: messageId, body: announcement, state: 'pending' }])

    // 4. The root, the nearest common ancestor, requests the sample; the accounting machine runs the ticket, the sample
    //    lands with the source's digest, and the accounting machine books it.
    const transfer = { sourceId: messageId, exportRef: { collection: 'samples', path: SAMPLE }, destId: accountingId, importCollection: 'incoming', name: SAMPLE }
    const first = await order.call<{ transferId: string; state: string }>('transfer.request', transfer)
    expect(await accounting.call<TransferReceipt>('transfer.run', { transferId: first.transferId })).toMatchObject({
      state: 'committed', sourceId: messageId, destId: accountingId, sha256: written.sha256, size: written.size,
    })
    const landedOnce = await statLanded()
    const source = await message.call<FileStat>('fs.stat', { path: join(message.directory, 'samples', SAMPLE) })
    expect(landedOnce).toMatchObject({ sha256: source.sha256, size: written.size })
    const booked = await accounting.call<Ledger>('ledger.record')
    expect(booked).toMatchObject({ appended: 1, lines: [{ order: ORDER_ID, messageId: `sample:${ORDER_ID}`, sender: messageId, name: SAMPLE, sha256: written.sha256, size: written.size }] })

    // 5. The replay: the announcement again under its stable id answers the original offset and lands nowhere twice, the
    //    same object to the same name publishes nothing again, and the ledger keeps its single line for the order.
    expect(await message.call('publish', announce)).toEqual(announced)
    await order.call('flush')
    expect(await announcements()).toMatchObject([{ sender: messageId, body: announcement, state: 'pending' }])
    const replay = await order.call<{ transferId: string; state: string }>('transfer.request', transfer)
    expect(replay.transferId).not.toBe(first.transferId)
    expect(await accounting.call<TransferReceipt>('transfer.run', { transferId: replay.transferId })).toMatchObject({ state: 'committed', sha256: written.sha256 })
    // The name kept the object it first received: the same inode, never written again, the sidecar still naming the first transfer.
    expect(await statLanded()).toEqual(landedOnce)
    expect(await readFile(`${landedPath}.dsh-transfer.json`, 'utf8')).toBe(`{"transferId":"${first.transferId}"}\n`)
    expect(await accounting.call<Ledger>('ledger.record')).toMatchObject({ appended: 0, lines: booked.lines })
    expect((await accounting.call<{ lines: LedgerLine[] }>('ledger.read')).lines).toEqual(booked.lines)
    // The name is held: another object under it is refused before anything moves.
    await message.call('fs.write', { collection: 'samples', path: 'other.sample', body: `${RAW}another object\n` })
    expect(await order.attempt('transfer.request', { ...transfer, exportRef: { collection: 'samples', path: 'other.sample' } })).toMatchObject({ ok: false, reason: 'DEST_EXISTS' })
    expect(await statLanded()).toEqual(landedOnce)
    expect((await readdir(landing)).sort()).toEqual(held)

    // 6. Only the accounting machine may write: a transfer to the message machine finds no rule there, so the authority
    //    refuses its permits and no file appears, while the sample the accounting machine received stands.
    const write = await order.call<{ transferId: string }>('transfer.request', {
      sourceId: accountingId, exportRef: { collection: 'incoming', path: SAMPLE }, destId: messageId, importCollection: 'incoming', name: SAMPLE,
    })
    const refused = { reason: 'permit-refused', detail: 'no rule allows this action' }
    expect(await message.call<TransferReceipt>('transfer.run', { transferId: write.transferId })).toMatchObject({ state: 'failed', terminal: refused })
    expect(await order.call<TransferStatus>('transfer.status', { transferId: write.transferId })).toMatchObject({ state: 'failed', terminal: refused })
    expect(await readdir(join(message.directory, 'incoming'))).toEqual([])
    expect(await readdir(join(message.home, 'network-transfer'))).toEqual([])
    expect((await readdir(landing)).sort()).toEqual(held)

    // 7. Credentials stay with their machine: each home holds its own owner Grant and the business Grants enrollment
    //    minted, no account reads another's identity key, and no home holds a copy of another machine's key.
    const grants = await Promise.all(everyone.map(member => member.call<{ names: string[] }>('grants')))
    for (const { names } of grants) expect(names).toContain('owner')
    for (const { names } of grants.slice(1)) expect(names.filter(name => name !== 'owner' && !BUSINESS_GRANT.test(name))).toEqual([])
    const control = new RegExp(`^network-node-(${messageId}|${accountingId})$`, 'u')
    expect(grants[0]?.names.filter(name => name !== 'owner' && !BUSINESS_GRANT.test(name) && !control.test(name))).toEqual([])
    for (const reader of everyone) {
      for (const owner of everyone.filter(member => member !== reader)) {
        expect(await reader.call('fs.read', { path: join(owner.home, 'peers', 'identity.pem') }), `${reader.name} reads the key of ${owner.name}`).toEqual({ code: 'EACCES' })
      }
      // The refusal is the account's, not the path's: every machine reads the key it owns.
      const own = await reader.call<{ code: string | null; size: number }>('fs.read', { path: join(reader.home, 'peers', 'identity.pem') })
      expect(own.code).toBeNull()
      expect(own.size).toBeGreaterThan(0)
    }
    const keys = await Promise.all(everyone.map(async owner => ({ owner, needle: fingerprint(await readFile(join(owner.home, 'peers', 'identity.pem'), 'utf8')) })))
    expect(new Set(keys.map(entry => entry.needle)).size).toBe(everyone.length)
    for (const member of everyone) {
      const folder = await stat(join(member.home, 'peers'))
      const key = await stat(join(member.home, 'peers', 'identity.pem'))
      expect([folder.mode & 0o777, folder.uid, key.mode & 0o777, key.uid]).toEqual([0o700, member.uid, 0o600, member.uid])
      for (const path of await filesUnder(member.directory)) {
        const content = await readFile(path, 'utf8')
        for (const { owner, needle } of keys) {
          if (content.includes(needle)) expect(path, `${member.name} holds the key of ${owner.name}`).toBe(join(owner.home, 'peers', 'identity.pem'))
        }
      }
    }

    // 8. The top level records version and digest itself: the closed record sets, every decision with its revision and
    //    command digest, and no task object for a message or a transfer.
    const { snapshot } = await order.call<{ snapshot: NetworkState }>('topology')
    expect(Object.keys(snapshot).filter(key => key !== 'throughRevision').sort()).toEqual([...CLOSED_SETS].sort())
    expect(snapshot.nodes.map(node => [node.nodeId, node.hostAccountId])).toEqual([
      [network.rootId, `uid:${String(ORDER)}`], [messageId, `uid:${String(MESSAGE)}`], [accountingId, `uid:${String(ACCOUNTING)}`],
    ])
    expect(snapshot.edges.map(edge => [edge.parentId, edge.childId, edge.kind, edge.state])).toEqual([
      [network.rootId, messageId, 'joined', 'attached'], [network.rootId, accountingId, 'joined', 'attached'],
    ])
    expect(snapshot.admissions.map(admission => admission.closedRevision)).toEqual([undefined, undefined])
    expect(snapshot.endpoints.map(endpoint => [endpoint.instanceId, endpoint.endpointId, endpoint.releasedRevision])).toEqual([
      [network.rootId, network.origin, undefined],
      [messageId, joinedMessage.bound.origin, undefined],
      [accountingId, joinedAccounting.bound.origin, undefined],
    ])
    expect(snapshot.hosts).toEqual([])
    expect(snapshot.peerLinks).toEqual([])
    expect(snapshot.registrations).toEqual([{
      networkId: network.networkId, brokerId: network.rootId, queueId: 'orders', registeredRevision: expect.any(Number) as number,
    }])
    expect(snapshot.rules.map(rule => [rule.holder, [...rule.scope.actions].sort()])).toEqual([
      [network.rootId, [...ROOT_ACTIONS].sort()], [messageId, [...MESSAGE_ACTIONS].sort()], [accountingId, [...ACCOUNTING_ACTIONS].sort()],
    ])
    expect(snapshot.decisions.map(decision => decision.revision)).toEqual(snapshot.decisions.map((_, index) => index + 1))
    expect(snapshot.decisions.map(decision => decision.operation)).toEqual([
      'rule.delegate', 'endpoint.register', 'child.join', 'endpoint.register', 'child.join', 'endpoint.register', 'rule.delegate', 'rule.delegate', 'queue.register',
    ])
    for (const decision of snapshot.decisions) expect(decision.commandDigest).toMatch(/^[A-Za-z0-9_-]{43}$/u)

    // 9. The root audits afterwards: the log holds the order and the one accepted announcement with their senders, and
    //    the receipt it holds is the one the accounting machine stands on.
    const { page } = await order.call<{ page: QueueAuditPage }>('audit', { queueRef, reason: `reconcile order ${ORDER_ID}` })
    expect(page.entries.map(entry => [entry.offset, entry.messageId, entry.sender, entry.body])).toEqual([
      [0, `order:${ORDER_ID}`, network.rootId, orderBody], [1, `sample:${ORDER_ID}:raw`, network.rootId, RAW], [2, `sample:${ORDER_ID}`, messageId, announcement],
    ])
    expect(page.audit).toMatchObject({ caller: network.rootId, reason: `reconcile order ${ORDER_ID}`, fromOffset: 0, toOffset: 2, count: 3 })
    const receipt = await order.call<TransferStatus>('transfer.status', { transferId: first.transferId })
    expect(receipt).toMatchObject({ state: 'committed', receivedBytes: written.size, transfer: { receipt: { state: 'committed', sha256: written.sha256, size: written.size } } })
    expect((await accounting.call<TransferStatus>('transfer.status', { transferId: first.transferId })).transfer.receipt).toEqual(receipt.transfer.receipt)
  }, 180_000)
})
