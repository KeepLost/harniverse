/**
 * The birth path: `createChild` refuses before any side effect, then drives the account's host admission service through
 * the carrier in the order the sequence fixes — against the real registry, and against an authority over the pure
 * reducer whose root port answers on the surface the real authority's does.
 */
import { createPublicKey, generateKeyPairSync, randomUUID, verify } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AuthorityStatus } from '@deepseek-ai/dsh-network-authority'
import {
  applyNetworkCommand,
  commandDigest,
  commandMessage,
  createNetwork,
  decisionMessage,
  NetworkError,
  reservationMessage,
  revisionOf,
  signMessage,
  type HostReservation,
  type Initiation,
  type JoinRequest,
  type NetworkEnvelope,
  type NetworkId,
  type NetworkNodeId,
  type NetworkOpId,
  type NetworkOperation,
  type NetworkRuleId,
  type NetworkState,
  type ReserveRequest,
  type ReservationTicket,
  type RootPort,
  type SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import type { HostAccountId } from '@deepseek-ai/dsh-network-host-admission'
import { HostRefused } from '@deepseek-ai/dsh-network-host-admission/boot'
import { HostRegistry, type HostRegistryDependencies } from '../../../network/network-host-admission/src/registry.ts'
import { readIdentityKey } from '@deepseek-ai/dsh-peer-protocol'
import type { RemoteHostSshConnection, RemoteHostSshExecResult } from '@deepseek-ai/dsh-remote-hosts-ssh'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { admissionHost, delegated } from '../../../network/network-governance/tests/harness.ts'
import { attachmentOf, homeIdentityKey, rootOf, slotPortOf, type RootAuthority } from '../src/birth.ts'
import { RemoteHosts } from '../src/index.ts'
import { hostSlotCommand } from '../src/platform.ts'
import type { CreateChildInput, HostRecord } from '../src/types.ts'
import { RemoteHostRefused, remoteHostId } from '../src/validation.ts'
import { fixture, fixturePlatform, hostInput } from './fixture.ts'

// The shared key reader stands in for itself, wrapped so one test can make it fail the way a defect would.
vi.mock('@deepseek-ai/dsh-peer-protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-peer-protocol')>()
  return { ...actual, readIdentityKey: vi.fn(actual.readIdentityKey) }
})

/** The verifier's clock for every host transaction and every root decision. */
const NOW = 1_800_000_000_000
/** A reservation deadline well after that clock. */
const LATER = NOW + 3_600_000
/** The origin a network's root serves its control channel on, as the authority reports it. */
const CONTROL_ORIGIN = 'https://root.example:8443'
/** The kernel account the child will run under: the one the host's SSH login already is. */
const ACCOUNT = brandString<HostAccountId>('uid:9000')
/** The canonical home the child will run under. */
const CHILD_HOME = '/srv/agent/child'
const HOME = '/home/runner/.dsh'
const RELEASE = `${HOME}/server/releases/aaaa`
const CLI = `${RELEASE}/app/node_modules/@deepseek-ai/dsh/lib/bin.js`
/** The `dsh host-slot` operations, spelled as the command spells them. */
const OPERATIONS = ['reserve', 'abort', 'activate', 'prepare-join', 'confirm-join', 'release'] as const
type Operation = (typeof OPERATIONS)[number]

const directories: string[] = []

afterEach(async () => {
  while (directories.length) await rm(directories.pop() as string, { recursive: true, force: true })
})

/** One instance: a node id with its P-256 key pair. */
interface Identity {
  readonly nodeId: NetworkNodeId
  readonly publicKey: string
  readonly privateKeyPem: string
}

/** Mint one instance identity. */
function identity(): Identity {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  return {
    nodeId: brandString<NetworkNodeId>(randomUUID()),
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }
}

/** The one item of a list that a test knows to hold exactly one. */
function sole<T>(items: readonly T[]): T {
  const [only] = items
  if (only === undefined || items.length !== 1) throw new Error(`expected exactly one item, got ${String(items.length)}`)
  return only
}

/** One birth request: a fresh child under the account, resting on the root's own authority. */
function request(init: Partial<CreateChildInput> = {}): CreateChildInput {
  const child = identity()
  return {
    childId: child.nodeId, childKey: child.publicKey, hostAccountId: ACCOUNT, canonicalHome: CHILD_HOME,
    parentDeath: 'survive', basis: 'root', approvals: [], freeExceptions: [], ...init,
  }
}

/** One network whose only member is its root and whose one host service is registered for the birth account. */
function networkOf(root: Identity, hostService: Identity): NetworkState {
  return createNetwork({
    networkId: brandString<NetworkId>(randomUUID()), rootId: root.nodeId, rootKey: root.publicKey,
    hostAccountId: brandString<HostAccountId>('uid:1000'), hosts: [{ hostAccountId: ACCOUNT, hostKey: hostService.publicKey }],
  })
}

/** What this home is in its network, as its authority reports it. */
type Standing = 'root' | 'read-only' | 'node' | 'none'

/** The serving mode of one standing. */
function modeOf(standing: Standing): AuthorityStatus['mode'] {
  if (standing === 'none') return 'none'
  if (standing === 'read-only') return 'read-only'
  return 'normal'
}

/** The identity a standing home reports as its own; a home that registered no network reports none. */
function selfOf(standing: Standing, root: Identity, node: Identity): NetworkNodeId | undefined {
  if (standing === 'none') return undefined
  if (standing === 'node') return node.nodeId
  return root.nodeId
}

/**
 * What a test varies in one fake authority: its standing, the identity it reports when it is a node, the root's
 * control origin, and a log that cannot hold records.
 */
