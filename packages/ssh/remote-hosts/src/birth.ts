/**
 * The birth path: this home, the root of its network or a node under it, births a child instance under the account
 * of one connected remote host. SSH is only the carrier — `dsh host-slot` under that account reaches the account's
 * host admission service, which its owner-only socket directory keeps from every other account — and `enrollBirth`
 * owns the order of the two places and the outcome.
 */
import { randomUUID } from 'node:crypto'
import type { NetworkAuthority } from '@deepseek-ai/dsh-network-authority'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  callerInitiation,
  parseReservationTicket,
  type BirthPlan,
  type HostAccountId,
  type NetworkAdmissionId,
  type NetworkEdgeId,
  type NetworkId,
  type NetworkNodeId,
  type NetworkOpId,
  type ReservationTicket,
  type SlotPort,
  type SlotRefusal,
} from '@deepseek-ai/dsh-network-governance'
import { PeerError, readIdentityKey, type IdentityKey } from '@deepseek-ai/dsh-peer-protocol'
import type { RemoteHostSshConnection } from '@deepseek-ai/dsh-remote-hosts-ssh'
import { hostSlotCommand, type HostSlotOperation } from './platform.ts'
import type { HostSession } from './session.ts'
import type { CreateChildInput, HostRecord } from './types.ts'
import { RemoteHostRefused, RemoteHostsError } from './validation.ts'

/**
 * What a birth reads of the network authority: whether a network is registered here, this home's identity in it,
 * the revision it holds, its owner's view, the port that reaches the root, and the entry record a local caller's
 * command is written to before it is signed.
 */
export type RootAuthority = Pick<NetworkAuthority, 'governed' | 'self' | 'revision' | 'view' | 'rootPort' | 'recordEntry'>

/**
 * The network a birth submits into, as this home's authority reports it: the authority itself, the network and its
 * root, and this home as the parent every child it births gets.
 */
export interface Root {
  readonly authority: RootAuthority
  readonly networkId: NetworkId
  readonly rootId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the network's root, as this home pinned it: its own key for a root. */
  readonly rootKey: string
  /** This home's own identity in the network. */
  readonly parentId: NetworkNodeId
  /** The origin the root serves its control channel on; absent when the authority reports none. */
  readonly controlOrigin?: string
}

/** Where the carrier runs `dsh`: the remote home and the verified release an attached session carries. */
export interface Attachment {
  readonly home: string
  readonly release: string
}

/**
 * The remote home and the verified release an attached session carries; a session that lacks either half cannot serve a birth.
 * @param session - a reachable session.
 * @returns the home and the release the carrier runs `dsh` under.
 * @throws `RemoteHostsError` (`NOT_CONNECTED`) for a session that is not attached.
 */
export function attachmentOf(session: Pick<HostSession, 'home' | 'release'>): Attachment {
  if (session.home === undefined || session.release === undefined) throw new RemoteHostsError('NOT_CONNECTED')
  return { home: session.home, release: session.release }
}

/**
 * The network a birth submits into. No birth leaves a home that registered no network or serves reads only;
 * the root and a node alike birth, the root committing in place and the node submitting through its link.
 * @param authority - the network authority this composition mounts, when it mounts one.
 * @returns the authority, the network, the root, and this home as the parent.
 * @throws `RemoteHostsError` (`NOT_ROOT`) when no network is registered here or the network serves reads only.
 */
export function rootOf(authority: RootAuthority | undefined): Root {
  if (authority === undefined || !authority.governed) throw new RemoteHostsError('NOT_ROOT')
  const status = authority.view()
  const parentId = authority.self
  const { networkId, rootId, rootKey, controlOrigin } = status
  if (parentId === undefined || networkId === undefined || rootId === undefined || rootKey === undefined) throw new RemoteHostsError('NOT_ROOT')
  if (status.mode !== 'normal') throw new RemoteHostsError('NOT_ROOT')
  return {
    authority,
    networkId,
    rootId,
    rootKey,
    parentId,
    ...(controlOrigin === undefined ? {} : { controlOrigin }),
  }
}

/**
 * This home's identity key, read only: the key the network pins for this instance and the signer its commands carry.
 * A home without a usable EC key is never given one here, because network nodes pin this key.
 * @param home - absolute Harness home directory.
 * @returns the public key and the signer.
 * @throws `RemoteHostsError` (`IDENTITY_UNAVAILABLE`) when the home carries no readable EC identity key.
 */
export async function homeIdentityKey(home: string): Promise<IdentityKey> {
  let key: IdentityKey | undefined
  try {
    key = await readIdentityKey(home)
  } catch (error) {
    // Swallows the shared reader's own refusal only: a key it cannot read, or that is no EC key, leaves the home without one.
    if (!(error instanceof PeerError)) throw error
  }
  if (key === undefined) throw new RemoteHostsError('IDENTITY_UNAVAILABLE')
  return key
}

