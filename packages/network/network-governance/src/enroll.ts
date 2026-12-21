/**
 * The two-place enrollment of one instance as pure sequences over injected ports: the account's host admission service
 * holds the slot while the network root commits the decision, and the host honors only the root-signed record.
 */
import { commandDigest, commandMessage } from './proof.ts'
import type {
  AccountException,
  ApprovalProof,
  HostAccountId,
  Initiation,
  NetworkAdmissionId,
  NetworkCommand,
  NetworkEdgeId,
  NetworkEnvelope,
  NetworkId,
  NetworkNodeId,
  NetworkOpId,
  NetworkOperation,
  NetworkReceipt,
  NetworkRejection,
  ReservationTicket,
  RuleBasis,
  SignedDecision,
  SubtreeJoinOperation,
  SubtreeSnapshot,
} from './types.ts'

/** The network root as an enrollment reaches it. */
export interface RootPort {
  /** Submit one signed envelope; a transport failure rejects the promise. */
  apply(envelope: NetworkEnvelope): Promise<RootAnswer>
  /** The record committed under one operation id, or `undefined` when nothing did. */
  committed(opId: NetworkOpId): Promise<SignedDecision | undefined>
}

/** The root's answer to one envelope: the committed record beside its original receipt, or the typed rejection. */
export type RootAnswer =
  | { readonly ok: true; readonly replayed: boolean; readonly receipt: NetworkReceipt; readonly record: SignedDecision }
  | { readonly ok: false; readonly rejection: NetworkRejection }

/** The typed refusal of one host admission call, exactly as the host service reported it. */
export interface SlotRefusal {
  /** The host service's closed refusal reason. */
  readonly reason: string
  /** Short non-secret context. */
  readonly detail: string
  /** What the author may do next. */
  readonly retry: string
}

/** A request to reserve one account's slot for a birth that has not committed at the root; the ticket binds the exact command. */
export interface ReserveRequest {
  /** The account the new identity will run under. */
  readonly hostAccountId: HostAccountId
  readonly networkId: NetworkId
  /** The network's root identity. */
  readonly rootId: NetworkNodeId
  readonly opId: NetworkOpId
  /** The node that will submit the birth. */
  readonly actorId: NetworkNodeId
  /** Base64url SPKI key of the parent that submits the birth. */
  readonly parentKey: string
  /** Base64url SPKI key of the network's root. */
  readonly rootKey: string
  /** Digest of the exact command the reservation covers. */
  readonly commandDigest: string
  readonly childId: NetworkNodeId
  /** Base64url SPKI key of the new identity. */
  readonly childKey: string
  /** Canonical home the host reserves for the new identity. */
  readonly canonicalHome: string
  /** The free instances the same approval keeps running under the account. */
  readonly freeExceptions: readonly AccountException[]
  /**
   * The origin the network's root serves its control channel on, as the instance that reserves knows it;
   * the host keeps it beside the reservation. Absent when that instance knows none.
   */
  readonly controlOrigin?: string
}

/** A request to place one account under governance for a join; the slot waits on that join until the root commits it. */
export interface JoinRequest {
  /** The slot the account will hold; the host service stamps the time itself, so the request carries no `since`. */
  readonly placeholder: {
    readonly hostAccountId: HostAccountId
    readonly networkId: NetworkId
    /** The network's root identity. */
    readonly rootId: NetworkNodeId
    readonly instanceId: NetworkNodeId
    /** Base64url SPKI key of the joining identity. */
    readonly identityKey: string
    readonly canonicalHome: string
    /** The node whose child the joining identity becomes. */
    readonly parentId: NetworkNodeId
    /** Base64url SPKI key of the parent. */
    readonly parentKey: string
    /** Base64url SPKI key of the network's root. */
    readonly rootKey: string
    /**
     * The origin the network's root serves its control channel on, as the instance that places the slot knows it;
     * the host keeps it with the slot. Absent when that instance knows none.
     */
    readonly controlOrigin?: string
  }
  /** Launch ids of every free instance the requester saw under the account. */
  readonly expectedLaunches: readonly string[]
  /** The free instances the same approval keeps running. */
  readonly freeExceptions: readonly AccountException[]
  /** The `child.join` command the requester submits once the slot is placed. */
  readonly opId: NetworkOpId
}

/**
 * The account's host admission service as an enrollment reaches it.
 * A host refusal rejects the promise with a {@link SlotRefusal}, or with an error that exposes it as `rejection`;
 * every other rejection is a transport failure of the service.
 */
