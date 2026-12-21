/** Host account admission vocabulary: what the host service durably holds and what a booting process asks of it. */
import type { HostAccountId, HostReservation, NetworkId, NetworkNodeId, NetworkOpId, SignedDecision } from '@deepseek-ai/dsh-network-governance'

export type { HostAccountId, NetworkId }

/** Closed host refusals; a refused start never boots. */
export type HostRefusal =
  | 'INVALID_REQUEST'
  | 'INVALID_PROOF'
  | 'HOST_UNAVAILABLE'
  | 'HOST_NOT_ENFORCED'
  | 'HOST_STATE_CHANGED'
  | 'FREE_INSTANCE_CONFLICT'
  | 'ALREADY_PLACEHELD'
  | 'NOT_PLACEHELD'
  | 'IDENTITY_MISMATCH'
  | 'RESERVATION_ABORTED'
  | 'EXPIRED'
  | 'DENIED'

/** What the author of a refused request may do next. */
export type HostRetry = 'never' | 'refresh' | 'reconnect' | 'afterApproval'

/** A typed refusal with no secret material. */
export interface HostRejection {
  readonly reason: HostRefusal
  readonly detail: string
  readonly retry: HostRetry
}

/** The process generation of one launch: a kernel pid with the start identity that makes a reused pid visible. */
export interface ProcessGeneration {
  readonly pid: number
  /** Kernel start time of the pid where the host can read it; absent where it cannot. */
  readonly startedAt?: string
  /** Random nonce this process generated at boot. */
  readonly bootNonce: string
}

/** One free instance running under an account. */
export interface FreeInstance {
  readonly instanceId: NetworkNodeId
  readonly identityKey: string
  readonly canonicalHome: string
  readonly launchId: string
}

/** The account's one governed slot: the identity that stands under a parent and keeps the account from going free. */
export interface Placeholder {
  readonly hostAccountId: HostAccountId
  readonly networkId: NetworkId
  /** The network's root identity. */
  readonly rootId: NetworkNodeId
  readonly instanceId: NetworkNodeId
  readonly identityKey: string
  readonly canonicalHome: string
  /** The node whose child the managed instance is. */
  readonly parentId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the parent's key; only it may admit a free start. */
  readonly parentKey: string
  /** Base64url DER SubjectPublicKeyInfo of the network's root. */
  readonly rootKey: string
  readonly since: number
  /**
   * The origin the network's root serves its control channel on, as the instance that placed the slot knew it;
   * absent when that instance knew none.
   */
  readonly controlOrigin?: string
  /**
   * The root-signed decision that activated this slot or confirmed its join; the identity's enrollment credential.
   * Absent while the slot waits on a join the root has not committed.
   */
  readonly admission?: SignedDecision
}

/** What the host holds about one OS account. */
export interface AccountRecord {
  readonly hostAccountId: HostAccountId
  /** The account's governed slot; absent while the account is free. */
  readonly placeholder?: Placeholder
  /**
   * The join the slot waits on: the `child.join` operation the slot was placed for, and whether the host saw the root commit it.
   * A slot born from a reservation carries none.
   */
  readonly join?: { readonly opId: NetworkOpId; readonly confirmed: boolean }
  /** Whether this account may start only with the governance provider composed. */
  readonly requiredGovernance: boolean
  /** Standing free exceptions, by instance id. */
  readonly exceptions: readonly NetworkNodeId[]
  /**
   * The sealed record that released this account's last slot: the abort of a join or a merge the root never committed.
   * A root that froze itself for a merge reads it to learn the merge was cancelled.
   */
  readonly terminated?: { readonly opId: NetworkOpId; readonly decision: SignedDecision }
}

/** One launch the host admitted. */
export interface LaunchRecord {
  readonly launchId: string
  readonly hostAccountId: HostAccountId
  readonly instanceId?: NetworkNodeId
  readonly identityKey?: string
  readonly canonicalHome: string
  readonly generation: ProcessGeneration
  readonly kind: 'free' | 'exception' | 'managed'
  readonly startedAt: number
}

/** One reserved birth slot. */
export interface ReservationRecord {
  readonly reservation: HostReservation
  /** The free instances the same approval keeps running under the reserved account. */
  readonly exceptions: readonly FreeInstance[]
  /** The origin the network's root serves its control channel on, as the reservation named it; the slot it activates carries it. */
  readonly controlOrigin?: string
  readonly state: 'pending' | 'aborted' | 'activated'
  readonly createdAt: number
}

/** One host-issued free-start challenge. */
export interface ChallengeRecord {
  readonly challenge: string
  readonly expiresAt: number
  /** The launch that redeemed the challenge; set once, never cleared. */
  readonly redeemedBy?: string
}

/** The whole durable state of one host installation. */
export interface HostState {
  readonly version: 1
  /** Generation of the host service that last wrote this state. */
  readonly generation: string
  readonly accounts: Readonly<Record<string, AccountRecord>>
  readonly launches: Readonly<Record<string, LaunchRecord>>
  readonly reservations: Readonly<Record<string, ReservationRecord>>
  readonly challenges: Readonly<Record<string, ChallengeRecord>>
  /** Highest network revision the host has seen, by network id. */
  readonly watermarks: Readonly<Record<string, number>>
  /**
   * Disposal lists this host keeps for destroyed roots, by network id: the root handed its signed destruction
   * decision over before it stopped, so an offline child can still fetch it later.
   */
  readonly custody?: Readonly<Record<string, SignedDecision>>
}

