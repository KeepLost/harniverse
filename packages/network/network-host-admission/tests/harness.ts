/**
 * Shared fixtures of the host admission suites: a registry over a temporary state file with a controlled clock and liveness,
 * and root-signed decisions built with the governance library for the trees whose host service is the registry under test.
 */
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  applyNetworkCommand,
  commandDigest,
  createNetwork,
  decisionMessage,
  freeStartMessage,
  hostOf,
  signMessage,
  type HostAccountId,
  type HostKey,
  type NetworkCommand,
  type NetworkId,
  type NetworkNodeId,
  type NetworkOpId,
  type NetworkState,
  type ReservationTicket,
  type SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import { BIRTH_ACCOUNT, admissionHost, birth, command, identity, network as rootNetwork, newOpId, signed, withHost, type Identity } from '../../network-governance/tests/harness.ts'
import { fileHostStore, type HostStore } from '../src/state.ts'
import { CHALLENGE_TTL_MS, HostRegistry, type HostRegistryDependencies } from '../src/registry.ts'
import type { FreeInstance, Placeholder, ProcessGeneration, ReserveRequest, StartRequest } from '../src/types.ts'

const directories: string[] = []

/** Remove every temporary directory. */
export async function cleanup(): Promise<void> {
  while (directories.length) await rm(directories.pop() as string, { recursive: true, force: true })
}

/** A registry whose clock and liveness the test controls. */
export interface Rig {
  readonly registry: HostRegistry
  readonly store: HostStore
  readonly clock: { now: number }
  readonly live: Set<number>
  readonly deps: HostRegistryDependencies
}

/** The verifier's clock for every admission and every root decision. */
export const NOW = 1_800_000_000_000

/**
 * Build a registry over a fresh state file.
 * The host key is the governance harness's own host service, so a tree the harness builds honors the registry's tickets.
 */
export function newRig(init: { confined?: boolean } = {}): Rig {
  const directory = join(tmpdir(), `host-admission-state-${randomUUID()}`, 'state.json')
  directories.push(join(directory, '..'))
  const store = fileHostStore(directory)
  const clock = { now: NOW }
  const live = new Set<number>()
  const host = admissionHost()
  const deps: HostRegistryDependencies = {
    store,
    now: () => clock.now,
    confined: () => init.confined ?? true,
    hostKey: host.publicKey,
    sign: message => signMessage(host.privateKeyPem, message),
    alive: generation => live.has(generation.pid),
    systemGrants: ['/usr', '/lib'],
  }
  return { registry: new HostRegistry(deps), store, clock, live, deps }
}

/** The registry over the same state file a rig already wrote, as a host service sees it after a restart. */
export function reopened(rig: Rig): HostRegistry {
  return new HostRegistry(rig.deps)
}

/** A kernel-style account id. */
export function account(uid: number): HostAccountId {
  return brandString<HostAccountId>(`uid:${String(uid)}`)
}

/** A process generation the rig's liveness can answer for. */
function generation(pid: number): ProcessGeneration {
  return { pid, startedAt: String(pid), bootNonce: `boot-${String(pid)}` }
}

/** One start request from a live process under a home. */
export function start(canonicalHome: string, pid: number, init: Partial<StartRequest> = {}): StartRequest {
  return { canonicalHome, generation: generation(pid), ...init }
}

/** The identity a home already carries. */
export function identityOf(who: Identity): NonNullable<StartRequest['identity']> {
  return { instanceId: who.nodeId, identityKey: who.publicKey }
}

/** A slot placed for `who` under a parent and a root. */
export function slotFor(
  who: Identity, parent: Identity, root: Identity, canonicalHome: string, networkId: NetworkId, hostAccountId: HostAccountId,
): Placeholder {
  return {
    hostAccountId,
    networkId,
    rootId: root.nodeId,
    instanceId: who.nodeId,
    identityKey: who.publicKey,
    canonicalHome,
    parentId: parent.nodeId,
    parentKey: parent.publicKey,
    rootKey: root.publicKey,
    since: NOW,
  }
}

/** A network id. */
export function network(): NetworkId {
  return brandString<NetworkId>(crypto.randomUUID())
}

/** Place a free instance under an account and keep it live. */
export async function freeLaunch(
  rig: Rig, hostAccountId: HostAccountId, who: Identity, canonicalHome: string, pid: number,
): Promise<FreeInstance> {
  rig.live.add(pid)
  await rig.registry.admitStart(hostAccountId, start(canonicalHome, pid, { identity: identityOf(who) }))
  return { instanceId: who.nodeId, identityKey: who.publicKey, canonicalHome, launchId: launchIdOf(pid) }
}