export interface SlotPort {
  /** Reserve the account's slot for a birth that has not committed, and answer the ticket binding the command's digest. */
  reserve(request: ReserveRequest): Promise<ReservationTicket>
  /** Turn a pending reservation into the account's slot against the root-signed decision that committed the birth. */
  activate(ticket: ReservationTicket, decision: SignedDecision): Promise<unknown>
  /** Abort a pending reservation; a later activation with the same ticket is refused. */
  abort(ticket: ReservationTicket): Promise<unknown>
  /** Place the account under governance for a join; the slot waits on that join until it is confirmed. */
  prepareJoin(request: JoinRequest): Promise<unknown>
  /** Mark the placed slot as joined against the root-signed decision that committed its join. */
  confirmJoin(decision: SignedDecision): Promise<unknown>
  /** Release the placed slot against the root-signed decision that ended its relation or aborted its unconfirmed join. */
  release(decision: SignedDecision): Promise<unknown>
}

/** One endpoint of the edge an enrollment opens. */
interface Endpoint {
  readonly nodeId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the instance's P-256 key. */
  readonly publicKey: string
}

/**
 * What a birth and a join share.
 * A sequence derives its command, its request to the host, and the seal of a refused operation id from these fields alone.
 */
interface EnrollmentPlan {
  readonly networkId: NetworkId
  /** The network's root identity. */
  readonly rootId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the network's root. */
  readonly rootKey: string
  /** Revision the author read before planning; the command carries it, and a mismatch is answered as stale. */
  readonly revision: number
  /** Client-minted idempotency key of the command, and of the seal when the root refuses it. */
  readonly opId: NetworkOpId
  readonly edgeId: NetworkEdgeId
  readonly admissionId: NetworkAdmissionId
  /** The node whose child the other endpoint becomes. */
  readonly parent: Endpoint
  /** The node that becomes the child. */
  readonly child: Endpoint
  /** The account the child runs under. */
  readonly hostAccountId: HostAccountId
  /** Canonical home the child runs under. */
  readonly canonicalHome: string
  /** The rule the parent rests on, or `root`. */
  readonly basis: RuleBasis
  readonly approvals: readonly ApprovalProof[]
  /** Free instances the same approval keeps running under the account; the command carries them and the host checks them. */
  readonly freeExceptions: readonly AccountException[]
  /**
   * The origin the network's root serves its control channel on, as the author knows it;
   * the request to the host carries it, the command never does.
   */
  readonly controlOrigin?: string
  /**
   * How the command entered the signing instance, captured by the caller at its trusted entry right before;
   * never read from the wire.
   */
  readonly initiation: Initiation
  /**
   * Called with the derived operation before the command is signed; a rejection ends the sequence before any slot is
   * held.
   */
  readonly record?: (operation: NetworkOperation, opId: NetworkOpId) => Promise<void>
  /** Signs one message with the identity key of the node that authors the command. */
  readonly sign: (message: string) => Promise<string>
}

/** Everything the birth sequence needs. */
export interface BirthPlan extends EnrollmentPlan {
  /** What happens to the child when its parent identity is destroyed; a born edge never detaches. */
  readonly parentDeath: 'survive' | 'cascade'
}

/** Everything the join sequence needs. */
export interface JoinPlan extends EnrollmentPlan {
  /** The endpoint that signs the command; the other endpoint consents. */
  readonly signer: 'parent' | 'child'
  /** The consent of the endpoint that does not sign the command. */
  readonly consent: ApprovalProof
  /** Launch ids of every free instance the requester saw under the account; the host refuses when the set moved. */
  readonly expectedLaunches: readonly string[]
}

/**
 * How one birth ended.
 * `born`: the account is governed by the new identity.
 * `committed`: the network holds the birth but the host refused to activate the slot.
 * `refused`: the root refused the command; `sealed` says whether its operation id was sealed afterwards.
 * `stale`: the author read an older revision and the reservation is released; `observedRevision` is the revision the
 * root reported, when its rejection named one.
 * `unknown`: the root could not be asked whether it committed, so the reservation stays.
 */
export type BirthResult =
  | { readonly kind: 'born'; readonly receipt: NetworkReceipt; readonly record: SignedDecision }
  | { readonly kind: 'committed'; readonly record: SignedDecision; readonly refusal: SlotRefusal }
  | { readonly kind: 'refused'; readonly rejection: NetworkRejection; readonly sealed: boolean }
  | { readonly kind: 'stale'; readonly observedRevision: number | undefined }
  | { readonly kind: 'unknown'; readonly committed: false }

