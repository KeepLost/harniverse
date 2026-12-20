/**
 * The two ends of a subtree merge and the self-effects of a node whose relation ended: sequences over the authority's
 * own records, its host admission channel, and the ports a merge reaches its other places through.
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  enrollMerge,
  NetworkError,
  subtreeHandoverMessage,
  treeSnapshot,
  type ApprovalProof,
  type HostAccountId,
  type Initiation,
  type MergePlan,
  type MergeResult,
  type NetworkAdmissionId,
  type NetworkEdgeId,
  type NetworkId,
  type NetworkNodeId,
  type NetworkOpId,
  type NetworkOperation,
  type ReservationTicket,
  type RuleBasis,
  type RootPort,
  type SignedDecision,
  type SlotPort,
  type SubtreeHandover,
  type SubtreeSplit,
} from '@deepseek-ai/dsh-network-governance'
import type { IdentityKey } from '@deepseek-ai/dsh-peer-protocol'
import { departureOf, holdsHostSlot, hostChannelOf, type HostChannel, type SlotView } from './lifecycle.ts'
import type { AuthorityStore } from './store.ts'
import type { EntryRequest, NetworkApplyResult, SubtreeAdoption } from './types.ts'

/** How long a handing-over root's consent stays redeemable. */
export const HANDOVER_TTL_MS = 10 * 60_000

/** The slot a host holds for this account, as a follow reads it and a rebind writes it. */
export interface HeldSlot {
  readonly hostAccountId: HostAccountId
  readonly networkId: NetworkId
  readonly rootId: NetworkNodeId
  readonly rootKey: string
  readonly parentId: NetworkNodeId
  readonly parentKey: string
  readonly instanceId: NetworkNodeId
  readonly controlOrigin?: string
  /** The root-signed record that admitted this instance in the slot's network. */
  readonly admission: SignedDecision
}

/**
 * What these sequences need from the authority; every member is one it already owns, so nothing here stores or decides
 * on its own.
 */
export interface AuthoritySelf {
  readonly store: AuthorityStore
  readonly ctx: Context
  readonly home: string
  /** This home's node id in its network. */
  self(): NetworkNodeId | undefined
  /** The committed revision. */
  revision(): number
  /** The origin this root serves its control channel on, where one is configured. */
  controlOrigin(): string | undefined
  now(): number
  /** Run one write inside the queue's turn when the caller already holds it, and behind the queue otherwise. */
  exclusive<T>(job: () => Promise<T>): Promise<T>
  /** Take the key a promoted root signs with. */
  asRoot(key: IdentityKey): void
  /** Pull the root's decisions as far as it committed them; a root only reports what it holds. */
  sync(): Promise<{ readonly throughRevision: number }>
  signer(): Promise<IdentityKey>
  command(operation: NetworkOperation, initiation?: Initiation): Promise<NetworkApplyResult>
  /** Record one local entry before the command it asked for is signed; refuses a caller entry the log cannot hold. */
  enter(request: EntryRequest, initiation: Initiation, opId: NetworkOpId): Promise<void>
  rootPort(): RootPort
  /** Bind this home afresh as a node of the slot's network and enroll there. */
  rebindTo(slot: HeldSlot): Promise<void>
  /** Commit the adoption a split root owes. */
  adoptPending(): Promise<void>
}

/** How one frozen root stands. */
export type MergeResolution =
  | { readonly kind: 'idle' }
  | { readonly kind: 'waiting'; readonly reason: string }
  | { readonly kind: 'restored'; readonly record: SignedDecision }
  | { readonly kind: 'moved' }

/** How one host admission service is reached from this process; a carrier may extend the default beyond this account. */
export type HostConnector = (hostAccountId: HostAccountId | undefined) => Promise<HostChannel>

/**
 * Freeze this network around one pending merge and sign the consent the joining parent redeems.
 * From the freeze on nothing commits here but the merge's end, and no business permit is issued.
 * @param self - the authority of the root that hands its network over.
 * @param target - the network that takes the tree over.
 * @param options - how long the consent stays redeemable; ten minutes by default.
 * @returns the handover the joining parent builds its merge from.
 * @throws a `NetworkError` naming why the root could not freeze.
 */
