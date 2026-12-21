/**
 * One machine of acceptance row T23 (`t23-three-machines.spec.ts`): a real Loader composition (storage, the authority,
 * the queue, the transfer, and the authenticated serving stack) booted in a process of its own under its own kernel
 * account and steered by the root test over its standard streams.
 *
 * The parent launches this file from source with `TMPDIR` on a directory the account owns. The directory is pinned
 * here again before any module that reads `tmpdir()` is imported, so the home, the staging root, and the compiler
 * cache of a machine all land under its own account's directory.
 *
 * Protocol: each stdin line is one request, `{"id":n,"op":"<name>","args":{...}}`, answered by one stdout line,
 * `{"id":n,"ok":true,"value":...}` or `{"id":n,"ok":false,"error":"<message>"}`; a typed network refusal adds its
 * `reason`. Requests run one at a time in arrival order. Diagnostics go to stderr only, and the process exits once its
 * standard input closes.
 *
 * Operations:
 * - `boot` `{ collections, root? }`: create the home with its owner Grant and boot; a root reserves its listener port
 *   first, so it knows the control origin it serves on. Answers `{ origin, uid }`.
 * - `root.create` `{ actions }`: register the network, delegate the root's standing rule over `actions` on itself, and
 *   register the root's own address.
 * - `join.prepare` `{ networkId, parent }`: mint the identity in the home and sign the consent to the join proposed.
 * - `root.join` `{ operation }`: commit the `child.join` a joiner proposed. Answers `{ decision }`.
 * - `bind` `{ decision, networkId, rootId, rootKey, controlOrigin }`: bind as a node under the account's real uid, pull,
 *   register the address served on, pull again.
 * - `sync` `{}`: pull the root's decisions.
 * - `rule` `{ holder, actions }`: delegate one rule to the holder on itself.
 * - `create-queue` `{ queueId }`, `subscribe` `{ queueRef }`, `publish` `{ queueRef, messageId, body, target? }`,
 *   `flush` `{}`, `inbox` `{}`, `audit` `{ queueRef, reason }`: the queue service.
 * - `transfer.request` `{ sourceId, exportRef, destId, importCollection, name }`, `transfer.run` `{ transferId }`,
 *   `transfer.status` `{ transferId }`: the transfer service.
 * - `ledger.record` `{}`, `ledger.read` `{}`: the ledger file standing for the accounting system.
 * - `fs.write` `{ collection, path, body }`, `fs.read` `{ path }`, `fs.stat` `{ path }`: the machine's own files.
 * - `grants` `{}`: the names of the Grants the home holds. `topology` `{}`: the committed projection it holds.
 */
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Context } from '@deepseek-ai/cordis'
import type {
  DelegateOperation,
  HostAccountId,
  JoinOperation,
  NetworkAction,
  NetworkAdmissionId,
  NetworkEdgeId,
  NetworkErrorReason,
  NetworkId,
  NetworkNodeId,
  NetworkOperation,
  NetworkRuleId,
  SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import type { InboxEntry, QueueRef, QueueTarget } from '../../../network-queue/src/types.ts'
import type { TransferRequestInput } from '../../../network-transfer/src/types.ts'
import type { NetworkApplyResult } from '../../src/types.ts'

const directory = process.argv[2]
if (directory === undefined) throw new Error('usage: machine.ts <directory the account owns>')
process.env.TMPDIR = directory

const [brand, queue, authentication, governance, peers, transfer, wire] = await Promise.all([
  import('@deepseek-ai/dsh-brand'),
  import('../../../network-queue/tests/harness.ts'),
  import('@deepseek-ai/dsh-authentication-local'),
  import('@deepseek-ai/dsh-network-governance'),
  import('@deepseek-ai/dsh-peer-protocol'),
  import('../../../network-transfer/src/index.ts'),
  import('../../../network-queue/src/wire.ts'),
])

const { brandString } = brand
const { boot, unusedPort } = queue
const { createAuthenticationClientGrant, listAuthenticationGrants } = authentication
const { NetworkError, approvalMessage } = governance
const { ensureIdentityKey, readOrMintInstanceIdentity } = peers
const { AUDIT_PAGE_MAX } = wire

/** How long a delegated rule stays in force: the machines run on the real clock, not on the fixtures' frozen one. */
const RULE_TERM_MS = 10 * 365 * 86_400_000
/** How long a join consent stays fresh. */
const CONSENT_TERM_MS = 3_600_000
/** The ledger file, in the accounting machine's home. */
const LEDGER = 'ledger.jsonl'
/** The collection a machine receives samples in. */
const INCOMING = 'incoming'

/** The booted machine: its context, home, the origin it serves on, and the transfer collections it serves. */
interface Machine {
  readonly ctx: Context
  readonly home: string
  readonly origin: string
  readonly collections: ReadonlyMap<string, string>
}

/** One answer line of the protocol. */
type Answer =
  | { readonly id: unknown; readonly ok: true; readonly value: unknown }
  | { readonly id: unknown; readonly ok: false; readonly error: string; readonly reason?: NetworkErrorReason }

/** The size and unpadded base64url SHA-256 of one file, read whole: every file of the scenario is far below one chunk. */
interface Digest {
  readonly size: number
  readonly sha256: string
}

/** The sample one message announces: the order it belongs to, the name it is published under, and the object it names. */
interface Sample {
  readonly order: string
  readonly name: string
  readonly sha256: string
  readonly size: number
}

/** One booked sample of the ledger: the announcement the inbox holds beside the object the collection published. */
interface LedgerLine {
  readonly seq: number
  readonly order: string
  readonly messageId: string
  readonly sender: string
  readonly name: string
  readonly sha256: string
  readonly size: number
  readonly at: number
}

let machine: Machine | undefined

/** The booted machine; a request before `boot` is the parent's defect. */
function booted(): Machine {
  if (machine === undefined) throw new Error('the machine is not booted')
  return machine
}

/** The arguments of one request as a plain object; a request without an argument object is the parent's defect. */
function fields(op: string, value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${op}: the request carries no argument object`)
  return value as Record<string, unknown>
}

/** One string argument; the product's own parsers judge every structured argument. */
function text(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`)
  return value
}