/**
 * How one join ended.
 * `joined`: the slot is confirmed.
 * `committed`: the network holds the join but the host refused to confirm the slot.
 * `refused`: the root refused the command; `released` says whether the host took the placed slot back afterwards.
 * `stale`: the author read an older revision, reported as the root gave it; the slot was released the same way.
 * `unknown`: the root could not be asked whether it committed, and the slot stays.
 */
export type JoinResult =
  | { readonly kind: 'joined'; readonly receipt: NetworkReceipt; readonly record: SignedDecision }
  | { readonly kind: 'committed'; readonly record: SignedDecision; readonly refusal: SlotRefusal }
  | { readonly kind: 'refused'; readonly rejection: NetworkRejection; readonly released: boolean }
  | { readonly kind: 'stale'; readonly observedRevision: number | undefined }
  | { readonly kind: 'unknown'; readonly committed: false }

/**
 * The initiation of a local caller outside any agent run.
 * @returns the caller entry, carrying no session position.
 */
export function callerInitiation(): Initiation {
  return { entry: 'caller' }
}

/**
 * Enroll a birth across its two places, in this order: the host reserves the account's slot, the root commits the
 * `child.create` decision against that reservation, and the host activates the slot only against the root-signed record.
 * The order is the contract.
 * - A transport failure of the submission is settled by the root's record of the operation id: a record continues to the
 *   activation, none answers `unknown` and releases nothing.
 * - `STALE_REVISION` releases the reservation and seals nothing.
 * - Any other refusal seals the operation id under the same actor first and releases the reservation afterwards.
 * - A committed birth whose activation the host refused is answered as `committed` for the caller to finish.
 * The plan's `record`, where it carries one, is handed the derived operation under the plan's operation id before
 * anything is signed; its rejection ends the sequence with no answer, nothing signed, and no slot held.
 * A rejected `reserve`, `sign`, or `abort` call, and an `activate` rejection that is not a typed host refusal,
 * reject this promise with no answer.
 * @param root - the network root.
 * @param slot - the host admission service of the account the child will run under.
 * @param plan - everything the birth needs; the sequence derives the command, the reservation request, and the seal.
 * @returns how the birth ended.
 */
export async function enrollBirth(root: RootPort, slot: SlotPort, plan: BirthPlan): Promise<BirthResult> {
  const { parent, child } = plan
  const command = commandOf(plan, parent.nodeId, {
    type: 'child.create',
    edgeId: plan.edgeId,
    admissionId: plan.admissionId,
    parent: parent.nodeId,
    child: child.nodeId,
    childKey: child.publicKey,
    hostAccountId: plan.hostAccountId,
    parentDeath: plan.parentDeath,
    basis: plan.basis,
    approvals: plan.approvals,
    freeExceptions: plan.freeExceptions,
  })
  // The record precedes the signature and the reservation: an entry the log cannot hold signs nothing and holds no slot.
  await plan.record?.(command.operation, plan.opId)
  // The signature precedes the reservation: a key that cannot sign must leave no slot held.
  const proof = { signature: await plan.sign(commandMessage(command)) }
  const ticket = await slot.reserve({
    hostAccountId: plan.hostAccountId,
    networkId: plan.networkId,
    rootId: plan.rootId,
    opId: plan.opId,
    actorId: parent.nodeId,
    parentKey: parent.publicKey,
    rootKey: plan.rootKey,
    commandDigest: commandDigest(command),
    childId: child.nodeId,
    childKey: child.publicKey,
    canonicalHome: plan.canonicalHome,
    freeExceptions: plan.freeExceptions,
    ...(plan.controlOrigin === undefined ? {} : { controlOrigin: plan.controlOrigin }),
  })
  const submission = await submit(root, {
    command,
    proof,
    reservation: ticket,
  })
  if (submission.kind === 'unknown') return { kind: 'unknown', committed: false }
  if (submission.kind === 'refused') {
    const { rejection } = submission
    if (rejection.reason === 'STALE_REVISION') {
      await slot.abort(ticket)
      return { kind: 'stale', observedRevision: rejection.observedRevision }
    }
    const sealed = await seal(root, plan, parent.nodeId, rejection)
    await slot.abort(ticket)
    return { kind: 'refused', rejection, sealed: sealed !== undefined }
  }
  const { receipt, record } = submission
  const refusal = await refusedBy(() => slot.activate(ticket, record))
  return refusal === undefined ? { kind: 'born', receipt, record } : { kind: 'committed', record, refusal }
}