interface AuthorityInit {
  readonly standing?: Standing
  readonly node?: Identity
  readonly events?: string[]
  readonly controlOrigin?: string
  /** `full` fails every entry record the way a full or damaged medium fails it. */
  readonly log?: 'full'
}

/**
 * One entry the authority was asked to record: the operation, the operation id the command will carry, and how the
 * command entered this instance.
 */
type Recorded = readonly [operation: NetworkOperation, opId: NetworkOpId, initiation: Initiation]

/** An authority over the pure reducer, on the surface `rootOf` reads and with a root port that answers as the real authority's does. */
function fakeRoot(state: NetworkState, root: Identity, init: AuthorityInit = {}) {
  const standing = init.standing ?? 'root'
  const node = init.node ?? identity()
  const records = new Map<number, SignedDecision>()
  const envelopes: NetworkEnvelope[] = []
  const recorded: Recorded[] = []
  const script: { beforeApply?: (envelope: NetworkEnvelope) => Promise<void> } = {}
  // The root's port: local commits at a root and the link at a node both reach the root's own verifier, which this is.
  const port: RootPort = {
    async apply(envelope) {
      init.events?.push('root:apply')
      envelopes.push(envelope)
      await script.beforeApply?.(envelope)
      const outcome = applyNetworkCommand(state, envelope, NOW)
      if (!outcome.ok) return { ok: false, rejection: outcome.rejection }
      state = outcome.state
      const decision = sole(state.decisions.filter(record => record.opId === outcome.receipt.opId))
      const record = { decision, signature: signMessage(root.privateKeyPem, decisionMessage(decision)) }
      records.set(decision.revision, record)
      return { ok: true, replayed: outcome.replayed, receipt: outcome.receipt, record }
    },
    committed: opId => Promise.resolve([...records.values()].find(record => record.decision.opId === opId)),
  }
  const authority: RootAuthority = {
    get governed() { return standing !== 'none' },
    get self() { return selfOf(standing, root, node) },
    get revision() { return revisionOf(state) },
    view: () => ({
      mode: modeOf(standing), revision: revisionOf(state), acks: [], offlineLeaseMaxMs: 0,
      ...(standing === 'none' ? {} : {
        networkId: state.network.networkId, rootId: state.network.rootId, rootKey: root.publicKey,
        ...(init.controlOrigin === undefined ? {} : { controlOrigin: init.controlOrigin }),
      }),
    }),
    rootPort: () => port,
    recordEntry: async (operation, initiation, opId) => {
      init.events?.push('record')
      if (init.log === 'full') throw new NetworkError('ENTRY_LOG_UNAVAILABLE', 'the entry log medium is full')
      recorded.push([operation, opId, initiation])
    },
  }
  return { authority, port, envelopes, records, recorded, script, state: () => state }
}

/**
 * The home's identity key with its signer observed until the next read: every message it signs reaches `signed`, and
 * `events` learns of it, in the order of the birth.
 */
async function observeSigning(events: string[], signed: string[]): Promise<void> {
  const { readIdentityKey: read } = await vi.importActual<typeof import('@deepseek-ai/dsh-peer-protocol')>('@deepseek-ai/dsh-peer-protocol')
  vi.mocked(readIdentityKey).mockImplementationOnce(async (home) => {
    const key = await read(home)
    return key === undefined ? undefined : {
      publicKey: key.publicKey,
      sign: async (message: string) => { events.push('sign'); signed.push(message); return await key.sign(message) },
    }
  })
}

type HostStore = HostRegistryDependencies['store']
type HostState = ReturnType<HostStore['load']>

/** The account's host admission service: the real registry over an in-memory medium. */
function hostService(hostKey: Identity, init: { confined?: boolean } = {}): HostRegistry {
  let stored: HostState = {
    version: 1, generation: 'boot-1', accounts: {}, launches: {}, reservations: {}, challenges: {}, watermarks: {},
  }
  const store: HostStore = { load: () => stored, save: async (state) => { stored = state } }
  return new HostRegistry({
    store, now: () => NOW, confined: () => init.confined ?? true, hostKey: hostKey.publicKey,
    sign: message => signMessage(hostKey.privateKeyPem, message), alive: () => false, systemGrants: [],
  })
}

/** One `dsh host-slot` call the carrier made, with the document its standard input carried. */
interface SlotCall {
  readonly operation: Operation
  readonly document: unknown
  readonly command: string
}

/** The parameters each operation sends its host method, routed as the daemon routes them for the account it answers. */
async function perform(registry: HostRegistry, operation: Operation, document: unknown): Promise<unknown> {
  const value = document as Record<string, unknown>
  switch (operation) {
    case 'reserve': return await registry.reserve(ACCOUNT, value.request as never)
    case 'abort': return await registry.abortReservation(value)
    case 'activate': return await registry.activate(value.ticket, value.decision as SignedDecision)
    case 'prepare-join': return await registry.prepareJoin(ACCOUNT, value as never)
    case 'confirm-join': return await registry.confirmJoin(ACCOUNT, value.decision as SignedDecision)
    default: return await registry.release(ACCOUNT, { decision: value.decision as SignedDecision })
  }
}

/**
 * `dsh host-slot` as the real command answers: one JSON document on stdin, one on stdout, exit 2 with the refusal on
 * stderr, and exit 1 for anything else; `hooks.before` runs before the host is asked, so a test can move the host first.
 */
