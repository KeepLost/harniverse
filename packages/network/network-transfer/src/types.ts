/**
 * Wire, configuration, and durable-record vocabulary of the instance network transfer: plain JSON shapes shared by the
 * service, its Remote callers, the link port, the chunk route, and the storage domain.
 * @module @deepseek-ai/dsh-network-transfer/types
 */
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { NetworkAdmissionId, NetworkErrorReason, NetworkNodeId, NetworkPermit } from '@deepseek-ai/dsh-network-governance'

/** Identity of one transfer; its coordinator mints it as a random UUID. */
export type TransferId = Branded<'TransferId'>
/** Identity of one immutable object version, derived from its SHA-256. */
export type TransferObjectId = Branded<'TransferObjectId'>

/** One immutable version of an exported file, as the source pinned it. */
export interface TransferObject {
  readonly objectId: TransferObjectId
  /** Size in bytes; a zero-length object is valid. */
  readonly size: number
  /** Unpadded base64url SHA-256 of the whole object. */
  readonly sha256: string
}

/** One file of a controlled collection: the collection's configured name and the path inside its root. */
export interface ExportRef {
  readonly collection: string
  readonly path: string
}

/** Where one transfer stands at one home; `committed`, `cancelled`, and `failed` are terminal. */
export type TransferState = 'authorized' | 'copying' | 'committed' | 'cancelled' | 'failed'

/**
 * Why a transfer ended before it committed. `cancelled` and `withdrawn` name who ended it; every other reason names
 * the failure the destination or the source established.
 */
export type TransferTerminalReason =
  | 'cancelled'
  | 'withdrawn'
  | 'digest-mismatch'
  | 'source-changed'
  | 'dest-exists'
  | 'no-space'
  | 'staging-expired'
  | 'permit-refused'
  | 'copy-failed'

/** The terminal fact of one transfer that did not commit. */
export interface TransferTerminal {
  readonly reason: TransferTerminalReason
  /** Unix milliseconds of the state change. */
  readonly at: number
  /** Short non-secret context of a failure. */
  readonly detail?: string
}

/** Why a copy that is neither running nor terminal waits. */
export type TransferPauseReason = 'ticket-expired' | 'authority-unavailable' | 'source-unavailable'

/** The pause of one copy in state `authorized`. */
export interface TransferPause {
  readonly reason: TransferPauseReason
  /** Unix milliseconds of the state change. */
  readonly at: number
  /** Short non-secret context. */
  readonly detail?: string
}

/**
 * The coordinator's capability ticket. It grants exactly one object, one destination collection, and one name; each
 * end verifies the coordinator's signature, a domain-labelled digest of every field but the signature, against the key
 * its own projection pins.
 */
export interface TransferTicket {
  readonly transferId: TransferId
  readonly coordinatorId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the coordinator's identity key. */
  readonly coordinatorKey: string
  readonly sourceId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the source's pinned key. */
  readonly sourceKey: string
  readonly destId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the destination's pinned key; the chunk route verifies requests against it. */
  readonly destKey: string
  readonly object: TransferObject
  /** The source's chunk grid in bytes; every chunk request names a multiple of it. */
  readonly chunkBytes: number
  readonly exportRef: ExportRef
  readonly importCollection: string
  readonly name: string
  /** The open admissions on each end's path when the coordinator signed. */
  readonly pathAdmissionIds: { readonly source: readonly NetworkAdmissionId[]; readonly dest: readonly NetworkAdmissionId[] }
  /** The committed revision the coordinator computed the coordination on. */
  readonly revision: number
  /** Unix milliseconds; the ticket is stale once `now >= expiresAt`. */
  readonly expiresAt: number
  /** The coordinator's signature over the domain-labelled digest of every other field. */
  readonly signature: string
}

/** The receipt of one transfer: what one home stands on, and what the destination reports to the coordinator. */
export interface TransferReceipt {
  readonly transferId: TransferId
  readonly sourceId: NetworkNodeId
  readonly destId: NetworkNodeId
  readonly state: TransferState
  readonly object: TransferObject
  /** The object's size in bytes. */
  readonly size: number
  /** Unpadded base64url SHA-256 of the object. */
  readonly sha256: string
  /** Unix milliseconds of the state this receipt reports. */
  readonly at: number
  /** Why the transfer ended before it committed; present in states `cancelled` and `failed`. */
  readonly terminal?: TransferTerminal
  /** Why the copy waits; present only in state `authorized`. */
  readonly paused?: TransferPause
}

