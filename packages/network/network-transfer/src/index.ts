/**
 * The instance network transfer service (`ctx.networkTransfer`): large-file transfer between two instances of one
 * governed tree. The nearest common ancestor of the two ends coordinates: it asks the source to pin an immutable
 * version of the export, asks the destination to refuse early, mints a capability ticket with its own identity key,
 * and hands the ticket to both ends. The destination then pulls the object chunk by chunk from the source's chunk
 * route, stages it resumable, verifies it, and publishes it atomically. Governance state is the authority's: the
 * service reads its committed snapshot, asks it for a permit before every gated operation, and consumes that permit
 * where the operation runs.
 * @module @deepseek-ai/dsh-network-transfer
 */

import { createHash, randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { NetworkAuthority, NetworkLinks } from '@deepseek-ai/dsh-network-authority'
import type { TransferOverview } from '@deepseek-ai/dsh-network-authority/types'
import {
  admissionPathOpen,
  ancestorsOf,
  canonicalJson,
  lowestCommonAncestor,
  NetworkError,
  openAdmissionsOf,
  resourceDigestOf,
  retryOf,
  revisionOf,
  type AuthorizationInput,
  type ConsumeExpectation,
  type NetworkAdmissionId,
  type NetworkNode,
  type NetworkNodeId,
  type NetworkPermit,
  type NetworkState,
} from '@deepseek-ai/dsh-network-governance'
import { readIdentityKey, verifyPeerSignature, type IdentityKey } from '@deepseek-ai/dsh-peer-protocol'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import { statfsBytes, TransferFiles, type PinnedExport, type Staging } from './fs.ts'
import { ChunkRangeError, ChunkRoute, type ChunkRequest, type ServedChunk } from './route.ts'
import { TransferStore } from './store.ts'
import type {
  NetworkTransferConfig,
  PrepareParams,
  PreparedAnswer,
  ReserveParams,
  SettleParams,
  TicketParams,
  TransferId,
  TransferRefusal,
  TransferPause,
  TransferReceipt,
  TransferRecord,
  TransferRequestInput,
  TransferStatus,
  TransferTerminal,
  TransferTicket,
} from './types.ts'
import {
  CHUNK_ATTEMPTS,
  CHUNK_BYTES_DEFAULT,
  CHUNK_BYTES_MAX,
  CHUNK_DIGEST_HEADER,
  chunkPath,
  claimedActor,
  commitResource,
  encodeHeader,
  exportResource,
  isTerminal,
  outcomeOf,
  parseAuthorizeParams,
  parsePrepared,
  parsePrepareParams,
  parseProof,
  parseReceipt,
  parseRefusal,
  parseRequest,
  parseReserveParams,
  parseSettleParams,
  parseStatus,
  parseTicket,
  parseTransferId,
  PERMIT_HEADER,
  prepareResource,
  PROOF_HEADER,
  requestMessage,
  requestProof,
  reserveResource,
  REQUEST_SKEW_MS,
  samePath,
  STAGING_TTL_MS_DEFAULT,
  ticketDigest,
  ticketMessage,
  TICKET_HEADER,
  TICKET_TTL_MS_DEFAULT,
  transferTargets,
  type TransferOutcome,
} from './wire.ts'

export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The instance network transfer; present where this package is mounted. */
    networkTransfer: NetworkTransfer
  }
}

type ResolvedConfig = NetworkTransferConfig & Required<Pick<NetworkTransferConfig, 'chunkBytes' | 'collections' | 'stagingTtlMs' | 'ticketTtlMs'>>

/** The authority of a governed home, this instance's node id, and the link port the authority provides with it. */
interface Governed {
  readonly authority: NetworkAuthority
  readonly self: NetworkNodeId
  readonly links: NetworkLinks
}

/** The coordination of one request on the coordinator's snapshot: the tree, and the two registered ends. */
interface Coordination {
  readonly snapshot: NetworkState
  readonly source: NetworkNode
  readonly dest: NetworkNode
}

/** One chunk the destination received: its bytes and the digest the source claimed. */
interface Chunk {
  readonly bytes: Buffer
  readonly digest: string
}

/** How a chain remembers a finished job and an effect answers its disposer: nothing, either way, so what follows runs regardless. */
function settled(): undefined {
  return undefined
}

/** The receipt one home stands on: the recorded receipt of a terminal transfer, or the state of a live one. */
function receiptOf(record: TransferRecord): TransferReceipt {
  if (record.receipt !== undefined) return record.receipt
  const object = record.object
  return {
    transferId: record.transferId,
    sourceId: record.sourceId,
    destId: record.destId,
    state: record.state,
    object,
    size: object.size,
    sha256: object.sha256,
    at: record.updatedAt,
    ...(record.state === 'authorized' && record.paused !== undefined ? { paused: record.paused } : {}),
  }
}

/** The same record without its pause. */
function unpause(record: TransferRecord): TransferRecord {
  const { paused: _paused, ...rest } = record
  return rest
}

/** The node one id names in a committed tree, or `undefined` when the tree never registered it. */
function registered(snapshot: NetworkState, nodeId: NetworkNodeId): NetworkNode | undefined {
  return snapshot.nodes.find(node => node.nodeId === nodeId)
}

/** The message of one failure, or its value when it carries none. */
function failureOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Whether one filesystem error reports a full medium. */
function noSpace(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOSPC'
}

/** The instance network transfer; one storage domain holds its records and one chain orders the writes of each transfer. */
export class NetworkTransfer extends TypertRemoteService {
  static inject = ['storageDomain']

  static Config: z<NetworkTransferConfig> = z.object({
    dshHome: z.string(),
    collections: z.dict(z.string()).default({}),
    chunkBytes: z.natural().min(1).max(CHUNK_BYTES_MAX).default(CHUNK_BYTES_DEFAULT),
    ticketTtlMs: z.natural().default(TICKET_TTL_MS_DEFAULT),
    stagingTtlMs: z.natural().default(STAGING_TTL_MS_DEFAULT),
    stagingRoot: z.string(),
  })

  private readonly ownerCtx: Context
  private readonly home: string
  private readonly stagingRoot: string
  private readonly ticketTtlMs: number
  private readonly stagingTtlMs: number
  /** The file provider of this home; protected so a test's subclass can reach its staging. */
  protected readonly files: TransferFiles
  private store: TransferStore | undefined
  /** The home's identity key, read once per process; a home that carries none signs nothing. */
  private key: IdentityKey | undefined
  /** The exports this source holds open, by transfer. */
  private readonly pins = new Map<TransferId, PinnedExport>()
  /** One chain per transfer: every durable record write of one transfer lands in the order it was requested. */
  private readonly chains = new Map<TransferId, Promise<unknown>>()
  /** The copies under way, by transfer; a later caller of `run` joins the run under way. */
  private readonly runs = new Map<TransferId, Promise<TransferReceipt>>()
  /** One sweep at a time; `sweep` queues a pass behind the one under way. */
  private passes: Promise<unknown> = Promise.resolve()
  /** Aborts every chunk request under way when the service is disposed. */
  private readonly abort = new AbortController()
  /** Settles once the service is disposed; a chunk request under way ends with it, whether or not the link honours the signal. */
  private readonly stopped = new Promise<never>((_resolve, reject) => {
    this.abort.signal.addEventListener('abort', () => {
      reject(new Error('the service stopped while the chunk was under way'))
    }, { once: true })
  })

  /** Current epoch milliseconds; one seam for tests. */
  protected now(): number {
    return Date.now()
  }

  /** Counts one chunk buffer of one transfer as held; a test replaces it to assert the two-buffer bound. */
  protected holdChunk(_id: TransferId, _bytes: number): void {}

  /** Counts one chunk buffer of one transfer as released; a test replaces it to assert the two-buffer bound. */
  protected releaseChunk(_id: TransferId, _bytes: number): void {}

  constructor(ctx: Context, config: NetworkTransferConfig = {}) {
    super(ctx, 'networkTransfer', { namespace: 'networkTransfer' })
    // A service disposed before any chunk was requested must not surface that as a rejection nobody handled.
    void this.stopped.catch(settled)
    this.ownerCtx = ctx
    this.home = resolveDshHome(config.dshHome)
    // The exported Config schema fills the defaulted terms in every Loader mount; the assertion records that resolution.
    const resolved = config as ResolvedConfig
    this.stagingRoot = resolve(config.stagingRoot ?? join(this.home, 'network-transfer'))
    this.ticketTtlMs = resolved.ticketTtlMs
    this.stagingTtlMs = resolved.stagingTtlMs
    this.files = this.openFiles(new Map(Object.entries(resolved.collections)), resolved.chunkBytes)
  }