/** The kernel identity of the account this process runs under. */
function account(): HostAccountId {
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error('this platform has no numeric account identity')
  return brandString<HostAccountId>(`uid:${String(uid)}`)
}

/** Commit one operation as this home speaks it over its authority; throws naming a refusal. */
async function command(operation: NetworkOperation): Promise<Extract<NetworkApplyResult, { readonly ok: true }>> {
  const answer = await booted().ctx.networkAuthority.command(operation)
  if (!answer.ok) throw new Error(`the authority refused ${operation.type}: ${answer.rejection.reason} (${answer.rejection.detail})`)
  return answer
}

/** Delegate one allow rule to `holder` over `actions` on itself, the way every fixture issues its rules. */
async function delegate(holder: NetworkNodeId, actions: readonly NetworkAction[]): Promise<NetworkRuleId> {
  const ruleId = brandString<NetworkRuleId>(randomUUID())
  const operation: DelegateOperation = {
    type: 'rule.delegate',
    basis: 'root',
    rule: {
      ruleId,
      holder,
      effect: 'allow',
      scope: { actions: [...actions], targets: [{ kind: 'node', id: holder }] },
      mode: 'delegated',
      limits: {},
      validUntil: Date.now() + RULE_TERM_MS,
      redelegable: false,
    },
  }
  await command(operation)
  return ruleId
}

/** `undefined` for a file that stands nowhere; any other failure of the read is the machine's defect. */
function absent(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
  throw error
}

async function digest(path: string): Promise<Digest> {
  const bytes = await readFile(path)
  return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('base64url') }
}

/** The ledger as it stands, one line per booked sample; a ledger nothing wrote yet is empty. */
async function ledgerLines(): Promise<LedgerLine[]> {
  const held = await readFile(join(booted().home, LEDGER), 'utf8').catch(absent)
  return held === undefined ? [] : held.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as LedgerLine)
}