function hostSlot(registry: HostRegistry, events: string[]) {
  const calls: SlotCall[] = []
  const answers: unknown[] = []
  const hooks: { before?: (operation: Operation, document: unknown) => Promise<void> } = {}
  const answer = async (command: string, stdin: string | undefined): Promise<RemoteHostSshExecResult | undefined> => {
    const operation = OPERATIONS.find(name => command.endsWith(`host-slot '${name}'`))
    if (operation === undefined) return undefined
    const document: unknown = stdin === undefined ? undefined : JSON.parse(stdin)
    calls.push({ operation, document, command })
    events.push(`slot:${operation}`)
    await hooks.before?.(operation, document)
    try {
      const value = await perform(registry, operation, document)
      answers.push(value)
      return { stdout: Buffer.from(`${JSON.stringify(value)}\n`), stderr: Buffer.alloc(0), exitCode: 0, signal: null }
    } catch (error) {
      if (error instanceof HostRefused) {
        return { stdout: Buffer.alloc(0), stderr: Buffer.from(`${JSON.stringify(error.rejection)}\n`), exitCode: 2, signal: null }
      }
      return {
        stdout: Buffer.alloc(0), stderr: Buffer.from(`dsh host-slot: ${error instanceof Error ? error.message : String(error)}\n`),
        exitCode: 1, signal: null,
      }
    }
  }
  return { calls, answers, hooks, answer }
}

/** A fixture whose local composition binds a fake authority over this home's identity and whose host answers `dsh host-slot`. */
async function birth(init: { standing?: Standing; confined?: boolean; connect?: boolean; controlOrigin?: string; log?: 'full' } = {}) {
  const root = identity()
  const admission = identity()
  const events: string[] = []
  const network = fakeRoot(networkOf(root, admission), root, {
    ...(init.standing === undefined ? {} : { standing: init.standing }),
    ...(init.controlOrigin === undefined ? {} : { controlOrigin: init.controlOrigin }),
    ...(init.log === undefined ? {} : { log: init.log }),
    events,
  })
  const registry = hostService(admission, init)
  const slot = hostSlot(registry, events)
  const f = await fixture({ authority: network.authority, answer: slot.answer })
  await mkdir(join(f.local, 'peers'), { recursive: true })
  await writeFile(join(f.local, 'peers', 'identity.pem'), root.privateKeyPem)
  const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote,
    secrets: { kind: 'password', password: 'ssh-secret' }, storeCredentials: true })
  if (init.connect !== false) await f.ctx.remoteHosts.connect({ id: host.id })
  return { f, host, root, network, registry, slot, events, hosts: f.ctx.remoteHosts as RemoteHosts }
}

/** The remote commands the fixture's SSH carrier received for `dsh host-slot`. */
const slotCommands = (f: Awaited<ReturnType<typeof fixture>>): string[] =>
  f.observations.commands.filter(command => command.includes('host-slot'))

describe('what createChild refuses before anything reaches the host', () => {
  it('refuses a malformed request or host identity as INVALID_INPUT, with no authority and no connection in play', async () => {
    const f = await fixture()
    try {
      const who = identity()
      // A well-formed key of another family and a base64url value that is no DER encoding are both refused.
      const notEc = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
      const malformed: unknown[] = [
        { ...request(), childId: 'not-a-uuid' }, { ...request(), childKey: 'not base64url!' }, { ...request(), extra: true },
        { ...request(), childKey: 'AAAA' }, { ...request(), childKey: notEc },
        { ...request(), hostAccountId: 'has a space' }, { ...request(), parentDeath: 'detach' }, { ...request(), basis: 'no rule' },
        { ...request(), freeExceptions: [{ instanceId: who.nodeId, identityKey: who.publicKey, canonicalHome: '/h', launchId: '' }] },
        { ...request(), freeExceptions: [{ instanceId: who.nodeId, identityKey: notEc, canonicalHome: '/h', launchId: '7:boot' }] },
        { ...request(), approvals: [{ approverId: who.nodeId, role: 'root', expiresAt: NOW, signature: 'sig' }] },
        { ...request(), approvals: [{ approverId: who.nodeId, role: 'approver', expiresAt: -1, signature: 'sig' }] },
        { ...request(), initiation: { entry: 'session' } },
        { ...request(), initiation: { entry: 'caller', session: { id: 's-1', seq: 7 } } },
        { ...request(), initiation: { entry: 'session', session: { id: 's-1', seq: 7 }, stray: true } },
      ]
      for (const bad of malformed) {
        await expect((f.ctx.remoteHosts as RemoteHosts).createChild(remoteHostId(randomUUID()), bad as never), JSON.stringify(bad))
          .rejects.toThrow('INVALID_INPUT')
      }
      await expect((f.ctx.remoteHosts as RemoteHosts).createChild('not-an-id' as never, request())).rejects.toThrow('INVALID_INPUT')
      expect(f.observations.opens).toEqual([])
    } finally { await f.cleanup() }
  }, 30_000)

  it('refuses with NOT_ROOT while no network is registered here or it serves reads only: no authority, none registered, or read-only', async () => {
    const bare = await fixture()
    try {
      const host = await bare.ctx.remoteHosts.upsert(hostInput)
      await expect((bare.ctx.remoteHosts as RemoteHosts).createChild(host.id, request())).rejects.toThrow('NOT_ROOT')
      expect(bare.observations.commands).toEqual([])
    } finally { await bare.cleanup() }
    for (const standing of ['none', 'read-only'] as const) {
      const { f, host, events, hosts } = await birth({ standing, connect: false })
      try {
        await expect(hosts.createChild(host.id, request()), standing).rejects.toThrow('NOT_ROOT')
        expect(events, standing).toEqual([])
        expect(slotCommands(f), standing).toEqual([])
      } finally { await f.cleanup() }
    }
  }, 60_000)

  it('refuses with HOST_NOT_FOUND for an unknown host and NOT_CONNECTED for one that is not connected', async () => {
    const { f, host, events, hosts } = await birth({ connect: false })
    try {
      await expect(hosts.createChild(remoteHostId(randomUUID()), request())).rejects.toThrow('HOST_NOT_FOUND')
      await expect(hosts.createChild(host.id, request())).rejects.toThrow('NOT_CONNECTED')
      expect(events).toEqual([])
      expect(slotCommands(f)).toEqual([])
    } finally { await f.cleanup() }
  }, 30_000)

  it('refuses with IDENTITY_UNAVAILABLE, before any reservation, when the home carries no usable identity key', async () => {
    const root = identity()
    const network = fakeRoot(networkOf(root, identity()), root)
    const f = await fixture({ authority: network.authority })
    try {
      const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote,
        secrets: { kind: 'password', password: 'ssh-secret' }, storeCredentials: true })
      await f.ctx.remoteHosts.connect({ id: host.id })
      await expect((f.ctx.remoteHosts as RemoteHosts).createChild(host.id, request())).rejects.toThrow('IDENTITY_UNAVAILABLE')
      expect(slotCommands(f)).toEqual([])
      expect(network.envelopes).toEqual([])
    } finally { await f.cleanup() }
  }, 30_000)
})

