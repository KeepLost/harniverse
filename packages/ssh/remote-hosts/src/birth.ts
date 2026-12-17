/**
 * The birth path: this home, as the root of its network, births a child instance under the account of one connected
 * remote host. SSH is only the carrier — `dsh host-slot` under that account reaches the account's host admission
 * service, which its owner-only socket directory keeps from every other account — and `enrollBirth` owns the order
 * of the two places and the outcome.
 */
import { createPrivateKey, createPublicKey, randomUUID, sign, type KeyObject } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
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
  type RootPort,
  type SignedDecision,
  type SlotPort,
  type SlotRefusal,
} from '@deepseek-ai/dsh-network-governance'
import type { RemoteHostSshConnection } from '@deepseek-ai/dsh-remote-hosts-ssh'
import { hostSlotCommand, type HostSlotOperation } from './platform.ts'
import type { HostSession } from './session.ts'
import type { CreateChildInput, HostRecord } from './types.ts'
import { RemoteHostRefused, RemoteHostsError } from './validation.ts'

/** What a birth reads of the network authority: its owner's view, the revision, the committed records, and the root's commit. */
export type RootAuthority = Pick<NetworkAuthority, 'self' | 'revision' | 'view' | 'apply' | 'recordAt'>

/** A root this home is: the authority that commits, the network it registered, and its own identity. */
export interface Root {
  readonly authority: RootAuthority
  readonly networkId: NetworkId
  readonly rootId: NetworkNodeId
}

/** This home's identity key: the public key the network pins for this instance and the signer its commands carry. */
export interface HomeIdentity {
  readonly publicKey: string
  readonly sign: (message: string) => Promise<string>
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
 * The root this home is. No birth leaves a home that registered no network, is a node of one, or serves reads only.
 * @param authority - the network authority this composition mounts, when it mounts one.
 * @returns the authority, the network, and the root identity.
 * @throws `RemoteHostsError` (`NOT_ROOT`) when this home is not the root of a network that commits.
 */
export function rootOf(authority: RootAuthority | undefined): Root {
  if (authority === undefined) throw new RemoteHostsError('NOT_ROOT')
  const status = authority.view()
  const rootId = authority.self
  if (rootId === undefined || rootId !== status.rootId) throw new RemoteHostsError('NOT_ROOT')
  if (status.mode !== 'normal') throw new RemoteHostsError('NOT_ROOT')
  /* v8 ignore next -- an authority that is a network's root names that network in the same view */
  if (status.networkId === undefined) throw new RemoteHostsError('NOT_ROOT')
  return { authority, networkId: status.networkId, rootId }
}

/**
 * This home's identity key, read only: the key the network pins for this instance and the signer its commands carry.
 * A home without a usable EC key is never given one here, because network nodes pin this key.
 * @param home - absolute Harness home directory.
 * @returns the public key and the signer.
 * @throws `RemoteHostsError` (`IDENTITY_UNAVAILABLE`) when the home carries no readable EC identity key.
 */
export async function homeIdentityKey(home: string): Promise<HomeIdentity> {
  const key = await identityKeyOf(home)
  if (key === undefined) throw new RemoteHostsError('IDENTITY_UNAVAILABLE')
  return {
    publicKey: createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64url'),
    sign: message => Promise.resolve(sign('sha256', Buffer.from(message, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')),
  }
}

/**
 * Everything one birth needs: what the root and this home supply, and what the caller decided.
 * The network, the root, the parent, the revision, and the three fresh ids come from the root and this home's identity;
 * the child, its account and home, the birth terms, and the initiation come from the caller.
 * @param root - the root this home is.
 * @param identity - this home's identity key.
 * @param input - the caller's validated request.
 * @returns the plan the birth sequence derives its command, its reservation, and its seal from.
 */
export function birthPlan(root: Root, identity: HomeIdentity, input: CreateChildInput): BirthPlan {
  return {
    networkId: root.networkId,
    rootId: root.rootId,
    rootKey: identity.publicKey,
    revision: root.authority.revision,
    opId: brandString<NetworkOpId>(randomUUID()),
    edgeId: brandString<NetworkEdgeId>(randomUUID()),
    admissionId: brandString<NetworkAdmissionId>(randomUUID()),
    parent: { nodeId: root.rootId, publicKey: identity.publicKey },
    child: { nodeId: input.childId, publicKey: input.childKey },
    hostAccountId: input.hostAccountId,
    canonicalHome: input.canonicalHome,
    basis: input.basis,
    approvals: input.approvals,
    freeExceptions: input.freeExceptions,
    initiation: input.initiation ?? callerInitiation(),
    sign: identity.sign,
    parentDeath: input.parentDeath,
  }
}

/**
 * The network root over this home's own authority.
 * `apply` answers with the record the authority committed under the receipt's revision, and a refusal passes through as
 * it came; `committed` searches the committed records for one operation id, newest first.
 * @param authority - the authority of this home, which is the root.
 * @returns the port the birth sequence submits to.
 */
export function rootPortOf(authority: RootAuthority): RootPort {
  return {
    async apply(envelope) {
      const answer = await authority.apply({ envelope })
      if (!answer.ok) return { ok: false, rejection: answer.rejection }
      const record = authority.recordAt(answer.receipt.revision)
      // A receipt without its record is a failed read, not an answer: the sequence settles it through `committed`.
      if (record === undefined) throw new Error('remote-hosts: the authority answered with a revision it holds no record for')
      return { ok: true, replayed: answer.replayed, receipt: answer.receipt, record }
    },
    committed: opId => Promise.resolve(committedOf(authority, opId)),
  }
}

/** The record the authority committed under one operation id, newest first; `undefined` when nothing did. */
function committedOf(authority: RootAuthority, opId: NetworkOpId): SignedDecision | undefined {
  for (let revision = authority.revision; revision > 0; revision--) {
    const record = authority.recordAt(revision)
    if (record !== undefined && record.decision.opId === opId) return record
  }
  return undefined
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

/** The home's EC private key, or `undefined` when the home carries none that is readable. */
async function identityKeyOf(home: string): Promise<KeyObject | undefined> {
  try {
    const key = createPrivateKey(await readFile(join(home, 'peers', 'identity.pem'), 'utf8'))
    return key.asymmetricKeyType === 'ec' ? key : undefined
  } catch {
    // Swallows the read and the parse failure only: either leaves the home without an identity key.
    return undefined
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
