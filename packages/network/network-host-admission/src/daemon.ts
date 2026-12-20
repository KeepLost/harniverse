/** The host admission service: one system process that owns the account registry and answers each account over its own socket. */
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { HostAccountId, NetworkId, NetworkOpId, SignedDecision } from '@deepseek-ai/dsh-network-governance'
import { isAlive } from './admit.ts'
import type { HostRegistration } from './admit.ts'
import { confinementAvailable, SYSTEM_GRANTS } from './landlock.ts'
import { canonicalizeWatchPath } from '@deepseek-ai/dsh-home-paths'
import { serveHost } from './protocol.ts'
import { HostRefused, HostRegistry } from './registry.ts'
import { fileHostStore, isCanonicalId } from './state.ts'
import type { FreeInstance, HostMethod, HostState, JoinRequest, Placeholder, RebindRequest, ReserveRequest, StartRequest } from './types.ts'

/** Where the service keeps its key, its state, and its sockets. */
export interface HostDaemonOptions {
  /** Owner-only directory holding the host key and the registry state. */
  readonly stateDir: string
  /** Directory under which every account gets its own socket directory. */
  readonly socketRoot: string
  /** Registration file every booting process on this machine reads. */
  readonly registration: string
  /** Accounts the service answers, as `uid:<n>`; one socket directory each. */
  readonly accounts: readonly HostAccountId[]
  /**
   * Whether this host can confine an execution domain; defaults to the Landlock launcher probe.
   * Set it only when another confinement backend already holds the account.
   */
  readonly confined?: () => boolean
}

/** A running host admission service. */
export interface HostDaemon {
  /** What the service published for every boot. */
  readonly registration: HostRegistration
  /** What the registry currently holds; diagnostics only. */
  state(): HostState
  /** Stop answering and remove every socket. */
  close(): Promise<void>
}

/**
 * Run the host admission service until the caller closes it.
 * @param options - the state directory, the socket root, the registration file, and the accounts to answer.
 * @returns the running service.
 */
export async function runHostAdmission(options: HostDaemonOptions): Promise<HostDaemon> {
  const key = await ensureHostKey(join(options.stateDir, 'host-key.pem'))
  const store = fileHostStore(join(options.stateDir, 'host-state.json'))
  const registry = new HostRegistry({
    store,
    now: Date.now,
    confined: options.confined ?? confinementAvailable,
    hostKey: key.publicKey,
    sign: key.sign,
    alive: isAlive,
    systemGrants: SYSTEM_GRANTS,
  })
  const registration: HostRegistration = {
    version: 1,
    socketRoot: options.socketRoot,
    hostKey: key.publicKey,
    generation: store.load().generation,
    accounts: [...options.accounts],
  }
  await publish(options.registration, registration)
  const server = await serveHost({
    socketRoot: options.socketRoot,
    accounts: options.accounts,
    ownerOf: hostAccountId => hostAccountId.startsWith('uid:') ? Number(hostAccountId.slice(4)) : undefined,
    dispatch: async (hostAccountId, method, params) => await dispatch(registry, hostAccountId, method, params),
  })
  return {
    registration,
    state: () => store.load(),
    close: () => server.close(),
  }
}

