/**
 * The host's admission authority: one serial transaction decides every start, join, reservation, and release under an account.
 * A transaction that refuses leaves the durable state untouched; one that admits is durable before it answers.
 */
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import {
  canonicalJson,
  decisionMessage,
  parseDecision,
  reservationMessage,
  resourceDigestOf,
  verifyFreeStart,
  verifyReservation,
  type FreeStartTicket,
  type HostAccountId,
  type HostReservation,
  type NetworkDecision,
  type NetworkId,
  type NetworkNode,
  type NetworkNodeId,
  type ReservationTicket,
  type SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { isControlOrigin, type HostStore } from './state.ts'
import type {
  AccountRecord,
  AccountView,
  ChallengeRecord,
  CustodyRequest,
  ExecutionDomain,
  FreeInstance,
  HostRejection,
  HostRefusal,
  HostRetry,
  HostState,
  JoinRequest,
  LaunchRecord,
  Placeholder,
  ProcessGeneration,
  RebindRequest,
  ReleaseRequest,
  ReservationRecord,
  ReserveRequest,
  StartRequest,
  StartVerdict,
} from './types.ts'

/** How long a free-start challenge stays redeemable. */
export const CHALLENGE_TTL_MS = 60_000
/** How long a birth reservation holds its slot before the host treats it as lapsed. */
export const RESERVATION_TTL_MS = 10 * 60_000

/** What the registry needs from its host. */
export interface HostRegistryDependencies {
  readonly store: HostStore
  readonly now: () => number
  /** Whether this host can confine an execution domain; without it no account can be governed. */
  readonly confined: () => boolean
  /** Base64url SPKI key matching `sign`; tickets are verified against it. */
  readonly hostKey: string
  /** Sign with the host's own key. */
  readonly sign: (message: string) => string
  /** Whether a launch is still the process it was recorded as. */
  readonly alive: (generation: ProcessGeneration) => boolean
  /** Read-only grants every execution domain needs beyond the launch's own files. */
  readonly systemGrants: readonly string[]
}

/** A typed refusal raised inside a transaction; the transaction then leaves the state untouched. */
export class HostRefused extends Error {
  /** The typed refusal this error carries: the host's reason, detail, and retry advice. */
  readonly rejection: HostRejection
  constructor(reason: HostRefusal, detail: string, retry: HostRetry = 'never') {
    super(`host admission: ${reason} (${detail})`)
    this.rejection = { reason, detail, retry }
  }
}

/** A transaction's working copy: the same maps, writable. */
type Draft = {
  version: 1
  generation: string
  accounts: Record<string, AccountRecord>
  launches: Record<string, LaunchRecord>
  reservations: Record<string, ReservationRecord>
  challenges: Record<string, ChallengeRecord>
  watermarks: Record<string, number>
  custody?: Record<string, SignedDecision>
}

/** The durable admission authority; every public method is one transaction on one queue. */
export class HostRegistry {
  private state: HostState
  private tail: Promise<unknown> = Promise.resolve()

  constructor(private readonly deps: HostRegistryDependencies) {
    this.state = deps.store.load()
  }

  /** The owner's view of one account: its record, its live launches, and its reservations. */
  async view(hostAccountId: HostAccountId): Promise<AccountView> {
    return await this.transact((draft) => {
      const live = this.prune(draft, hostAccountId)
      return {
        account: this.accountOf(draft, hostAccountId),
        launches: live,
        reservations: Object.values(draft.reservations).filter(entry => entry.reservation.hostAccountId === hostAccountId),
      }
    })
  }

  /** The launches live under an account right now. */
  async running(hostAccountId: HostAccountId): Promise<readonly LaunchRecord[]> {
    return await this.transact(draft => this.prune(draft, hostAccountId))
  }

  /**
   * Decide one start under an account.
   * A free account records the launch; a governed one admits only its own pinned identity or a redeemed free-start ticket.
   * @param hostAccountId - the kernel account the process runs under.
   * @param request - what the booting process reports about itself.
   * @returns how the start may proceed.
   */
  async admitStart(hostAccountId: HostAccountId, request: StartRequest): Promise<StartVerdict> {
    return await this.transact((draft) => {
      this.prune(draft, hostAccountId)
      const account = this.accountOf(draft, hostAccountId)
      const governed = account.placeholder !== undefined || account.requiredGovernance || this.pendingOf(draft, hostAccountId).length > 0
      if (!governed) return { kind: 'free', launchId: this.recordLaunch(draft, hostAccountId, request, 'free') }
      const executionDomain = this.domainFor(request)
      const placeholder = account.placeholder
      if (placeholder === undefined) {
        if (this.pendingOf(draft, hostAccountId).length > 0) throw new HostRefused('FREE_INSTANCE_CONFLICT', 'a birth reservation is pending on this account')
        throw new HostRefused('HOST_STATE_CHANGED', 'the account is governed but holds no slot')
      }
      if (placeholder.canonicalHome === request.canonicalHome) {
        const { identity } = request
        if (identity === undefined || identity.instanceId !== placeholder.instanceId || identity.identityKey !== placeholder.identityKey) {
          throw new HostRefused('IDENTITY_MISMATCH', 'the governed home must boot with its pinned identity')
        }
        this.recordLaunch(draft, hostAccountId, request, 'managed')
        return { kind: 'managed', placeholder, executionDomain }
      }
      const ticket = this.redeem(draft, placeholder, request)
      const launchId = this.recordLaunch(draft, hostAccountId, request, 'exception')
      const challenge = draft.challenges[ticket.challenge]
      draft.challenges[ticket.challenge] = { ...challenge as ChallengeRecord, redeemedBy: launchId }
      return { kind: 'exception', launchId, executionDomain }
    })
  }

  /**
   * Place an account under governance for a join.
   * Every free instance live under the account must be one of the same approval's standing exceptions; the slot then waits on the join.
   * The slot carries the control origin the request names, and no enrollment credential until {@link HostRegistry.confirmJoin} confirms it.
   * @param hostAccountId - the account to govern.
   * @param request - the slot, the launches the requester saw, the exceptions it keeps, and the join it will submit.
   * @returns the placed slot.
   */
  async prepareJoin(hostAccountId: HostAccountId, request: JoinRequest): Promise<Placeholder> {
    return await this.transact((draft) => {
      const { controlOrigin: named, ...slot } = request.placeholder
      const controlOrigin = controlOriginOf(named)
      if (!this.deps.confined()) {
        throw new HostRefused('HOST_NOT_ENFORCED', 'this host has no execution-isolation backend and cannot hold a governed account')
      }
      const live = this.prune(draft, hostAccountId)
      const seen = live.map(launch => launch.launchId).sort()
      if (JSON.stringify(seen) !== JSON.stringify([...request.expectedLaunches].sort())) {
        throw new HostRefused('HOST_STATE_CHANGED', 'the running set changed since it was read; read it again')
      }
      refuseUnapproved(live, request.freeExceptions)
      const account = this.accountOf(draft, hostAccountId)
      if (account.placeholder !== undefined || this.pendingOf(draft, hostAccountId).length > 0) {
        throw new HostRefused('ALREADY_PLACEHELD', 'the account already holds a governed slot or a pending reservation')
      }
      const placeholder: Placeholder = {
        networkId: slot.networkId,
        rootId: slot.rootId,
        instanceId: slot.instanceId,
        identityKey: slot.identityKey,
        canonicalHome: slot.canonicalHome,
        parentId: slot.parentId,
        parentKey: slot.parentKey,
        rootKey: slot.rootKey,
        hostAccountId,
        since: this.deps.now(),
        ...(controlOrigin === undefined ? {} : { controlOrigin }),
      }
      draft.accounts[hostAccountId] = {
        ...account,
        placeholder,
        join: { opId: request.opId, confirmed: false },
        requiredGovernance: true,
        exceptions: request.freeExceptions.map(exception => exception.instanceId),
      }
      return placeholder
    })
  }

  /**
   * Reserve the account's slot for a birth that has not committed at the root; the ticket binds the exact command.
   * Every live free instance must be among the same approval's exceptions; an identical repeat answers with the same ticket.
   * The reservation keeps the control origin the request names — an identical repeat leaves it as it is — and the slot
   * it activates carries it.
   * @param hostAccountId - the account the new identity will run under.
   * @param request - the birth the reservation covers, the free instances it keeps, and the root's control origin when known.
   * @returns the signed ticket.
   */
  async reserve(hostAccountId: HostAccountId, request: ReserveRequest): Promise<ReservationTicket> {
    return await this.transact((draft) => {
      const controlOrigin = controlOriginOf(request.controlOrigin)
      if (!this.deps.confined()) {
        throw new HostRefused('HOST_NOT_ENFORCED', 'this host has no execution-isolation backend and cannot hold a governed account')
      }
      if (this.accountOf(draft, hostAccountId).placeholder !== undefined) throw new HostRefused('ALREADY_PLACEHELD', 'the account already holds a governed slot')
      const live = this.prune(draft, hostAccountId)
      refuseUnapproved(live, request.freeExceptions)
      const prior = this.pendingOf(draft, hostAccountId)[0]
      if (prior !== undefined) {
        if (prior.reservation.opId !== request.opId || prior.reservation.commandDigest !== request.commandDigest
          || !sameExceptions(prior.exceptions, request.freeExceptions)) {
          throw new HostRefused('FREE_INSTANCE_CONFLICT', 'another birth reservation is pending on this account')
        }
        return { reservation: prior.reservation, signature: this.deps.sign(reservationMessage(prior.reservation)) }
      }
      const reservation: HostReservation = {
        reservationId: randomUUID(),
        networkId: request.networkId,
        rootId: request.rootId,
        opId: request.opId,
        actorId: request.actorId,
        parentKey: request.parentKey,
        rootKey: request.rootKey,
        commandDigest: request.commandDigest,
        childId: request.childId,
        childKey: request.childKey,
        hostAccountId,
        canonicalHome: request.canonicalHome,
        runningSetDigest: resourceDigestOf(live.map(launch => launch.launchId).sort()),
        hostGeneration: draft.generation,
        expiresAt: this.deps.now() + RESERVATION_TTL_MS,
      }
      draft.reservations[reservation.reservationId] = {
        reservation, exceptions: request.freeExceptions, state: 'pending', createdAt: this.deps.now(),
        ...(controlOrigin === undefined ? {} : { controlOrigin }),
      }
      return { reservation, signature: this.deps.sign(reservationMessage(reservation)) }
    })
  }

  /**
   * Abort a pending reservation; a later activation with the same ticket is refused.
   * @param ticket - the reservation ticket the requester holds.
   * @returns the reservation's state after the call.
   */
  async abortReservation(ticket: unknown): Promise<{ readonly state: ReservationRecord['state'] }> {
    return await this.transact((draft) => {
      const record = this.heldReservation(draft, ticket)
      if (record.state !== 'pending') return { state: record.state }
      draft.reservations[record.reservation.reservationId] = { ...record, state: 'aborted' }
      return { state: 'aborted' }
    })
  }

  /**
   * Turn a pending reservation into the account's slot once the root committed the birth.
   * The decision must be the root's own signed `child.create` decision for exactly this reservation,
   * and every live free instance must still be among the reservation's exceptions.
   * The placed slot carries the reservation's control origin and the verified decision as its enrollment credential.
   * @param ticket - the reservation ticket the requester holds.
   * @param decision - the root's signed decision that committed the birth.
   * @returns the placed slot.
   */
  async activate(ticket: unknown, decision: SignedDecision): Promise<Placeholder> {
    return await this.transact((draft) => {
      const record = this.heldReservation(draft, ticket)
      const controlOrigin = controlOriginOf(record.controlOrigin)
      if (record.state !== 'pending') throw new HostRefused('RESERVATION_ABORTED', 'the reservation is no longer pending')
      const { reservation } = record
      const hostAccountId = reservation.hostAccountId
      const account = this.accountOf(draft, hostAccountId)
      if (account.placeholder !== undefined) throw new HostRefused('ALREADY_PLACEHELD', 'the account already holds a governed slot')
      const committed = this.rootDecision(reservation.rootKey, decision)
      if (!isBirthOf(committed, reservation)) throw new HostRefused('INVALID_PROOF', 'the decision is not the root\'s committed birth of this reservation')
      refuseUnapproved(this.prune(draft, hostAccountId), record.exceptions)
      const placeholder: Placeholder = {
        hostAccountId,
        networkId: reservation.networkId,
        rootId: reservation.rootId,
        instanceId: reservation.childId,
        identityKey: reservation.childKey,
        canonicalHome: reservation.canonicalHome,
        parentId: reservation.actorId,
        parentKey: reservation.parentKey,
        rootKey: reservation.rootKey,
        since: this.deps.now(),
        ...(controlOrigin === undefined ? {} : { controlOrigin }),
        admission: { decision: committed, signature: decision.signature },
      }
      draft.reservations[reservation.reservationId] = { ...record, state: 'activated' }
      draft.accounts[hostAccountId] = {
        ...withoutSlot(account),
        placeholder,
        requiredGovernance: true,
        exceptions: record.exceptions.map(exception => exception.instanceId),
      }
      return placeholder
    })
  }

  /**
   * Mark the account's slot as joined once the root committed the join it was placed for.
   * The decision must be the root's own signed `child.join` decision for that operation, naming the slot's instance;
   * presenting it again answers the same. The slot then keeps the verified decision as its enrollment credential.
   * @param hostAccountId - the account holding the slot.
   * @param decision - the root's signed decision that committed the join.
   * @returns that the slot is confirmed.
   */
  async confirmJoin(hostAccountId: HostAccountId, decision: SignedDecision): Promise<{ readonly confirmed: true }> {
    return await this.transact((draft) => {
      const account = this.accountOf(draft, hostAccountId)
      const { placeholder, join } = account
      if (placeholder === undefined || join === undefined) throw new HostRefused('NOT_PLACEHELD', 'only a slot placed for a join confirms one')
      // The slot's stored origin is judged before anything is confirmed: a malformed one is corruption, never a slot.
      controlOriginOf(placeholder.controlOrigin)
      const committed = this.rootDecision(placeholder.rootKey, decision)
      const { delta } = committed
      if (committed.networkId !== placeholder.networkId || committed.opId !== join.opId
        || (committed.operation !== 'child.join' && committed.operation !== 'subtree.join')
        || (delta.kind !== 'admission.opened' && delta.kind !== 'subtree.joined') || delta.edge.childId !== placeholder.instanceId) {
        throw new HostRefused('INVALID_PROOF', 'the decision is not the root\'s committed join of this slot')
      }
      const admission = { decision: committed, signature: decision.signature }
      draft.accounts[hostAccountId] = { ...account, placeholder: { ...placeholder, admission }, join: { opId: join.opId, confirmed: true } }
      return { confirmed: true }
    })
  }

  /**
   * Release the account's slot.
   * A root-signed decision that ended the relation or destroyed the identity always suffices; while the slot's join is unconfirmed,
   * a root-signed abort of that join does too, because the root can no longer commit it.
   * @param hostAccountId - the account holding the slot.
   * @param request - the root-signed decision that ends the slot.
   * @returns whether a slot was released.
   */
  async release(hostAccountId: HostAccountId, request: ReleaseRequest): Promise<{ readonly released: boolean }> {
    return await this.transact((draft) => {
      const account = this.accountOf(draft, hostAccountId)
      const { placeholder, join } = account
      if (placeholder === undefined) return { released: false }
      const committed = this.rootDecision(placeholder.rootKey, request.decision)
      const { delta } = committed
      // A destruction ends the relation of every child cut loose by it: the tombstones and the survivors alike.
      const ends = delta.kind === 'edge.ended' && delta.edge.childId === placeholder.instanceId
        || delta.kind === 'node.destroyed' && (delta.nodes.some(node => node.nodeId === placeholder.instanceId)
          || delta.edges.some(edge => edge.childId === placeholder.instanceId))
      const aborts = join !== undefined && !join.confirmed && committed.operation === 'op.abort' && committed.opId === join.opId
      if (committed.networkId !== placeholder.networkId || (!ends && !aborts)) {
        throw new HostRefused('INVALID_PROOF', 'the decision neither ends this slot\'s relation nor aborts its unconfirmed join')
      }
      draft.accounts[hostAccountId] = {
        ...withoutSlot(account), requiredGovernance: false, exceptions: [],
        terminated: { opId: committed.opId, decision: request.decision },
      }
      return { released: true }
    })
  }

  /**
   * Move this account's slot to another network.
   * The old root's signed decision must be one that cut this slot's instance loose or handed it over; the new root's
   * signed record must admit the same identity, under the same key, as the child of the parent the request names.
   * The slot then carries the new domain and that record as its enrollment credential.
   * @param hostAccountId - the account holding the slot.
   * @param request - the old root's decision, the new domain, and the new root's record.
   * @returns the rebound slot.
   */
  async rebind(hostAccountId: HostAccountId, request: RebindRequest): Promise<Placeholder> {
    return await this.transact((draft) => {
      const account = this.accountOf(draft, hostAccountId)
      const { placeholder } = account
      if (placeholder === undefined) throw new HostRefused('NOT_PLACEHELD', 'only a governed account moves its slot to another network')
      const controlOrigin = controlOriginOf(request.successor.controlOrigin)
      const moved = this.rootDecision(placeholder.rootKey, request.decision)
      const { delta } = moved
      const inNodes = (nodes: readonly NetworkNode[]): boolean => nodes.some(node => node.nodeId === placeholder.instanceId)
      let target: { readonly networkId: NetworkId; readonly rootId: NetworkNodeId; readonly rootKey: string }
      let admitted: NetworkDecision | undefined
      if ((delta.kind === 'edge.ended' || delta.kind === 'node.destroyed') && delta.splits !== undefined) {
        const split = delta.splits.find(entry => inNodes(entry.nodes))
        if (split === undefined) throw new HostRefused('INVALID_PROOF', 'the decision carries no split of this slot\'s instance')
        target = split
      } else if (delta.kind === 'subtree.succeeded') {
        admitted = this.rootDecision(delta.successor.rootKey, delta.record)
        if (admitted.delta.kind !== 'subtree.joined' || !inNodes(admitted.delta.nodes)) {
          throw new HostRefused('INVALID_PROOF', 'the successor record does not admit this slot\'s instance')
        }
        target = delta.successor
      } else {
        throw new HostRefused('INVALID_PROOF', 'the decision neither splits this slot\'s subtree nor hands it over')
      }
      const proof = this.rootDecision(target.rootKey, request.proof)
      const { delta: carried } = proof
      if (proof.networkId !== target.networkId || (carried.kind !== 'subtree.adopted' && carried.kind !== 'subtree.joined')
        || (admitted !== undefined && canonicalJson(admitted) !== canonicalJson(proof))) {
        throw new HostRefused('INVALID_PROOF', 'the proof is not the new root\'s record that admits this slot\'s instance')
      }
      const { nodes, edges } = carried
      const edge = edges.find(entry => entry.childId === placeholder.instanceId)
      const me = nodes.find(node => node.nodeId === placeholder.instanceId)
      if (edge === undefined || me === undefined || me.identityKey !== placeholder.identityKey
        || edge.parentId !== request.successor.parentId || request.successor.networkId !== target.networkId
        || request.successor.rootId !== target.rootId || request.successor.rootKey !== target.rootKey) {
        throw new HostRefused('INVALID_PROOF', 'the new domain names another parent or another identity than the record admits')
      }
      const parent = nodes.find(node => node.nodeId === edge.parentId)
      if ((parent?.identityKey ?? target.rootKey) !== request.successor.parentKey) {
        throw new HostRefused('INVALID_PROOF', 'the new parent\'s key does not match the record')
      }
      const rebound: Placeholder = {
        ...placeholder,
        networkId: target.networkId,
        rootId: target.rootId,
        rootKey: target.rootKey,
        parentId: edge.parentId,
        parentKey: request.successor.parentKey,
        since: this.deps.now(),
        ...(controlOrigin === undefined ? {} : { controlOrigin }),
        admission: { decision: proof, signature: request.proof.signature },
      }
      draft.accounts[hostAccountId] = { ...withoutSlot(account), placeholder: rebound }
      return rebound
    })
  }

  /**
   * Keep a destroyed root's disposal list.
   * The decision must be the signature of the key named beside it and must be the root's own `node.destroyed` record;
   * it is kept under its network id for the children that come back online later.
   * @param request - the destroyed root's key and its signed decision.
   * @returns the network the list is kept for.
   */
  async custody(request: CustodyRequest): Promise<{ readonly networkId: NetworkId }> {
    return await this.transact((draft) => {
      const committed = this.rootDecision(request.rootKey, request.decision)
      if (committed.delta.kind !== 'node.destroyed' || !committed.delta.nodes.some(node => node.nodeId === committed.actor)) {
        throw new HostRefused('INVALID_PROOF', 'the decision is not a root\'s destruction of its own identity')
      }
      draft.custody = { ...(draft.custody ?? {}), [committed.networkId]: request.decision }
      return { networkId: committed.networkId }
    })
  }

  /**
   * The disposal list a destroyed root left for one network.
   * @param networkId - the network whose root was destroyed.
   * @returns the root-signed decision, or `undefined` when this host keeps none.
   */
  custodyRead(networkId: NetworkId): SignedDecision | undefined {
    return this.state.custody?.[networkId]
  }

  /** Mint one free-start challenge for the account's parent to sign over. */
  async challenge(hostAccountId: HostAccountId): Promise<ChallengeRecord> {
    return await this.transact((draft) => {
      if (this.accountOf(draft, hostAccountId).placeholder === undefined) {
        throw new HostRefused('NOT_PLACEHELD', 'only a governed account issues free-start challenges')
      }
      const record: ChallengeRecord = { challenge: randomUUID(), expiresAt: this.deps.now() + CHALLENGE_TTL_MS }
      draft.challenges[record.challenge] = record
      return record
    })
  }

  /** The highest revision the host has seen for one network. */
  watermark(networkId: NetworkId): number {
    return this.state.watermarks[networkId] ?? 0
  }

  /** Record that the host saw one revision; the memory never moves backwards. */
  async observe(networkId: NetworkId, revision: number): Promise<void> {
    await this.transact((draft) => {
      if (!Number.isSafeInteger(revision) || revision < 0) throw new HostRefused('INVALID_REQUEST', 'the revision must be a non-negative integer')
      if (revision > (draft.watermarks[networkId] ?? 0)) draft.watermarks[networkId] = revision
    })
  }

  private async transact<T>(job: (draft: Draft) => T | Promise<T>): Promise<T> {
    const run = this.tail.then(async () => {
      const draft = structuredClone(this.state) as Draft
      const value = await job(draft)
      await this.deps.store.save(draft)
      this.state = draft
      return value
    })
    this.tail = run.catch(() => undefined)
    return await run
  }

  /** Drop every launch whose process is gone and return the live ones under the account. */
  private prune(draft: Draft, hostAccountId: HostAccountId): LaunchRecord[] {
    const alive = Object.values(draft.launches).filter(launch => this.deps.alive(launch.generation))
    draft.launches = Object.fromEntries(alive.map(launch => [launch.launchId, launch]))
    return alive.filter(launch => launch.hostAccountId === hostAccountId)
  }

  private accountOf(draft: Draft, hostAccountId: HostAccountId): AccountRecord {
    return draft.accounts[hostAccountId] ?? { hostAccountId, requiredGovernance: false, exceptions: [] }
  }

  /** Reservations that still hold the account: pending and unexpired. */
  private pendingOf(draft: Draft, hostAccountId: HostAccountId): ReservationRecord[] {
    return Object.values(draft.reservations).filter(entry => entry.state === 'pending'
      && entry.reservation.hostAccountId === hostAccountId && entry.reservation.expiresAt > this.deps.now())
  }

  /** The record a presented ticket names; only this host's own signature over a reservation it holds counts. */
  private heldReservation(draft: Draft, ticket: unknown): ReservationRecord {
    let reservationId: string
    try {
      reservationId = verifyReservation(this.deps.hostKey, ticket).reservationId
    } catch {
      // The verifier reports every bad ticket as NetworkError; here that is one typed refusal.
      throw new HostRefused('INVALID_PROOF', 'the reservation ticket is malformed or not the host\'s signature')
    }
    const record = draft.reservations[reservationId]
    if (record === undefined) throw new HostRefused('INVALID_PROOF', 'the reservation is unknown to this host')
    return record
  }

  private recordLaunch(draft: Draft, hostAccountId: HostAccountId, request: StartRequest, kind: LaunchRecord['kind']): string {
    const launchId = `${String(request.generation.pid)}:${request.generation.bootNonce}`
    draft.launches[launchId] = {
      launchId, kind, hostAccountId,
      startedAt: this.deps.now(),
      ...(request.identity === undefined ? {} : request.identity),
      canonicalHome: request.canonicalHome,
      generation: request.generation,
    }
    return launchId
  }

  /** Redeem the free-start ticket a launch under a governed account presents. */
  private redeem(draft: Draft, placeholder: Placeholder, request: StartRequest): FreeStartTicket {
    let ticket: FreeStartTicket
    try {
      ticket = verifyFreeStart(placeholder.parentKey, request.freeStart)
    } catch {
      // The verifier reports every bad ticket as NetworkError; here that is one refusal: an unapproved start.
      throw new HostRefused('FREE_INSTANCE_CONFLICT', 'another instance may not start under a governed account without a free-start ticket')
    }
    const challenge = draft.challenges[ticket.challenge]
    if (ticket.hostAccountId !== placeholder.hostAccountId || ticket.canonicalHome !== request.canonicalHome) {
      throw new HostRefused('DENIED', 'the ticket names another account or home')
    }
    if (this.deps.now() >= ticket.expiresAt || challenge === undefined || this.deps.now() >= challenge.expiresAt) {
      throw new HostRefused('EXPIRED', 'the ticket or its challenge expired')
    }
    if (challenge.redeemedBy !== undefined) throw new HostRefused('DENIED', 'the challenge was already redeemed')
    if (request.identity?.instanceId !== ticket.instanceId) throw new HostRefused('DENIED', 'the ticket names another instance')
    return ticket
  }

  /**
   * The decision the network's root signed: parsed by the governance parser and verified against a root key the host holds.
   */
  private rootDecision(rootKey: string, decision: SignedDecision): NetworkDecision {
    const committed = this.parsedDecision(decision.decision)
    if (!verifyPeerSignature(rootKey, decisionMessage(committed), decision.signature)) {
      throw new HostRefused('INVALID_PROOF', 'the decision is not the root\'s signature')
    }
    return committed
  }

  /** The governance parser's view of a presented decision; anything it refuses is not a proof. */
  private parsedDecision(value: unknown): ReturnType<typeof parseDecision> {
    try {
      return parseDecision(value)
    } catch {
      // The governance parser reports every malformed record as its own NetworkError; here that is one typed refusal.
      throw new HostRefused('INVALID_PROOF', 'the decision is malformed')
    }
  }

  /** The execution domain a governed launch confines itself to: the system read-only, its own files read-write. */
  private domainFor(request: StartRequest): ExecutionDomain {
    const process = request.process
    return {
      kind: 'landlock',
      readOnly: [...this.deps.systemGrants, ...(process === undefined ? [] : [dirname(process.node), process.anchor])],
      readWrite: [request.canonicalHome, ...(process === undefined ? [] : [process.directory]), '/dev/null'],
    }
  }
}

function hasIdentity(launch: LaunchRecord): launch is LaunchRecord & { instanceId: NetworkNodeId; identityKey: string } {
  return launch.instanceId !== undefined && launch.identityKey !== undefined
}

/** Refuse unless every live launch is one of the approved exceptions. */
function refuseUnapproved(live: readonly LaunchRecord[], exceptions: readonly FreeInstance[]): void {
  const unapproved = live.find(launch => !hasIdentity(launch) || !exceptions.some(exception => sameInstance(exception, launch)))
  if (unapproved !== undefined) {
    throw new HostRefused('FREE_INSTANCE_CONFLICT', `the free instance at ${unapproved.canonicalHome} is not among the approved exceptions`)
  }
}

/** An account record without its slot: neither the placeholder nor the join it waited on. */
function withoutSlot(account: AccountRecord): AccountRecord {
  return Object.fromEntries(Object.entries(account).filter(([key]) => key !== 'placeholder' && key !== 'join')) as AccountRecord
}

/**
 * The control origin a request or a stored record carries.
 * @param value - the origin as it arrived, or `undefined` when none did.
 * @returns the origin as given, or `undefined` when none came.
 * @throws `HostRefused` (`INVALID_REQUEST`) for anything but an absolute `http` or `https` origin without a path,
 *   a query, a fragment, or credentials.
 */
function controlOriginOf(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (!isControlOrigin(value)) {
    throw new HostRefused('INVALID_REQUEST', 'the control origin must be an absolute http or https origin without a path, a query, a fragment, or credentials')
  }
  return value
}

/** Whether a verified decision is the root's committed `child.create` of exactly this reservation. */
function isBirthOf(committed: NetworkDecision, reservation: HostReservation): boolean {
  const { delta } = committed
  if (committed.networkId !== reservation.networkId || committed.opId !== reservation.opId
    || committed.commandDigest !== reservation.commandDigest || committed.operation !== 'child.create' || delta.kind !== 'admission.opened') {
    return false
  }
  const { node, reservation: held } = delta
  return node !== undefined && node.nodeId === reservation.childId && node.identityKey === reservation.childKey
    && held !== undefined && held.reservationId === reservation.reservationId
}

function sameInstance(exception: FreeInstance, launch: LaunchRecord & { instanceId: NetworkNodeId; identityKey: string }): boolean {
  return exception.instanceId === launch.instanceId && exception.identityKey === launch.identityKey
    && exception.canonicalHome === launch.canonicalHome && exception.launchId === launch.launchId
}

/** Whether two exception lists name the same free instances, whatever their order. */
function sameExceptions(left: readonly FreeInstance[], right: readonly FreeInstance[]): boolean {
  const keys = (list: readonly FreeInstance[]): string[] => list
    .map(exception => JSON.stringify([exception.launchId, exception.instanceId, exception.identityKey, exception.canonicalHome]))
    .sort()
  return JSON.stringify(keys(left)) === JSON.stringify(keys(right))
}