/** The sample a landed message announces; `undefined` for a skipped entry or a body that announces none. */
function announced(entry: InboxEntry): Sample | undefined {
  if (entry.state === 'skipped') return undefined
  let value: unknown
  try {
    value = JSON.parse(entry.body) as unknown
  } catch {
    // A body that is not JSON announces no sample.
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const sample = value as Partial<Record<'kind' | 'order' | 'name' | 'sha256' | 'size', unknown>>
  const { kind, order, name, sha256, size } = sample
  if (kind !== 'sample' || typeof order !== 'string' || typeof name !== 'string' || typeof sha256 !== 'string') return undefined
  if (typeof size !== 'number') return undefined
  return { order, name, sha256, size }
}

/** The operations of the protocol, by name; each answers the `value` of its response line. */
const operations: Record<string, (args: unknown) => Promise<unknown>> = {
  async boot(args) {
    const { collections, root: asRoot } = fields('boot', args)
    const home = join(directory, 'home')
    await mkdir(home, { recursive: true, mode: 0o700 })
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    await createAuthenticationClientGrant(
      { name: 'owner', publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'), capabilities: ['harniverse.authorize'] },
      { dshHome: home },
    )
    const served = new Map(Object.entries(collections as Record<string, string> | undefined ?? {}))
    for (const collection of served.values()) await mkdir(collection, { recursive: true, mode: 0o700 })
    const isRoot = asRoot === true
    const port = isRoot ? await unusedPort() : 0
    const ctx = await boot(home, {
      serving: 'authenticated',
      webPort: port,
      authority: { hostAccountId: account(), syncIntervalMs: 0, ...(isRoot ? { controlOrigin: `http://127.0.0.1:${String(port)}` } : {}) },
      queue: { deliverIntervalMs: 0 },
      extra: {
        rows: [
          "- name: '@deepseek-ai/dsh-network-transfer'",
          '  config:',
          `    dshHome: ${JSON.stringify(home)}`,
          `    collections: ${JSON.stringify(Object.fromEntries(served))}`,
        ],
        modules: { '@deepseek-ai/dsh-network-transfer': transfer },
      },
    })
    const webServer = ctx.get('webServer')
    if (webServer === undefined) throw new Error('the web server row did not mount')
    machine = { ctx, home, origin: `http://127.0.0.1:${String(webServer.port)}`, collections: served }
    return { origin: machine.origin, uid: process.getuid?.() }
  },

  async 'root.create'(args) {
    const { ctx, origin } = booted()
    const { actions } = fields('root.create', args)
    const status = await ctx.networkAuthority.create({ hosts: [] })
    if (status.networkId === undefined || status.rootId === undefined || status.rootKey === undefined) throw new Error('registering the root left no network')
    const ruleId = await delegate(status.rootId, actions as readonly NetworkAction[])
    await command({ type: 'endpoint.register', endpointId: origin })
    return { networkId: status.networkId, rootId: status.rootId, rootKey: status.rootKey, origin, ruleId }
  },

  async 'join.prepare'(args) {
    const { home, origin } = booted()
    const { networkId, parent } = fields('join.prepare', args)
    const key = await ensureIdentityKey(home)
    const instance = await readOrMintInstanceIdentity(home)
    const child = brandString<NetworkNodeId>(instance.instanceId)
    const expiresAt = Date.now() + CONSENT_TERM_MS
    const draft: JoinOperation = {
      type: 'child.join',
      edgeId: brandString<NetworkEdgeId>(randomUUID()),
      admissionId: brandString<NetworkAdmissionId>(randomUUID()),
      parent: brandString<NetworkNodeId>(text(parent, 'parent')),
      child,
      childKey: key.publicKey,
      hostAccountId: account(),
      basis: 'root',
      consent: { approverId: child, role: 'child', expiresAt, signature: '' },
      approvals: [],
      freeExceptions: [],
    }
    const network = brandString<NetworkId>(text(networkId, 'networkId'))
    const operation: JoinOperation = { ...draft, consent: { ...draft.consent, signature: await key.sign(approvalMessage(network, draft, 'child', expiresAt)) } }
    return { childId: child, childKey: key.publicKey, consent: operation.consent, operation, origin }
  },

  async 'root.join'(args) {
    const { operation } = fields('root.join', args)
    const answer = await command(operation as JoinOperation)
    return { decision: answer.record, revision: answer.receipt.revision }
  },

  async bind(args) {
    const { ctx, origin } = booted()
    const { decision, networkId, rootId, rootKey, controlOrigin } = fields('bind', args)
    await ctx.networkAuthority.bindNode({
      networkId: brandString<NetworkId>(text(networkId, 'networkId')),
      rootId: brandString<NetworkNodeId>(text(rootId, 'rootId')),
      rootKey: text(rootKey, 'rootKey'),
      hostAccountId: account(),
      controlOrigin: text(controlOrigin, 'controlOrigin'),
      admission: decision as SignedDecision,
    })
    await ctx.networkAuthority.sync()
    await command({ type: 'endpoint.register', endpointId: origin })
    const { throughRevision } = await ctx.networkAuthority.sync()
    return { childId: ctx.networkAuthority.self, origin, throughRevision }
  },

  async sync() {
    const { throughRevision } = await booted().ctx.networkAuthority.sync()
    return { throughRevision }
  },

  async rule(args) {
    const { holder, actions } = fields('rule', args)
    return { ruleId: await delegate(brandString<NetworkNodeId>(text(holder, 'holder')), actions as readonly NetworkAction[]) }
  },

  async 'create-queue'(args) {
    const { queueId } = fields('create-queue', args)
    return { queueRef: await booted().ctx.networkQueue.createQueue(text(queueId, 'queueId')) }
  },

  async subscribe(args) {
    const { queueRef } = fields('subscribe', args)
    await booted().ctx.networkQueue.subscribe(queueRef as QueueRef)
    return null
  },

  async publish(args) {
    const { queueRef, messageId, body, target } = fields('publish', args)
    const message = { messageId: text(messageId, 'messageId'), body: text(body, 'body'), ...(target === undefined ? {} : { target: target as QueueTarget }) }
    return await booted().ctx.networkQueue.publish(queueRef as QueueRef, message)
  },

  async flush() {
    await booted().ctx.networkQueue.flush()
    return null
  },

  async inbox() {
    return { entries: await booted().ctx.networkQueue.readInbox() }
  },

  async audit(args) {
    const { queueRef, reason } = fields('audit', args)
    const page = await booted().ctx.networkQueue.auditRead(queueRef as QueueRef, { fromOffset: 0, toOffset: AUDIT_PAGE_MAX - 1, reason: text(reason, 'reason') })
    return { page }
  },

  async 'transfer.request'(args) {
    const record = await booted().ctx.networkTransfer.request(args as TransferRequestInput)
    return { transferId: record.transferId, state: record.state, coordinatorId: record.coordinatorId }
  },

  async 'transfer.run'(args) {
    const { transferId } = fields('transfer.run', args)
    const service = booted().ctx.networkTransfer
    const { transfer } = await service.status(text(transferId, 'transferId'))
    return await service.run(transfer.ticket)
  },

  async 'transfer.status'(args) {
    const { transferId } = fields('transfer.status', args)
    return await booted().ctx.networkTransfer.status(text(transferId, 'transferId'))
  },

  async 'ledger.record'() {
    const { ctx, home, collections } = booted()
    const lines = await ledgerLines()
    const after = lines.reduce((last, line) => Math.max(last, line.seq), 0)
    const appended: LedgerLine[] = []
    const incoming = collections.get(INCOMING)
    for (const entry of await ctx.networkQueue.readInbox({ after })) {
      const sample = announced(entry)
      // A sample is booked once the collection holds exactly the object its announcement names.
      if (sample === undefined || incoming === undefined) continue
      const landed = await digest(join(incoming, sample.name)).catch(absent)
      if (landed === undefined || landed.size !== sample.size || landed.sha256 !== sample.sha256) continue
      appended.push({
        seq: entry.seq, order: sample.order, messageId: entry.messageId, sender: entry.sender, name: sample.name,
        sha256: landed.sha256, size: landed.size, at: entry.receivedAt,
      })
    }
    for (const line of appended) await appendFile(join(home, LEDGER), `${JSON.stringify(line)}\n`)
    return { appended: appended.length, lines: [...lines, ...appended] }
  },

  async 'ledger.read'() {
    return { lines: await ledgerLines() }
  },

  async 'fs.write'(args) {
    const { collection, path, body } = fields('fs.write', args)
    const name = text(collection, 'collection')
    const root = booted().collections.get(name)
    if (root === undefined) throw new Error(`collection ${name} is not served here`)
    const target = join(root, text(path, 'path'))
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await writeFile(target, text(body, 'body'), { mode: 0o600 })
    return await digest(target)
  },

  async 'fs.read'(args) {
    const { path } = fields('fs.read', args)
    try {
      const bytes = await readFile(text(path, 'path'))
      return { code: null, size: bytes.length }
    } catch (error) {
      return { code: (error as NodeJS.ErrnoException).code ?? 'unknown' }
    }
  },

  async 'fs.stat'(args) {
    const { path } = fields('fs.stat', args)
    const target = text(path, 'path')
    const info = await stat(target)
    return { ...await digest(target), ino: info.ino, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs }
  },

  async grants() {
    const grants = await listAuthenticationGrants({ dshHome: booted().home })
    return { names: grants.map(grant => grant.name).sort() }
  },

  async topology() {
    return { snapshot: booted().ctx.networkAuthority.snapshot() }
  },
}

/** Answer one request line; whatever an operation raised becomes the request's own failure. */
async function answer(line: string): Promise<Answer> {
  let id: unknown
  try {
    const request = JSON.parse(line) as { id?: unknown; op?: unknown; args?: unknown }
    id = request.id
    const run = operations[text(request.op, 'op')]
    if (run === undefined) throw new Error(`unknown operation ${String(request.op)}`)
    return { id, ok: true, value: await run(request.args) }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    const detail = error instanceof Error ? error.message : String(error)
    return error instanceof NetworkError ? { id, ok: false, error: detail, reason: error.reason } : { id, ok: false, error: detail }
  }
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (line.trim() !== '') process.stdout.write(`${JSON.stringify(await answer(line))}\n`)
}
process.exit(0)
