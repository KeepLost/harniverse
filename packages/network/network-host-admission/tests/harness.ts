/** Shared fixtures of the host admission suites: a registry over a temporary state file with a controlled clock and liveness. */
import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { freeStartMessage, signMessage, type HostAccountId, type NetworkId, type NetworkNodeId } from '@deepseek-ai/dsh-network-governance'
import { identity, type Identity } from '../../network-governance/tests/harness.ts'
import { fileHostStore, type HostStore } from '../src/state.ts'
import { CHALLENGE_TTL_MS, HostRegistry, type HostRegistryDependencies } from '../src/registry.ts'
import type { FreeInstance, Placeholder, ProcessGeneration, StartRequest } from '../src/types.ts'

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

/** The verifier's clock for every admission. */
export const NOW = 1_800_000_000_000

/** Build a registry over a fresh state file. */
export function newRig(init: { confined?: boolean; key?: Identity } = {}): Rig {
  const directory = join(tmpdir(), `host-admission-state-${randomUUID()}`, 'state.json')
  directories.push(join(directory, '..'))
  const store = fileHostStore(directory)
  const clock = { now: NOW }
  const live = new Set<number>()
  const key = init.key ?? identity()
  const deps: HostRegistryDependencies = {
    store,
    now: () => clock.now,
    confined: () => init.confined ?? true,
    hostKey: key.publicKey,
    sign: message => signMessage(key.privateKeyPem, message),
    alive: generation => live.has(generation.pid),
    systemGrants: ['/usr', '/lib'],
  }
  return { registry: new HostRegistry(deps), store, clock, live, deps }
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

/** Place an account under governance with the given free exceptions. */
export async function govern(
  rig: Rig, placeholder: Placeholder, expectedLaunches: readonly string[] = [], freeExceptions: readonly FreeInstance[] = [],
): Promise<void> {
  await rig.registry.prepareJoin(placeholder.hostAccountId, { placeholder, expectedLaunches, freeExceptions })
}