/** The signing key of the host, minted once and loaded thereafter. */
async function ensureHostKey(path: string): Promise<{ publicKey: string; sign: (message: string) => string }> {
  const pem = existsSync(path)
    ? readFileSync(path, 'utf8')
    : await mint(path)
  const publicKey = createPublicKey(pem)
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: message => sign('sha256', Buffer.from(message, 'utf8'), { key: pem, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
  }
}

async function mint(path: string): Promise<string> {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  await writePrivate(path, pem)
  return pem
}

async function publish(path: string, registration: HostRegistration): Promise<void> {
  await writePrivate(path, `${JSON.stringify(registration, null, 2)}\n`)
}

/** Replace one file atomically with owner-only permissions, creating its directory when absent. */
async function writePrivate(path: string, text: string): Promise<void> {
  const directory = join(path, '..')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const staging = `${path}.${process.pid.toString(36)}.tmp`
  await writeFile(staging, text, { mode: 0o600 })
  await rename(staging, path)
}

/** Route one request to the registry; a malformed parameter is an invalid request, never a default. */
async function dispatch(registry: HostRegistry, hostAccountId: HostAccountId, method: HostMethod, params: unknown): Promise<unknown> {
  switch (method) {
    case 'host.status': return await registry.view(hostAccountId)
    case 'host.running': return await registry.running(hostAccountId)
    case 'host.challenge': return await registry.challenge(hostAccountId)
    case 'host.start': return await registry.admitStart(hostAccountId, await startOf(params))
    case 'host.prepareJoin': return await registry.prepareJoin(hostAccountId, await joinOf(params))
    case 'host.reserve': return await registry.reserve(targetOf(params), await reserveOf(record(params).request))
    case 'host.abortReservation': return await registry.abortReservation(record(params).ticket)
    case 'host.activate': return await registry.activate(record(params).ticket, decisionOf(record(params).decision))
    case 'host.confirmJoin': return await registry.confirmJoin(hostAccountId, decisionOf(record(params).decision))
    case 'host.release': return await registry.release(targetOf(params), { decision: decisionOf(record(params).decision) })
    case 'host.rebind': return await registry.rebind(hostAccountId, rebindOf(params))
    case 'host.custody': return await registry.custody({ rootKey: text(record(params).rootKey), decision: decisionOf(record(params).decision) })
    case 'host.custodyRead': return registry.custodyRead(text(record(params).networkId) as NetworkId) ?? null
    case 'host.watermark': return registry.watermark(text(record(params).networkId) as NetworkId)
    default: {  await registry.observe(text(record(params).networkId) as NetworkId, whole(record(params).revision)); return }
  }
}

/** Resolve one home the way the kernel names it, so an alias never becomes a second home. */
async function canonicalHome(value: unknown): Promise<string> {
  return await canonicalizeWatchPath(text(value))
}

async function startOf(value: unknown): Promise<StartRequest> {
  const params = record(value)
  const generation = record(params.generation)
  return {
    canonicalHome: await canonicalHome(params.canonicalHome),
    generation: { pid: whole(generation.pid), bootNonce: text(generation.bootNonce), ...startIdentityOf(generation) },
    ...(params.identity === undefined ? {} : { identity: identityOf(params.identity) }),
    ...(params.freeStart === undefined ? {} : { freeStart: params.freeStart }),
    ...(params.process === undefined ? {} : { process: processOf(params.process) }),
  }
}

async function joinOf(value: unknown): Promise<JoinRequest> {
  const request = record(value)
  const placeholder = record(request.placeholder)
  const freeExceptions = await exceptionsOf(request.freeExceptions)
  if (!Array.isArray(request.expectedLaunches)) throw new HostRefused('INVALID_REQUEST', 'expectedLaunches must be an array')
  return {
    placeholder: {
      ...placeholder,
      rootId: idOf(placeholder.rootId),
      canonicalHome: await canonicalHome(placeholder.canonicalHome),
    } as unknown as Placeholder,
    expectedLaunches: request.expectedLaunches.map(id => text(id)),
    freeExceptions,
    opId: idOf(request.opId) as NetworkOpId,
  }
}

async function reserveOf(value: unknown): Promise<ReserveRequest> {
  const request = record(value)
  return {
    networkId: text(request.networkId) as ReserveRequest['networkId'],
    rootId: idOf(request.rootId) as ReserveRequest['rootId'],
    opId: text(request.opId) as ReserveRequest['opId'],
    actorId: text(request.actorId) as ReserveRequest['actorId'],
    parentKey: text(request.parentKey),
    rootKey: text(request.rootKey),
    commandDigest: text(request.commandDigest),
    childId: text(request.childId) as ReserveRequest['childId'],
    childKey: text(request.childKey),
    canonicalHome: await canonicalHome(request.canonicalHome),
    freeExceptions: await exceptionsOf(request.freeExceptions),
    // The origin is text on the wire; whether it is an origin at all is the registry's to decide.
    ...(request.controlOrigin === undefined ? {} : { controlOrigin: text(request.controlOrigin) }),
  }
}

/** The free exceptions of one request: each entry's instance, key, canonical home, and launch id. */
async function exceptionsOf(value: unknown): Promise<FreeInstance[]> {
  if (!Array.isArray(value)) throw new HostRefused('INVALID_REQUEST', 'freeExceptions must be an array')
  const freeExceptions: FreeInstance[] = []
  for (const exception of value) {
    const entry = record(exception)
    freeExceptions.push({
      instanceId: text(entry.instanceId) as FreeInstance['instanceId'],
      identityKey: text(entry.identityKey),
      canonicalHome: await canonicalHome(entry.canonicalHome),
      launchId: text(entry.launchId),
    })
  }
  return freeExceptions
}

function rebindOf(value: unknown): RebindRequest {
  const request = record(value)
  const successor = record(request.successor)
  return {
    decision: decisionOf(request.decision),
    successor: {
      networkId: idOf(successor.networkId) as NetworkId,
      rootId: idOf(successor.rootId) as RebindRequest['successor']['rootId'],
      rootKey: text(successor.rootKey),
      parentId: idOf(successor.parentId) as RebindRequest['successor']['parentId'],
      parentKey: text(successor.parentKey),
      // The origin is text on the wire; whether it is an origin at all is the registry's to decide.
      ...(successor.controlOrigin === undefined ? {} : { controlOrigin: text(successor.controlOrigin) }),
    },
    proof: decisionOf(request.proof),
  }
}

/** One root-signed decision off the wire: the record beside its signature; whether the root signed it is the registry's to verify. */
function decisionOf(value: unknown): SignedDecision {
  const signed = record(value)
  return { decision: record(signed.decision) as unknown as SignedDecision['decision'], signature: text(signed.signature) }
}

function identityOf(value: unknown): NonNullable<StartRequest['identity']> {
  const identity = record(value)
  return { instanceId: text(identity.instanceId) as NonNullable<StartRequest['identity']>['instanceId'], identityKey: text(identity.identityKey) }
}

function processOf(value: unknown): NonNullable<StartRequest['process']> {
  const origin = record(value)
  return { node: text(origin.node), anchor: text(origin.anchor), directory: text(origin.directory) }
}

function targetOf(value: unknown): HostAccountId {
  const account = text(record(value).account)
  if (!/^uid:\d+$/u.test(account)) throw new HostRefused('INVALID_REQUEST', 'the account must be a uid identifier')
  return account as HostAccountId
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HostRefused('INVALID_REQUEST', 'the parameters must be an object')
  return value as Record<string, unknown>
}

function text(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) throw new HostRefused('INVALID_REQUEST', 'a text field is missing or malformed')
  return value
}

/** One network identity or operation id off the wire: the canonical form, the only one the stored state accepts. */
function idOf(value: unknown): string {
  if (!isCanonicalId(value)) throw new HostRefused('INVALID_REQUEST', 'a network id is missing or malformed')
  return value
}

function startIdentityOf(generation: Record<string, unknown>): { startedAt?: string } {
  return generation.startedAt === undefined ? {} : { startedAt: text(generation.startedAt) }
}

function whole(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new HostRefused('INVALID_REQUEST', 'a number field is missing or malformed')
  return value as number
}