/** The launch id the registry records for a process. */
export function launchIdOf(pid: number): string {
  return `${String(pid)}:boot-${String(pid)}`
}

/** Sign one free-start ticket as the managed instance's parent. */
export function freeStart(
  parent: Identity,
  body: { ticketId: string; challenge: string; hostAccountId: HostAccountId; canonicalHome: string; instanceId: NetworkNodeId },
): unknown {
  const expiresAt = NOW + CHALLENGE_TTL_MS / 2
  return { ...body, expiresAt, signature: signMessage(parent.privateKeyPem, freeStartMessage({ ...body, expiresAt })) }
}

/** Place an account under governance for a join; returns the operation id of the join the slot waits on. */
export async function govern(
  rig: Rig, placeholder: Placeholder, expectedLaunches: readonly string[] = [], freeExceptions: readonly FreeInstance[] = [],
): Promise<NetworkOpId> {
  const opId = newOpId()
  await rig.registry.prepareJoin(placeholder.hostAccountId, { placeholder, expectedLaunches, freeExceptions, opId })
  return opId
}

/** A network before its first command, with the one identity that may act in it without a rule. */
export interface Tree {
  readonly root: Identity
  readonly state: NetworkState
}

/**
 * A fresh network whose root is its only actor; its owner registered the given host services,
 * or else the governance harness's own for the birth account.
 */
export function tree(hosts?: readonly HostKey[]): Tree {
  const root = identity()
  const state = hosts === undefined
    ? rootNetwork(root)
    : createNetwork({
      networkId: brandString<NetworkId>(randomUUID()), rootId: root.nodeId, rootKey: root.publicKey,
      hostAccountId: BIRTH_ACCOUNT, hosts: hosts ?? [],
    })
  return { root, state }
}

/** What one committed command left behind: the next state, and the decision signed the way the root publishes it. */
export interface Committed {
  readonly state: NetworkState
  readonly decision: SignedDecision
}

/** Commit one root-authored command against a state at its current revision, verified at `now`, and sign the decision the root produced. */
export function commit(
  state: NetworkState, root: Identity, value: NetworkCommand, reserved?: ReservationTicket, now: number = NOW,
): Committed {
  const outcome = applyNetworkCommand(state, signed(root, value, reserved), now)
  if (!outcome.ok) throw new Error(`the root refused the command: ${outcome.rejection.reason} (${outcome.rejection.detail})`)
  const decision = outcome.state.decisions.at(-1)
  if (decision === undefined) throw new Error('the committed command appended no decision')
  return { state: outcome.state, decision: { decision, signature: signMessage(root.privateKeyPem, decisionMessage(decision)) } }
}

/**
 * A birth its root authors: the tree whose host service is the one under test, the command a reservation must bind,
 * and the request that asks for it.
 */
export interface Birth {
  readonly root: Identity
  readonly child: Identity
  readonly state: NetworkState
  readonly value: NetworkCommand
  readonly request: ReserveRequest
}

/** Author a birth under an account, binding the harness host service to the account first when the tree does not know it. */
export function birthOf(base: Tree, hostAccountId: HostAccountId, freeExceptions: readonly FreeInstance[] = []): Birth {
  const { root } = base
  const child = identity()
  const state = hostOf(base.state, hostAccountId) === undefined ? withHost(base.state, hostAccountId) : base.state
  const value = command(state, root, birth(root.nodeId, child, { hostAccountId, freeExceptions }))
  const request: ReserveRequest = {
    networkId: state.network.networkId,
    rootId: root.nodeId,
    opId: value.opId,
    actorId: root.nodeId,
    parentKey: root.publicKey,
    rootKey: root.publicKey,
    commandDigest: commandDigest(value),
    childId: child.nodeId,
    childKey: child.publicKey,
    canonicalHome: '/srv/agent/new',
    freeExceptions,
  }
  return { root, child, state, value, request }
}

/** A birth whose reservation the registry holds. */
export interface ReservedBirth extends Birth {
  readonly ticket: ReservationTicket
}

/** Reserve an account for a birth its root authors, the way a parent does before it submits the command. */
export async function reservedBirth(
  rig: Rig, hostAccountId: HostAccountId, freeExceptions: readonly FreeInstance[] = [],
): Promise<ReservedBirth> {
  const birth = birthOf(tree(), hostAccountId, freeExceptions)
  return { ...birth, ticket: await rig.registry.reserve(hostAccountId, birth.request) }
}

/** The root's signed decision committing a birth against the ticket the host issued for it. */
export function commitBirth(birth: ReservedBirth, now: number = NOW): SignedDecision {
  return commit(birth.state, birth.root, birth.value, birth.ticket, now).decision
}