export async function handOver(
  self: AuthoritySelf, target: { readonly networkId: NetworkId; readonly rootId: NetworkNodeId; readonly rootKey: string },
  options: { readonly ttlMs?: number } = {},
): Promise<SubtreeHandover> {
  const { record, state } = self.store
  if (record.kind !== 'root' || state === undefined) throw new NetworkError('DENIED', 'only the root hands its network over')
  const snapshot = treeSnapshot(state)
  const opId = brandString<NetworkOpId>(randomUUID())
  const frozen = await self.command({ type: 'subtree.freeze', opId, target, digest: snapshot.digest })
  if (!frozen.ok) throw new NetworkError(frozen.rejection.reason, frozen.rejection.detail)
  const expiresAt = self.now() + (options.ttlMs ?? HANDOVER_TTL_MS)
  const key = await self.signer()
  const consent: ApprovalProof = {
    approverId: record.rootId, role: 'child', expiresAt,
    signature: await key.sign(subtreeHandoverMessage(target.networkId, opId, record.rootId, record.networkId, snapshot.digest, expiresAt)),
  }
  return {
    networkId: record.networkId, rootId: record.rootId, rootKey: key.publicKey, digest: snapshot.digest, opId, expiresAt, consent,
    snapshot: { networkId: snapshot.networkId, digest: snapshot.digest, nodes: snapshot.nodes, edges: snapshot.edges },
  }
}

/**
 * Record that the target network committed the merge, then move this home there once its own slot confirms it.
 * @param self - the authority of the frozen root.
 * @param record - the target root's signed `subtree.join` record.
 * @returns the root's answer to the command.
 */
export async function succeedMerge(self: AuthoritySelf, record: SignedDecision): Promise<NetworkApplyResult> {
  const answer = await self.command({ type: 'subtree.succeed', record })
  if (answer.ok) await resolveMerge(self)
  return answer
}

/**
 * Unfreeze after the target network sealed the merge's operation id without committing it.
 * @param self - the authority of the frozen root.
 * @param termination - the target root's signed `op.abort` record.
 * @returns the root's answer to the command.
 */
export async function cancelMerge(self: AuthoritySelf, termination: SignedDecision): Promise<NetworkApplyResult> {
  return await self.command({ type: 'subtree.restore', termination })
}

/**
 * Settle a frozen or handed-over root from what its host admission service holds for its account: a slot the successor
 * confirmed carries the record that committed the merge, so the root records it and moves; a sealed termination
 * unfreezes it; anything else keeps waiting for the next sync.
 * @param self - the authority of the root.
 * @returns how the root stands now.
 */
export async function resolveMerge(self: AuthoritySelf): Promise<MergeResolution> {
  const { record, state } = self.store
  if (record.kind !== 'root' || state?.successor === undefined) return { kind: 'idle' }
  const successor = state.successor
  const view = await slotView(self)
  if (view === undefined) return { kind: 'waiting', reason: 'no host admission service answers for this account' }
  const { placeholder, terminated } = view.account
  // A slot the successor network confirmed carries the very record that committed the merge: the root takes it from there.
  const admitted = placeholder?.networkId === successor.networkId ? placeholder.admission : undefined
  if (admitted !== undefined) {
    if (successor.phase === 'frozen') {
      const answer = await self.command({ type: 'subtree.succeed', record: admitted })
      if (!answer.ok) return { kind: 'waiting', reason: answer.rejection.detail }
      // The members this root can reach follow the slot it just confirmed for itself, on the origin that slot names.
      await rebindMembers(
        self, hostConnectorOf(self.ctx), answer.record, admitted,
        { id: successor.rootId, key: successor.rootKey }, placeholder?.controlOrigin,
      )
    }
    await self.rebindTo(heldSlot(view, selfHostAccount(self)))
    return { kind: 'moved' }
  }
  const sealed = terminated?.decision
  if (sealed === undefined || sealed.decision.opId !== successor.opId) {
    return { kind: 'waiting', reason: 'the host holds neither a confirmed slot nor a sealed termination' }
  }
  const answer = await self.command({ type: 'subtree.restore', termination: sealed })
  return answer.ok ? { kind: 'restored', record: answer.record } : { kind: 'waiting', reason: answer.rejection.detail }
}

/** What the joining parent's side of a merge needs beyond the handover itself. */
export interface MergeOptions {
  /** The kernel account the handing-over root runs under; its slot is placed there. */
  readonly hostAccountId: HostAccountId
  /** Canonical home of the handing-over root. */
  readonly canonicalHome: string
  /** The rule the parent rests on; a root needs none. */
  readonly basis?: RuleBasis
  /** How the old root is told that the merge committed; absent leaves it to read its own host slot. */
  readonly notify?: (record: SignedDecision) => Promise<SignedDecision | undefined>
  /** Reaches the host admission service of one account; absent reaches this account only. */
  readonly connector?: HostConnector
  readonly edgeId?: NetworkEdgeId
  readonly admissionId?: NetworkAdmissionId
  readonly initiation?: Initiation
}