describe('a birth the authority drives through the carrier', () => {
  it('records the entry, signs, reserves, commits against that reservation, and activates with the exact record, in that order', async () => {
    const { f, host, root, network, registry, slot, events, hosts } = await birth()
    const signed: string[] = []
    await observeSigning(events, signed)
    try {
      const input = request()
      const result = await hosts.createChild(host.id, input)
      // The home's entry log holds the birth before anything is signed for it or asked of the host: the exact operation
      // the command carries, under the operation id it commits, for a local caller outside any agent run.
      expect(events).toEqual(['record', 'sign', 'slot:reserve', 'root:apply', 'slot:activate'])
      const envelope = sole(network.envelopes)
      const opId = envelope.command.opId
      expect(network.recorded).toEqual([[envelope.command.operation, opId, { entry: 'caller' }]])
      expect(signed).toEqual([commandMessage(envelope.command)])
      expect(result.opId).toBe(opId)
      // The carrier ran the deployed `dsh` of the connected release under its verified Node, once per operation.
      const release = `${f.remote}/server/releases/${f.artifactDigest}`
      expect(slot.calls.map(call => call.command)).toEqual([
        hostSlotCommand(fixturePlatform, release, f.remote, 'reserve'),
        hostSlotCommand(fixturePlatform, release, f.remote, 'activate'),
      ])
      // The reservation names the account outside the request and binds the digest of the command actually submitted.
      expect(slot.calls[0]?.document).toEqual({
        account: ACCOUNT,
        request: {
          networkId: envelope.command.networkId, rootId: root.nodeId, opId, actorId: root.nodeId, parentKey: root.publicKey,
          rootKey: root.publicKey, commandDigest: commandDigest(envelope.command), childId: input.childId, childKey: input.childKey,
          canonicalHome: CHILD_HOME, freeExceptions: [],
        },
      })
      // A root that published no control origin sends none: the host is told nothing about one.
      expect(Object.keys((slot.calls[0]?.document as { request: Record<string, unknown> }).request)).not.toContain('controlOrigin')
      const ticket = envelope.reservation
      expect(ticket?.reservation.commandDigest).toBe(commandDigest(envelope.command))
      const record = network.records.get(1)
      // The slot is activated against exactly the record the root committed, not a copy the carrier rebuilt.
      expect(slot.calls[1]?.document).toEqual({ ticket, decision: record })
      expect(record?.decision.operation).toBe('child.create')
      expect(result).toEqual({ kind: 'born', receipt: { opId, revision: 1, affectedIds: record?.decision.affectedIds }, record, opId })
      expect(envelope.command).toMatchObject({
        actorId: root.nodeId, audience: envelope.command.networkId, expectedRevision: 0, initiation: { entry: 'caller' },
        operation: {
          type: 'child.create', parent: root.nodeId, child: input.childId, childKey: input.childKey, hostAccountId: ACCOUNT,
          parentDeath: 'survive', basis: 'root', approvals: [], freeExceptions: [],
        },
      })
      // The account is governed by the born identity, and the network holds it under this root.
      const { account, reservations } = await registry.view(ACCOUNT)
      expect(reservations).toMatchObject([{ state: 'activated' }])
      expect(account).toMatchObject({
        requiredGovernance: true, placeholder: { instanceId: input.childId, identityKey: input.childKey, parentId: root.nodeId },
      })
      expect(account.join).toBeUndefined()
      expect(network.state().nodes.map(node => node.nodeId)).toEqual([root.nodeId, input.childId])
    } finally { await f.cleanup() }
  }, 60_000)

  it('hands the root\'s control origin to the host with the reservation, and sends it in no command', async () => {
    const { f, host, network, registry, slot, hosts } = await birth({ controlOrigin: CONTROL_ORIGIN })
    try {
      expect((await hosts.createChild(host.id, request())).kind).toBe('born')
      const envelope = sole(network.envelopes)
      expect(sole(slot.calls.filter(call => call.operation === 'reserve')).document).toMatchObject({ request: { controlOrigin: CONTROL_ORIGIN } })
      // The origin is the host's to keep: neither the command nor the ticket the root verifies carries a trace of it.
      expect(JSON.stringify(envelope)).not.toContain(CONTROL_ORIGIN)
      // The activated slot carries it beside the root-signed decision, so the born identity can provision its control channel.
      const { account } = await registry.view(ACCOUNT)
      expect(account).toMatchObject({ placeholder: { controlOrigin: CONTROL_ORIGIN, admission: network.records.get(1) } })
    } finally { await f.cleanup() }
  }, 60_000)

  it('lets a node parent birth through its authority\'s root port under its own identity, pinning the root\'s key', async () => {
    // R with a born child A that holds a delegated rule to create children: this home is A, a node under R.
    const standing = delegated()
    const events: string[] = []
    const network = fakeRoot(standing.state, standing.root, { standing: 'node', node: standing.a, events, controlOrigin: CONTROL_ORIGIN })
    // The tree registered the governance harness's own host service for the account, so that service signs the reservation.
    const registry = hostService(admissionHost())
    const slot = hostSlot(registry, events)
    const f = await fixture({ authority: network.authority, answer: slot.answer })
    try {
      await mkdir(join(f.local, 'peers'), { recursive: true })
      await writeFile(join(f.local, 'peers', 'identity.pem'), standing.a.privateKeyPem)
      const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote,
        secrets: { kind: 'password', password: 'ssh-secret' }, storeCredentials: true })
      await f.ctx.remoteHosts.connect({ id: host.id })
      const input = request({ basis: standing.ruleId })
      const result = await (f.ctx.remoteHosts as RemoteHosts).createChild(host.id, input)
      expect(result).toMatchObject({ kind: 'born' })
      // The slot is taken, the command goes through the root port, and the slot is activated, in that order.
      expect(events).toEqual(['record', 'slot:reserve', 'root:apply', 'slot:activate'])
      const envelope = sole(network.envelopes)
      // The parent is this node under its own key; the network facts, the root's pinned key among them, come from the
      // authority's view.
      expect(envelope.command).toMatchObject({
        networkId: standing.state.network.networkId, audience: standing.state.network.networkId, actorId: standing.a.nodeId,
        expectedRevision: revisionOf(standing.state),
        operation: { parent: standing.a.nodeId, child: input.childId, basis: standing.ruleId },
      })
      expect(sole(slot.calls.filter(call => call.operation === 'reserve')).document).toEqual({
        account: ACCOUNT,
        request: {
          networkId: standing.state.network.networkId, rootId: standing.root.nodeId, opId: envelope.command.opId,
          actorId: standing.a.nodeId,
          parentKey: standing.a.publicKey, rootKey: standing.root.publicKey, commandDigest: commandDigest(envelope.command),
          childId: input.childId, childKey: input.childKey, canonicalHome: CHILD_HOME, freeExceptions: [], controlOrigin: CONTROL_ORIGIN,
        },
      })
      const record = network.records.get(revisionOf(network.state()))
      const activations = slot.calls.filter(call => call.operation === 'activate').map(call => call.document)
      expect(activations).toEqual([{ ticket: envelope.reservation, decision: record }])
      const { account } = await registry.view(ACCOUNT)
      expect(account).toMatchObject({
        placeholder: {
          parentId: standing.a.nodeId, parentKey: standing.a.publicKey, rootKey: standing.root.publicKey,
          controlOrigin: CONTROL_ORIGIN, admission: record,
        },
      })
      expect(network.state().nodes.map(node => node.nodeId)).toEqual([standing.root.nodeId, standing.a.nodeId, input.childId])
    } finally { await f.cleanup() }
  }, 60_000)

  it('carries the birth terms and the initiation captured at the caller\'s entry into the signed command', async () => {
    const { f, host, network, hosts } = await birth()
    try {
      const initiation = { entry: 'session' as const, session: { id: 's-1', seq: 7 } }
      const result = await hosts.createChild(host.id, request({ parentDeath: 'cascade', initiation }))
      expect(result.kind).toBe('born')
      const { command } = sole(network.envelopes)
      expect(command.initiation).toEqual(initiation)
      expect(command.expectedRevision).toBe(0)
      expect(command.operation).toMatchObject({ parentDeath: 'cascade' })
      // Whether the entry needs a record is the authority's judgment: it is handed the initiation the command carries.
      expect(network.recorded).toEqual([[command.operation, result.opId, initiation]])
    } finally { await f.cleanup() }
  }, 60_000)

  it('refuses the birth before the host is asked anything when the authority cannot record its entry, and signs nothing', async () => {
    const { f, host, network, registry, events, slot, hosts } = await birth({ log: 'full' })
    const signed: string[] = []
    await observeSigning(events, signed)
    try {
      await expect(hosts.createChild(host.id, request()))
        .rejects.toMatchObject({ name: 'RemoteHostsError', reason: 'ENTRY_LOG_UNAVAILABLE' })
      // The refusal is the record's own, under the authority's reason: no signature, no carrier command, no reservation,
      // and nothing reaches the root.
      expect(events).toEqual(['record'])
      expect(signed).toEqual([])
      expect(slot.calls).toEqual([])
      expect(slotCommands(f)).toEqual([])
      expect(network.envelopes).toEqual([])
      expect((await registry.view(ACCOUNT)).reservations).toEqual([])
    } finally { await f.cleanup() }
  }, 30_000)

  it('seals the operation at the root and aborts the reservation through the carrier when the root refuses the birth', async () => {
    const { f, host, network, registry, slot, events, hosts } = await birth()
    try {
      // A rule id no tree holds: the root refuses the birth.
      const result = await hosts.createChild(host.id, request({ basis: brandString<NetworkRuleId>(randomUUID()) }))
      const [birth, seal] = network.envelopes
      expect(result).toMatchObject({ kind: 'refused', rejection: { reason: 'DENIED', opId: birth?.command.opId }, sealed: true })
      expect(events).toEqual(['record', 'slot:reserve', 'root:apply', 'root:apply', 'slot:abort'])
      expect(seal?.command.operation).toEqual({ type: 'op.abort', reason: 'the root refused this operation: DENIED' })
      expect(sole(slot.calls.filter(call => call.operation === 'abort')).document).toEqual(birth?.reservation)
      expect(network.state().decisions.map(decision => decision.operation)).toEqual(['op.abort'])
      const { account, reservations } = await registry.view(ACCOUNT)
      expect(reservations).toMatchObject([{ state: 'aborted' }])
      expect(account.requiredGovernance).toBe(false)
    } finally { await f.cleanup() }
  }, 60_000)

  it('answers committed with the host\'s refusal when the account\'s service refuses to activate the slot', async () => {
    const { f, host, network, registry, slot, events, hosts } = await birth()
    try {
      // The reservation is aborted while the root decides, so the slot can no longer be activated.
      network.script.beforeApply = async () => { await registry.abortReservation(sole(slot.answers)) }
      const result = await hosts.createChild(host.id, request())
      expect(events).toEqual(['record', 'slot:reserve', 'root:apply', 'slot:activate'])
      expect(result).toMatchObject({
        kind: 'committed', record: network.records.get(1),
        refusal: { reason: 'RESERVATION_ABORTED', detail: 'the reservation is no longer pending', retry: 'never' },
      })
      // The network holds the birth, and nothing released the reservation afterwards.
      expect(network.state().decisions).toHaveLength(1)
      expect(slot.calls.map(call => call.operation)).toEqual(['reserve', 'activate'])
      expect((await registry.view(ACCOUNT)).reservations).toMatchObject([{ state: 'aborted' }])
    } finally { await f.cleanup() }
  }, 60_000)

  it('rejects with RemoteHostRefused carrying the host record when the service refuses to reserve', async () => {
    const { f, host, network, events, hosts } = await birth({ confined: false })
    try {
      const failure: unknown = await hosts.createChild(host.id, request()).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(RemoteHostRefused)
      expect(failure).toMatchObject({ reason: 'HOST_REFUSED', rejection: { reason: 'HOST_NOT_ENFORCED', retry: 'never' } })
      // Nothing was submitted to the root.
      expect(events).toEqual(['record', 'slot:reserve'])
      expect(network.envelopes).toEqual([])
    } finally { await f.cleanup() }
  }, 60_000)

  it('reports a carrier transport that failed outside any host answer as OPERATION_FAILED', async () => {
    const { f, host, network, slot, events, hosts } = await birth()
    try {
      slot.hooks.before = async () => { throw new Error('transport lost mid-command') }
      await expect(hosts.createChild(host.id, request())).rejects.toThrow('OPERATION_FAILED')
      expect(events).toEqual(['record', 'slot:reserve'])
      expect(network.envelopes).toEqual([])
    } finally { await f.cleanup() }
  }, 60_000)
})

