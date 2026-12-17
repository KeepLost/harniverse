/**
 * Instance network authority service (`ctx.networkAuthority`): the durable root committer behind the
 * capability-gated `network` Remote, the node projection, and the ledger an executor settles permits in.
 * A command exists once its record is durable; every projection is folded back from the records alone.
 * @module @deepseek-ai/dsh-network-authority
 */

import { randomUUID } from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import {
  applyNetworkCommand,
  bindPermit,
  decisionMessage,
  evaluateLease,
  issueLease,
  issuePermit,
  NetworkError,
  parseHostKeys,
  parsePermit,
  retryOf,
  revisionOf,
  topologyView,
  verifyReadProof,
  visibleChanges,
  type AuthorizationInput,
  type AuthorizationResult,
  type CanonicalValue,
  type ConsumeExpectation,
  type HostAccountId,
  type NetworkId,
  type NetworkLease,
  type NetworkNodeId,
  type NetworkRejection,
  type NetworkSigner,
  type NetworkState,
  type SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import { readInstanceIdentity, readOrMintInstanceIdentity, verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import { networkAuthorityDomainSpec, parseSignedDecision } from './spec.ts'
import { ensureIdentityKey, type IdentityKey } from './keys.ts'
import { AuthorityStore } from './store.ts'
import type {
  AckRecord,
  AuthorityStatus,
  AuthorizeOptions,
  ConsumeRequest,
  NetworkAckRequest,
  NetworkAckResult,
  NetworkApplyRequest,
  NetworkApplyResult,
  NetworkChangePage,
  NetworkChangesRequest,
  NetworkCreateRequest,
  NetworkAuthorityConfig,
  NetworkHostBinding,
  NetworkOperationRequest,
  NetworkOperationResult,
  NetworkRefusal,
  NetworkTopologyRequest,
  NetworkTopologyView,
  NetworkWatermark,
  NodeBinding,
  PermitSettlement,
  RecoveryState,
} from './types.ts'

export type * from './types.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/** History page size when a viewer names none. */
const DEFAULT_PAGE = 64

declare module '@deepseek-ai/cordis' {
  interface Context {
    networkAuthority: NetworkAuthority
    /** The host's revision memory; present only where a host admission provider is bound. */
    networkWatermark: NetworkWatermark
    /** The host's binding of this process; present only where host admission admitted this start. */
    networkHost: NetworkHostBinding
  }

  interface Events {
    /**
     * Emitted after one signed command's record is durable; the authority's state already holds it.
     * @mode emit
     * @param record - the committed decision and the root's signature.
     */
    'network/decision'(record: SignedDecision): void
    /**
     * Emitted after one viewer's acknowledgement is durable.
     * @mode emit
     * @param record - the acknowledgement.
     */
    'network/ack'(record: AckRecord): void
  }
}

/** The network authority; one storage domain holds its records and one queue orders every write. */
export class NetworkAuthority extends TypertRemoteService {
  static inject = ['storageDomain']

  static Config: z<NetworkAuthorityConfig> = z.object({
    dshHome: z.string(),
    offlineLeaseMaxMs: z.natural().default(0),
    hostAccountId: z.string(),
  })

  private readonly ownerCtx: Context
  private readonly home: string
  private readonly offlineLeaseMaxMs: number
  private readonly configuredAccount: HostAccountId | undefined
  private readonly store: AuthorityStore
  private key: IdentityKey | undefined
  private tail: Promise<unknown> = Promise.resolve()
  /** Permits an executor is spending right now; a second presentation of one waits on the same result. */
  private readonly spending = new Map<string, Promise<unknown>>()

  constructor(ctx: Context, config: NetworkAuthorityConfig = {}) {
    super(ctx, 'networkAuthority', { namespace: 'network' })
    this.ownerCtx = ctx
    this.home = resolveDshHome(config.dshHome)
    // The exported Config schema fills the defaulted term in every Loader mount; the assertion records that resolution.
    const resolved = config as NetworkAuthorityConfig & Required<Pick<NetworkAuthorityConfig, 'offlineLeaseMaxMs'>>
    this.offlineLeaseMaxMs = resolved.offlineLeaseMaxMs
    this.configuredAccount = config.hostAccountId === undefined ? undefined : brandString<HostAccountId>(config.hostAccountId)
    this.store = new AuthorityStore(
      () => ctx.storageDomain.open(networkAuthorityDomainSpec),
      () => ctx.get('networkWatermark'),
    )
  }

  /** Current epoch milliseconds; one seam for tests. */
  protected now(): number {
    return Date.now()
  }

  protected async [Service.init](): Promise<void> {
    await this.store.mount()
    if (this.store.record.kind === 'root') this.key = await ensureIdentityKey(this.home)
    if (this.store.record.kind === 'none') await this.bindManagedBoot()
    this.ownerCtx.effect(() => async () => {
      await this.tail
      this.key = undefined
      await this.store.close()
    }, 'network-authority lifecycle')
  }

  /** This instance's node id in its network; `undefined` while no network is registered. */
  get self(): NetworkNodeId | undefined {
    const { record } = this.store
    return record.kind === 'root' ? record.rootId : record.kind === 'node' ? record.nodeId : undefined
  }

  /** The committed revision, zero while no network is registered. */
  get revision(): number {
    const { state } = this.store
    return state === undefined ? 0 : revisionOf(state)
  }

  /**
   * Read the signed record of one committed revision.
   * @param revision - a committed revision.
   * @returns the decision with the root's signature, or `undefined` for a revision never committed here.
   */
  recordAt(revision: number): SignedDecision | undefined {
    return this.store.recordAt(revision)
  }

  /**
   * Report this authority as its owner sees it.
   * @returns the serving mode, the network and root when registered, the revision, and every acknowledgement.
   */
  view(): AuthorityStatus {
    const { record, recovery } = this.store
    const acks: AckRecord[] = []
    if (record.kind !== 'none' && this.store.mounted) {
      for (const [, ack] of this.store.acks().entries()) acks.push(ack)
      acks.sort((left, right) => left.nodeId.localeCompare(right.nodeId))
    }
    const common = { revision: this.revision, offlineLeaseMaxMs: this.offlineLeaseMaxMs, ...(recovery === undefined ? {} : { recovery }) }
    const mode = record.kind === 'none' && recovery === undefined ? 'none' : recovery === undefined ? 'normal' : 'read-only'
    if (record.kind === 'none') return { mode, ...common, acks }
    return { mode, networkId: record.networkId, rootId: record.rootId, ...common, acks }
  }

  /**
   * Submit one signed envelope at the root.
   * The command commits once its record is durable; a replay returns its original receipt and a refusal names the reason.
   * @param input - the untrusted envelope.
   * @returns the receipt, or the typed rejection.
   */
  @Remote({ requiredCapability: 'harniverse.network' })
  async apply(input: NetworkApplyRequest): Promise<NetworkApplyResult> {
    return await this.guard(async () => await this.commit(input.envelope))
  }

  /**
   * Report whether one operation id ever committed for the viewer.
   * @param input - the viewer's proof and the operation id.
   * @returns the committed receipt, or that nothing committed under that id.
   */
  @Remote({ requiredCapability: 'harniverse.network' })
  async operation(input: NetworkOperationRequest): Promise<NetworkOperationResult> {
    return await this.guard(async () => await this.read((state, viewer) => {
      const decision = state.decisions.find(entry => entry.opId === input.opId && entry.actor === viewer)
      return decision === undefined
        ? { ok: true, status: 'absent' }
        : { ok: true, status: 'committed', receipt: { opId: decision.opId, revision: decision.revision, affectedIds: decision.affectedIds } }
    }, 'network/operation', { opId: input.opId }, input.proof))
  }

  /**
   * Read the committed tree as the viewer may see it.
   * @param input - the viewer's proof and the optional subtree and revision.
   * @returns the visible nodes, edges, admissions, and rules, or the typed rejection.
   */
  @Remote({ requiredCapability: 'harniverse.network' })
  async topology(input: NetworkTopologyRequest): Promise<NetworkTopologyView | NetworkRefusal> {
    const params = {
      ...(input.subtree === undefined ? {} : { subtree: input.subtree }),
      ...(input.atRevision === undefined ? {} : { atRevision: input.atRevision }),
    }
    return await this.guard(async () => await this.read((state, viewer) => {
      const view = topologyView(state, viewer, {
        ...(input.subtree === undefined ? {} : { subtree: this.subtreeOf(input.subtree) }),
        ...(input.atRevision === undefined ? {} : { atRevision: input.atRevision }),
      })
      return { ...view, ...this.recoveryField() }
    }, 'network/topology', params, input.proof))
  }

  /**
   * Cut one page of the committed history for the viewer.
   * The proof covers the effective `{ afterRevision, limit }`; the cursor advances past invisible decisions.
   * @param input - the viewer's proof, its cursor, and the optional page size.
   * @returns the signed decisions the viewer may read and the cursor to advance to.
   */
  @Remote({ requiredCapability: 'harniverse.network' })
  async changes(input: NetworkChangesRequest): Promise<NetworkChangePage | NetworkRefusal> {
    const limit = input.limit ?? DEFAULT_PAGE
    return await this.guard(async () => await this.read((state, viewer) => {
      const slice = visibleChanges(state, viewer, input.afterRevision, limit)
      const records: SignedDecision[] = []
      for (const decision of slice.decisions) {
        const record = this.store.recordAt(decision.revision)
        /* v8 ignore next -- a held decision always carries the signature it was committed with */
        if (record === undefined) continue
        records.push(record)
      }
      return { ...slice, decisions: records, ...this.recoveryField() }
    }, 'network/changes', { afterRevision: input.afterRevision, limit }, input.proof))
  }

  /**
   * Record how far one viewer has read; acknowledgements are durable, monotone, and refused while the medium is untrusted.
   * @param input - the viewer's proof and the last revision it holds.
   * @returns the cursor now recorded, or the typed rejection.
   */
  @Remote({ requiredCapability: 'harniverse.network' })
  async ack(input: NetworkAckRequest): Promise<NetworkAckResult> {
    return await this.guard(async () => await this.read(async (state, viewer) => {
      const through = input.throughRevision
      if (!Number.isSafeInteger(through) || through < 0 || through > revisionOf(state)) {
        throw new NetworkError('INVALID_COMMAND', 'the acknowledgement names a revision that was never committed')
      }
      if (this.store.recovery !== undefined) throw new NetworkError('STATE_CORRUPT', this.store.recovery.detail)
      const prior = this.store.acks().get(viewer)?.throughRevision ?? 0
      if (through < prior) throw new NetworkError('INVALID_COMMAND', 'the acknowledgement cursor moved backwards')
      if (through > prior) {
        const record: AckRecord = { nodeId: viewer, throughRevision: through, at: this.now() }
        await this.store.acks().put(viewer, record)
        this.ctx.emit('network/ack', record)
      }
      return { ok: true, throughRevision: through }
    }, 'network/ack', { throughRevision: input.throughRevision }, input.proof))
  }

  /**
   * Register this home as the root of a new network; the owner's explicit act, idempotent once done.
   * @param input - the host admission services whose reservations the root honors from the first decision on.
   * @returns the authority's status.
   */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async create(input: NetworkCreateRequest): Promise<AuthorityStatus> {
    return await this.guard(async () => await this.enqueue(async () => {
      if (this.store.record.kind !== 'none') return this.view()
      if (this.store.recovery !== undefined) throw new NetworkError('STATE_CORRUPT', this.store.recovery.detail)
      const hosts = parseHostKeys(input.hosts ?? [])
      const [identity, key] = await Promise.all([readOrMintInstanceIdentity(this.home), ensureIdentityKey(this.home)])
      await this.store.register({
        kind: 'root',
        networkId: brandString<NetworkId>(randomUUID()),
        rootId: brandString<NetworkNodeId>(identity.instanceId),
        rootKey: key.publicKey,
        hostAccountId: this.hostAccountId(),
        createdAt: this.now(),
        hosts,
      })
      this.key = key
      return this.view()
    }))
  }

  /**
   * Report this authority to its owner.
   * @returns the status.
   */
  @Remote({ requiredCapability: 'harniverse.administer' })
  status(): Promise<AuthorityStatus> {
    return Promise.resolve(this.view())
  }

  /**
   * Ask the root for a permit to run one data operation.
   * The permit is durable before it is returned and expires within five seconds.
   * @param input - the request and the approvals it carries.
   * @param options - the node that will execute it; defaults to this instance.
   * @returns the permit, or the typed rejection.
   */
  async authorize(input: AuthorizationInput, options: AuthorizeOptions = {}): Promise<AuthorizationResult> {
    return await this.enqueue(async () => {
      const { state, signer, self } = this.requireAuthority()
      const executorId = options.executorId ?? self
      const result = await issuePermit(state, input, executorId, signer, this.now())
      if (result.kind === 'permit') await this.store.permits().put(result.permit.permitId, { permit: result.permit, issuedAt: this.now() })
      return result
    })
  }

  /**
   * Ask the root for an offline lease on a business action, for the configured term.
   * @param input - the request and the approvals it carries.
   * @param options - the node that will honor it; defaults to this instance.
   * @returns the lease, or the typed rejection.
   */
  async lease(
    input: AuthorizationInput, options: AuthorizeOptions = {},
  ): Promise<{ readonly lease: NetworkLease } | { readonly rejection: NetworkRejection }> {
    return await this.enqueue(async () => {
      const { state, signer, self } = this.requireAuthority()
      const issued = await issueLease(state, input, options.executorId ?? self, signer, this.now(), this.offlineLeaseMaxMs)
      if ('lease' in issued) await this.store.leases().put(issued.lease.leaseId, { lease: issued.lease, issuedAt: this.now() })
      return issued
    })
  }

  /**
   * Run one operation under a presented permit or lease, only at the token's executor.
   * A permit runs its operation once; every later presentation answers with the recorded result or failure.
   * @param token - the untrusted permit or lease.
   * @param request - what the executor was asked to run, and optionally its clock.
   * @param run - the operation itself; its result must be JSON-serializable.
   * @returns the operation's result, or the result recorded for a repeated permit.
   */
  async consume<T>(token: unknown, request: ConsumeRequest, run: () => Promise<T>): Promise<T> {
    const { state } = this.store
    if (state === undefined) throw new NetworkError('AUTHORITY_UNAVAILABLE', 'no network is registered here')
    if (this.self !== request.expected.executorId) throw new NetworkError('DENIED', 'this node is not the executor')
    if (isPermit(token)) return await this.spend(state, token, request.expected, run)
    evaluateLease(state, token, request.expected, request.clock ?? { now: this.now(), trusted: true })
    return await run()
  }

  /**
   * Bind a managed start to its network from the slot the host holds for it.
   * The host places a slot only against a root-signed decision, so the slot names the root this home trusts.
   */
  private async bindManagedBoot(): Promise<void> {
    const binding = this.ctx.get('networkHost')
    if (binding?.launch !== 'managed' || binding.slot === undefined) return
    await this.bindNode({
      networkId: binding.slot.networkId, rootId: binding.slot.rootId, rootKey: binding.slot.rootKey, hostAccountId: binding.hostAccountId,
    })
  }

  /**
   * Bind this home as a node of a network; its tree starts empty and fills through {@link ingest}.
   * The home's existing identity names the node: a managed home never mints one here.
   * @param binding - the network, its root, the root's key, and the account this node runs under.
   */
  async bindNode(binding: NodeBinding): Promise<void> {
    await this.enqueue(async () => {
      if (this.store.record.kind !== 'none' || this.store.recovery !== undefined) throw new NetworkError('DENIED', 'this home is already bound to a network')
      if (!UUID.test(binding.rootId) || !UUID.test(binding.networkId)) throw new NetworkError('INVALID_COMMAND', 'network and root ids must be lowercase UUIDs')
      const nodeId = brandString<NetworkNodeId>((await readInstanceIdentity(this.home)).instanceId)
      await this.store.register({ kind: 'node', ...binding, nodeId, joinedAt: this.now() })
    })
  }

  /**
   * Verify root-signed records and append them to this node's projection.
   * @param records - the records as the root published them, next revision first.
   * @returns the revision the projection now holds.
   */
  async ingest(records: readonly SignedDecision[]): Promise<{ readonly throughRevision: number }> {
    return await this.enqueue(async () => {
      const { record } = this.store
      if (record.kind !== 'node' || this.store.state === undefined) throw new NetworkError('DENIED', 'only a bound node projects decisions')
      for (const stored of records) {
        const parsed = this.verifiedRecord(stored)
        if (parsed.decision.revision !== this.revision + 1 || parsed.decision.networkId !== record.networkId
          || !verifyPeerSignature(record.rootKey, decisionMessage(parsed.decision), parsed.signature)) {
          throw new NetworkError('INVALID_PROOF', `record ${String(this.revision + 1)} is not this network's next root-signed decision`)
        }
        await this.store.commit(parsed)
        this.store.adopt(parsed)
      }
      return { throughRevision: this.revision }
    })
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job)
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }

  /** Carry a typed refusal onto the wire as a Remote failure; anything else is a defect and propagates. */
  private async guard<T>(body: () => Promise<T>): Promise<T> {
    try {
      return await body()
    } catch (error) {
      if (!(error instanceof NetworkError)) throw error
      throw new RemoteError('network-failed', error.message, { reason: error.reason, retry: retryOf(error.reason) })
    }
  }

  /** Run one viewer-bound read; an unregistered viewer or an untrusted proof is an in-band refusal. */
  private async read<T>(
    run: (state: NetworkState, viewer: NetworkNodeId) => T | Promise<T>,
    method: string,
    params: CanonicalValue,
    proof: unknown,
  ): Promise<T | NetworkRefusal> {
    const { state } = this.store
    if (state === undefined) return this.refusal('AUTHORITY_UNAVAILABLE', 'no network is registered here')
    let viewer: NetworkNodeId
    try {
      viewer = verifyReadProof(state, proof, method, params, this.now())
    } catch (error) {
      return this.refusalOf(error)
    }
    try {
      return await run(state, viewer)
    } catch (error) {
      return this.refusalOf(error)
    }
  }

  /** Answer a typed refusal; an error that is not the authority's own vocabulary is a defect and propagates. */
  private refusalOf(error: unknown): NetworkRefusal {
    if (!(error instanceof NetworkError)) throw error
    return this.refusal(error.reason, error.detail)
  }

  private refusal(reason: NetworkRejection['reason'], detail: string): NetworkRefusal {
    return { ok: false, rejection: { reason, retry: retryOf(reason), detail } }
  }

  /** Submit one envelope on the write queue: evaluate, make the record durable, then publish and answer. */
  private async commit(envelope: unknown): Promise<NetworkApplyResult> {
    return await this.enqueue(async () => {
      const { state, recovery, record } = this.store
      if (recovery !== undefined) return this.refusal('STATE_CORRUPT', recovery.detail)
      if (state === undefined || record.kind !== 'root' || this.key === undefined) {
        return this.refusal('AUTHORITY_UNAVAILABLE', 'no root is registered here')
      }
      const outcome = applyNetworkCommand(state, envelope, this.now())
      if (!outcome.ok) return { ok: false, rejection: outcome.rejection }
      if (outcome.replayed) return { ok: true, replayed: true, receipt: outcome.receipt }
      const decision = outcome.state.decisions.at(-1)
      /* v8 ignore next -- a non-replayed success always appends exactly one decision */
      if (decision === undefined) throw new Error('network-authority: a committed command produced no decision')
      const signed: SignedDecision = { decision, signature: await this.key.sign(decisionMessage(decision)) }
      try {
        await this.store.commit(signed)
      } catch {
        // Swallows the medium's own error only: the reopened records, not this error, decide what the write did.
        return await this.reconcile(decision.opId)
      }
      this.store.adopt(signed)
      this.ctx.emit('network/decision', signed)
      return { ok: true, replayed: false, receipt: outcome.receipt }
    })
  }

  /** After a write of unknown outcome: stop, reopen the medium, and let its records say whether the command committed. */
  private async reconcile(opId: SignedDecision['decision']['opId']): Promise<NetworkApplyResult> {
    await this.store.reopen()
    const committed = this.store.state?.decisions.find(entry => entry.opId === opId)
    const record = committed === undefined ? undefined : this.store.recordAt(committed.revision)
    if (committed !== undefined && record !== undefined) {
      this.ctx.emit('network/decision', record)
      const { opId, revision, affectedIds } = committed
      return { ok: true, replayed: false, receipt: { opId, revision, affectedIds } }
    }
    if (this.store.recovery !== undefined) return this.refusal('STATE_CORRUPT', this.store.recovery.detail)
    return this.refusal('AUTHORITY_UNAVAILABLE', 'the write did not reach the medium; query the operation, then resubmit the same command')
  }

  /** The state, the signer, and the node id of a writable root. */
  private requireAuthority(): { state: NetworkState; signer: NetworkSigner; self: NetworkNodeId } {
    const { state, recovery, record } = this.store
    if (recovery !== undefined) throw new NetworkError('STATE_CORRUPT', recovery.detail)
    if (state === undefined) throw new NetworkError('AUTHORITY_UNAVAILABLE', 'no network is registered here')
    const key = this.key
    if (record.kind !== 'root' || key === undefined) throw new NetworkError('AUTHORITY_UNAVAILABLE', 'this home is not the root; the root issues permits')
    return { state, signer: { sign: message => key.sign(message) }, self: record.rootId }
  }

  private hostAccountId(): HostAccountId {
    const bound = this.ctx.get('networkHost')?.hostAccountId
    if (bound !== undefined) return bound
    if (this.configuredAccount === undefined) throw new NetworkError('DENIED', 'name the kernel account this root runs under')
    return this.configuredAccount
  }

  private subtreeOf(value: string): NetworkNodeId {
    if (!UUID.test(value)) throw new NetworkError('INVALID_COMMAND', 'subtree must be a lowercase UUID')
    return brandString<NetworkNodeId>(value)
  }

  private recoveryField(): { readonly recovery?: RecoveryState } {
    const { recovery } = this.store
    return recovery === undefined ? {} : { recovery }
  }

  private spend<T>(state: NetworkState, token: unknown, expected: ConsumeExpectation, run: () => Promise<T>): Promise<T> {
    const claimed = this.claimedPermitId(token)
    const inFlight = this.spending.get(claimed)
    if (inFlight !== undefined) return inFlight as Promise<T>
    const spent = this.settle(state, token, expected, run).finally(() => {
      this.spending.delete(claimed)
    })
    this.spending.set(claimed, spent)
    return spent
  }

  private async settle<T>(state: NetworkState, token: unknown, expected: ConsumeExpectation, run: () => Promise<T>): Promise<T> {
    const permit = bindPermit(state, token, expected)
    const ledger = this.store.permits()
    const recorded = ledger.get(permit.permitId)
    if (recorded?.settlement !== undefined) return this.settled(recorded.settlement) as T
    if (this.now() >= permit.expiresAt) throw new NetworkError('EXPIRED', 'the permit has expired')
    const issuedAt = recorded?.issuedAt ?? this.now()
    await ledger.put(permit.permitId, { permit, issuedAt, settlement: { kind: 'pending', at: this.now() } })
    let result: T
    try {
      result = await run()
    } catch (error) {
      try {
        await ledger.put(permit.permitId, { permit, issuedAt, settlement: { kind: 'failed', at: this.now(), error: String(error) } })
      } catch {
        // Swallows the ledger write's failure only: the operation's own failure is what the caller must see.
      }
      throw error
    }
    try {
      await ledger.put(permit.permitId, { permit, issuedAt, settlement: { kind: 'consumed', at: this.now(), value: JSON.stringify({ value: result }) } })
    } catch {
      throw new NetworkError('OUTCOME_UNKNOWN', 'the operation ran but its result could not be recorded')
    }
    return result
  }

  /** Answer a repeated permit with what its first spending produced. */
  private settled(settlement: PermitSettlement): unknown {
    if (settlement.kind === 'pending') throw new NetworkError('OUTCOME_UNKNOWN', 'this permit was already spent and its result was never recorded')
    if (settlement.kind === 'failed') throw new NetworkError('OUTCOME_UNKNOWN', `this permit already failed: ${settlement.error}`)
    return (JSON.parse(settlement.value) as { value: unknown }).value
  }

  private claimedPermitId(token: unknown): string {
    try {
      return parsePermit(token).permitId
    } catch {
      // The parser reports every malformed field as NetworkError; a presented permit is only ever INVALID_PROOF.
      throw new NetworkError('INVALID_PROOF', 'the permit is malformed')
    }
  }

  /** Parse one published record; anything the governance parser refuses is not a proof. */
  private verifiedRecord(stored: SignedDecision): SignedDecision {
    try {
      return parseSignedDecision(stored)
    } catch {
      // The parser reports every malformed field as an Error; a presented record is only ever INVALID_PROOF.
      throw new NetworkError('INVALID_PROOF', 'the record is malformed')
    }
  }
}

/** Whether a presented token claims to be a permit; everything else is judged as a lease. */
function isPermit(token: unknown): boolean {
  return typeof token === 'object' && token !== null && 'permitId' in token
}

export default NetworkAuthority