/**
 * Enroll a join across its two places, in this order: the host places the account under governance, the root commits the
 * `child.join` decision, and the host confirms the slot only against the root-signed record.
 * The account is governed from the first step on, and the order is the contract.
 * - A transport failure of the submission is settled by the root's record of the operation id: a record continues to the
 *   confirmation, none answers `unknown` and leaves the slot placed.
 * - Every refusal seals the operation id under the same actor and hands the sealed record to the host, so the account
 *   stops being governed with nowhere to belong; only the `refused` answer reports whether the host took the release.
 * - A committed join whose confirmation the host refused is answered as `committed` for the caller to finish.
 * The plan's `record`, where it carries one, is handed the derived operation under the plan's operation id before
 * anything is signed; its rejection ends the sequence with no answer, nothing signed, and no slot placed.
 * A rejected `prepareJoin` or `sign` call, and a `confirmJoin` rejection that is not a typed host refusal,
 * reject this promise with no answer.
 * @param root - the network root.
 * @param slot - the host admission service of the account the joining identity runs under.
 * @param plan - everything the join needs; the sequence derives the command, the slot request, and the seal.
 * @returns how the join ended.
 */
export async function enrollJoin(root: RootPort, slot: SlotPort, plan: JoinPlan): Promise<JoinResult> {
  const { parent, child } = plan
  const actor = plan.signer === 'parent' ? parent : child
  return await enroll(root, slot, plan, plan.expectedLaunches, actor.nodeId, {
    type: 'child.join',
    edgeId: plan.edgeId,
    admissionId: plan.admissionId,
    parent: parent.nodeId,
    child: child.nodeId,
    childKey: child.publicKey,
    hostAccountId: plan.hostAccountId,
    basis: plan.basis,
    consent: plan.consent,
    approvals: plan.approvals,
    freeExceptions: plan.freeExceptions,
  })
}

/**
 * Place one account under governance for a join, commit the operation at the root, and confirm the slot: the shared
 * two-place sequence of a join and a merge. Every refusal seals the operation id and hands the sealed record to the
 * host, so the account stops being governed with nowhere to belong. The plan's `record`, where it carries one, is
 * handed the operation before the command is signed.
 * @param root - the network root.
 * @param slot - the host admission service of the joining identity's account.
 * @param plan - the enrollment whose child, host, and operation ids this sequence places.
 * @param expectedLaunches - the free launches the requester saw under the account; empty for a merge, whose account a root kept.
 * @param actorId - the node that signs the command.
 * @param operation - the join or the merge the command carries.
 * @returns how the enrollment ended.
 */
async function enroll(
  root: RootPort, slot: SlotPort, plan: EnrollmentPlan, expectedLaunches: readonly string[], actorId: NetworkNodeId,
  operation: NetworkOperation,
): Promise<JoinResult> {
  const { parent, child } = plan
  const command = commandOf(plan, actorId, operation)
  // The record precedes the signature and the slot: an entry the log cannot hold signs nothing and governs no account.
  await plan.record?.(operation, plan.opId)
  // The signature precedes the slot: a key that cannot sign must leave no account governed.
  const signedProof = { signature: await plan.sign(commandMessage(command)) }
  await slot.prepareJoin({
    placeholder: {
      hostAccountId: plan.hostAccountId,
      networkId: plan.networkId,
      rootId: plan.rootId,
      instanceId: child.nodeId,
      identityKey: child.publicKey,
      canonicalHome: plan.canonicalHome,
      parentId: parent.nodeId,
      parentKey: parent.publicKey,
      rootKey: plan.rootKey,
      ...(plan.controlOrigin === undefined ? {} : { controlOrigin: plan.controlOrigin }),
    },
    expectedLaunches,
    freeExceptions: plan.freeExceptions,
    opId: plan.opId,
  })
  const submission = await submit(root, { command, proof: signedProof })
  if (submission.kind === 'unknown') return { kind: 'unknown', committed: false }
  if (submission.kind === 'refused') {
    const { rejection } = submission
    const released = await releaseSlot(root, slot, plan, actorId, rejection)
    return rejection.reason === 'STALE_REVISION'
      ? { kind: 'stale', observedRevision: rejection.observedRevision }
      : { kind: 'refused', rejection, released }
  }
  const { receipt, record } = submission
  const refusal = await refusedBy(() => slot.confirmJoin(record))
  return refusal === undefined ? { kind: 'joined', receipt, record } : { kind: 'committed', record, refusal }
}