const ROOT = identity()
const ADMISSION = identity()
const CHILD = identity()
const NETWORK = brandString<NetworkId>(randomUUID())
const OPERATION = brandString<NetworkOpId>(randomUUID())
const HOST: HostRecord = {
  id: remoteHostId(randomUUID()), name: 'Fixture', host: 'fixture.invalid', port: 22, username: 'runner',
  fingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', platform: 'linux', architecture: 'x64',
  authentication: { kind: 'password' }, reverseMappings: [],
}
const RESERVATION: ReserveRequest = {
  hostAccountId: ACCOUNT, networkId: NETWORK, rootId: ROOT.nodeId, opId: OPERATION, actorId: ROOT.nodeId, parentKey: ROOT.publicKey,
  rootKey: ROOT.publicKey, commandDigest: 'AAAA', childId: CHILD.nodeId, childKey: CHILD.publicKey, canonicalHome: CHILD_HOME,
  freeExceptions: [],
}
const JOIN: JoinRequest = {
  placeholder: {
    hostAccountId: ACCOUNT, networkId: NETWORK, rootId: ROOT.nodeId, instanceId: CHILD.nodeId, identityKey: CHILD.publicKey,
    canonicalHome: CHILD_HOME, parentId: ROOT.nodeId, parentKey: ROOT.publicKey, rootKey: ROOT.publicKey,
  },
  expectedLaunches: ['7:boot'], freeExceptions: [], opId: OPERATION,
}
/** A root-signed decision as the carrier would carry it; the slot port passes it through without reading it. */
const DECISION = { decision: { networkId: NETWORK }, signature: 'sig' } as unknown as SignedDecision

