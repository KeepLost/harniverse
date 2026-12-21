/**
 * Instance network authority service (`ctx.networkAuthority`): the durable root committer behind the
 * capability-gated `network` Remote, the node projection, the ledger an executor settles permits in, and the control
 * channel a node reaches its root on. One service keeps both roles: a root signs, a node projects and asks.
 * A command exists once its record is durable; every projection is folded back from the records alone.
 * @module @deepseek-ai/dsh-network-authority
 */

import { randomUUID } from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import {
  applyNetworkCommand,
  bindPermit,
  commandMessage,
  decisionMessage,
  evaluateLease,
  issueLease,
  issuePermit,
  leaseMessage,
  NetworkError,
  normalizeOrigin,
  parseAuthorizationInput,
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
  type Initiation,
  type NetworkCommand,
  type NetworkEnvelope,
  type NetworkId,
  type NetworkLease,
  type NetworkNodeId,
  type NetworkOperation,
  type NetworkOpId,
  type NetworkRejection,
  type NetworkSigner,
  type NetworkState,
  type RootPort,
  type SignedDecision,
  type SubtreeHandover,
  type SubtreeSplit,
} from '@deepseek-ai/dsh-network-governance'
import { readIdentityKey, readInstanceIdentity, readOrMintInstanceIdentity, verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import { BusinessEnrollment, BusinessLink, enrollBusiness, type NetworkBusinessLink, type NetworkLinks } from './business.ts'
import { ControlEnrollment } from './enroll.ts'
import { ensureIdentityKey, type IdentityKey } from './keys.ts'
import { ControlLink, enrollControl } from './link.ts'
import {
  cancelMerge, followDeparture, handOver, hostConnectorOf, mergeSubtree, rebindMembers, resolveMerge, succeedMerge, type MergeResolution,
  type HeldSlot, type HostConnector, type MergeOptions, type MergeOutcome,
} from './merge.ts'
import { destroyLocalIdentity, hostChannelOf } from './lifecycle.ts'
import { nodeRowsOf, relationOf, type QueueReader, type TransferReader } from './admin.ts'
import { requestOf } from './entries.ts'
import { networkAuthorityDomainSpec, parseSignedDecision } from './spec.ts'
import { AuthorityStore } from './store.ts'
import type {
  AckRecord,
  AuthorityRecord,
  AuthorityStatus,
  AuthorizeOptions,
  ConsumeRequest,
  EntryLogPage,
  EntryRequest,
  NetworkAuditPage,
  NetworkAuditRequest,
  NetworkOverview,
  NetworkRelationRequest,
  NetworkRelationResult,
  LeaseAnswer,
  NetworkAckRequest,
  NetworkAckResult,
  NetworkApplyRequest,
  NetworkApplyResult,
  NetworkAuthorizeRequest,
  NetworkAuthorizeResult,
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
  NodeControl,
  PermitSettlement,
  RecoveryState,
} from './types.ts'

export type * from './types.ts'
export type { BusinessRequest, EnrollProof, NetworkBusinessLink, NetworkLinks } from './business.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/** History page size when a viewer names none. */
const DEFAULT_PAGE = 64

/** How often a node pulls its root's decisions, in milliseconds. */
const DEFAULT_SYNC_INTERVAL_MS = 15_000

/** How a local entry that named no principal is recorded: this home's own identity, by the key that signs for it. */
const IDENTITY_KEY = 'identity-key'

/**
 * How a relation the owner submits through the management plane is recorded: the Remote that carried it, and the
 * capability that Remote declares.
 */
const REMOTE_ENTRY: Initiation = { entry: 'caller', caller: { principal: 'remote:network/relation', auth: 'grant:harniverse.administer' } }

/** The record of a home bound as a node. */
type NodeRecord = Extract<AuthorityRecord, { readonly kind: 'node' }>

declare module '@deepseek-ai/cordis' {
  interface Context {
    networkAuthority: NetworkAuthority
    /** The host's revision memory; present only where a host admission provider is bound. */
    networkWatermark: NetworkWatermark
    /** The host's binding of this process; present only where host admission admitted this start. */
    networkHost: NetworkHostBinding
    /** The business channel to the other instances of this network; present wherever the authority is. */
    networkLinks: NetworkLinks
    /** A carrier that reaches the host admission services of other accounts; present where a plugin provides one. */
    networkHostCarrier?: {
      link(hostAccountId: HostAccountId | undefined): Promise<{ call(method: string, params: unknown): Promise<unknown> }>
    }
  }
}

/** The network authority; one storage domain holds its records and one queue orders every write. */
export class NetworkAuthority extends TypertRemoteService {
  static inject = ['storageDomain']

  static Config: z<NetworkAuthorityConfig> = z.object({
    dshHome: z.string(),
    offlineLeaseMaxMs: z.natural().default(0),
    hostAccountId: z.string(),
    controlOrigin: z.string(),
    syncIntervalMs: z.natural().default(DEFAULT_SYNC_INTERVAL_MS),
  })

  private readonly ownerCtx: Context
  private readonly home: string
  private readonly offlineLeaseMaxMs: number
  private readonly syncIntervalMs: number
  /** The origin nodes reach this root on, normalized; `undefined` where none is configured. */
  private readonly controlOrigin: string | undefined
  private readonly configuredAccount: HostAccountId | undefined
  private readonly store: AuthorityStore
  private key: IdentityKey | undefined
  /** The identity key of a node, read once per start; a node never mints one. */
  private nodeKey: IdentityKey | undefined
  private tail: Promise<unknown> = Promise.resolve()
  /** Permits an executor is spending right now; a second presentation of one waits on the same result. */
  private readonly spending = new Map<string, Promise<unknown>>()
  /** The admission decision a node keeps for an enrollment it has not completed. */
  private admission: SignedDecision | undefined
  /** The business links of this process, by instance; a link enrolls once and is rebuilt only when it fails or its address moves. */
  private readonly business = new Map<NetworkNodeId, { readonly origin: string; readonly link: Promise<NetworkBusinessLink> }>()
  /** An enrollment the root completed without a Grant, as in `bypass` mode; process memory, because a record holds only Grants. */
  private enrolled = false
  private enrolling: Promise<NodeControl> | undefined
  /** The highest revision this node acknowledged in this process. */
  private acknowledged: number | undefined
  private syncing: Promise<{ readonly throughRevision: number }> | undefined
  private linked: ControlLink | undefined

  constructor(ctx: Context, config: NetworkAuthorityConfig = {}) {
    super(ctx, 'networkAuthority', { namespace: 'network' })
    this.ownerCtx = ctx
    this.home = resolveDshHome(config.dshHome)
    // The exported Config schema fills the defaulted terms in every Loader mount; the assertion records that resolution.
    const resolved = config as NetworkAuthorityConfig & Required<Pick<NetworkAuthorityConfig, 'offlineLeaseMaxMs' | 'syncIntervalMs'>>
    this.offlineLeaseMaxMs = resolved.offlineLeaseMaxMs
    this.syncIntervalMs = resolved.syncIntervalMs
    this.controlOrigin = config.controlOrigin === undefined ? undefined : normalizeOrigin(config.controlOrigin)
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
    else this.openControl()
    // The enrollment route rides the web server wherever one is mounted; without one there is nothing to serve.
    this.ownerCtx.inject(['webServer'], (webCtx) => {
      webCtx.effect(
        () => webCtx.webServer.register(new ControlEnrollment(this.ownerCtx, this.store, () => this.now()).route),
        'network-authority: control enroll route',
      )
      webCtx.effect(
        () => webCtx.webServer.register(new BusinessEnrollment(this.ownerCtx, this.store, () => this.now()).route),
        'network-authority: business enroll route',
      )
    })
    this.ownerCtx.provide('networkLinks', { link: id => this.businessLink(id) } satisfies NetworkLinks)
    // The first settlement waits until this service is reachable: the records it commits are announced to its listeners.
    this.ownerCtx.effect(() => {
      const timer = setImmediate(() => { void this.settleSelf().catch(() => undefined) })
      return () => { clearImmediate(timer) }
    }, 'network-authority: first settlement')
    this.ownerCtx.effect(() => async () => {
      await this.tail
      this.key = undefined
      this.nodeKey = undefined
      this.business.clear()
      await this.store.close()
    }, 'network-authority lifecycle')
  }

  /** Whether a network is registered here, as a root or as a node. */
  get governed(): boolean {
    return this.store.record.kind !== 'none'
  }

  /** Whether this home is the root of its network. */
  get isRoot(): boolean {
    return this.store.record.kind === 'root'
  }

  /** This instance's node id in its network; `undefined` while no network is registered. */
  get self(): NetworkNodeId | undefined {
    const { record } = this.store
    return record.kind === 'root' ? record.rootId : record.kind === 'node' ? record.nodeId : undefined
  }

  /**
   * The committed projections this home holds, for the plugins of the same process that judge network actions here.
   * A root holds the whole tree; a node holds what its read domain showed it. The value is shared, never a copy: read only.
   * @returns the committed projections, or `undefined` before the home's store opened.
   */
  snapshot(): NetworkState | undefined {
    return this.store.state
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
   * @returns the serving mode; the network, its root, the root's pinned key, and the control origin when registered;
   *   the revision, the lease term, and every acknowledgement.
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
    const controlOrigin = record.kind === 'root' ? this.controlOrigin : record.control?.origin
    const successor = this.store.state?.successor
    return {
      mode, networkId: record.networkId, rootId: record.rootId, rootKey: record.rootKey,
      ...(controlOrigin === undefined ? {} : { controlOrigin }), ...common, acks,
      ...(successor === undefined ? {} : { successor }),
    }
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
   * A committed operation answers with its signed record beside the original receipt; a node settles a lost answer with it.
   * @param input - the viewer's proof and the operation id.
   * @returns the committed record with its receipt, or that nothing committed under that id.
   */
  @Remote({ requiredCapability: 'harniverse.network' })
  async operation(input: NetworkOperationRequest): Promise<NetworkOperationResult> {
    return await this.guard(async () => await this.read((state, viewer) => {
      const decision = state.decisions.find(entry => entry.opId === input.opId && entry.actor === viewer)
      if (decision === undefined) return { ok: true, status: 'absent' }
      const record = this.store.recordAt(decision.revision)
      /* v8 ignore next -- a held decision always carries the signature it was committed with */
      if (record === undefined) throw new Error('network-authority: a committed decision is held without its signature')
      return { ok: true, status: 'committed', receipt: { opId: decision.opId, revision: decision.revision, affectedIds: decision.affectedIds }, record }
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
   * Ask this root for a permit, or for a lease, on behalf of the signing node.
   * The proof must cover `network/authorize` and the exact `{ input, executorId?, lease? }` the node signed, and its
   * viewer must be the asking actor: a node asks only for itself. The request is then judged and answered as the local
   * `authorize` and `lease` answer it, the ledger writes included.
   * @param input - the node's proof, its request, the optional executor, and whether it asks for a lease.
   * @returns the permit, the lease, the typed rejection, or the typed refusal.
   */
  @Remote({ requiredCapability: 'harniverse.network', exportName: 'authorize' })
  async authorizeOverLink(input: NetworkAuthorizeRequest): Promise<NetworkAuthorizeResult> {
    const lease = input.lease === true
    const params = {
      input: input.input,
      ...(input.executorId === undefined ? {} : { executorId: input.executorId }),
      ...(input.lease === undefined ? {} : { lease: input.lease }),
    }
    return await this.guard(async () => await this.read(async (_state, viewer) => {
      if (viewer !== input.input.actorId) return this.refusal('INVALID_PROOF', 'a node asks only for itself')
      const request = parseAuthorizationInput(input.input)
      if (!lease) return await this.issuePermit(request, input.executorId ?? viewer)
      const issued = await this.issueLease(request, input.executorId ?? viewer)
      return 'lease' in issued ? { kind: 'lease', lease: issued.lease } : { kind: 'rejected', rejection: issued.rejection }
    }, 'network/authorize', params, input.proof))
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
   * Report the network as the management plane shows it: the status, every node with the relation it stands under and
   * the decisions it has not acknowledged, every rule, the host's revision memory, and the operational facts of the
   * queue and transfer services this composition mounts. The tree answers no audit body: {@link audit} reads one
   * queue's log.
   * @returns the overview.
   */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async overview(): Promise<NetworkOverview> {
    return await this.guard(async () => await this.readOverview())
  }

  /**
   * Submit one relation operation as this home for the owner: a withdrawal, a re-admission, a detach, a destroy, an
   * endpoint registration or release, or a rule issued or revoked.
   * The command is a local entry outside any agent run: the authority records it in the entry log before it signs,
   * under the Remote that carried it and the capability that Remote declares, and refuses it with
   * `ENTRY_LOG_UNAVAILABLE` when the log cannot hold the record. Who may commit the operation, and over what, the
   * root judges as it judges any command: a rule this home holds no basis for is refused there as it is here.
   * @param input - the operation and the fields it reads.
   * @returns the receipt, or the typed refusal.
   */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async relation(input: NetworkRelationRequest): Promise<NetworkRelationResult> {
    return await this.guard(async () => {
      const answer = await this.command(relationOf(input), REMOTE_ENTRY)
      return answer.ok ? { ok: true, replayed: answer.replayed, receipt: answer.receipt } : answer
    })
  }

  /**
   * Read one queue's audit body for the owner, as the broker that keeps the log answers it.
   * The read takes a `queue.audit` permit for this instance and leaves its record at the broker; an instance that
   * holds no such rule is refused, so the capability that reaches this Remote is no audit right by itself.
   * @param input - the broker, the queue, the offsets, and the reason the log is read.
   * @returns the page with the record of the read.
   */
  @Remote({ requiredCapability: 'harniverse.administer' })
  async audit(input: NetworkAuditRequest): Promise<NetworkAuditPage> {
    return await this.guard(async () => {
      const { networkId } = this.network()
      const queue = this.ctx.get('networkQueue') as QueueReader | undefined
      if (queue === undefined) throw new NetworkError('DENIED', 'this composition mounts no network queue service')
      return await queue.auditRead(
        { networkId, brokerId: brandString<NetworkNodeId>(input.brokerId), queueId: input.queueId },
        { fromOffset: input.fromOffset, ...(input.toOffset === undefined ? {} : { toOffset: input.toOffset }), reason: input.reason },
      )
    })
  }

  /**
   * Ask the root for a permit to run one data operation.
   * The permit is durable before it is returned and expires within five seconds.
   * A root issues locally; a node asks over its control channel, and a root it cannot reach answers
   * `{ kind: 'rejected', rejection: { reason: 'AUTHORITY_UNAVAILABLE', retry: 'reconnect' } }`.
   * @param input - the request and the approvals it carries.
   * @param options - the node that will execute it; defaults to this instance.
   * @returns the permit, or the typed rejection.
   */
  async authorize(input: AuthorizationInput, options: AuthorizeOptions = {}): Promise<AuthorizationResult> {
    if (this.nodeRecord() === undefined) return await this.issuePermit(input, options.executorId)
    const answer = await this.asked(link => link.authorize(input, options.executorId))
    if ('ok' in answer) return { kind: 'rejected', rejection: answer.rejection }
    return answer
  }

  /**
   * Ask the root for an offline lease on a business action, for the configured term.
   * A root issues locally; a node asks over its control channel and keeps the lease it is issued, with its original
   * deadline, so {@link heldLease} finds it while the root is unreachable.
   * @param input - the request and the approvals it carries.
   * @param options - the node that will honor it; defaults to this instance.
   * @returns the lease, or the typed rejection.
   */
  async lease(input: AuthorizationInput, options: AuthorizeOptions = {}): Promise<LeaseAnswer> {
    const node = this.nodeRecord()
    if (node === undefined) return await this.issueLease(input, options.executorId)
    const answer = await this.asked(link => link.lease(input, options.executorId))
    if ('ok' in answer) return { rejection: answer.rejection }
    if ('lease' in answer) {
      if (!issuedBy(node, answer.lease)) return { rejection: this.unreachable('the root answered with a lease that is not its signature') }
      const { lease } = answer
      await this.enqueue(() => this.store.leases().put(lease.leaseId, { lease, issuedAt: lease.issuedAt }))
    }
    return answer
  }

  /**
   * Find a lease the root issued to this node that an executor may present while the root is unreachable.
   * The lease is returned as it was issued; whether it still holds is judged where it is consumed.
   * @param expected - what the executor was asked to run.
   * @param now - the caller's clock in Unix milliseconds.
   * @returns the newest unexpired lease matching the executor, the holder, the action, and the resource digest.
   */
  heldLease(expected: ConsumeExpectation, now: number): NetworkLease | undefined {
    let held: NetworkLease | undefined
    for (const [, { lease }] of this.store.leases().entries()) {
      if (lease.executorId !== expected.executorId || lease.holder !== expected.actorId || lease.action !== expected.action
        || lease.resourceDigest !== expected.resourceDigest || now >= lease.expiresAt) {
        continue
      }
      if (held === undefined || lease.issuedAt > held.issuedAt) held = lease
    }
    return held
  }

  /**
   * Ask the root over this node's control channel.
   * A root that cannot be asked, for whatever reason, answers the typed refusal of an unreachable authority.
   * @param request - one call on the link.
   * @returns the call's answer, or `AUTHORITY_UNAVAILABLE` with a reconnect.
   */
  private async asked<T extends object>(request: (link: ControlLink) => Promise<T | NetworkRefusal>): Promise<T | NetworkRefusal> {
    try {
      return await request(await this.link())
    } catch (error) {
      // Swallows the link's own failure only: for the caller an authority it cannot ask is unavailable, whatever it said.
      return { ok: false, rejection: this.unreachable(detailOf(error)) }
    }
  }

  private unreachable(detail: string): NetworkRejection {
    return { reason: 'AUTHORITY_UNAVAILABLE', retry: 'reconnect', detail }
  }

  /**
   * Issue one permit on the write queue, exactly as a local request and a request asked over the link are issued.
   * @param input - the request and the approvals it carries.
   * @param executorId - the node that will execute it.
   * @returns the permit, or the typed rejection.
   */
  private issuePermit(input: AuthorizationInput, executorId: NetworkNodeId | undefined): Promise<AuthorizationResult> {
    return this.enqueue(async () => {
      const { state, signer, self } = this.requireAuthority()
      const result = await issuePermit(state, input, executorId ?? self, signer, this.now())
      if (result.kind === 'permit') await this.store.permits().put(result.permit.permitId, { permit: result.permit, issuedAt: this.now() })
      return result
    })
  }

  /**
   * Issue one offline lease on the write queue, exactly as a local request and a request asked over the link are issued.
   * @param input - the request and the approvals it carries.
   * @param executorId - the node that will honor it.
   * @returns the lease, or the typed rejection.
   */
  private issueLease(input: AuthorizationInput, executorId: NetworkNodeId | undefined): Promise<LeaseAnswer> {
    return this.enqueue(async () => {
      const { state, signer, self } = this.requireAuthority()
      const issued = await issueLease(state, input, executorId ?? self, signer, this.now(), this.offlineLeaseMaxMs)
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
   * The host places a slot only against a root-signed decision, so the slot names the root this home trusts; it also
   * hands the control origin and that decision, with which the node enrolls.
   */
  private async bindManagedBoot(): Promise<void> {
    const binding = this.ctx.get('networkHost')
    if (binding?.launch !== 'managed' || binding.slot === undefined) return
    const { slot } = binding
    await this.bindNode({
      networkId: slot.networkId, rootId: slot.rootId, rootKey: slot.rootKey, hostAccountId: binding.hostAccountId,
      ...(slot.controlOrigin === undefined ? {} : { controlOrigin: slot.controlOrigin }),
      ...(slot.admission === undefined ? {} : { admission: slot.admission }),
    })
  }

  /**
   * Settle what this home owes on its own: a split root commits the adoption it was registered for, a frozen root
   * reads its host slot for the merge's outcome, and a node whose relation ended leaves, is promoted, or follows.
   * Called after every mount and on every sync; each step is idempotent and retries what the host has not answered.
   */
  async settleSelf(): Promise<void> {
    const { record } = this.store
    if (record.kind === 'root') {
      if (record.adoption !== undefined) await this.adoptPending()
      await resolveMerge(this.own)
      return
    }
    if (record.kind === 'node') await this.follow()
  }

  /**
   * Apply what this node's projection says about itself: leave when its relation ended, get promoted when a split
   * names it the root of a new network, or follow its domain once its host slot moved.
   * A home with no host admission service, or one whose host has not answered yet, stays as it is until the next sync.
   * @returns whether the home now stands elsewhere than it did.
   */
  async follow(): Promise<boolean> {
    return await followDeparture(this.own, () => destroyLocalIdentity(this.home))
  }

  /**
   * Freeze this network around one pending merge and sign the consent the joining parent redeems.
   * From the freeze on nothing commits here but the merge's end, and no business permit is issued.
   * @param target - the network that takes this tree over.
   * @param options - how long the consent stays redeemable; ten minutes by default.
   * @returns the handover the joining parent builds its merge from.
   * @throws a `NetworkError` naming a home that is not a root or a root that could not freeze.
   */
  async handOver(
    target: { readonly networkId: NetworkId; readonly rootId: NetworkNodeId; readonly rootKey: string },
    options: { readonly ttlMs?: number } = {},
  ): Promise<SubtreeHandover> {
    return await handOver(this.own, target, options)
  }

  /**
   * Record that the target network committed the merge, then move this home there once its own slot confirms it.
   * @param record - the target root's signed `subtree.join` record.
   * @returns the root's answer to the command.
   */
  async succeedMerge(record: SignedDecision): Promise<NetworkApplyResult> {
    return await succeedMerge(this.own, record)
  }

  /**
   * Unfreeze after the target network sealed the merge's operation id without committing it.
   * @param termination - the target root's signed `op.abort` record.
   * @returns the root's answer to the command.
   */
  async cancelMerge(termination: SignedDecision): Promise<NetworkApplyResult> {
    return await cancelMerge(this.own, termination)
  }

  /**
   * Settle this root's pending merge once more and report how it stands: `moved` or `restored` after a settlement,
   * `waiting` with the reason while its host admission service holds neither a confirmed slot nor a sealed
   * termination, and `idle` for a home that is not a frozen root.
   * @returns how the root stands now.
   */
  async resolve(): Promise<MergeResolution> {
    return await resolveMerge(this.own)
  }

  /**
   * Move the host slots of the members one carried tree names into the network of a new root's record.
   * @param decision - the old domain's root-signed decision that moved the members.
   * @param proof - the new root's signed record that admits them.
   * @param root - the root of the network the members move to.
   * @param origin - the control origin the moved slots name; defaults to this root's own.
   * @param connector - how host admission services are reached; defaults to this process's carrier or its own account.
   * @returns the members whose slots moved.
   */
  moveMembers(
    decision: SignedDecision, proof: SignedDecision, root: { readonly id: NetworkNodeId; readonly key: string }, origin?: string,
    connector?: HostConnector,
  ): Promise<readonly NetworkNodeId[]> {
    return rebindMembers(this.own, connector ?? hostConnectorOf(this.ctx), decision, proof, root, origin)
  }

  /**
   * Merge one whole tree into this network as its joining parent, then tell the old root and move the members this
   * process can reach.
   * @param handover - what the old root handed over.
   * @param options - the old root's account and home, the basis, and the channels to its other places.
   * @returns how the merge ended.
   * @throws a `NetworkError` naming an unregistered home or an account no channel reaches.
   */
  async mergeSubtree(handover: SubtreeHandover, options: MergeOptions): Promise<MergeOutcome> {
    return await mergeSubtree(this.own, handover, options)
  }

  /**
   * The business link to one registered instance of this network: the root is reached on its control origin, any
   * other node on the address it registered. A link enrolls with a proof of this home's key and rides the Grant it got;
   * it stays open for the process and is built again only when it fails or the instance's address moves.
   * @param instanceId - the instance to reach.
   * @returns the link.
   * @throws a `NetworkError` with `AUTHORITY_UNAVAILABLE` when no registered address reaches that instance or it cannot be enrolled at.
   */
  async businessLink(instanceId: NetworkNodeId): Promise<NetworkBusinessLink> {
    const origin = this.addressOf(instanceId)
    const held = this.business.get(instanceId)
    if (held !== undefined && held.origin === origin) return held.link
    const link = this.enrollBusinessLink(instanceId, origin).catch((error: unknown) => {
      // Swallows nothing: a link that failed to open is forgotten so the next call enrolls afresh.
      this.business.delete(instanceId)
      throw error
    })
    this.business.set(instanceId, { origin, link })
    return link
  }

  /** The address a business link to one instance dials: the root's control origin, else the address the instance registered. */
  private addressOf(instanceId: NetworkNodeId): string {
    const { record, state } = this.store
    if (record.kind === 'none' || state === undefined) throw new NetworkError('AUTHORITY_UNAVAILABLE', 'no network is registered here')
    const self = record.kind === 'root' ? record.rootId : record.nodeId
    if (instanceId === self) throw new NetworkError('DENIED', 'this home is that instance')
    const root = record.kind === 'root' ? this.controlOrigin : record.control?.origin
    const registered = state.endpoints.find(endpoint => endpoint.instanceId === instanceId && endpoint.releasedRevision === undefined)
    const origin = instanceId === record.rootId ? root : registered?.endpointId
    if (origin === undefined) {
      throw new NetworkError('AUTHORITY_UNAVAILABLE', `no registered address reaches ${instanceId}`)
    }
    return origin
  }

  private async enrollBusinessLink(instanceId: NetworkNodeId, origin: string): Promise<NetworkBusinessLink> {
    const { record } = this.store
    /* v8 ignore next -- the address this link dials was read from a registered record a moment ago */
    if (record.kind === 'none') throw new NetworkError('AUTHORITY_UNAVAILABLE', 'no network is registered here')
    const self = record.kind === 'root' ? record.rootId : record.nodeId
    const key = await this.signer()
    const { grantId } = await enrollBusiness({ origin, networkId: record.networkId, instanceId: self, key, now: () => this.now() })
    return new BusinessLink({ origin, instanceId, ...(grantId === undefined ? {} : { grantId }), key })
  }

  /** Hand a destroyed root's disposal list to the host admission service of this account before the record commits. */
  private async custody(signed: SignedDecision): Promise<void> {
    const host = hostChannelOf(this.ctx)
    const key = this.key
    // The key is the root's own: the commit this runs in already checked it holds one.
    /* v8 ignore next -- a root that reached the commit holds its key */
    if (host === undefined || key === undefined) {
      throw new NetworkError('DENIED', 'this root cannot hand its disposal list to a host admission service')
    }
    try {
      await host.call('host.custody', { rootKey: key.publicKey, decision: signed })
    } catch {
      // Swallows the host's refusal only: a root whose list the host will not keep does not destroy itself.
      throw new NetworkError('DENIED', 'the host admission service refused to keep this root\'s disposal list')
    }
  }

  /** Take the key a split's new root signs with: the home key it just registered the new network with. */
  private takeRootKey(key: IdentityKey): void {
    this.key = key
  }

  /** Commit the adoption a split root owes, then rebind the members this account's host service holds. */
  private async adoptPending(): Promise<void> {
    const { record } = this.store
    /* v8 ignore next -- the settlement calls this for a root only */
    if (record.kind !== 'root' || record.adoption === undefined) return
    const owed = record.adoption
    const answer = await this.command({ type: 'subtree.adopt', record: owed.record, predecessor: owed.predecessor })
    if (!answer.ok) throw new NetworkError(answer.rejection.reason, answer.rejection.detail)
    await this.store.adopted()
    // The adoption just committed against this very record, which the reducer checked for a split of this network.
    /* v8 ignore next -- a committed adoption always comes from an ending decision */
    const split = splitOf(owed.record, record.networkId)
    /* v8 ignore next -- and that ending always carries the split of this network */
    if (split === undefined) return
    const key = await this.signer()
    await rebindMembers(this.own, hostConnectorOf(this.ctx), owed.record, answer.record, { id: record.rootId, key: key.publicKey })
  }

  /**
   * Bind this home afresh as a node of the slot's network: the old projection is dropped, the slot's record is
   * projected, and the node enrolls with it as its credential.
   * @param slot - the slot the host moved to another network.
   */
  private async rebindTo(slot: HeldSlot): Promise<void> {
    const previous = this.nodeRecord()
    await this.exclusive(async () => {
      await this.store.register({
        kind: 'node', networkId: slot.networkId, rootId: slot.rootId, rootKey: slot.rootKey, hostAccountId: slot.hostAccountId,
        nodeId: slot.instanceId, joinedAt: this.now(),
        ...(slot.controlOrigin === undefined ? {} : { control: { origin: normalizeOrigin(slot.controlOrigin) } }),
      })
    })
    this.linked = undefined
    this.enrolled = false
    // The slot the node follows always carries the record that admitted it; the registry places no other.
    await this.ingest([slot.admission])
    const node = this.nodeRecord()
    if (node?.control === undefined) return
    this.admission = slot.admission
    try {
      await this.enroll(node, node.control)
    } catch {
      // Swallows the enrollment's own failure only: the node stays bound, and its next pull asks the root again.
    }
    if (previous?.control === undefined) this.startSync()
  }

  /**
   * Re-arm the control channel of a bound node at every start.
   * A managed start hands the admission decision of its slot again, so an enrollment the node never completed is
   * retried by its next pull, and the sync timer resumes.
   */
  private openControl(): void {
    const node = this.nodeRecord()
    if (node?.control === undefined) return
    const handed = this.ctx.get('networkHost')?.slot?.admission
    if (handed !== undefined && opensNode(handed, node.networkId, node.rootKey, node.nodeId)) this.admission = handed
    this.startSync()
  }

  /**
   * Bind this home as a node of a network; its tree starts empty and fills through {@link ingest}.
   * The home's existing identity names the node: a managed home never mints one here.
   * A binding with a control origin gives the node its control channel: it enrolls at the root unless a Grant was handed
   * directly, and from then on it pulls the root's decisions on the sync timer.
   * @param binding - the network, its root, the root's key, the account this node runs under, and its control channel.
   * @throws a `NetworkError` naming an already bound home, identifiers that are not lowercase UUIDs, or an admission
   *   decision that is not this root's admission of this node.
   */
  async bindNode(binding: NodeBinding): Promise<void> {
    await this.enqueue(async () => {
      if (this.store.record.kind !== 'none' || this.store.recovery !== undefined) throw new NetworkError('DENIED', 'this home is already bound to a network')
      if (!UUID.test(binding.rootId) || !UUID.test(binding.networkId)) throw new NetworkError('INVALID_COMMAND', 'network and root ids must be lowercase UUIDs')
      const nodeId = brandString<NetworkNodeId>((await readInstanceIdentity(this.home)).instanceId)
      if (binding.admission !== undefined && !opensNode(binding.admission, binding.networkId, binding.rootKey, nodeId)) {
        throw new NetworkError('INVALID_COMMAND', 'the admission decision is not this root\'s admission of this node')
      }
      await this.store.register({
        kind: 'node', networkId: binding.networkId, rootId: binding.rootId, rootKey: binding.rootKey,
        hostAccountId: binding.hostAccountId, nodeId, joinedAt: this.now(),
        ...(binding.controlOrigin === undefined ? {} : {
          control: {
            origin: normalizeOrigin(binding.controlOrigin),
            ...(binding.grantId === undefined ? {} : { grantId: binding.grantId }),
          },
        }),
      })
      this.admission = binding.admission
    })
    const node = this.nodeRecord()
    const control = node?.control
    if (node === undefined || control === undefined) return
    if (control.grantId === undefined) {
      try {
        await this.enroll(node, control)
      } catch {
        // Swallows the enrollment's own failure only: the node stays bound, and its next pull asks the root again.
      }
    }
    this.startSync()
  }

  /**
   * Verify root-signed records and append them to this node's projection.
   * A node reads only what its read domain shows, so each record must simply be later than anything held; the cursor
   * the root reported is then accounted for, hidden decisions included, and made durable with the node's record.
   * Each record becomes durable before it is published as a `network/decision`.
   * @param records - the records as the root published them, earliest first.
   * @param through - the cursor the root reported for the page they came from.
   * @returns the cursor the node now accounts for.
   */
  async ingest(records: readonly SignedDecision[], through?: number): Promise<{ readonly throughRevision: number }> {
    return await this.enqueue(async () => {
      const { record } = this.store
      if (record.kind !== 'node' || this.store.state === undefined) throw new NetworkError('DENIED', 'only a bound node projects decisions')
      // Every record is verified before the first one is written, so a refused page leaves the projection untouched.
      let held = this.revision
      const page = records.map((stored) => {
        const parsed = this.verifiedRecord(stored)
        if (through !== undefined && parsed.decision.revision > through) {
          throw new NetworkError('INVALID_PROOF', `record ${String(parsed.decision.revision)} lies beyond the cursor the root reported`)
        }
        if (parsed.decision.revision <= held || parsed.decision.networkId !== record.networkId
          || !verifyPeerSignature(record.rootKey, decisionMessage(parsed.decision), parsed.signature)) {
          throw new NetworkError('INVALID_PROOF', `record ${String(parsed.decision.revision)} is not a later decision signed by this network's root`)
        }
        held = parsed.decision.revision
        return parsed
      })
      if (through !== undefined && record.control === undefined) throw new NetworkError('DENIED', 'a node without a control channel accounts for no cursor')
      for (const parsed of page) {
        await this.store.commit(parsed)
        this.store.adopt(parsed)
        this.ctx.emit('network/decision', parsed)
      }
      if (through !== undefined) await this.store.advance(through)
      return { throughRevision: this.revision }
    })
  }

  /**
   * Submit one operation as this home through {@link rootPort}.
   * The signed command is built here: a fresh operation id, the held revision, this instance as the actor, its network
   * as the audience, and an initiation taken from the process's initiator context at signing unless the caller holds one.
   * A command from a local entry outside any run is recorded in the entry log before it is signed; one the log cannot
   * hold is refused with `ENTRY_LOG_UNAVAILABLE` and nothing is signed for it. A command from an agent run needs no
   * such record. A stale revision is answered once: the home syncs and submits a fresh command.
   * @param operation - the operation to commit.
   * @param initiation - the initiation an in-process caller already holds; absent derives it at signing.
   * @returns the receipt, or the typed refusal.
   * @throws a `NetworkError` with `ENTRY_LOG_UNAVAILABLE` when the entry log could not hold a local entry's command.
   */
  async command(operation: NetworkOperation, initiation?: Initiation): Promise<NetworkApplyResult> {
    const port = this.rootPort()
    const submit = async (): Promise<NetworkApplyResult> => {
      return await port.apply(await this.signed(operation, initiation))
    }
    const first = await submit()
    if (!first.ok && first.rejection.reason === 'STALE_REVISION') {
      await this.sync()
      return await submit()
    }
    return first
  }

  /**
   * Record one local entry before the command it asked for is signed, exactly as `command` records its own.
   * For a sequence that signs outside `command`, as a birth does.
   * A `caller` entry is recorded with the principal its boundary authenticated and how, or with this home's own
   * identity where the boundary named none; a `session` entry, a command from an agent run, records nothing.
   * @param operation - the operation the entry asked this home to sign.
   * @param initiation - how the command entered this instance, taken at its trusted entry.
   * @param opId - the operation id the command will carry.
   * @throws a `NetworkError` with `ENTRY_LOG_UNAVAILABLE` when the record cannot land; nothing is signed for it.
   * @throws a `NetworkError` with `AUTHORITY_UNAVAILABLE` where a `caller` entry finds no network registered.
   */
  async recordEntry(operation: NetworkOperation, initiation: Initiation, opId: NetworkOpId): Promise<void> {
    if (initiation.entry !== 'caller') return
    await this.entered(requestOf(operation), initiation, opId)
  }

  /**
   * Read the entry log over one period: every command a local entry outside any agent run asked this home to sign,
   * each with its time, principal, authentication method, and what it asked for, and every gap that overlaps the period.
   * A period in which appends failed, records the medium lost or cannot read, and a log that cannot be read at all are
   * each named as a gap; an empty page means only that nothing happened in the period.
   * @param from - Unix milliseconds the period opens at; the beginning of the log by default.
   * @param to - Unix milliseconds the period closes at, included; the current time by default.
   * @returns the entries that landed inside the period, and the gaps that overlap it.
   */
  entries(from: number = 0, to: number = this.now()): EntryLogPage {
    return this.store.entryLog(from, to, this.now())
  }

  /**
   * The port an enrollment submits to: this root's own committer at a root, the control link on a node.
   * A transport failure of the link rejects the promise; the root's refusal comes back as the typed answer.
   * @returns the root port.
   * @throws a `NetworkError` with `AUTHORITY_UNAVAILABLE` where no network is registered.
   */
  rootPort(): RootPort {
    if (this.isRoot) {
      return {
        apply: async (envelope) => {
          const answer = await this.apply({ envelope })
          if (!answer.ok) return answer
          const record = this.store.recordAt(answer.receipt.revision)
          /* v8 ignore next -- a committed or replayed decision is always held with its signature */
          if (record === undefined) throw new Error('network-authority: the committed record is not held')
          return { ok: true, replayed: answer.replayed, receipt: answer.receipt, record }
        },
        committed: (opId) => {
          const decision = this.store.state?.decisions.find(entry => entry.opId === opId)
          return Promise.resolve(decision === undefined ? undefined : this.store.recordAt(decision.revision))
        },
      }
    }
    this.network()
    return {
      apply: async envelope => await (await this.link()).apply(envelope),
      committed: async (opId) => {
        const answer = await (await this.link()).operation(opId)
        if (!answer.ok) throw new NetworkError(answer.rejection.reason, answer.rejection.detail)
        return answer.status === 'committed' ? answer.record : undefined
      },
    }
  }

  /**
   * Pull the root's decisions as far as it committed them.
   * A node pages `network/changes` from its held revision, projects every record it may read, acknowledges the cursor
   * it advanced to, and reports the revision it holds to the host watermark; every projected record was published as a
   * `network/decision`. A root only reports the revision it holds. A pull that fails leaves the projection untouched.
   * @returns the cursor the node advanced to; the held revision at a root.
   */
  async sync(): Promise<{ readonly throughRevision: number }> {
    const { record } = this.store
    if (record.kind !== 'node') {
      if (record.kind === 'root') {
        await this.ctx.get('networkWatermark')?.observed(record.networkId, this.revision)
        await this.settleSelf()
      }
      return { throughRevision: this.revision }
    }
    // A relation that already ended is settled before the pull: it needs no root to answer.
    await this.follow()
    // One pull at a time: a second caller waits for the pull under way instead of racing it.
    let pending = this.syncing
    if (pending === undefined) {
      pending = this.pull(record).finally(() => {
        this.syncing = undefined
      })
      this.syncing = pending
    }
    return await pending
  }

  /** Pull every page the root holds beyond this node's projection, then project and acknowledge them as one step. */
  private async pull(node: NodeRecord): Promise<{ readonly throughRevision: number }> {
    const link = await this.reach(() => this.link())
    const records: SignedDecision[] = []
    let cursor = this.revision
    for (;;) {
      const page = await this.reach(() => link.changes(cursor))
      if ('ok' in page) throw new NetworkError(page.rejection.reason, page.rejection.detail)
      records.push(...page.decisions)
      if (page.throughRevision <= cursor && page.throughRevision < page.asOfRevision) {
        throw new NetworkError('AUTHORITY_UNAVAILABLE', 'the root\'s history cursor did not advance')
      }
      cursor = page.throughRevision
      if (cursor >= page.asOfRevision) break
    }
    const { throughRevision } = await this.ingest(records, cursor)
    if (cursor !== this.acknowledged) {
      const ack = await this.reach(() => link.ack(cursor))
      if (!ack.ok) throw new NetworkError(ack.rejection.reason, ack.rejection.detail)
      this.acknowledged = cursor
    }
    await this.ctx.get('networkWatermark')?.observed(node.networkId, throughRevision)
    await this.follow()
    return { throughRevision: cursor }
  }

  /**
   * Run one call on the control channel.
   * A typed refusal keeps the reason the root gave; any other failure is an authority that could not be reached.
   * @param call - the call to run.
   * @returns the call's answer.
   */
  private async reach<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call()
    } catch (error) {
      if (error instanceof NetworkError) throw error
      throw new NetworkError('AUTHORITY_UNAVAILABLE', detailOf(error))
    }
  }

  /** Keep pulling the root's decisions while this node holds a control channel; the effect clears the timer with the service. */
  private startSync(): void {
    if (!(this.syncIntervalMs > 0)) return
    this.ownerCtx.effect(() => {
      const timer = setInterval(() => {
        void this.tick()
      }, this.syncIntervalMs)
      ;(timer as { unref?: () => void }).unref?.()
      return () => {
        clearInterval(timer)
      }
    }, 'network-authority: node sync timer')
  }

  /** One timer tick: a failed pull is the next tick's business, and a direct caller of {@link sync} hears its own. */
  private async tick(): Promise<void> {
    try {
      await this.sync()
    } catch {
      // Swallows the pull's own failure only: nothing is retried here, and the projection is left as it was.
    }
  }

  /** The record of this home as a node, `undefined` where it is not one. */
  private nodeRecord(): NodeRecord | undefined {
    const { record } = this.store
    return record.kind === 'node' ? record : undefined
  }

  /**
   * The control channel of this node, enrolled while it holds no Grant.
   * One channel serves every call of a process; it is rebuilt only when the node's control channel changes.
   */
  private async link(): Promise<ControlLink> {
    const node = this.nodeRecord()
    const control = node?.control
    if (node === undefined || control === undefined) throw new NetworkError('AUTHORITY_UNAVAILABLE', 'this node holds no control channel')
    const held = this.linked
    if (held !== undefined && held.origin === control.origin && held.grantId === control.grantId) return held
    const channel = control.grantId === undefined ? await this.enroll(node, control) : control
    const link = new ControlLink({
      origin: channel.origin, ...(channel.grantId === undefined ? {} : { grantId: channel.grantId }),
      key: await this.signer(), viewerId: node.nodeId, networkId: node.networkId, now: () => this.now(),
    })
    this.linked = link
    return link
  }

  /** Enroll at the root; a second request while one is under way waits for the same enrollment. */
  private enroll(node: NodeRecord, control: NodeControl): Promise<NodeControl> {
    const pending = this.enrolling ??= this.enrollOnce(node, control).finally(() => {
      this.enrolling = undefined
    })
    return pending
  }

  private async enrollOnce(node: NodeRecord, control: NodeControl): Promise<NodeControl> {
    if (this.enrolled) return control
    const admission = this.admission
    if (admission === undefined) throw new NetworkError('AUTHORITY_UNAVAILABLE', 'this node holds no admission decision to enroll with')
    const { grantId } = await enrollControl({
      origin: control.origin, networkId: node.networkId, instanceId: node.nodeId, decision: admission,
      key: await this.signer(), now: () => this.now(),
    })
    if (grantId === undefined) {
      this.enrolled = true
      return control
    }
    const granted: NodeControl = { origin: control.origin, grantId }
    await this.enqueue(() => this.store.attach({ ...node, control: granted }))
    return granted
  }

  /** The identity key this home signs with: a root's loaded key, or a node's stored key; a node never mints one. */
  private async signer(): Promise<IdentityKey> {
    const key = this.isRoot ? this.key : (this.nodeKey ??= await readIdentityKey(this.home))
    if (key === undefined) throw new NetworkError('AUTHORITY_UNAVAILABLE', 'this home carries no identity key to sign with')
    return key
  }

  /** Build and sign one command as this home; a local entry outside any run is recorded first. */
  private async signed(operation: NetworkOperation, initiation: Initiation | undefined): Promise<NetworkEnvelope> {
    const record = this.network()
    const held = initiation ?? this.initiation()
    const opId = brandString<NetworkOpId>(randomUUID())
    await this.recordEntry(operation, held, opId)
    const command: NetworkCommand = {
      v: 1,
      networkId: record.networkId,
      opId,
      expectedRevision: this.revision,
      actorId: record.kind === 'root' ? record.rootId : record.nodeId,
      audience: record.networkId,
      initiation: held,
      operation,
    }
    return { command, proof: { signature: await (await this.signer()).sign(commandMessage(command)) } }
  }

  /**
   * Record one local entry before the command it asked for is signed: the principal its boundary authenticated, or
   * this home's own identity where the boundary named none.
   * @param request - what the entry asked for.
   * @param initiation - the caller entry's initiation.
   * @param opId - the operation id the command will carry.
   * @throws a `NetworkError` with `ENTRY_LOG_UNAVAILABLE` when the record cannot land.
   */
  private async entered(request: EntryRequest, initiation: Initiation, opId: NetworkOpId): Promise<void> {
    const record = this.network()
    const caller = initiation.caller
    const principal = caller === undefined ? (record.kind === 'root' ? record.rootId : record.nodeId) : caller.principal
    await this.store.recordEntry({
      at: this.now(), networkId: record.networkId, principal, auth: caller === undefined ? IDENTITY_KEY : caller.auth, opId, request,
    })
  }

  /** The initiation of this moment: the session log's position when an agent run is active, a local caller otherwise. */
  private initiation(): Initiation {
    const agent = this.ctx.get('agents')?.currentInitiator()
    if (agent === undefined) return { entry: 'caller' }
    return { entry: 'session', session: { id: agent.session.id, seq: agent.session.seq } }
  }

  /** The network record this home holds; an unregistered home names no network. */
  private network(): Exclude<AuthorityRecord, { readonly kind: 'none' }> {
    const { record } = this.store
    if (record.kind === 'none') throw new NetworkError('AUTHORITY_UNAVAILABLE', 'no network is registered here')
    return record
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job)
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }

  /**
   * Run one write of a lifecycle step behind the queue. No such step runs inside a queued job, so this never waits
   * on itself; the name keeps the two call sites apart.
   */
  private exclusive<T>(job: () => Promise<T>): Promise<T> {
    return this.enqueue(job)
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
  /** The management plane's view: the status, the tree with each node's confirmation, the host's watermark, and the operational facts. */
  private async readOverview(): Promise<NetworkOverview> {
    const status = this.view()
    const { state } = this.store
    const watermark = status.networkId === undefined ? undefined : await this.ctx.get('networkWatermark')?.highestRevision(status.networkId)
    const queue = this.ctx.get('networkQueue') as QueueReader | undefined
    const transfer = this.ctx.get('networkTransfer') as TransferReader | undefined
    return {
      status,
      ...(watermark === undefined ? {} : { host: { watermark, applied: watermark >= status.revision } }),
      nodes: nodeRowsOf(state, status.acks),
      endpoints: state?.endpoints ?? [],
      registrations: state?.registrations ?? [],
      peerLinks: state?.peerLinks ?? [],
      rules: state?.rules ?? [],
      entryGaps: this.entries().gaps,
      ...(queue === undefined ? {} : { queue: await queue.overview() }),
      ...(transfer === undefined ? {} : { transfer: await transfer.overview() }),
    }
  }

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
      const decision = outcome.state.decisions.at(-1)
      /* v8 ignore next -- a success always holds the decision it committed */
      if (decision === undefined) throw new Error('network-authority: a committed command produced no decision')
      if (outcome.replayed) {
        const prior = this.store.recordAt(outcome.receipt.revision)
        /* v8 ignore next -- a replayed decision is always held with its signature */
        if (prior === undefined) throw new Error('network-authority: the replayed record is not held')
        return { ok: true, replayed: true, receipt: outcome.receipt, record: prior }
      }
      const signed: SignedDecision = { decision, signature: await this.key.sign(decisionMessage(decision)) }
      if (decision.delta.kind === 'node.destroyed' && decision.delta.nodes.some(node => node.nodeId === record.rootId)) {
        await this.custody(signed)
      }
      try {
        await this.store.commit(signed)
      } catch {
        // Swallows the medium's own error only: the reopened records, not this error, decide what the write did.
        return await this.reconcile(decision.opId)
      }
      this.store.adopt(signed)
      this.ctx.emit('network/decision', signed)
      return { ok: true, replayed: false, receipt: outcome.receipt, record: signed }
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
      return { ok: true, replayed: false, receipt: { opId, revision, affectedIds }, record }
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

  /** The members the merge and lifecycle sequences act through: this authority's own records, ports, and clock. */
  private get own(): AuthoritySelfView {
    return {
      store: this.store, ctx: this.ctx, home: this.home,
      self: () => this.self, revision: () => this.revision, controlOrigin: () => this.controlOrigin,
      now: () => this.now(), signer: () => this.signer(),
      command: (operation, initiation) => this.command(operation, initiation), rootPort: () => this.rootPort(),
      rebindTo: slot => this.rebindTo(slot), adoptPending: () => this.adoptPending(), exclusive: job => this.exclusive(job),
      asRoot: (key) => { this.takeRootKey(key) }, sync: () => this.sync(),
      enter: (request, initiation, opId) => this.entered(request, initiation, opId),
    }
  }
}

/** The members the merge and lifecycle sequences act through, as {@link NetworkAuthority} exposes them to itself. */
interface AuthoritySelfView {
  readonly store: AuthorityStore
  readonly ctx: Context
  readonly home: string
  self(): NetworkNodeId | undefined
  revision(): number
  controlOrigin(): string | undefined
  now(): number
  exclusive<T>(job: () => Promise<T>): Promise<T>
  signer(): Promise<IdentityKey>
  command(operation: NetworkOperation, initiation?: Initiation): Promise<NetworkApplyResult>
  /** Record one local entry before the command it asked for is signed; refuses a caller entry the log cannot hold. */
  enter(request: EntryRequest, initiation: Initiation, opId: NetworkOpId): Promise<void>
  rootPort(): RootPort
  rebindTo(slot: HeldSlot): Promise<void>
  adoptPending(): Promise<void>
  /** Run one write inside the queue's turn when the caller already holds it. */
  exclusive<T>(job: () => Promise<T>): Promise<T>
  /** Take the key a promoted root signs with. */
  asRoot(key: IdentityKey): void
  /** Pull the root's decisions as far as it committed them. */
  sync(): Promise<{ readonly throughRevision: number }>
}

/** The split one ending decision carries for one network, when the decision is an ending that carries it. */
function splitOf(record: SignedDecision, networkId: NetworkId): SubtreeSplit | undefined {
  const { delta } = record.decision
  /* v8 ignore next -- a committed adoption always comes from an ending decision */
  return delta.kind === 'edge.ended' || delta.kind === 'node.destroyed' ? delta.splits?.find(entry => entry.networkId === networkId) : undefined
}

/** Whether a presented token claims to be a permit; everything else is judged as a lease. */
function isPermit(token: unknown): boolean {
  return typeof token === 'object' && token !== null && 'permitId' in token
}

/** Whether one decision is this network's root-signed opening of this node's edge: the credential a node enrolls with. */
function opensNode(decision: unknown, networkId: NetworkId, rootKey: string, nodeId: NetworkNodeId): decision is SignedDecision {
  let parsed: SignedDecision
  try {
    parsed = parseSignedDecision(decision)
  } catch {
    // Swallows the parser's own error only: a decision that does not parse is not the credential.
    return false
  }
  const { delta } = parsed.decision
  const opens = delta.kind === 'admission.opened' ? delta.edge.childId === nodeId
    : delta.kind === 'subtree.joined' ? delta.edge.childId === nodeId || delta.nodes.some(node => node.nodeId === nodeId)
      : delta.kind === 'subtree.adopted' && delta.nodes.some(node => node.nodeId === nodeId)
  return parsed.decision.networkId === networkId && opens
    && verifyPeerSignature(rootKey, decisionMessage(parsed.decision), parsed.signature)
}

/** Whether one lease is the signature of the root this node pinned over itself, for this network. */
function issuedBy(node: NodeRecord, lease: NetworkLease): boolean {
  return lease.audience === node.networkId && verifyPeerSignature(node.rootKey, leaseMessage(lease), lease.signature)
}

/** The short non-secret context of one failure. */
function detailOf(error: unknown): string {
  if (error instanceof NetworkError) return error.detail
  // Every failure of the control channel is an Error; a rejection carrying another value has no message to quote.
  /* v8 ignore next -- no call of the channel rejects with a value that is not an Error */
  return error instanceof Error ? error.message : 'the root could not be asked'
}

export default NetworkAuthority