/**
 * The durable record of one transfer at one home that is a party of it; a home records a transfer only together
 * with the ticket that names it.
 */
export interface TransferRecord {
  readonly transferId: TransferId
  readonly state: TransferState
  readonly coordinatorId: NetworkNodeId
  readonly sourceId: NetworkNodeId
  readonly destId: NetworkNodeId
  readonly exportRef: ExportRef
  readonly importCollection: string
  readonly name: string
  /** The object as the source pinned it. */
  readonly object: TransferObject
  /** The chunk grid the source serves the object with. */
  readonly chunkBytes: number
  /** The coordinator's latest ticket. */
  readonly ticket: TransferTicket
  /** Present once the transfer is terminal. */
  readonly receipt?: TransferReceipt
  /** Present while the transfer waits in state `authorized`. */
  readonly paused?: TransferPause
  /** Unix milliseconds of the request. */
  readonly createdAt: number
  /** Unix milliseconds of the last state change. */
  readonly updatedAt: number
}

/** What `status` answers: the record, the bytes the destination holds, and the terminal fact derived from the receipt. */
export interface TransferStatus {
  readonly state: TransferState
  /** Bytes the destination holds for a transfer in progress, the object's size once committed, and zero elsewhere. */
  readonly receivedBytes: number
  readonly transfer: TransferRecord
  readonly terminal?: TransferTerminal
}

/** The destination's staging manifest: the persistent continuous offset and the digest of every chunk received. */
export interface TransferManifest {
  readonly transferId: TransferId
  /** The offset the destination asks for next. */
  readonly nextOffset: number
  /** Unpadded base64url SHA-256 of every chunk, in offset order. */
  readonly chunkDigests: readonly string[]
  readonly receivedBytes: number
}

/** The destination's proof of possession on one chunk request. */
export interface TransferRequestProof {
  /** Unix milliseconds; the proof is stale outside the 90-second skew window of the chunk route. */
  readonly timestamp: number
  /** Random nonce distinguishing two requests in the same millisecond. */
  readonly nonce: string
  /** Base64url IEEE-P1363 signature over the ticket digest, the offset, the timestamp, and the nonce. */
  readonly signature: string
}

/** A typed refusal as the chunk route writes it on the wire. */
export interface TransferRefusal {
  readonly reason: NetworkErrorReason
  readonly detail: string
}

/** What `request` sends. */
export interface TransferRequestInput {
  readonly sourceId: NetworkNodeId
  readonly exportRef: ExportRef
  readonly destId: NetworkNodeId
  readonly importCollection: string
  readonly name: string
}

/** Parameters of `networkTransfer/prepare`; the requester is the permit's actor. */
export interface PrepareParams {
  /** The root's `file.export` permit for the requester at the source. */
  readonly token: NetworkPermit
  readonly transferId: TransferId
  readonly exportRef: ExportRef
}

/** The answer of `networkTransfer/prepare`. */
export interface PreparedAnswer {
  readonly object: TransferObject
  /** The chunk grid the source serves this object with. */
  readonly chunkBytes: number
}

/** Parameters of `networkTransfer/reserve`; the requester is the permit's actor. */
export interface ReserveParams {
  /** The root's `file.import` permit for the requester at the destination. */
  readonly token: NetworkPermit
  readonly transferId: TransferId
  readonly object: TransferObject
  readonly importCollection: string
  readonly name: string
}

/** Parameters of `networkTransfer/authorize` and `networkTransfer/settle`, as the wire carries them. */
export interface TicketParams {
  readonly ticket: TransferTicket
}

/** Parameters of `networkTransfer/settle`. */
export interface SettleParams extends TicketParams {
  readonly receipt: TransferReceipt
}

/** Configuration of the network transfer. */
export interface NetworkTransferConfig {
  /** Harness home holding the staging root and, for a coordinator, the identity key; absent means standard `DSH_HOME` resolution. */
  readonly dshHome?: string
  /** Named controlled collections and their absolute directory roots; both exports and imports are addressed by name. Defaults to none. */
  readonly collections?: Record<string, string>
  /** The chunk grid in bytes; `4194304` by default and at most. */
  readonly chunkBytes?: number
  /** How long a ticket stays valid, in milliseconds; `600000` by default. */
  readonly ticketTtlMs?: number
  /** How long an unfinished staging survives, in milliseconds; `86400000` by default. */
  readonly stagingTtlMs?: number
  /** Where the destination stages its copies; `<dshHome>/network-transfer` by default. */
  readonly stagingRoot?: string
}