/** A reservation ticket the account's host service signed. */
function ticket(): ReservationTicket {
  const reservation: HostReservation = {
    reservationId: randomUUID(), networkId: NETWORK, opId: OPERATION, actorId: ROOT.nodeId, parentKey: ROOT.publicKey,
    rootId: ROOT.nodeId, rootKey: ROOT.publicKey, commandDigest: 'AAAA', childId: CHILD.nodeId, childKey: CHILD.publicKey,
    hostAccountId: ACCOUNT, canonicalHome: CHILD_HOME, runningSetDigest: 'AAAA', hostGeneration: 'boot-1', expiresAt: LATER,
  }
  return { reservation, signature: signMessage(ADMISSION.privateKeyPem, reservationMessage(reservation)) }
}

/** A carrier whose every command answers as `answer` says and leaves what it was asked behind. */
function carrier(answer: (command: string, stdin: string | undefined) => RemoteHostSshExecResult) {
  const asked: Array<{ command: string; stdin: string | undefined }> = []
  const signal = new AbortController().signal
  const connection = {
    signal, closed: Promise.resolve(), async dispose() {}, async realpath() { return '/home/runner' },
    async exec(command: string, input?: string | Buffer) {
      const stdin = input?.toString()
      asked.push({ command, stdin })
      return answer(command, stdin)
    },
  } as never as RemoteHostSshConnection
  return { asked, connection, signal }
}