/** How a merge ended for the joining parent, beside the members whose slots it moved. */
export interface MergeOutcome {
  readonly result: MergeResult
  /** The old root's signed `subtree.succeeded` record, when the old root was told and answered. */
  readonly succeeded?: SignedDecision
  /** The members whose host slots moved to this network. */
  readonly moved: readonly NetworkNodeId[]
}

/**
 * Merge one whole tree into this network as its joining parent, then tell the old root and move the members this
 * process can reach.
 * @param self - the authority of the joining parent.
 * @param handover - what the old root handed over.
 * @param options - the old root's account and home, the basis, and the channels to its other places.
 * @returns how the merge ended.
 * @throws a `NetworkError` naming an unregistered home or an account no channel reaches, or `ENTRY_LOG_UNAVAILABLE`
 *   when the entry log could not hold the merge a local entry asked for.
 */
export async function mergeSubtree(self: AuthoritySelf, handover: SubtreeHandover, options: MergeOptions): Promise<MergeOutcome> {
  const { record } = self.store
  if (record.kind === 'none') throw new NetworkError('AUTHORITY_UNAVAILABLE', 'no network is registered here')
  // A joining parent that is a node reads the revision it submits against only after it pulled everything.
  await self.sync()
  const me = record.kind === 'root' ? record.rootId : record.nodeId
  const key = await self.signer()
  const edgeId = options.edgeId ?? brandString<NetworkEdgeId>(randomUUID())
  const admissionId = options.admissionId ?? brandString<NetworkAdmissionId>(randomUUID())
  const initiation: Initiation = options.initiation ?? { entry: 'caller' }
  // The merge is one more command a local entry asked for: the log holds it before the plan signs anything.
  await self.enter(
    { type: 'subtree.join', ids: { edgeId, admissionId, parent: me, child: handover.rootId, hostAccountId: options.hostAccountId } },
    initiation, handover.opId,
  )
  const connect = options.connector ?? hostConnectorOf(self.ctx)
  const channel = await reached(() => connect(options.hostAccountId), unreachableHost)
  const origin = self.controlOrigin()
  const plan: MergePlan = {
    networkId: record.networkId,
    rootId: record.rootId,
    rootKey: record.rootKey,
    revision: self.revision(),
    opId: handover.opId,
    edgeId,
    admissionId,
    parent: { nodeId: me, publicKey: key.publicKey },
    child: { nodeId: handover.rootId, publicKey: handover.rootKey },
    hostAccountId: options.hostAccountId,
    canonicalHome: options.canonicalHome,
    basis: options.basis ?? 'root',
    approvals: [],
    freeExceptions: [],
    ...(origin === undefined ? {} : { controlOrigin: origin }),
    initiation,
    sign: message => key.sign(message),
    handover,
  }
  const result = await enrollMerge(self.rootPort(), slotPortOver(channel, options.hostAccountId), plan)
  if (result.kind !== 'merged' && result.kind !== 'committed') return { result, moved: [] }
  const succeeded = options.notify === undefined ? undefined : await options.notify(result.record)
  const moved = succeeded === undefined
    ? []
    : await rebindMembers(self, connect, succeeded, result.record, { id: record.rootId, key: record.rootKey })
  return { result, moved, ...(succeeded === undefined ? {} : { succeeded }) }
}

/**
 * Move the host slots of the members a carried tree named into the network of one new root's record, as far as a
 * channel reaches their accounts. The joining root's own slot and the adopting root are left out: the merge confirmed
 * the one and the other registers itself.
 * @param self - the authority that holds both records.
 * @param connect - how host admission services are reached.
 * @param decision - the old domain's root-signed decision that moved the members.
 * @param proof - the new root's signed record that admits them.
 * @param root - the root of the network the members move to.
 * @param origin - the control origin the moved slots name; defaults to this root's own.
 * @returns the members whose slots moved.
 */