/** The root of one tree handing its whole tree over to another network, as the joining parent receives it. */
export interface SubtreeHandover {
  /** The network the tree leaves. */
  readonly networkId: NetworkId
  /** The handing-over root, which becomes the child of the joining parent. */
  readonly rootId: NetworkNodeId
  /** Base64url DER SubjectPublicKeyInfo of the handing-over root's key. */
  readonly rootKey: string
  /** Digest of the whole tree; the snapshot must carry exactly it. */
  readonly digest: string
  /** The operation id the joining parent commits the merge under. */
  readonly opId: NetworkOpId
  /** Unix milliseconds; the consent is stale once `now >= expiresAt`. */
  readonly expiresAt: number
  /** The handing-over root's signature over {@link subtreeHandoverMessage}. */
  readonly consent: ApprovalProof
  /** The whole tree as its root signed it over. */
  readonly snapshot: SubtreeSnapshot
}

/** Everything the joining parent's side of a merge needs. */
export interface MergePlan extends EnrollmentPlan {
  /** The handing-over root's consent and the tree it hands over; the parent is the signer. */
  readonly handover: SubtreeHandover
}

/**
 * How one merge ended for the joining parent.
 * `merged`: the slot of the old root's account is confirmed.
 * `committed`: the network holds the merge but the host refused to confirm the slot.
 * `refused`: the root refused the command; `released` says whether the host took the placed slot back.
 * `stale`: the author read an older revision, as the root reported it.
 * `unknown`: the root could not be asked whether it committed, and the slot stays.
 */
export type MergeResult =
  | { readonly kind: 'merged'; readonly receipt: NetworkReceipt; readonly record: SignedDecision }
  | { readonly kind: 'committed'; readonly record: SignedDecision; readonly refusal: SlotRefusal }
  | { readonly kind: 'refused'; readonly rejection: NetworkRejection; readonly released: boolean }
  | { readonly kind: 'stale'; readonly observedRevision: number | undefined }
  | { readonly kind: 'unknown'; readonly committed: false }

/**
 * Merge one whole tree into this network across its two places, in the order a join takes: the host places the old
 * root's account under governance, the root commits the `subtree.join` decision the handing-over root consented to,
 * and the host confirms the slot only against the root-signed record. The old domain froze itself beforehand, so
 * nothing there signs while the merge is pending.
 * A refused merge seals its operation id and hands the sealed record to the host, which the old root reads as the
 * explicit termination that lets it unfreeze.
 * @param root - the network root.
 * @param slot - the host admission service of the old root's account.
 * @param plan - everything the merge needs; the sequence derives the command, the slot request, and the seal.
 * @returns how the merge ended.
 */
export async function enrollMerge(root: RootPort, slot: SlotPort, plan: MergePlan): Promise<MergeResult> {
  const { parent, child, handover } = plan
  const operation: SubtreeJoinOperation = {
    type: 'subtree.join',
    edgeId: plan.edgeId,
    admissionId: plan.admissionId,
    parent: parent.nodeId,
    child: child.nodeId,
    childKey: child.publicKey,
    hostAccountId: plan.hostAccountId,
    basis: plan.basis,
    consent: handover.consent,
    approvals: plan.approvals,
    freeExceptions: plan.freeExceptions,
    snapshot: handover.snapshot,
  }
  const result = await enroll(root, slot, plan, [], parent.nodeId, operation)
  return result.kind === 'joined' ? { kind: 'merged', receipt: result.receipt, record: result.record } : result
}

/** One command of an enrollment: the fields the plan fixes, around its operation. */
function commandOf(
  plan: EnrollmentPlan, actorId: NetworkNodeId, operation: NetworkOperation, expectedRevision: number = plan.revision,
): NetworkCommand {
  return {
    v: 1,
    networkId: plan.networkId,
    opId: plan.opId,
    expectedRevision,
    actorId,
    audience: plan.networkId,
    initiation: plan.initiation,
    operation,
  }
}

/** The original receipt of one committed decision; a replay returns the same values. */
function receiptOf(record: SignedDecision): NetworkReceipt {
  return { opId: record.decision.opId, revision: record.decision.revision, affectedIds: record.decision.affectedIds }
}

/** What the root did with one submitted enrollment. */
type Submission =
  | { readonly kind: 'committed'; readonly receipt: NetworkReceipt; readonly record: SignedDecision }
  | { readonly kind: 'refused'; readonly rejection: NetworkRejection }
  | { readonly kind: 'unknown' }