/** The slot port over a carrier that answers every command as `answer` says. */
function slot(answer: Parameters<typeof carrier>[0]) {
  const wire = carrier(answer)
  const port = slotPortOf(wire.connection, HOST, HOME, RELEASE, ACCOUNT, wire.signal)
  return { ...wire, port }
}

const answerWith = (init: Partial<RemoteHostSshExecResult>): RemoteHostSshExecResult =>
  ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0, signal: null, ...init })

describe('the slot port over the carrier', () => {
  it('runs every operation as `dsh host-slot <operation>` with exactly the request its command documents', async () => {
    const minted = ticket()
    // The carrier echoes every request back, and answers a reservation with the ticket the host service signed.
    const { asked, port } = slot((command, stdin) => answerWith({
      stdout: Buffer.from(/'reserve'$/u.test(command) ? JSON.stringify(minted) : stdin ?? ''),
    }))
    await expect(port.reserve(RESERVATION)).resolves.toEqual(minted)
    await expect(port.activate(minted, DECISION)).resolves.toEqual({ ticket: minted, decision: DECISION })
    await expect(port.abort(minted)).resolves.toEqual(minted)
    await expect(port.prepareJoin(JOIN)).resolves.toEqual(JOIN)
    await expect(port.confirmJoin(DECISION)).resolves.toEqual({ decision: DECISION })
    await expect(port.release(DECISION)).resolves.toEqual({ account: ACCOUNT, decision: DECISION })
    const called = ['reserve', 'activate', 'abort', 'prepare-join', 'confirm-join', 'release'] as const
    expect(asked.map(item => item.command))
      .toEqual(called.map(operation => hostSlotCommand('linux', RELEASE, HOME, operation)))
    // The account leaves the reservation request and stands beside it; a release names its account the same way.
    expect(asked.map(item => JSON.parse(item.stdin ?? '') as unknown)).toEqual([
      { account: ACCOUNT, request: { ...RESERVATION, hostAccountId: undefined } },
      { ticket: minted, decision: DECISION },
      minted,
      JOIN,
      { decision: DECISION },
      { account: ACCOUNT, decision: DECISION },
    ])
  })

  it('turns exit code 2 into the typed refusal and every other failure into HOST_SLOT_FAILED', async () => {
    const minted = ticket()
    const refusal = { reason: 'RESERVATION_ABORTED', detail: 'the reservation is no longer pending', retry: 'never' }
    const refused = slot(() => answerWith({ stderr: Buffer.from(`${JSON.stringify(refusal)}\n`), exitCode: 2 }))
    await expect(refused.port.reserve(RESERVATION)).rejects.toMatchObject({ name: 'RemoteHostRefused', reason: 'HOST_REFUSED', rejection: refusal })
    const failure = await refused.port.abort(minted).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(RemoteHostRefused)
    expect(failure).toMatchObject({ rejection: refusal, message: 'remote-hosts: HOST_REFUSED' })
    // Exit code 2 without a well-formed record is no refusal the sequence could read.
    for (const stderr of ['', 'not json', '"DENIED"', 'null', '[]', JSON.stringify({ reason: 1, detail: 'd', retry: 'never' }),
      JSON.stringify({ reason: 'DENIED', detail: 2, retry: 'never' }), JSON.stringify({ reason: 'DENIED', detail: 'd' })]) {
      const odd = slot(() => answerWith({ stderr: Buffer.from(stderr), exitCode: 2 }))
      await expect(odd.port.abort(minted), stderr).rejects.toThrow('HOST_SLOT_FAILED')
    }
    // A refused, killed, or failed command, and one that answered nothing usable.
    const failed: RemoteHostSshExecResult[] = [
      answerWith({ stderr: Buffer.from('dsh host-slot: HOST_UNAVAILABLE (the host admission socket is unreachable)\n'), exitCode: 1 }),
      answerWith({ exitCode: null, signal: 'SIGKILL' }),
      answerWith({ exitCode: 0, signal: 'SIGTERM' }),
      answerWith({ stdout: Buffer.from('') }),
      answerWith({ stdout: Buffer.from('not json') }),
      answerWith({ stdout: Buffer.from('{} {}') }),
    ]
    for (const result of failed) {
      const wire = slot(() => result)
      await expect(wire.port.abort(minted)).rejects.toThrow('HOST_SLOT_FAILED')
      await expect(wire.port.reserve(RESERVATION)).rejects.toThrow('HOST_SLOT_FAILED')
    }
    // A reservation answer that is one JSON document but no reservation ticket binds no command.
    const odd = slot(() => answerWith({ stdout: Buffer.from(JSON.stringify({ reservation: {}, signature: 'sig' })) }))
    await expect(odd.port.reserve(RESERVATION)).rejects.toThrow('HOST_SLOT_FAILED')
    await expect(odd.port.activate(minted, DECISION)).resolves.toEqual({ reservation: {}, signature: 'sig' })
  })
})