export async function rebindMembers(
  self: AuthoritySelf, connect: HostConnector, decision: SignedDecision, proof: SignedDecision,
  root: { readonly id: NetworkNodeId; readonly key: string }, origin = self.controlOrigin(),
): Promise<NetworkNodeId[]> {
  const { delta } = proof.decision
  if (delta.kind !== 'subtree.joined' && delta.kind !== 'subtree.adopted') return []

  const moved: NetworkNodeId[] = []
  for (const node of delta.nodes) {
    if (node.nodeId === self.self() || (delta.kind === 'subtree.joined' && node.nodeId === delta.edge.childId)) continue
    const edge = delta.edges.find(entry => entry.childId === node.nodeId)
    // Every carried node is the child of a carried edge: the reducer checked the tree's shape before committing.
    /* v8 ignore next -- a carried node without a carried edge never commits */
    if (edge === undefined) continue
    let channel: HostChannel
    try {
      channel = await connect(node.hostAccountId)
    } catch {
      // Swallows the unreachable account only: a member whose host no channel reaches keeps its slot until a carrier moves it.
      continue
    }
    try {
      await channel.call('host.rebind', {
        decision,
        successor: {
          networkId: proof.decision.networkId,
          rootId: root.id,
          rootKey: root.key,
          parentId: edge.parentId,
          parentKey: delta.nodes.find(entry => entry.nodeId === edge.parentId)?.identityKey ?? root.key,
          ...(origin === undefined ? {} : { controlOrigin: origin }),
        },
        proof,
      })
    } catch {
      // Swallows the host's refusal only: a member whose slot the host will not move keeps it until an owner looks.
      continue
    }
    moved.push(node.nodeId)
  }
  return moved
}

/**
 * Apply what this node's projection says about itself: leave when its relation ended, get promoted when a split names
 * it, or follow its domain once its host slot moved.
 * @param self - the authority of the node.
 * @param destroy - destroys this home's identity credentials once its destruction committed.
 * @returns whether the home now stands elsewhere than it did.
 */
export async function followDeparture(self: AuthoritySelf, destroy: () => Promise<void>): Promise<boolean> {
  const { record, state } = self.store
  if (record.kind !== 'node' || state === undefined) return false
  const departure = departureOf(state, record.nodeId)
  // A split or a hand-over moves this node once its host slot moved: the slot is the durable place both domains meet.
  if (departure === undefined) return await followSlot(self, undefined)
  if (departure.kind === 'destroyed') {
    const held = self.store.recordAt(departure.decision.revision)
    /* v8 ignore next -- a node's projection holds the signature of every record it committed */
    if (held === undefined) throw new NetworkError('STATE_CORRUPT', 'the record that ended this node is not held')
    if (!await release(self, held)) return false
    await destroy()
    await self.exclusive(() => self.store.release())
    return true
  }
  if (departure.kind === 'freed' || departure.kind === 'promoted') {
    const held = self.store.recordAt(departure.decision.revision)
    /* v8 ignore next -- a node's projection holds the signature of every record it committed */
    if (held === undefined) throw new NetworkError('STATE_CORRUPT', 'the record that ended this node is not held')
    if (departure.kind === 'freed') {
      if (!await release(self, held)) return false
      await self.exclusive(() => self.store.release())
      return true
    }
    await release(self, held)
    await promote(self, held, departure.split)
    await self.adoptPending()
    return true
  }
  return await followSlot(self, departure.kind === 'member' ? departure.split.networkId : departure.successor.networkId)
}

/**
 * Move this node to the network its host slot names, once the slot carries the record that admitted it there.
 * @param self - the authority of the node.
 * @param expected - the network a split or a hand-over announced; `undefined` when the node's own projection announced none.
 * @returns whether the home moved.
 */
async function followSlot(self: AuthoritySelf, expected: NetworkId | undefined): Promise<boolean> {
  const { record } = self.store
  const view = await slotView(self)
  const { placeholder } = view?.account ?? {}
  if (record.kind !== 'node' || view === undefined || placeholder?.admission === undefined) return false
  const elsewhere = placeholder.networkId !== record.networkId
  if (expected === undefined ? !elsewhere : placeholder.networkId !== expected) return false
  await self.rebindTo(heldSlot(view, selfHostAccount(self)))
  return true
}

/** The kernel account this home runs under, as its host binding names it. */
function selfHostAccount(self: AuthoritySelf): HostAccountId {
  const binding = self.ctx.get('networkHost')
  /* v8 ignore next -- a home that holds a slot runs under the account its binding names */
  if (binding === undefined) throw new NetworkError('DENIED', 'this home holds no host account')
  return binding.hostAccountId
}

const unreachableHost = 'no channel reaches the host admission service of that account'

