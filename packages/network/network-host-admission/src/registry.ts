/**
 * The host's admission authority: one serial transaction decides every start, join, reservation, and release under an account.
 * A transaction that refuses leaves the durable state untouched; one that admits is durable before it answers.
 */
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import {
  decisionMessage,
  parseDecision,
  reservationMessage,
  resourceDigestOf,
  verifyFreeStart,
  verifyReservation,
  type FreeStartTicket,
  type HostAccountId,
  type HostReservation,
  type NetworkId,
  type NetworkNodeId,
  type ReservationTicket,
} from '@deepseek-ai/dsh-network-governance'
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import type { HostStore } from './state.ts'
import type {
  AccountRecord,
  AccountView,
  ChallengeRecord,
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
   * Place an account under governance.
   * Every free instance live under the account must be one of the same approval's standing exceptions.
   * @param hostAccountId - the account to govern.
   * @param request - the slot, the launches the requester saw, and the exceptions it keeps.
   * @returns the placed slot.
   */
  async prepareJoin(hostAccountId: HostAccountId, request: JoinRequest): Promise<Placeholder> {
    return await this.transact((draft) => {
      if (!this.deps.confined()) {
        throw new HostRefused('HOST_NOT_ENFORCED', 'this host has no execution-isolation backend and cannot hold a governed account')
      }
      const live = this.prune(draft, hostAccountId)
      const seen = live.map(launch => launch.launchId).sort()
      if (JSON.stringify(seen) !== JSON.stringify([...request.expectedLaunches].sort())) {
        throw new HostRefused('HOST_STATE_CHANGED', 'the running set changed since it was read; read it again')
      }
      const unapproved = live.find(launch => !hasIdentity(launch)
        || !request.freeExceptions.some(exception => sameInstance(exception, launch)))
      if (unapproved !== undefined) {
        throw new HostRefused('FREE_INSTANCE_CONFLICT', `the free instance at ${unapproved.canonicalHome} is not among the approved exceptions`)
      }
      const account = this.accountOf(draft, hostAccountId)
      if (account.placeholder !== undefined || this.pendingOf(draft, hostAccountId).length > 0) {
        throw new HostRefused('ALREADY_PLACEHELD', 'the account already holds a governed slot or a pending reservation')
      }
      const placeholder: Placeholder = { ...request.placeholder, hostAccountId, since: this.deps.now() }
      draft.accounts[hostAccountId] = {
        ...account,
        placeholder,
        requiredGovernance: true,
        exceptions: request.freeExceptions.map(exception => exception.instanceId),
      }
      return placeholder
    })
  }

  /**
   * Reserve the account's slot for a birth that has not committed at the root; the ticket binds the exact command.
   * @param hostAccountId - the account the new identity will run under.
   * @param request - the birth the reservation covers.
   * @returns the signed ticket.
   */
  async reserve(hostAccountId: HostAccountId, request: ReserveRequest): Promise<ReservationTicket> {
    return await this.transact((draft) => {
      if (!this.deps.confined()) {
        throw new HostRefused('HOST_NOT_ENFORCED', 'this host has no execution-isolation backend and cannot hold a governed account')
      }
      const account = this.accountOf(draft, hostAccountId)
      if (account.placeholder !== undefined) throw new HostRefused('ALREADY_PLACEHELD', 'the account already holds a governed slot')
      const prior = this.pendingOf(draft, hostAccountId)[0]
      if (prior !== undefined) {
        if (prior.reservation.opId !== request.opId || prior.reservation.commandDigest !== request.commandDigest) {
          throw new HostRefused('FREE_INSTANCE_CONFLICT', 'another birth reservation is pending on this account')
        }
        return { reservation: prior.reservation, signature: this.deps.sign(reservationMessage(prior.reservation)) }
      }
      const running = this.prune(draft, hostAccountId).map(launch => launch.launchId).sort()
      const reservation: HostReservation = {
        reservationId: randomUUID(),
        networkId: request.networkId,
        opId: request.opId,
        actorId: request.actorId,
        parentKey: request.parentKey,
        rootKey: request.rootKey,
        commandDigest: request.commandDigest,
        childId: request.childId,
        childKey: request.childKey,
        hostAccountId,
        canonicalHome: request.canonicalHome,
        runningSetDigest: resourceDigestOf(running),
        hostGeneration: draft.generation,
        expiresAt: this.deps.now() + RESERVATION_TTL_MS,
      }
      draft.reservations[reservation.reservationId] = { reservation, state: 'pending', createdAt: this.deps.now() }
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
   * @param ticket - the reservation ticket the requester holds.
   * @returns the placed slot.
   */
  async activate(ticket: unknown): Promise<Placeholder> {
    return await this.transact((draft) => {
      const record = this.heldReservation(draft, ticket)
      if (record.state !== 'pending') throw new HostRefused('RESERVATION_ABORTED', 'the reservation is no longer pending')
      const { reservation } = record
      const hostAccountId = reservation.hostAccountId
      if (this.accountOf(draft, hostAccountId).placeholder !== undefined) throw new HostRefused('ALREADY_PLACEHELD', 'the account already holds a governed slot')
      const placeholder: Placeholder = {
        hostAccountId,
        networkId: reservation.networkId,
        instanceId: reservation.childId,
        identityKey: reservation.childKey,
        canonicalHome: reservation.canonicalHome,
        parentId: reservation.actorId,
        parentKey: reservation.parentKey,
        rootKey: reservation.rootKey,
        since: this.deps.now(),
      }
      draft.reservations[reservation.reservationId] = { ...record, state: 'activated' }
      draft.accounts[hostAccountId] = { ...this.accountOf(draft, hostAccountId), placeholder, requiredGovernance: true, exceptions: [] }
      return placeholder
    })
  }

  /**
   * Release the account's slot once the root ended the relation or destroyed the identity.
   * @param hostAccountId - the account holding the slot.
   * @param request - the root-signed decision that ends it.
   * @returns whether a slot was released.
   */
  async release(hostAccountId: HostAccountId, request: ReleaseRequest): Promise<{ readonly released: boolean }> {
    return await this.transact((draft) => {
      const account = this.accountOf(draft, hostAccountId)
      const { placeholder } = account
      if (placeholder === undefined) return { released: false }
      const { decision, signature } = request.decision
      const committed = this.parsedDecision(decision)
      const ends = committed.delta.kind === 'edge.ended' && committed.delta.edge.childId === placeholder.instanceId
        || committed.delta.kind === 'node.destroyed' && committed.delta.nodes.some(node => node.nodeId === placeholder.instanceId)
      const signed = verifyPeerSignature(placeholder.rootKey, decisionMessage(committed), signature)
      if (!ends || committed.networkId !== placeholder.networkId || !signed) {
        throw new HostRefused('INVALID_PROOF', 'the decision does not end this slot\'s relation, or is not the root\'s signature')
      }
      draft.accounts[hostAccountId] = { ...withoutPlaceholder(account), requiredGovernance: false, exceptions: [] }
      return { released: true }
    })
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

/** An account record without its slot. */
function withoutPlaceholder(account: AccountRecord): AccountRecord {
  return Object.fromEntries(Object.entries(account).filter(([key]) => key !== 'placeholder')) as AccountRecord
}

function sameInstance(exception: FreeInstance, launch: LaunchRecord & { instanceId: NetworkNodeId; identityKey: string }): boolean {
  return exception.instanceId === launch.instanceId && exception.identityKey === launch.identityKey
    && exception.canonicalHome === launch.canonicalHome
}