describe('what the birth path reads and runs', () => {
  it('reads the home and the release an attached session carries, and refuses a session that lacks either', () => {
    expect(attachmentOf({ home: HOME, release: RELEASE })).toEqual({ home: HOME, release: RELEASE })
    for (const detached of [{}, { home: HOME }, { release: RELEASE }]) {
      expect(() => { attachmentOf(detached) }).toThrow('NOT_CONNECTED')
    }
  })

  it('reads the network from a governed authority for a root and a node alike, and refuses one that names no network, root, root key, or identity of its own', () => {
    const root = identity()
    const node = identity()
    const full = fakeRoot(networkOf(root, identity()), root, { controlOrigin: CONTROL_ORIGIN })
    // A root: its own identity is the root, and the root's key is its own.
    expect(rootOf(full.authority)).toEqual({
      authority: full.authority, networkId: full.state().network.networkId, rootId: root.nodeId, rootKey: root.publicKey,
      parentId: root.nodeId, controlOrigin: CONTROL_ORIGIN,
    })
    // A node: the root and its key come from the view, and the parent is the node itself; no origin reported, no member.
    const asNode = fakeRoot(networkOf(root, identity()), root, { standing: 'node', node })
    expect(rootOf(asNode.authority)).toEqual({
      authority: asNode.authority, networkId: asNode.state().network.networkId, rootId: root.nodeId, rootKey: root.publicKey,
      parentId: node.nodeId,
    })
    // One fact withheld at a time: an authority that reports none of its own identity, network, root, or the root's key.
    const { networkId: _networkId, ...noNetwork } = full.authority.view()
    const { rootId: _rootId, ...noRoot } = full.authority.view()
    const { rootKey: _rootKey, ...noKey } = full.authority.view()
    const blinded: readonly [string, RootAuthority][] = [
      ['self', { ...full.authority, self: undefined }],
      ['networkId', { ...full.authority, view: () => noNetwork }],
      ['rootId', { ...full.authority, view: () => noRoot }],
      ['rootKey', { ...full.authority, view: () => noKey }],
    ]
    for (const [withheld, authority] of blinded) {
      expect(() => rootOf(authority), withheld).toThrow('NOT_ROOT')
    }
    expect(() => rootOf(undefined)).toThrow('NOT_ROOT')
    for (const standing of ['none', 'read-only'] as const) {
      expect(() => rootOf(fakeRoot(networkOf(root, identity()), root, { standing }).authority), standing).toThrow('NOT_ROOT')
    }
  })

  it('reads the home\'s EC identity key with the shared reader and refuses a home without a usable one', async () => {
    const home = await mkdtemp(join(tmpdir(), 'remote-hosts-identity-'))
    directories.push(home)
    // No key file, a key file that is no PEM, one that holds no EC key, and one the reader cannot read at all.
    await expect(homeIdentityKey(home)).rejects.toThrow('IDENTITY_UNAVAILABLE')
    await mkdir(join(home, 'peers'), { recursive: true })
    const file = join(home, 'peers', 'identity.pem')
    await writeFile(file, 'not a pem')
    await expect(homeIdentityKey(home)).rejects.toThrow('IDENTITY_UNAVAILABLE')
    await writeFile(file, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }))
    await expect(homeIdentityKey(home)).rejects.toThrow('IDENTITY_UNAVAILABLE')
    await rm(file)
    await mkdir(file)
    await expect(homeIdentityKey(home)).rejects.toThrow('IDENTITY_UNAVAILABLE')
    await rm(file, { recursive: true })
    // The home is never given a key: nothing above left one behind.
    expect(await readIdentityKey(home)).toBeUndefined()
    await writeFile(file, ROOT.privateKeyPem)
    const key = await homeIdentityKey(home)
    expect(key.publicKey).toBe(ROOT.publicKey)
    expect(verify('sha256', Buffer.from('a message'), { key: createPublicKey(ROOT.privateKeyPem), dsaEncoding: 'ieee-p1363' },
      Buffer.from(await key.sign('a message'), 'base64url'))).toBe(true)
    // A failure that is not the reader's own refusal is no verdict on the home: it propagates for the caller to see.
    vi.mocked(readIdentityKey).mockRejectedValueOnce(new Error('a defect inside the reader'))
    await expect(homeIdentityKey(home)).rejects.toThrow('a defect inside the reader')
    vi.mocked(readIdentityKey).mockRestore()
    expect((await homeIdentityKey(home)).publicKey).toBe(ROOT.publicKey)
  })

  it('runs the deployed `dsh` of the verified release under its own Node, quoting every path and naming only the operation', () => {
    expect(hostSlotCommand('linux', RELEASE, HOME, 'reserve'))
      .toBe(`env DSH_HOME='${HOME}' NODE_OPTIONS='' NODE_PATH='' '${RELEASE}/node' '${CLI}' host-slot 'reserve'`)
    expect(hostSlotCommand('darwin', RELEASE, "/home/it's", 'prepare-join'))
      .toBe(`env DSH_HOME='/home/it'\\''s' NODE_OPTIONS='' NODE_PATH='' '${RELEASE}/node' '${CLI}' host-slot 'prepare-join'`)
    const encoded = hostSlotCommand('win32', 'C:/r', 'C:/h', 'confirm-join')
    expect(encoded).toMatch(/^powershell\.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/u)
    expect(Buffer.from(encoded.slice(encoded.lastIndexOf(' ') + 1), 'base64').toString('utf16le')).toBe(
      "$ErrorActionPreference='Stop'; $env:DSH_HOME='C:/h'; $env:NODE_OPTIONS=''; $env:NODE_PATH=''; $utf8=New-Object Text.UTF8Encoding($false);"
      + ' [Console]::InputEncoding=$utf8; [Console]::OutputEncoding=$utf8; $OutputEncoding=$utf8; $data=[Console]::In.ReadToEnd();'
      + " $data | & 'C:/r/node.exe' 'C:/r/app/node_modules/@deepseek-ai/dsh/lib/bin.js' host-slot 'confirm-join'; exit $LASTEXITCODE")
  })
})