/** Run one channel lookup, naming an account no channel reaches as an authority that cannot be asked. */
async function reached<T>(lookup: () => Promise<T>, detail: string): Promise<T> {
  try {
    return await lookup()
  } catch (error) {
    if (error instanceof NetworkError) throw error
    throw new NetworkError('AUTHORITY_UNAVAILABLE', detail)
  }
}

/**
 * How this process reaches the host admission services its moves need: a carrier's when one is published, which
 * reaches the accounts of other members; otherwise this account's own service alone.
 * @param ctx - the context the optional `networkHostCarrier` service is read from.
 * @returns the connector.
 */
export function hostConnectorOf(ctx: Context): HostConnector {
  const carrier = ctx.get('networkHostCarrier')
  if (carrier !== undefined) return account => carrier.link(account)
  const channel = hostChannelOf(ctx)
  if (channel === undefined) return () => Promise.reject(new NetworkError('AUTHORITY_UNAVAILABLE', 'no channel reaches a host admission service'))
  return () => Promise.resolve(channel)
}

/** Register this home as the root of the network a split derived, owing the adoption of the subtree under it. */
async function promote(self: AuthoritySelf, record: SignedDecision, split: SubtreeSplit): Promise<void> {
  const { record: current } = self.store
  /* v8 ignore next -- the caller just read this home's departure as a node */
  if (current.kind !== 'node') return
  const key = await self.signer()
  const adoption: SubtreeAdoption = {
    record, predecessor: { networkId: current.networkId, rootId: current.rootId, rootKey: current.rootKey },
  }
  await self.exclusive(() => self.store.register({
    kind: 'root', networkId: split.networkId, rootId: current.nodeId, rootKey: key.publicKey,
    hostAccountId: current.hostAccountId, createdAt: self.now(), hosts: split.hosts, adoption,
  }))
  self.asRoot(key)
}

/**
 * Release this account's slot against one root-signed record.
 * A home that holds no slot releases nothing; one whose host has not answered yet keeps its binding for the next sync.
 */
async function release(self: AuthoritySelf, record: SignedDecision): Promise<boolean> {
  if (!holdsHostSlot(self.ctx)) return true
  const host = hostChannelOf(self.ctx)
  if (host === undefined) return false
  try {
    await host.call('host.release', { decision: record })
    return true
  } catch {
    // Swallows the host's refusal only: the slot stays and the next sync asks again.
    return false
  }
}

async function slotView(self: AuthoritySelf): Promise<SlotView | undefined> {
  if (!holdsHostSlot(self.ctx)) return undefined
  const host = hostChannelOf(self.ctx)
  if (host === undefined) return undefined
  try {
    return await host.call('host.status', {}) as SlotView
  } catch {
    // Swallows the unreachable host only: a caller follows once its slot moved and the service answers again.
    return undefined
  }
}

/** The confirmed slot a node or a root follows, as its host holds it; the caller checked the slot carries its record. */
function heldSlot(view: SlotView, account: HostAccountId): HeldSlot {
  const placeholder = view.account.placeholder
  /* v8 ignore next -- the caller reads a confirmed slot before it reads the view again */
  if (placeholder?.admission === undefined) throw new NetworkError('DENIED', 'the host holds no confirmed slot for this account')
  return {
    hostAccountId: account, networkId: brandString<NetworkId>(placeholder.networkId),
    rootId: brandString<NetworkNodeId>(placeholder.rootId), rootKey: placeholder.rootKey,
    parentId: brandString<NetworkNodeId>(placeholder.parentId), parentKey: placeholder.parentKey,
    instanceId: brandString<NetworkNodeId>(placeholder.instanceId), admission: placeholder.admission,
    ...(placeholder.controlOrigin === undefined ? {} : { controlOrigin: placeholder.controlOrigin }),
  }
}

/** The host admission service of one account as the enrollment sequences reach it. */
function slotPortOver(channel: HostChannel, account: HostAccountId): SlotPort {
  return {
    // The merge sequence places, confirms, and releases a slot; the birth-only calls never run here.
    /* v8 ignore next -- birth-only */
    reserve: async request => await channel.call('host.reserve', { account, request }) as ReservationTicket,
    /* v8 ignore next -- birth-only */
    activate: async (ticket, decision) => await channel.call('host.activate', { ticket, decision }),
    /* v8 ignore next -- birth-only */
    abort: async ticket => await channel.call('host.abortReservation', { ticket }),
    prepareJoin: async request => await channel.call('host.prepareJoin', request),
    confirmJoin: async decision => await channel.call('host.confirmJoin', { decision }),
    release: async decision => await channel.call('host.release', { account, decision }),
  }
}