/**
 * Submit one signed enrollment. A transport failure is settled by the root's own record of the operation id.
 * @param root - the network root.
 * @param envelope - the signed enrollment.
 * @returns the commitment, the rejection, or `unknown` when the root holds no record or could not be asked.
 */
async function submit(root: RootPort, envelope: NetworkEnvelope): Promise<Submission> {
  let answer: RootAnswer
  try {
    answer = await root.apply(envelope)
  } catch {
    // Swallows the transport failure of the submission: the root's record decides whether it committed.
    const record = await committedUnder(root, envelope.command.opId)
    return record === undefined ? { kind: 'unknown' } : { kind: 'committed', receipt: receiptOf(record), record }
  }
  if (answer.ok) return { kind: 'committed', receipt: answer.receipt, record: answer.record }
  return { kind: 'refused', rejection: answer.rejection }
}

/**
 * Read the record the root committed under one operation id.
 * @param root - the network root.
 * @param opId - the operation id to look up.
 * @returns the record, or `undefined` when nothing committed under it or the root cannot be asked.
 */
async function committedUnder(root: RootPort, opId: NetworkOpId): Promise<SignedDecision | undefined> {
  try {
    return await root.committed(opId)
  } catch {
    // Swallows the transport failure of the follow-up read: a root that cannot be asked leaves the outcome unknown.
    return undefined
  }
}

/**
 * Seal one refused operation id: a signed `op.abort` from the same actor, committed against the revision the root last
 * reported. Whichever of an operation and its seal commits first keeps the other out.
 * @param root - the network root.
 * @param plan - the refused enrollment.
 * @param actorId - the actor of the refused command.
 * @param rejection - what the root refused.
 * @returns the sealed record, or `undefined` when the seal did not commit.
 */
async function seal(
  root: RootPort, plan: EnrollmentPlan, actorId: NetworkNodeId, rejection: NetworkRejection,
): Promise<SignedDecision | undefined> {
  const command = commandOf(
    plan, actorId, { type: 'op.abort', reason: `the root refused this operation: ${rejection.reason}` },
    rejection.observedRevision ?? plan.revision,
  )
  let answer: RootAnswer
  try {
    answer = await root.apply({ command, proof: { signature: await plan.sign(commandMessage(command)) } })
  } catch {
    // Swallows every failure of a best-effort seal: its caller reads the operation id as not sealed.
    return undefined
  }
  return answer.ok ? answer.record : undefined
}

/**
 * Run one host call that hands over a committed decision.
 * @param call - the host call.
 * @returns the typed refusal when the host refused.
 * @throws the rejection of any other failure, which is a transport failure of the host service.
 */
async function refusedBy(call: () => Promise<unknown>): Promise<SlotRefusal | undefined> {
  try {
    await call()
  } catch (error) {
    const refusal = refusalOf(error)
    if (refusal === undefined) throw error
    return refusal
  }
  return undefined
}

/**
 * End a refused join at the host: seal the operation id, then hand the sealed record to the host.
 * Both steps are best effort: the host takes no release without a sealed record, and a failure leaves the slot placed.
 * @param root - the network root.
 * @param slot - the host admission service holding the placed slot.
 * @param plan - the refused join.
 * @param actorId - the actor of the refused command.
 * @param rejection - what the root refused.
 * @returns whether the host took the release.
 */
async function releaseSlot(
  root: RootPort, slot: SlotPort, plan: EnrollmentPlan, actorId: NetworkNodeId, rejection: NetworkRejection,
): Promise<boolean> {
  const sealed = await seal(root, plan, actorId, rejection)
  if (sealed === undefined) return false
  try {
    await slot.release(sealed)
  } catch {
    // Swallows every failure of a best-effort release: its caller reads the slot as still placed.
    return false
  }
  return true
}

/** Whether a value carries the three fields of a host refusal. */
function isRefusal(value: unknown): value is SlotRefusal {
  if (typeof value !== 'object' || value === null) return false
  const { reason, detail, retry } = value as Record<keyof SlotRefusal, unknown>
  return typeof reason === 'string' && typeof detail === 'string' && typeof retry === 'string'
}

/**
 * The typed refusal a host call raised.
 * @param error - the rejection of the host call.
 * @returns the refusal, carried by the rejection itself or exposed by an error as `rejection`;
 *   `undefined` for any other rejection.
 */
function refusalOf(error: unknown): SlotRefusal | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  if ('rejection' in error) {
    const { rejection } = error
    if (isRefusal(rejection)) return rejection
  }
  return isRefusal(error) ? error : undefined
}