/**
 * Everything one birth needs: what the authority and this home supply, and what the caller decided.
 * The network, the root and its pinned key, and the revision come from the authority; the parent is this home under
 * its own identity and key; the child, its account and home, the birth terms, and the initiation come from the caller.
 * The root's control origin, when the authority reports one, travels to the host with the reservation and in no command.
 * The command is recorded in the home's entry log through the authority before the plan signs it, under the initiation
 * the plan carries.
 * @param root - the network a birth submits into.
 * @param identity - this home's identity key.
 * @param input - the caller's validated request.
 * @returns the plan the birth sequence derives its command, its reservation, and its seal from.
 */
export function birthPlan(root: Root, identity: IdentityKey, input: CreateChildInput): BirthPlan {
  const initiation = input.initiation ?? callerInitiation()
  return {
    networkId: root.networkId,
    rootId: root.rootId,
    rootKey: root.rootKey,
    revision: root.authority.revision,
    opId: brandString<NetworkOpId>(randomUUID()),
    edgeId: brandString<NetworkEdgeId>(randomUUID()),
    admissionId: brandString<NetworkAdmissionId>(randomUUID()),
    parent: { nodeId: root.parentId, publicKey: identity.publicKey },
    child: { nodeId: input.childId, publicKey: input.childKey },
    hostAccountId: input.hostAccountId,
    canonicalHome: input.canonicalHome,
    basis: input.basis,
    approvals: input.approvals,
    freeExceptions: input.freeExceptions,
    ...(root.controlOrigin === undefined ? {} : { controlOrigin: root.controlOrigin }),
    initiation,
    record: (operation, opId) => root.authority.recordEntry(operation, initiation, opId),
    sign: message => identity.sign(message),
    parentDeath: input.parentDeath,
  }
}

/**
 * The account's host admission service as a birth reaches it: the connected host runs `dsh host-slot <operation>` under
 * the target account with the request as one JSON document on stdin, and answers with one JSON document on stdout.
 * A typed refusal rejects with `RemoteHostRefused`; a call that failed, was killed, or answered nothing usable rejects
 * with `HOST_SLOT_FAILED`.
 * @param connection - the SSH connection of the host, owned by its session.
 * @param host - target host platform.
 * @param home - validated remote Harness home.
 * @param release - verified remote release directory whose Node runs the deployed `dsh`.
 * @param hostAccountId - the kernel account the slot belongs to, the one the connection already runs under.
 * @param signal - cancellation for every call.
 * @returns the port the birth sequence drives.
 */
export function slotPortOf(
  connection: RemoteHostSshConnection, host: HostRecord, home: string, release: string, hostAccountId: HostAccountId, signal: AbortSignal,
): SlotPort {
  const run = async (operation: HostSlotOperation, request: unknown): Promise<unknown> => {
    const result = await connection.exec(hostSlotCommand(host.platform, release, home, operation), JSON.stringify(request), signal)
    if (result.exitCode === 2) throw new RemoteHostRefused(refusalOf(documentIn(result.stderr)))
    if (result.exitCode !== 0 || result.signal !== null) throw new RemoteHostsError('HOST_SLOT_FAILED')
    return documentIn(result.stdout)
  }
  return {
    async reserve({ hostAccountId: account, ...request }) {
      return ticketOf(await run('reserve', { account, request }))
    },
    activate: (ticket, decision) => run('activate', { ticket, decision }),
    abort: ticket => run('abort', ticket),
    prepareJoin: request => run('prepare-join', request),
    confirmJoin: decision => run('confirm-join', { decision }),
    release: decision => run('release', { account: hostAccountId, decision }),
  }
}

/** The one JSON document a command answered; anything else carries nothing to act on. */
function documentIn(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown
  } catch {
    // Swallows the parser's error only: an answer that is not one JSON document is a failure of the carrier.
    throw new RemoteHostsError('HOST_SLOT_FAILED')
  }
}

/** The refusal a failed command printed, as the birth sequence reads it; exit code 2 without this record is no refusal. */
function refusalOf(value: unknown): SlotRefusal {
  if (typeof value === 'object' && value !== null) {
    const { reason, detail, retry } = value as Record<keyof SlotRefusal, unknown>
    if (typeof reason === 'string' && typeof detail === 'string' && typeof retry === 'string') return { reason, detail, retry }
  }
  throw new RemoteHostsError('HOST_SLOT_FAILED')
}

/** The reservation ticket a `reserve` answered, rebuilt field by field; any other answer is a failure of the carrier. */
function ticketOf(value: unknown): ReservationTicket {
  try {
    return parseReservationTicket(value)
  } catch {
    // Swallows the parser's refusal only: an answer that is not a reservation ticket binds no command.
    throw new RemoteHostsError('HOST_SLOT_FAILED')
  }
}