/**
 * A request to move this account's slot to another network: the old root's signed decision that cut the subtree
 * loose or handed it over, the new domain as the requester knows it, and the new root's signed record that admits
 * the instance there.
 */
export interface RebindRequest {
  /** The old domain's root-signed `edge.ended`, `node.destroyed`, or `subtree.succeeded` decision. */
  readonly decision: SignedDecision
  /** The new domain: its network, its root, the instance's new parent, and the origin the new root serves on. */
  readonly successor: {
    readonly networkId: NetworkId
    readonly rootId: NetworkNodeId
    readonly rootKey: string
    readonly parentId: NetworkNodeId
    readonly parentKey: string
    readonly controlOrigin?: string
  }
  /** The new root's signed `subtree.adopted` or `subtree.joined` record naming this instance. */
  readonly proof: SignedDecision
}

/** A destroyed root's hand-over: the disposal list the host keeps for its children. */
export interface CustodyRequest {
  /** Base64url SPKI key of the destroyed root, which must have signed the decision. */
  readonly rootKey: string
  /** The root-signed `node.destroyed` decision. */
  readonly decision: SignedDecision
}

/** An execution domain the official entry confines itself to before any plugin mounts. */
export interface ExecutionDomain {
  readonly kind: 'landlock'
  readonly readOnly: readonly string[]
  readonly readWrite: readonly string[]
}

/** What a booting process reports about itself. */
export interface StartRequest {
  readonly canonicalHome: string
  /** The home's existing identity, when it has one; a start never mints one here. */
  readonly identity?: { readonly instanceId: NetworkNodeId; readonly identityKey: string }
  readonly generation: ProcessGeneration
  /** A free-start ticket, when the account is governed and this launch is an exception. */
  readonly freeStart?: unknown
  /** Where the process runs from, for the execution domain's grants. */
  readonly process?: { readonly node: string; readonly anchor: string; readonly directory: string }
}

/** Whether and how a start may proceed. */
export type StartVerdict =
  | { readonly kind: 'free'; readonly launchId: string }
  | { readonly kind: 'exception'; readonly launchId: string; readonly executionDomain: ExecutionDomain }
  | { readonly kind: 'managed'; readonly placeholder: Placeholder; readonly executionDomain: ExecutionDomain }

/** A request to place an account under governance. */
export interface JoinRequest {
  readonly placeholder: Placeholder
  /** Launch ids of every free instance the requester saw under the account. */
  readonly expectedLaunches: readonly string[]
  /** The free instances the same approval keeps running. */
  readonly freeExceptions: readonly FreeInstance[]
  /** The `child.join` command the requester submits once the slot is placed; the slot stays unconfirmed until the root commits it. */
  readonly opId: NetworkOpId
}

/** A request to reserve an account slot for a birth that has not committed at the root. */
export interface ReserveRequest {
  readonly networkId: NetworkId
  /** The network's root identity. */
  readonly rootId: NetworkNodeId
  readonly opId: HostReservation['opId']
  readonly actorId: NetworkNodeId
  /** Base64url SPKI key of the parent that submits the birth. */
  readonly parentKey: string
  /** Base64url SPKI key of the network's root. */
  readonly rootKey: string
  readonly commandDigest: string
  readonly childId: NetworkNodeId
  readonly childKey: string
  readonly canonicalHome: string
  /** The free instances the same approval keeps running under the account. */
  readonly freeExceptions: readonly FreeInstance[]
  /**
   * The origin the network's root serves its control channel on, as the reserving instance knows it;
   * absent when that instance knows none. The host keeps it beside the reservation and the activated slot carries it.
   */
  readonly controlOrigin?: string
}

/**
 * A request to release the account's slot: the root ended the relation, destroyed the identity,
 * or aborted the join an unconfirmed slot waits on.
 */
export interface ReleaseRequest {
  readonly decision: SignedDecision
}

/** The owner's view of what the host holds for one account. */
export interface AccountView {
  readonly account: AccountRecord
  readonly launches: readonly LaunchRecord[]
  readonly reservations: readonly ReservationRecord[]
}

/** Every method the host service answers; a booting process uses `start`, the rest belong to admitted instances and the owner. */
export type HostMethod =
  | 'host.status'
  | 'host.running'
  | 'host.start'
  | 'host.prepareJoin'
  | 'host.reserve'
  | 'host.abortReservation'
  | 'host.activate'
  | 'host.confirmJoin'
  | 'host.challenge'
  | 'host.release'
  | 'host.rebind'
  | 'host.custody'
  | 'host.custodyRead'
  | 'host.watermark'
  | 'host.observe'

/** One request on the wire. */
export interface HostRequest {
  readonly id: number
  readonly method: HostMethod
  readonly params: unknown
}

/** One answer on the wire. */
export type HostResponse =
  | { readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly id: number; readonly ok: false; readonly rejection: HostRejection }