  /** The free bytes of one filesystem; `undefined` leaves the space check to the platform. One seam for tests. */
  protected freeBytesOf(path: string): Promise<bigint | undefined> {
    return statfsBytes(path)
  }

  /** The file provider of this home; one seam for tests. */
  protected openFiles(collections: ReadonlyMap<string, string>, chunkBytes: number): TransferFiles {
    return new TransferFiles(collections, this.stagingRoot, chunkBytes, path => this.freeBytesOf(path))
  }

  protected async [Service.init](): Promise<void> {
    this.store = await TransferStore.open(this.ctx)
    await this.files.ensureStagingRoot()
    // The chunk route rides the web server wherever one is mounted; without one this source serves no chunk.
    this.ownerCtx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => webCtx.webServer.register(new ChunkRoute({ chunk: request => this.chunk(request) }).route), 'network-transfer: chunk route')
    })
    // Recovery and resumption need this home's node id and the authority's link port: they run once both stand, so a
    // copy the boot resumes never finds a port the authority has not provided yet.
    this.ownerCtx.inject(['networkAuthority', 'networkLinks'], (authorityCtx) => {
      authorityCtx.effect(() => {
        void this.sweep().catch((error: unknown) => {
          this.ctx.logger.warn(`network-transfer: the boot pass failed (${failureOf(error)})`)
        })
        return settled
      }, 'network-transfer: boot pass')
    })
    this.ownerCtx.effect(() => async () => {
      this.abort.abort()
      await Promise.allSettled([...this.runs.values()])
      await Promise.allSettled([...this.chains.values()])
      await this.passes
      for (const id of [...this.pins.keys()]) await this.releasePin(id)
      const store = this.store
      this.store = undefined
      this.key = undefined
      await store?.close()
    }, 'network-transfer lifecycle')
  }

  // ---- The coordinator ----

  /**
   * Request one transfer as this instance, which must be the nearest common ancestor of the two ends on the current
   * revision. The source pins the export, the destination refuses early, and the ticket this instance signs with its
   * identity key is handed to both ends. The call resolves once both ends authorized the ticket, not when the copy
   * ends; callers poll `status`.
   * @param input - the two ends, the export, the destination collection, and the destination name.
   * @returns the recorded transfer, in state `authorized` or in whatever state an end already reported.
   * @throws a `NetworkError`: `INVALID_COMMAND` for a malformed request or one instance as both ends, `NOT_FOUND` for an
   *   end this instance's projection does not hold, `NO_COMMON_AUTHORITY` when the ends share no root, `DENIED` when the
   *   nearest common ancestor is another instance (the detail names it) or a permit was refused, `AUTHORITY_UNAVAILABLE`
   *   where no network is registered or a control call could not be made, the refusal of an end, and `EXPIRED` when the
   *   ticket expired before both ends authorized it.
   */
  async request(input: TransferRequestInput): Promise<TransferRecord> {
    const request = parseRequest(input)
    const { authority, self } = this.governed()
    if (request.sourceId === request.destId) throw new NetworkError('INVALID_COMMAND', 'the source and the destination are one instance')
    this.coordination(request, self)
    const transferId = brandString<TransferId>(randomUUID())
    const prepared = await this.prepareExportAt(transferId, request.exportRef, request.sourceId, self, authority)
    // The tree may have moved while the source pinned: the ticket is minted on the revision this instance holds now.
    const ticket = await this.mint(request, transferId, prepared, this.coordination(request, self), self)
    await this.reserveImportAt(ticket, self, authority)
    const now = this.now()
    const record: TransferRecord = {
      transferId,
      state: 'authorized',
      coordinatorId: self,
      sourceId: request.sourceId,
      destId: request.destId,
      exportRef: request.exportRef,
      importCollection: request.importCollection,
      name: request.name,
      object: prepared.object,
      chunkBytes: prepared.chunkBytes,
      ticket,
      createdAt: now,
      updatedAt: now,
    }
    await this.serialize(transferId, () => this.save(record))
    return await this.hand(record)
  }

  /**
   * Resolve the coordination of one request on the snapshot this instance holds now: both ends registered, their
   * nearest common ancestor computed there, and this instance that ancestor on an open admission path.
   */
  private coordination(request: TransferRequestInput, self: NetworkNodeId): Coordination {
    const snapshot = this.snapshot()
    const source = registered(snapshot, request.sourceId)
    const dest = registered(snapshot, request.destId)
    if (source === undefined || dest === undefined) throw new NetworkError('NOT_FOUND', 'both ends must be nodes this instance can see')
    const coordinator = lowestCommonAncestor(snapshot, request.sourceId, request.destId)
    if (coordinator === undefined) throw new NetworkError('NO_COMMON_AUTHORITY', 'the two ends share no root')
    if (coordinator !== self) {
      throw new NetworkError('DENIED', `the nearest common ancestor of the two ends is ${coordinator}; the transfer is requested there`)
    }
    if (!admissionPathOpen(snapshot, self)) throw new NetworkError('DENIED', 'the admission path of this instance is not open')
    return { snapshot, source, dest }
  }

  /** Ask the source to pin the export under a `file.export` permit this instance obtained for itself at the source. */
  private async prepareExportAt(
    transferId: TransferId, exportRef: TransferRequestInput['exportRef'], sourceId: NetworkNodeId, self: NetworkNodeId, authority: NetworkAuthority,
  ): Promise<PreparedAnswer> {
    const resource = prepareResource(transferId, exportRef)
    const token = await this.permit(authority, { actorId: self, action: 'file.export', targets: transferTargets(sourceId, self), resource, approvals: [] }, sourceId)
    const params: PrepareParams = { token, transferId, exportRef }
    return sourceId === self ? await this.prepareExport(params) : await this.invoke(sourceId, 'networkTransfer/prepare', params, parsePrepared)
  }

  /**
   * Mint one ticket over a prepared export. Both ends are read with their pinned keys and their open admissions from
   * the snapshot the coordinator holds at this moment, so a tree that moved while the source pinned is honoured.
   */
  private async mint(
    request: TransferRequestInput, transferId: TransferId, prepared: PreparedAnswer, coordination: Coordination, self: NetworkNodeId,
  ): Promise<TransferTicket> {
    const { snapshot, source, dest } = coordination
    const key = await this.signer()
    const body = {
      transferId,
      coordinatorId: self,
      coordinatorKey: key.publicKey,
      sourceId: request.sourceId,
      sourceKey: source.identityKey,
      destId: request.destId,
      destKey: dest.identityKey,
      object: prepared.object,
      chunkBytes: prepared.chunkBytes,
      exportRef: request.exportRef,
      importCollection: request.importCollection,
      name: request.name,
      pathAdmissionIds: { source: openAdmissionsOf(snapshot, request.sourceId), dest: openAdmissionsOf(snapshot, request.destId) },
      revision: revisionOf(snapshot),
      expiresAt: this.now() + this.ticketTtlMs,
    }
    return { ...body, signature: await key.sign(ticketMessage(body)) }
  }

  /** Ask the destination to refuse early under a `file.import` permit this instance obtained for itself at the destination. */
  private async reserveImportAt(ticket: TransferTicket, self: NetworkNodeId, authority: NetworkAuthority): Promise<void> {
    const resource = reserveResource(ticket.transferId, ticket.object, ticket.importCollection, ticket.name)
    const token = await this.permit(authority, { actorId: self, action: 'file.import', targets: transferTargets(ticket.destId, self), resource, approvals: [] }, ticket.destId)
    const params: ReserveParams = {
      token, transferId: ticket.transferId, object: ticket.object, importCollection: ticket.importCollection, name: ticket.name,
    }
    if (ticket.destId === self) await this.reserveImport(params)
    else await this.invoke(ticket.destId, 'networkTransfer/reserve', params, settled)
  }

  /**
   * Re-issue the ticket of one transfer this instance coordinates and hand it to both ends again.
   * The fresh ticket carries the revision and the admission paths of now; a copy that paused on an expired ticket
   * resumes from its manifest once the destination authorized it.
   * @param transferId - the transfer.
   * @returns the recorded transfer once both ends authorized the fresh ticket.
   * @throws a `NetworkError`: `DENIED` where this instance is not the coordinator or no longer the nearest common
   *   ancestor, `NOT_FOUND` for an unrecorded transfer, and whatever {@link request} raises when an end refuses.
   */
  async reauthorize(transferId: string): Promise<TransferRecord> {
    const id = parseTransferId(transferId)
    const { self } = this.governed()
    const record = this.requireStore().record(id)
    if (self !== record.coordinatorId) throw new NetworkError('DENIED', 'only the coordinator re-issues a ticket')
    if (isTerminal(record.state)) return record
    const request: TransferRequestInput = {
      sourceId: record.sourceId, destId: record.destId, exportRef: record.exportRef,
      importCollection: record.importCollection, name: record.name,
    }
    const held = record.object
    const ticket = await this.mint(request, id, { object: held, chunkBytes: record.chunkBytes }, this.coordination(request, self), self)
    await this.serialize(id, async () => {
      const current = this.requireStore().record(id)
      if (!isTerminal(current.state)) await this.save(this.next(unpause(current), { state: 'authorized', ticket }))
    })
    return await this.hand(this.requireStore().record(id))
  }

  /**
   * Hand one recorded ticket to both ends: the source first, then the destination, which starts its copy.
   * An end that already ended the transfer is settled here; an end that refuses the ticket ends or pauses the
   * transfer before its refusal is raised, and a refusal that ended it is told to both ends.
   */
  private async hand(record: TransferRecord): Promise<TransferRecord> {
    const ticket = record.ticket
    const { self } = this.governed()
    for (const end of [ticket.sourceId, ticket.destId]) {
      try {
        const status = end === self
          ? await this.authorizeTicket({ ticket })
          : await this.invoke(end, 'networkTransfer/authorize', { ticket }, parseStatus)
        if (isTerminal(status.state)) await this.coordinatorSettles(ticket, receiptOf(status.transfer))
      } catch (error) {
        /* v8 ignore next -- a local end holds its pin from the preparation and the link port delivers every remote
         * failure as a NetworkError; anything else is a defect */
        if (!(error instanceof NetworkError)) throw error
        const receipt = await this.interrupt(record.transferId, outcomeOf(error.reason, error.detail, this.now(), 'ticket-expired'))
        // A refusal that ended the transfer is told to both ends, the refusing one included: each records it and lets go of what it held.
        if (isTerminal(receipt.state)) await this.spread(receipt)
        throw error
      }
    }
    return this.requireStore().record(record.transferId)
  }

  // ---- The destination ----

  /**
   * Copy one transfer this instance is the destination of and resolve with its final receipt. The ticket must be the
   * one this transfer was authorized with; a copy already under way is joined.
   * @param ticket - the coordinator's ticket.
   * @returns the receipt of the committed, cancelled, or failed transfer.
   * @throws a `NetworkError`: `DENIED` where this instance is not the destination or the ticket is not the recorded
   *   one, `INVALID_PROOF` for a ticket that is not the coordinator's signature, `EXPIRED` for an expired ticket, and
   *   `NOT_FOUND` for an unrecorded transfer.
   */
  async run(ticket: unknown): Promise<TransferReceipt> {
    const parsed = parseTicket(ticket)
    const { self } = this.governed()
    const record = this.requireStore().record(parsed.transferId)
    if (self !== parsed.destId) throw new NetworkError('DENIED', 'this instance is not the destination of the transfer')
    // A transfer that already ended answers its receipt whatever ticket is presented for it.
    if (isTerminal(record.state)) return receiptOf(record)
    this.verifyTicket(parsed, self)
    const running = this.runs.get(parsed.transferId)
    if (running !== undefined) return await running
    if (ticketDigest(record.ticket) !== ticketDigest(parsed)) {
      throw new NetworkError('DENIED', 'the ticket is not the one this transfer was authorized with')
    }
    if (this.now() >= parsed.expiresAt) throw new NetworkError('EXPIRED', 'the ticket has expired')
    return await this.start(parsed)
  }

  /**
   * Start one copy once; a copy under way is returned for every later caller to join. The copy counts as under way
   * until its outcome is recorded: its receipt is reported once it no longer does, so a sweep during the report
   * resumes a paused copy instead of joining the run that just ended.
   */
  private start(ticket: TransferTicket): Promise<TransferReceipt> {
    const { transferId: id } = ticket
    const running = this.runs.get(id)
    if (running !== undefined) return running
    const run = this.drive(ticket).then(
      async (receipt) => {
        this.runs.delete(id)
        await this.report(receipt)
        return receipt
      },
      (error: unknown) => {
        this.runs.delete(id)
        throw error
      },
    )
    this.runs.set(id, run)
    return run
  }

  /** One copy from its start to its receipt: every outcome is recorded before it is returned. */
  private async drive(ticket: TransferTicket): Promise<TransferReceipt> {
    const { transferId: id } = ticket
    try {
      const result = await this.copy(ticket)
      return 'kind' in result ? await this.interrupt(id, result) : result
    } catch (error) {
      const now = this.now()
      const outcome: TransferOutcome = error instanceof NetworkError
        ? outcomeOf(error.reason, error.detail, now, 'ticket-expired')
        : { kind: 'fail', terminal: { reason: noSpace(error) ? 'no-space' : 'copy-failed', at: now, detail: failureOf(error) } }
      if (!(error instanceof NetworkError)) this.ctx.logger.warn(`network-transfer: the copy of ${id} failed (${failureOf(error)})`)
      return await this.interrupt(id, outcome)
    }
  }

  /** Copy one transfer: mark it `copying`, pull every chunk after the manifest's offset, verify the whole object, and commit. */
  private async copy(ticket: TransferTicket): Promise<TransferReceipt | TransferOutcome> {
    const { authority, self } = this.governed()
    const { transferId: id } = ticket
    const started = await this.serialize(id, async () => {
      const record = this.requireStore().record(id)
      if (isTerminal(record.state)) return undefined
      if (record.state === 'copying') return record
      const next = this.next(unpause(record), { state: 'copying' })
      await this.save(next)
      return next
    })
    if (started === undefined) return receiptOf(this.requireStore().record(id))
    await this.report(receiptOf(started))
    const staging = await this.files.openStaging(id, ticket.chunkBytes, ticket.object.size)
    try {
      return await this.pull(ticket, staging, authority, self)
    } finally {
      await staging.close()
      // A terminal state that landed while this copy held the staging leaves nothing behind it.
      if (isTerminal(this.requireStore().record(id).state)) await this.files.dropStaging(id)
    }
  }

  /** Pull every chunk the staging still lacks, then verify and commit; the record's current ticket is presented for each. */
  private async pull(
    ticket: TransferTicket, staging: Staging, authority: NetworkAuthority, self: NetworkNodeId,
  ): Promise<TransferReceipt | TransferOutcome> {
    const { transferId: id } = ticket
    for (;;) {
      // A ticket re-issued while a chunk was under way is presented from the next chunk on.
      ticket = this.requireStore().record(id).ticket
      const live = this.liveness(ticket, self)
      if (live !== undefined) return live
      const size = ticket.object.size
      if (staging.manifest.receivedBytes === size) break
      const offset = staging.manifest.nextOffset
      const received = await this.receive(ticket, offset, authority, self)
      if ('kind' in received) {
        if (this.reticketed(ticket)) continue
        return received
      }
      const stored = await this.serialize(id, async () => {
        if (isTerminal(this.requireStore().record(id).state)) return false
        await staging.append(received.bytes, received.digest)
        return true
      })
      this.releaseChunk(id, received.bytes.length)
      if (stored) continue
      // A cancel that landed while the chunk was under way: the next iteration answers its receipt.
    }
    const staged = await this.files.digest(staging.dataPath)
    if (staged !== ticket.object.sha256) {
      return { kind: 'fail', terminal: { reason: 'digest-mismatch', at: this.now(), detail: `the staged copy digests to ${staged}, not to ${ticket.object.sha256}` } } satisfies TransferOutcome
    }
    return await this.commit(ticket, authority, self)
  }

  /** Whether the record's ticket moved on from the one the copy presents. */
  private reticketed(ticket: TransferTicket): boolean {
    const held = this.requireStore().record(ticket.transferId).ticket
    return ticketDigest(held) !== ticketDigest(ticket)
  }

  /** Whether the copy goes on; the outcome answers when the transfer ended, the ticket expired, or the admission path moved. */
  private liveness(ticket: TransferTicket, self: NetworkNodeId): TransferReceipt | TransferOutcome | undefined {
    const record = this.requireStore().record(ticket.transferId)
    if (isTerminal(record.state)) return receiptOf(record)
    const now = this.now()
    if (now >= ticket.expiresAt) return { kind: 'pause', pause: { reason: 'ticket-expired', at: now, detail: 'the ticket has expired' } }
    if (!this.admitted(self, ticket.pathAdmissionIds.dest)) {
      return { kind: 'fail', terminal: { reason: 'permit-refused', at: now, detail: 'the admission path of this instance is no longer the one the ticket names' } }
    }
    return undefined
  }

  /** Ask for one chunk until it matches what the source claims, or end the transfer after the last attempt. */
  private async receive(
    ticket: TransferTicket, offset: number, authority: NetworkAuthority, self: NetworkNodeId,
  ): Promise<Chunk | TransferOutcome> {
    const { transferId: id } = ticket
    const expected = Math.min(ticket.chunkBytes, ticket.object.size - offset)
    for (let attempt = 1;; attempt += 1) {
      const received = await this.fetchChunk(ticket, offset, authority, self)
      if ('kind' in received) return received
      const digest = createHash('sha256').update(received.bytes).digest('base64url')
      if (received.bytes.length === expected && digest === received.digest) return received
      this.releaseChunk(id, received.bytes.length)
      if (attempt === CHUNK_ATTEMPTS) {
        return { kind: 'fail', terminal: { reason: 'digest-mismatch', at: this.now(), detail: `the chunk at offset ${String(offset)} did not match the digest the source claimed` } } satisfies TransferOutcome
      }
    }
  }

  /**
   * Fetch one chunk: ask the root for a `file.export` permit with the destination as the actor and the source as the
   * executor, sign the request, and pull the chunk from the source's route over the authority's link to the source.
   * The chunk buffer is counted as held here.
   */
  private async fetchChunk(
    ticket: TransferTicket, offset: number, authority: NetworkAuthority, self: NetworkNodeId,
  ): Promise<Chunk | TransferOutcome> {
    const { transferId: id } = ticket
    const resource = exportResource(id, ticket.object, offset)
    const issued = await authority.authorize({ actorId: self, action: 'file.export', targets: transferTargets(ticket.sourceId, self), resource, approvals: [] }, { executorId: ticket.sourceId })
    if (issued.kind === 'rejected') return outcomeOf(issued.rejection.reason, issued.rejection.detail, this.now(), 'authority-unavailable')
    const digest = ticketDigest(ticket)
    const proof = await requestProof(digest, offset, this.now(), message => this.signer().then(key => key.sign(message)))
    const links = this.links()
    let response: Response
    try {
      response = await Promise.race([
        (await links.link(ticket.sourceId)).request(chunkPath(id, offset), {
          headers: {
            [PERMIT_HEADER]: encodeHeader(issued.permit), [PROOF_HEADER]: encodeHeader(proof), [TICKET_HEADER]: encodeHeader(ticket),
          },
          signal: this.abort.signal,
        }),
        this.stopped,
      ])
    } catch (error) {
      // A source out of reach: the authority's link reports one it can neither address, enroll at, nor reach as an
      // authority that is unavailable, and the disposal of this service ends the request. A source that refused answers below.
      return outcomeOf('DIRECT_PATH_UNAVAILABLE', this.outOfReach(error), this.now(), 'ticket-expired')
    }
    if (response.status === 400 || response.status === 403 || response.status === 404 || response.status === 416) {
      let refusal: TransferRefusal
      try {
        refusal = parseRefusal(await response.json())
      } catch {
        // Swallows the body's own failure only: a status of refusal without a typed body is a route that could not be reached.
        return outcomeOf('DIRECT_PATH_UNAVAILABLE', 'the source did not answer a typed refusal', this.now(), 'ticket-expired')
      }
      return outcomeOf(refusal.reason, refusal.detail, this.now(), 'ticket-expired')
    }
    if (response.status !== 200) {
      await response.body?.cancel()
      return outcomeOf('DIRECT_PATH_UNAVAILABLE', `the source answered HTTP ${String(response.status)}`, this.now(), 'ticket-expired')
    }
    let bytes: Buffer
    try {
      bytes = Buffer.from(await response.arrayBuffer())
    } catch (error) {
      // A body that breaks off halfway is a source that cannot be reached, exactly like a request that never lands.
      return outcomeOf('DIRECT_PATH_UNAVAILABLE', failureOf(error), this.now(), 'ticket-expired')
    }
    this.holdChunk(id, bytes.length)
    return { bytes, digest: response.headers.get(CHUNK_DIGEST_HEADER) ?? '' }
  }

  /**
   * Commit one complete staging: the import authorization is re-checked through a `file.import` permit consumed here,
   * and inside its consumption the object is published atomically and the receipt recorded.
   */
  private async commit(
    ticket: TransferTicket, authority: NetworkAuthority, self: NetworkNodeId,
  ): Promise<TransferReceipt | TransferOutcome> {
    const { transferId: id } = ticket
    return await this.serialize(id, async () => {
      const record = this.requireStore().record(id)
      if (isTerminal(record.state)) return receiptOf(record)
      const resource = commitResource(id, ticket.object, ticket.importCollection, ticket.name)
      const issued = await authority.authorize({ actorId: self, action: 'file.import', targets: transferTargets(self, self), resource, approvals: [] }, { executorId: self })
      if (issued.kind === 'rejected') return outcomeOf(issued.rejection.reason, issued.rejection.detail, this.now(), 'authority-unavailable')
      const expected: ConsumeExpectation = { executorId: self, actorId: self, action: 'file.import', resourceDigest: resourceDigestOf(resource) }
      return await authority.consume(issued.permit, { expected }, async () => {
        await this.publishStaged(ticket)
        const receipt = this.committed(record, this.now())
        await this.save(this.next(unpause(record), { state: 'committed', receipt }))
        return receipt
      })
    })
  }

  /**
   * Publish one complete staging at its destination name without ever replacing what stands there.
   * The sidecar naming this transfer is written first: it is the commit point an open completes after a crash. A name
   * that already holds this object keeps it, and a name that holds another object is `DEST_EXISTS`.
   */
  private async publishStaged(ticket: TransferTicket): Promise<void> {
    const { transferId: id } = ticket
    const target = join(this.files.collectionRoot(ticket.importCollection), ticket.name)
    const occupant = await this.files.occupant(target, ticket.object)
    if (occupant === 'different') throw new NetworkError('DEST_EXISTS', `${ticket.name} already holds another object`)
    if (occupant === 'none') {
      await this.files.markCommitted(target, id)
      try {
        await this.files.place(this.files.stagedData(id), target)
      } catch (error) {
        await this.files.unmarkCommitted(target)
        if (noSpace(error)) throw new NetworkError('NO_SPACE', 'the destination ran out of space while the object was published')
        throw error
      }
    } else if (await this.files.sidecar(target) === undefined) {
      await this.files.markCommitted(target, id)
    }
    await this.files.dropStaging(id)
  }

  /**
   * Tell the coordinator what became of the copy here: `copying` when it began, and its receipt when it paused or
   * ended. Where the coordinator is the destination itself, it is the source that hears how the copy ended, so both
   * ends stand on one receipt. An end that cannot be told converges when reached again.
   */
  private async report(receipt: TransferReceipt): Promise<void> {
    const record = this.requireStore().record(receipt.transferId)
    const self = this.selfOf()
    const ticket = record.ticket
    if (self === undefined || self !== record.destId) return
    try {
      if (self === record.coordinatorId) {
        if (isTerminal(receipt.state)) await this.notifyEnds(record, receipt)
      } else {
        await this.invoke(record.coordinatorId, 'networkTransfer/settle', { ticket, receipt }, parseReceipt)
      }
    } catch (error) {
      // Swallows the report's failure only: the copy's own outcome is already durable here.
      this.ctx.logger.warn(`network-transfer: the ${receipt.state} receipt of ${record.transferId} did not reach the coordinator (${failureOf(error)})`)
    }
  }

  /**
   * Refuse one reservation early under the requester's `file.import` permit, consumed here: the requester is this
   * instance or one of its ancestors, the collection is served here, the name is free or already holds this object,
   * and both the collection and the staging area hold enough free space.
   */
  private async reserveImport(params: ReserveParams): Promise<void> {
    const { authority, self } = this.governed()
    const actor = claimedActor(params.token, 'reserve')
    const resource = reserveResource(params.transferId, params.object, params.importCollection, params.name)
    await authority.consume(params.token, { expected: { executorId: self, actorId: actor, action: 'file.import', resourceDigest: resourceDigestOf(resource) } }, async () => {
      this.requireRequester(actor, self, 'reserves an import')
      const root = this.files.collectionRoot(params.importCollection)
      const occupant = await this.files.occupant(join(root, params.name), params.object)
      if (occupant === 'different') throw new NetworkError('DEST_EXISTS', `${params.name} already holds another object`)
      await this.files.requireSpace([root, this.stagingRoot], params.object.size)
    })
  }

  /**
   * Record one transfer as authorized here under the coordinator's ticket. The signature is verified against the key
   * this projection pins for the coordinator, which must be this instance or one of its ancestors; this instance must
   * be an end; the ticket must be unexpired; and this instance's admission path must still be the one the ticket names.
   * The source keeps its pin of the export; the destination starts its copy in the background, since this control
   * call must not block on the bytes.
   */
  private async authorizeTicket(params: TicketParams): Promise<TransferStatus> {
    const ticket = parseTicket(params.ticket)
    const { self } = this.governed()
    const snapshot = this.snapshot()
    this.verifyTicket(ticket, self)
    if (self !== ticket.sourceId && self !== ticket.destId) throw new NetworkError('DENIED', 'this instance is not an end of the transfer')
    // A transfer that already ended answers its terminal state whatever became of the ticket or the path since.
    const ended = this.requireStore().records().get(ticket.transferId)
    if (ended !== undefined && isTerminal(ended.state)) return await this.statusOf(ended)
    if (this.now() >= ticket.expiresAt) throw new NetworkError('EXPIRED', 'the ticket has expired')
    const path = self === ticket.destId ? ticket.pathAdmissionIds.dest : ticket.pathAdmissionIds.source
    if (!admissionPathOpen(snapshot, self) || !samePath(openAdmissionsOf(snapshot, self), path)) {
      throw new NetworkError('DENIED', 'the admission path of this instance is no longer the one the ticket names')
    }
    if (self === ticket.sourceId) this.files.collectionRoot(ticket.exportRef.collection)
    else this.files.collectionRoot(ticket.importCollection)

    const record = await this.serialize(ticket.transferId, async () => {
      const held = this.requireStore().records().get(ticket.transferId)
      if (held !== undefined && isTerminal(held.state)) return undefined
      // An older ticket never replaces the one this end holds.
      if (held !== undefined && ticket.expiresAt < held.ticket.expiresAt) throw new NetworkError('EXPIRED', 'the ticket is older than the one this transfer holds')
      if (self === ticket.sourceId) await this.pinned(held ?? this.fresh(ticket))
      const next = this.next({ ...unpause(held ?? this.fresh(ticket)), ticket }, { state: held?.state === 'copying' ? 'copying' : 'authorized' })
      await this.save(next)
      return next
    })
    if (record === undefined) return await this.statusOf(this.requireStore().record(ticket.transferId))
    if (self === ticket.destId && !this.runs.has(ticket.transferId)) {
      void this.start(ticket).catch((error: unknown) => {
        this.ctx.logger.warn(`network-transfer: the copy of ${ticket.transferId} could not be recorded (${failureOf(error)})`)
      })
    }
    return await this.statusOf(record)
  }

  // ---- Status, cancel, and sweep ----

  /**
   * Report one transfer as this home holds it.
   * @param transferId - the transfer.
   * @returns its state, the bytes the destination holds, the record, and the terminal fact of a transfer that did not commit.
   * @throws a `NetworkError` with `INVALID_COMMAND` for a malformed id and `NOT_FOUND` for a transfer this home is no party of.
   */
  async status(transferId: string): Promise<TransferStatus> {
    return await this.statusOf(this.requireStore().record(parseTransferId(transferId)))
  }

  /**
   * The status of one record: its state, the bytes the destination holds, the record, and the terminal fact of a
   * transfer that did not commit.
   */
  private async statusOf(record: TransferRecord): Promise<TransferStatus> {
    const terminal = record.receipt?.terminal
    const receivedBytes = await this.receivedBytes(record)
    return { state: record.state, receivedBytes, transfer: record, ...(terminal === undefined ? {} : { terminal }) }
  }

  /** The bytes the destination holds: the manifest of a copy in progress, the object once committed, and zero elsewhere. */
  private async receivedBytes(record: TransferRecord): Promise<number> {
    if (record.state === 'committed') return record.object.size
    if (isTerminal(record.state) || this.selfOf() !== record.destId) return 0
    return (await this.files.stagingManifest(record.transferId))?.receivedBytes ?? 0
  }

  /**
   * The operational facts of this home's transfers, read from its records and its staging as they stand: nothing is
   * authorized and nothing is written. The records are counted in each state; the bytes staged for the live transfers
   * this home is the destination of are summed from their manifests, zero where none stands yet, and the part whose
   * staging is as old as `stagingTtlMs`, by the age a pass measures before it fails a staging as `staging-expired`,
   * is the expired part. The exports this home holds pinned are counted beside the staging term; a home bound to no
   * network records, stages, and pins nothing.
   * @returns the figures of the records, the staging, and the pins.
   */
  async overview(): Promise<TransferOverview> {
    const store = this.requireStore()
    const self = this.selfOf()
    const now = this.now()
    const counts = { authorized: 0, copying: 0, committed: 0, cancelled: 0, failed: 0 }
    let stagingBytes = 0
    let expiredStagingBytes = 0
    for (const [, record] of store.records().entries()) {
      counts[record.state] += 1
      // A terminal transfer dropped its staging, and only the destination stages.
      if (isTerminal(record.state) || record.destId !== self) continue
      const staged = (await this.files.stagingManifest(record.transferId))?.receivedBytes ?? 0
      stagingBytes += staged
      if (now - await this.files.stagingTouchedAt(record.transferId, record.updatedAt) >= this.stagingTtlMs) expiredStagingBytes += staged
    }
    return { ...counts, stagingBytes, expiredStagingBytes, pins: this.pins.size, stagingTtlMs: this.stagingTtlMs }
  }

  /**
   * Cancel one transfer from any party: further chunks and the publication stop, the staging is dropped, and every
   * other party hears the receipt. A transfer that already ended answers its recorded receipt and deletes nothing.
   * @param transferId - the transfer.
   * @returns the receipt of the cancelled transfer, or the receipt an earlier terminal state recorded.
   * @throws a `NetworkError` with `INVALID_COMMAND` for a malformed id and `NOT_FOUND` for an unrecorded transfer.
   */
  async cancel(transferId: string): Promise<TransferReceipt> {
    return await this.stop(parseTransferId(transferId), 'cancelled')
  }

  /**
   * Withdraw one transfer as its coordinator after an admission was withdrawn. Nothing is signed again: the withdrawal
   * is recorded over the ticket the coordinator holds and both ends hear it.
   * @param ticket - the ticket this transfer holds.
   * @returns the recorded transfer.
   * @throws a `NetworkError`: `DENIED` where this instance is not the coordinator, `INVALID_PROOF` for a ticket that is
   *   not the one this transfer holds, and `NOT_FOUND` for an unrecorded transfer.
   */
  async withdraw(ticket: unknown): Promise<TransferRecord> {
    const parsed = parseTicket(ticket)
    const { self } = this.governed()
    if (self !== parsed.coordinatorId) throw new NetworkError('DENIED', 'only the coordinator withdraws a transfer')
    const record = this.requireStore().record(parsed.transferId)
    if (ticketDigest(record.ticket) !== ticketDigest(parsed)) {
      throw new NetworkError('INVALID_PROOF', 'the ticket is not the one this transfer holds')
    }
    await this.stop(record.transferId, 'withdrawn')
    return this.requireStore().record(record.transferId)
  }

  /** End one live transfer here with a reason, then let the coordinator tell both ends, or tell the coordinator. */
  private async stop(id: TransferId, reason: 'cancelled' | 'withdrawn'): Promise<TransferReceipt> {
    const record = this.requireStore().record(id)
    if (isTerminal(record.state)) return receiptOf(record)
    const at = this.now()
    const receipt = await this.terminate(id, { ...this.ending(record, 'cancelled', at), terminal: { reason, at } })
    await this.spread(receipt)
    return receipt
  }

  /** The receipt of a transfer that reached a state at one moment, without a terminal fact. */
  private ending(record: TransferRecord, state: 'cancelled' | 'failed' | 'committed', at: number): TransferReceipt {
    const object = record.object
    return {
      transferId: record.transferId, sourceId: record.sourceId, destId: record.destId, state, object,
      size: object.size, sha256: object.sha256, at,
    }
  }

  /** The receipt of one committed transfer. */
  private committed(record: TransferRecord, at: number): TransferReceipt {
    return this.ending(record, 'committed', at)
  }

  /** Answer one outcome: a pause keeps the staging and waits, a failure ends the transfer and drops what this end held. */
  private async interrupt(id: TransferId, outcome: TransferOutcome): Promise<TransferReceipt> {
    return outcome.kind === 'pause' ? await this.pause(id, outcome.pause) : await this.fail(id, outcome.terminal)
  }

  /**
   * Answer one outcome of the destination's copy and report the receipt: the coordinator hears of every state the
   * copy reaches, whether a chunk or a sweep reached it.
   */
  private async settleCopy(id: TransferId, outcome: TransferOutcome): Promise<TransferReceipt> {
    const receipt = await this.interrupt(id, outcome)
    await this.report(receipt)
    return receipt
  }

  /** Move one live transfer back to `authorized` with the reason its copy waits. */
  private async pause(id: TransferId, pause: TransferPause): Promise<TransferReceipt> {
    return await this.serialize(id, async () => {
      const record = this.requireStore().record(id)
      if (isTerminal(record.state)) return receiptOf(record)
      const next = this.next(record, { state: 'authorized', paused: pause })
      await this.save(next)
      return receiptOf(next)
    })
  }

  /** End one live transfer with a failure; the source releases its pin and the destination drops its staging. */
  private async fail(id: TransferId, terminal: TransferTerminal): Promise<TransferReceipt> {
    return await this.terminate(id, { ...this.ending(this.requireStore().record(id), 'failed', terminal.at), terminal })
  }

  /**
   * Whether one terminal receipt supersedes the terminal state one record already holds. The destination alone decides
   * its commit and never deletes what it published, so the committed receipt it stands on supersedes a cancel or a
   * failure another party recorded meanwhile; nothing supersedes a commit.
   */
  private supersedes(receipt: TransferReceipt, record: TransferRecord): boolean {
    return receipt.state === 'committed' && record.state !== 'committed'
  }

  /**
   * Record one terminal receipt on the transfer's chain unless an earlier terminal state already landed that the
   * receipt does not supersede, and release what this end held. The destination is linear: a cancel that lands after
   * a commit answers the committed receipt.
   */
  private async terminate(id: TransferId, receipt: TransferReceipt): Promise<TransferReceipt> {
    return await this.serialize(id, async () => {
      const record = this.requireStore().record(id)
      if (isTerminal(record.state) && !this.supersedes(receipt, record)) return receiptOf(record)
      await this.save(this.next(unpause(record), { state: receipt.state, receipt }))
      await this.releaseEnd(record)
      return receipt
    })
  }

  /** Let every other party hear a terminal receipt: the coordinator notifies both ends, an end tells the coordinator. */
  private async spread(receipt: TransferReceipt): Promise<void> {
    const self = this.selfOf()
    if (self === undefined) return
    const record = this.requireStore().record(receipt.transferId)
    if (self === record.coordinatorId) await this.notifyEnds(record, receipt)
    else await this.report(receipt)
  }

  /**
   * Hand one terminal receipt to both ends but `except`, with the ticket this coordinator holds; an end that cannot
   * be told converges later.
   */
  private async notifyEnds(record: TransferRecord, receipt: TransferReceipt, except?: NetworkNodeId): Promise<void> {
    const ticket = record.ticket
    const self = this.governed().self
    for (const end of new Set([record.sourceId, record.destId])) {
      if (end === self || end === except) continue
      try {
        await this.invoke(end, 'networkTransfer/settle', { ticket, receipt }, parseReceipt)
      } catch (error) {
        // Swallows the notification's failure only: the terminal state is durable here and the end converges when reached.
        this.ctx.logger.warn(`network-transfer: the ${receipt.state} receipt of ${record.transferId} did not reach ${end} (${failureOf(error)})`)
      }
    }
  }

  /**
   * Run one pass now. Pins no ticket claimed for one ticket's lifetime are released; a publication a crash cut short is
   * completed; staging past its term fails; a copy on an expired ticket pauses; a live copy resumes from its manifest;
   * and the ticket of a transfer waiting at the coordinator is handed out again. A pass runs behind any pass under
   * way, and the boot runs the same pass.
   */
  async sweep(): Promise<void> {
    const pass = this.passes.then(() => this.pass())
    this.passes = pass.then(settled, settled)
    await pass
  }

  private async pass(): Promise<void> {
    const self = this.selfOf()
    // A home with no network registered pins and records nothing; there is nothing to recover.
    if (self === undefined) return
    const store = this.requireStore()
    const now = this.now()
    for (const id of [...this.pins.keys()]) {
      const pin = this.pins.get(id)
      if (pin !== undefined && store.records().get(id) === undefined && now - pin.pinnedAt >= this.ticketTtlMs) await this.releasePin(id)
    }
    for (const [, record] of store.records().entries()) {
      if (isTerminal(record.state)) continue
      try {
        if (record.destId === self) await this.recover(record, now)
        if (record.sourceId === self && now >= record.ticket.expiresAt) await this.releasePin(record.transferId)
        if (record.coordinatorId === self && record.state === 'authorized') await this.hand(record)
      } catch (error) {
        // Swallows the network's own refusals only: one transfer a pass cannot recover must not stop the others.
        /* v8 ignore next -- every recovery step reports a NetworkError; anything else is a defect that must stop the pass */
        if (!(error instanceof NetworkError)) throw error
        this.ctx.logger.warn(`network-transfer: the pass left transfer ${record.transferId} as it found it (${failureOf(error)})`)
      }
    }
  }

  /**
   * Recover the destination side of one live transfer: complete a cut publication and tell the coordinator, expire or
   * pause it, or resume its copy.
   */
  private async recover(record: TransferRecord, now: number): Promise<void> {
    const { transferId: id } = record
    const ticket = record.ticket
    const target = join(this.files.collectionRoot(ticket.importCollection), ticket.name)
    if (await this.files.sidecar(target) === id) {
      try {
        await this.publishStaged(ticket)
      } catch (error) {
        // The commit point is withdrawn with the sidecar: a publication that cannot complete is a transfer that did not commit.
        await this.files.unmarkCommitted(target)
        const outcome: TransferOutcome = error instanceof NetworkError
          ? outcomeOf(error.reason, error.detail, this.now(), 'ticket-expired')
          : { kind: 'fail', terminal: { reason: 'copy-failed', at: this.now(), detail: failureOf(error) } }
        await this.settleCopy(id, outcome)
        return
      }
      // A publication the pass completed is told to the coordinator like any other commit.
      await this.report(await this.terminate(id, this.committed(record, now)))
      return
    }
    if (now - await this.files.stagingTouchedAt(id, record.updatedAt) >= this.stagingTtlMs) {
      await this.settleCopy(id, { kind: 'fail', terminal: { reason: 'staging-expired', at: now, detail: `the staging of ${id} is older than ${String(this.stagingTtlMs)} milliseconds` } })
      return
    }
    if (now >= ticket.expiresAt) {
      if (record.paused?.reason !== 'ticket-expired') await this.settleCopy(id, { kind: 'pause', pause: { reason: 'ticket-expired', at: now, detail: 'the ticket has expired' } })
      return
    }
    void this.start(ticket).catch((error: unknown) => {
      this.ctx.logger.warn(`network-transfer: the copy of ${id} could not resume (${failureOf(error)})`)
    })
  }

  // ---- The Remote surface: every parameter object is untrusted and rebuilt field by field ----

  /**
   * Pin one export for one transfer; the requester is the permit's actor.
   * The `file.export` permit the root issued for the requester at this source is consumed here, and inside its
   * consumption the path is resolved inside a configured collection and the file is digested by streaming and held
   * open at that version.
   * @param input - the untrusted parameters.
   * @returns the pinned object and the chunk grid this source serves it with.
   * @throws a `RemoteError` whose details carry the `NetworkError` reason of the refusal.
   */
  @Remote({ requiredCapability: 'harniverse.network', exportName: 'prepare' })
  async prepare(input: PrepareParams): Promise<PreparedAnswer> {
    return await this.guard(async () => await this.prepareExport(parsePrepareParams(input)))
  }

  /**
   * Refuse one destination name early; the requester is the permit's actor.
   * The `file.import` permit the root issued for the requester at this destination is consumed here, and inside its
   * consumption another object at the name is `DEST_EXISTS` and a short free space is `NO_SPACE`.
   * @param input - the untrusted parameters.
   * @throws a `RemoteError` whose details carry the `NetworkError` reason of the refusal.
   */
  @Remote({ requiredCapability: 'harniverse.network', exportName: 'reserve' })
  async reserve(input: ReserveParams): Promise<void> {
    await this.guard(() => this.reserveImport(parseReserveParams(input)))
  }

  /**
   * Authorize one transfer here under the coordinator's ticket and answer its status; at the destination the copy
   * starts in the background.
   * @param input - the untrusted parameters.
   * @returns the status this home holds after the authorization.
   * @throws a `RemoteError` whose details carry the `NetworkError` reason of the refusal.
   */
  @Remote({ requiredCapability: 'harniverse.network', exportName: 'authorize' })
  async authorizeOverLink(input: TicketParams): Promise<TransferStatus> {
    return await this.guard(async () => await this.authorizeTicket(parseAuthorizeParams(input)))
  }

  /**
   * Record one receipt: a destination reports its copy to its coordinator, which notifies the source with the same
   * receipt; a coordinator ends a transfer at an end with a terminal receipt, and a prepared export is released.
   * The ticket must be the coordinator's signature and this instance a party of the transfer.
   * @param input - the untrusted parameters.
   * @returns the receipt this home stands on after the call.
   * @throws a `RemoteError` whose details carry the `NetworkError` reason of the refusal.
   */
  @Remote({ requiredCapability: 'harniverse.network', exportName: 'settle' })
  async settle(input: SettleParams): Promise<TransferReceipt> {
    return await this.guard(async () => await this.settleTicket(parseSettleParams(input)))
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

  // ---- The source ----

  /**
   * Pin one export for a transfer. The requester is the permit's actor and must be this instance or one of its
   * ancestors; the path resolves inside a configured collection; and the file is digested by streaming and held open
   * at the version that was digested.
   */
  private async prepareExport(params: PrepareParams): Promise<PreparedAnswer> {
    const { authority, self } = this.governed()
    const actor = claimedActor(params.token, 'prepare')
    const resource = prepareResource(params.transferId, params.exportRef)
    return await authority.consume(params.token, { expected: { executorId: self, actorId: actor, action: 'file.export', resourceDigest: resourceDigestOf(resource) } }, async () => {
      this.requireRequester(actor, self, 'prepares an export')
      const pin = await this.files.pin(await this.files.exportPath(params.exportRef), this.now())
      await this.releasePin(params.transferId)
      this.pins.set(params.transferId, pin)
      return { object: pin.object, chunkBytes: this.files.chunkBytes }
    })
  }

  /**
   * Serve one chunk. Before any byte leaves, the ticket must be the one this transfer was authorized with and
   * unexpired, this source's admission path still the one the ticket names, the proof a fresh signature of the
   * destination's key the ticket pins over this ticket, offset, and moment, the offset on the chunk grid, the file
   * still the pinned version, and a `file.export` permit the root issued for the destination at this source consumed
   * for exactly this chunk.
   * @param request - the decoded request.
   * @returns the chunk and the release of its buffer.
   */
  private async chunk(request: ChunkRequest): Promise<ServedChunk> {
    const { authority, self } = this.governed()
    const ticket = parseTicket(request.ticket)
    const { transferId: id } = ticket
    if (ticket.sourceId !== self) throw new NetworkError('DENIED', 'this instance is not the source of the transfer')
    if (id !== request.transferId) throw new NetworkError('INVALID_PROOF', 'the ticket names another transfer than the path')
    const record = this.requireStore().record(id)
    if (ticketDigest(record.ticket) !== ticketDigest(ticket)) {
      throw new NetworkError('INVALID_PROOF', 'the ticket is not the one this transfer was authorized with')
    }
    if (isTerminal(record.state)) throw new NetworkError('DENIED', `the transfer is ${record.state}`)
    const now = this.now()
    if (now >= ticket.expiresAt) throw new NetworkError('EXPIRED', 'the ticket has expired')
    if (!this.admitted(self, ticket.pathAdmissionIds.source)) {
      throw new NetworkError('DENIED', 'the admission path of this instance is no longer the one the ticket names')
    }
    const proof = parseProof(request.proof)
    const digest = ticketDigest(ticket)
    const message = requestMessage(digest, request.offset, proof.timestamp, proof.nonce)
    if (Math.abs(now - proof.timestamp) > REQUEST_SKEW_MS || !verifyPeerSignature(ticket.destKey, message, proof.signature)) {
      throw new NetworkError('INVALID_PROOF', 'the proof is not a fresh signature of the destination over this request')
    }
    const length = Math.min(ticket.chunkBytes, ticket.object.size - request.offset)
    if (request.offset % ticket.chunkBytes !== 0 || length <= 0) throw new ChunkRangeError(`offset ${String(request.offset)} is off the ${String(ticket.chunkBytes)}-byte grid or past the end of the object`)
    const pin = await this.pinned(record)
    const bytes = Buffer.allocUnsafe(length)
    this.holdChunk(id, length)
    const released = (): void => {
      this.releaseChunk(id, length)
    }
    try {
      const resource = resourceDigestOf(exportResource(id, ticket.object, request.offset))
      const expected: ConsumeExpectation = { executorId: self, actorId: ticket.destId, action: 'file.export', resourceDigest: resource }
      const sha256 = await authority.consume(request.permit, { expected }, async () => {
        if (!(await this.files.unchanged(pin))) throw new NetworkError('SOURCE_CHANGED', 'the export is no longer the version that was pinned')
        return await this.files.readChunk(pin, request.offset, bytes)
      })
      if (record.state === 'authorized') {
        await this.serialize(id, async () => {
          const current = this.requireStore().record(id)
          if (!isTerminal(current.state)) await this.save(this.next(current, { state: 'copying' }))
        })
      }
      return { bytes, sha256, released }
    } catch (error) {
      released()
      throw error
    }
  }

  /** The pin of one recorded export: the one held, or the file opened and digested again and refused when it is another version. */
  private async pinned(record: TransferRecord): Promise<PinnedExport> {
    const held = this.pins.get(record.transferId)
    if (held !== undefined) return held
    const pin = await this.files.pin(await this.files.exportPath(record.exportRef), this.now())
    if (pin.object.sha256 !== record.object.sha256) {
      await pin.handle.close()
      throw new NetworkError('SOURCE_CHANGED', 'the export is no longer the object the ticket names')
    }
    this.pins.set(record.transferId, pin)
    return pin
  }

  // ---- Settlement ----

  /**
   * Record one receipt under the coordinator's ticket. A destination's report is recorded and the source hears it; a
   * coordinator's terminal receipt ends the transfer at an end unless an earlier terminal state landed there, and a
   * prepared export the coordinator ended is released.
   */
  private async settleTicket(params: SettleParams): Promise<TransferReceipt> {
    const ticket = parseTicket(params.ticket)
    const receipt = parseReceipt(params.receipt)
    const { self } = this.governed()
    this.verifyTicket(ticket, self)
    if (receipt.transferId !== ticket.transferId || receipt.sourceId !== ticket.sourceId || receipt.destId !== ticket.destId
      || receipt.sha256 !== ticket.object.sha256) {
      throw new NetworkError('INVALID_COMMAND', 'the receipt does not describe the transfer of the ticket')
    }
    if (self === ticket.coordinatorId) return await this.coordinatorSettles(ticket, receipt)
    if (self !== ticket.sourceId && self !== ticket.destId) throw new NetworkError('DENIED', 'this instance is not a party of the transfer')
    return await this.endSettles(ticket, receipt)
  }

  /** Record what an end reported: a terminal receipt ends the transfer here too and the source hears it; a live one is mirrored. */
  private async coordinatorSettles(ticket: TransferTicket, receipt: TransferReceipt): Promise<TransferReceipt> {
    const { transferId: id } = ticket
    const held = this.requireStore().record(id)
    if (held.sourceId !== ticket.sourceId || held.destId !== ticket.destId || held.object.sha256 !== ticket.object.sha256) {
      throw new NetworkError('INVALID_PROOF', 'the ticket does not describe this transfer')
    }
    if (isTerminal(held.state) && !this.supersedes(receipt, held)) return receiptOf(held)
    if (isTerminal(receipt.state)) {
      const settled = await this.terminate(id, receipt)
      await this.notifyEnds(this.requireStore().record(id), settled, ticket.destId)
      return settled
    }
    return await this.serialize(id, async () => {
      const record = this.requireStore().record(id)
      if (isTerminal(record.state)) return receiptOf(record)
      const waiting = record.state === receipt.state && canonicalJson(record.paused ?? null) === canonicalJson(receipt.paused ?? null)
      if (!waiting) {
        const paused = receipt.paused === undefined ? {} : { paused: receipt.paused }
        await this.save(this.next({ ...unpause(record), ...paused }, { state: receipt.state }))
      }
      return receipt
    })
  }

  /** Apply what the coordinator sent: the destination is linear and alone decides its commit; the source adopts every terminal receipt. */
  private async endSettles(ticket: TransferTicket, receipt: TransferReceipt): Promise<TransferReceipt> {
    const { transferId: id } = ticket
    const { self } = this.governed()
    const held = this.requireStore().records().get(id)
    // An export prepared but never authorized holds no record: the coordinator's receipt releases the pin alone.
    if (held === undefined) {
      if (self === ticket.sourceId) await this.releasePin(id)
      return receipt
    }
    const source = self === ticket.sourceId
    if (!isTerminal(receipt.state) || (receipt.state === 'committed' && !source)) return receiptOf(held)
    return await this.terminate(id, receipt)
  }

  /** Verify one ticket against the key this projection pins for its coordinator, which must be this instance or one of its ancestors. */
  private verifyTicket(ticket: TransferTicket, self: NetworkNodeId): void {
    const snapshot = this.snapshot()
    const coordinator = registered(snapshot, ticket.coordinatorId)
    if (coordinator === undefined || (ticket.coordinatorId !== self && !ancestorsOf(snapshot, self).includes(ticket.coordinatorId))) {
      throw new NetworkError('DENIED', 'the coordinator is not this instance or one of its ancestors')
    }
    if (!verifyPeerSignature(coordinator.identityKey, ticketMessage(ticket), ticket.signature)) {
      throw new NetworkError('INVALID_PROOF', 'the ticket is not the coordinator\'s signature')
    }
  }

  // ---- Chains, ports, and authority ----

  /** The record of one transfer with a state change applied and the time of the change. */
  private next(record: TransferRecord, changes: Pick<TransferRecord, 'state'> & Partial<Pick<TransferRecord, 'paused' | 'ticket' | 'receipt'>>): TransferRecord {
    return { ...record, ...changes, updatedAt: this.now() }
  }

  /** Make one record durable on the medium's write chain. */
  private save(record: TransferRecord): Promise<void> {
    return this.requireStore().records().put(record.transferId, record)
  }

  /** The record of a transfer before its first authorization. */
  private fresh(ticket: TransferTicket): TransferRecord {
    return {
      transferId: ticket.transferId,
      state: 'authorized',
      coordinatorId: ticket.coordinatorId,
      sourceId: ticket.sourceId,
      destId: ticket.destId,
      exportRef: ticket.exportRef,
      importCollection: ticket.importCollection,
      name: ticket.name,
      object: ticket.object,
      chunkBytes: ticket.chunkBytes,
      ticket,
      createdAt: this.now(),
      updatedAt: this.now(),
    }
  }

  /** Run one job after every earlier job of the same transfer landed; the chain itself never rejects. */
  private serialize<T>(transferId: TransferId, job: () => Promise<T>): Promise<T> {
    const result = (this.chains.get(transferId) ?? Promise.resolve()).then(job)
    const tail = result.then(settled, settled)
    this.chains.set(transferId, tail)
    void tail.then(() => {
      if (this.chains.get(transferId) === tail) this.chains.delete(transferId)
    })
    return result
  }

  /** The open store; a call before the service is ready or after it closed is a lifecycle defect. */
  private requireStore(): TransferStore {
    if (this.store === undefined) throw new Error('network-transfer: the store is not open')
    return this.store
  }

  /**
   * The authority of a governed home, its node id, and its link port; a home with no network registered can neither
   * coordinate nor serve.
   */
  private governed(): Governed {
    const authority = this.ctx.get('networkAuthority')
    const self = authority?.self
    if (authority === undefined || !authority.governed || self === undefined) throw new NetworkError('AUTHORITY_UNAVAILABLE', 'no network is registered here')
    const links = this.ctx.get('networkLinks')
    /* v8 ignore next -- the authority provides the link port in the init that registers a home, and the boot pass waits for it */
    if (links === undefined) throw new NetworkError('AUTHORITY_UNAVAILABLE', 'no network is registered here')
    return { authority, self, links }
  }

  /** This instance's node id, or `undefined` where no network is registered. */
  private selfOf(): NetworkNodeId | undefined {
    return this.ctx.get('networkAuthority')?.self
  }

  /** The committed tree this home holds, read only. */
  private snapshot(): NetworkState {
    const snapshot = this.ctx.get('networkAuthority')?.snapshot()
    /* v8 ignore next -- a governed authority holds its committed projection for as long as its service is mounted */
    if (snapshot === undefined) throw new NetworkError('AUTHORITY_UNAVAILABLE', 'no network is registered here')
    return snapshot
  }

  /** Whether this instance is live on an open admission path, and the path is still the one the ticket recorded for it. */
  private admitted(self: NetworkNodeId, path: readonly NetworkAdmissionId[]): boolean {
    const snapshot = this.snapshot()
    return admissionPathOpen(snapshot, self) && samePath(openAdmissionsOf(snapshot, self), path)
  }

  /** Whether a caller the root issued a permit for may ask this instance: only itself and its ancestors. */
  private requireRequester(actor: NetworkNodeId, self: NetworkNodeId, act: string): void {
    if (actor !== self && !ancestorsOf(this.snapshot(), self).includes(actor)) {
      throw new NetworkError('DENIED', `only this instance or one of its ancestors ${act} here`)
    }
  }

  /** The home's identity key; a home that carries none signs nothing, and no key is ever minted here. */
  private async signer(): Promise<IdentityKey> {
    const key = this.key ?? await readIdentityKey(this.home)
    if (key === undefined) throw new NetworkError('AUTHORITY_UNAVAILABLE', 'this home carries no identity key to sign with')
    this.key = key
    return key
  }

  /** Ask the root for a permit; a refusal is the network's own typed answer. */
  private async permit(authority: NetworkAuthority, input: AuthorizationInput, executorId: NetworkNodeId): Promise<NetworkPermit> {
    const answer = await authority.authorize(input, { executorId })
    if (answer.kind === 'rejected') throw new NetworkError(answer.rejection.reason, answer.rejection.detail)
    return answer.permit
  }

  /**
   * Invoke one Remote of another instance over the authority's link to it.
   * The link dials the instance on the address it registered, enrolling there first; whatever it reports is typed:
   * the peer's own refusal keeps its reason, and a link that cannot be made, a call that does not land, and an answer
   * the peer gave without a typed reason are an authority that could not be asked.
   * @param instanceId - the instance that serves the Remote.
   * @param method - the full Remote name.
   * @param params - the method's parameter object.
   * @param parse - rebuilds the answer.
   * @returns the rebuilt answer.
   * @throws a `NetworkError`: the peer's own reason, or `AUTHORITY_UNAVAILABLE`.
   */
  private async invoke<T>(instanceId: NetworkNodeId, method: string, params: object, parse: (value: unknown) => T): Promise<T> {
    const link = await this.links().link(instanceId)
    return parse(await link.invoke(method, { ...params }))
  }

  /** The link port of this process: the authority's, which stands wherever a network is registered. */
  private links(): NetworkLinks {
    return this.governed().links
  }

  /** The detail of one failure to reach the source: the link's own words, or the disposal that ended the request. */
  private outOfReach(error: unknown): string {
    if (error instanceof NetworkError) return error.detail
    /* v8 ignore next -- a chunk request rejects without a NetworkError only once the disposed service aborted it;
     * anything else is a defect */
    if (!this.abort.signal.aborted) throw error
    return failureOf(error)
  }

  /** Release the pin of one transfer; a transfer that holds none releases nothing. */
  private async releasePin(id: TransferId): Promise<void> {
    const pin = this.pins.get(id)
    if (pin === undefined) return
    this.pins.delete(id)
    await pin.handle.close()
  }

  /** Release what this end of one transfer held: the source its pin, the destination its staging. */
  private async releaseEnd(record: TransferRecord): Promise<void> {
    const self = this.selfOf()
    if (self === undefined) return
    if (self === record.sourceId) await this.releasePin(record.transferId)
    if (self === record.destId) await this.files.dropStaging(record.transferId)
  }
}

export default NetworkTransfer
