/** Durable state of one authority: the committed history, what each viewer acknowledged, and the token ledger. */
import {
  appendDecision,
  canonicalJson,
  createNetwork,
  decisionMessage,
  projectRecord,
  revisionOf,
  throughRevision,
  type NetworkError,
  type NetworkSeed,
  type NetworkState,
  type SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import type { Domain, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { networkAuthorityDomainSpec } from './spec.ts'
import type { AckRecord, AuthorityRecord, LeaseRecord, NetworkWatermark, PermitRecord, RecoveryState } from './types.ts'

/** The record of a home that belongs to no network. */
const UNBOUND: AuthorityRecord = { kind: 'none' }

/** One open authority domain. */
export type AuthorityDomain = Domain<typeof networkAuthorityDomainSpec>

/**
 * The records behind one authority, rebuilt from the medium on every open.
 * Nothing in memory is authoritative: a decision exists once its record is durable, and every projection is folded back from the records.
 */
export class AuthorityStore {
  /** What this home is in its network. */
  record: AuthorityRecord = { kind: 'none' }
  /** The committed projections; `undefined` until a network is registered. */
  state: NetworkState | undefined
  /** Set when the medium cannot be trusted; the authority then serves reads only. */
  recovery: RecoveryState | undefined
  private readonly signatures = new Map<number, string>()
  private domain: AuthorityDomain | undefined

  /**
   * @param open - opens the domain over the routed backend.
   * @param watermark - the host's revision memory, when a host admission provider is bound.
   */
  constructor(
    private readonly open: () => Promise<AuthorityDomain>,
    private readonly watermark: () => NetworkWatermark | undefined,
  ) {}

  /** Open the medium and rebuild every projection from its records. */
  async mount(): Promise<void> {
    this.domain = await this.open()
    await this.reload()
  }

  /** Whether the medium is open. */
  get mounted(): boolean {
    return this.domain !== undefined
  }

  /** The open domain; throws naming the lifecycle defect when the service was never mounted or is closed. */
  require(): AuthorityDomain {
    if (this.domain === undefined) throw new Error('network-authority: the medium is not open')
    return this.domain
  }

  /** Close the medium after draining; every later read fails until the next mount. */
  async close(): Promise<void> {
    const domain = this.domain
    this.domain = undefined
    this.state = undefined
    await domain?.close()
  }

  /** Close and reopen the medium, then rebuild; the records decide what a failed write really did. */
  async reopen(): Promise<void> {
    await this.close()
    await this.mount()
  }

  /** The committed decisions, keyed by revision. */
  decisions(): KvTable<string, SignedDecision> {
    return this.require().table('decisions')
  }

  /** Each viewer's highest acknowledged revision. */
  acks(): KvTable<string, AckRecord> {
    return this.require().table('acks')
  }

  /** Every issued permit and how its executor spent it. */
  permits(): KvTable<string, PermitRecord> {
    return this.require().table('permits')
  }

  /** Every issued offline lease. */
  leases(): KvTable<string, LeaseRecord> {
    return this.require().table('leases')
  }

  /** Durably register what this home is, then hold the empty tree of that network. */
  async register(record: NetworkRecord): Promise<void> {
    await this.require().global.set(record)
    this.record = record
    this.signatures.clear()
    this.state = createNetwork(seedOf(record))
  }

  /**
   * Durably change what this home is without touching its projection.
   * Only a field the seed does not read may change this way, the control channel of a bound node; a record that names
   * another network, root, or node than the registered one is refused and nothing is written.
   * @param record - the record to hold.
   * @throws an `Error` naming the mismatch.
   */
  async attach(record: NetworkRecord): Promise<void> {
    const current = this.record
    const sameNode = record.kind !== 'node' || current.kind !== 'node' || record.nodeId === current.nodeId
    if (current.kind === 'none' || record.kind !== current.kind
      || canonicalJson(seedOf(record)) !== canonicalJson(seedOf(current)) || !sameNode) {
      throw new Error('network-authority: the record names another network, root, or node than the one registered')
    }
    await this.require().global.set(record)
    this.record = record
  }

  /** The signed record of one committed revision. */
  recordAt(revision: number): SignedDecision | undefined {
    const decision = this.state?.decisions.find(entry => entry.revision === revision)
    const signature = this.signatures.get(revision)
    return decision === undefined || signature === undefined ? undefined : { decision, signature }
  }

  /** Make one signed record durable; a rejected write leaves every projection untouched. */
  async commit(record: SignedDecision): Promise<void> {
    await this.decisions().put(String(record.decision.revision), record)
  }

  /**
   * Forget this home's network: every record of it is dropped and the home is bound to nothing.
   * A relation that ended leaves nothing to replay, and a home that follows its domain to another network starts over there.
   */
  async release(): Promise<void> {
    const domain = this.require()
    for (const name of ['decisions', 'acks', 'permits', 'leases'] as const) {
      const table = domain.table(name as 'decisions')
      for (const [key] of table.entries()) await table.delete(key)
    }
    await domain.global.set(UNBOUND)
    this.record = UNBOUND
    this.signatures.clear()
    this.state = undefined
  }

  /**
   * Durably clear the adoption a split root owed, once its first command committed; nothing else of the record changes.
   * @throws an `Error` naming a home that is not a root.
   */
  async adopted(): Promise<void> {
    const { record } = this
    /* v8 ignore next -- only the authority calls this, after it read a pending adoption on a root record */
    if (record.kind !== 'root') throw new Error('network-authority: only a root owes a subtree adoption')
    const next = Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'adoption')) as NetworkRecord
    await this.require().global.set(next)
    this.record = next
  }

  /** Hold one durable record in memory: a root's state advances by exactly the next decision, a node's by any later one. */
  adopt(record: SignedDecision): void {
    const current = this.state
    if (current === undefined) throw new Error('network-authority: no network is registered')
    this.state = this.record.kind === 'node' ? projectRecord(current, record.decision) : appendDecision(current, record.decision)
    this.signatures.set(record.decision.revision, record.signature)
  }

  /**
   * Account for every decision up to one cursor, the ones this node's read domain hid included, and make the cursor durable.
   * @param through - the cursor the root reported.
   * @throws a `NetworkError` with `STATE_CORRUPT` for a cursor behind a decision the node holds.
   */
  async advance(through: number): Promise<void> {
    const current = this.state
    const { record } = this
    const control = record.kind === 'node' ? record.control : undefined
    if (current === undefined || record.kind !== 'node' || control === undefined) {
      throw new Error('network-authority: only a node with a control channel advances a cursor')
    }
    this.state = throughRevision(current, through)
    await this.attach({ ...record, control: { ...control, throughRevision: through } })
  }

  /** Rebuild every projection from the records; a damaged history leaves the valid prefix readable and nothing writable. */
  async reload(): Promise<void> {
    const domain = this.require()
    this.recovery = undefined
    this.signatures.clear()
    this.state = undefined
    this.record = domain.global.get()
    const entries = [...domain.table('decisions').entries()].sort(([left], [right]) => Number(left) - Number(right))
    if (this.record.kind === 'none') {
      if (entries.length > 0) this.recovery = { reason: 'STATE_CORRUPT', detail: 'decisions are stored without a network record' }
      return
    }
    const { record } = this
    const node = record.kind === 'node'
    let state = createNetwork(seedOf(record))
    for (const [index, [key, stored]] of entries.entries()) {
      const expected = index + 1
      // A root holds every decision, so each record is the next one; a node skips what its read domain hid and holds later ones.
      const numbered = node
        ? stored.decision.revision > revisionOf(state)
        : Number(key) === expected && stored.decision.revision === expected
      if (!numbered || Number(key) !== stored.decision.revision || !this.authentic(stored)) {
        this.recovery = { reason: 'STATE_CORRUPT', detail: `record ${String(stored.decision.revision)} is missing, misnumbered, or not signed by the root` }
        break
      }
      state = node ? projectRecord(state, stored.decision) : appendDecision(state, stored.decision)
      this.signatures.set(stored.decision.revision, stored.signature)
    }
    this.state = state
    const cursor = record.kind === 'node' ? record.control?.throughRevision : undefined
    if (this.recovery === undefined && node && cursor !== undefined) {
      try {
        state = throughRevision(state, cursor)
      } catch (error) {
        // A cursor behind a held record is a damaged medium like a misnumbered record: readable, never writable.
        this.recovery = { reason: 'STATE_CORRUPT', detail: (error as NetworkError).detail }
      }
    }
    this.state = state
    const seen = await this.watermark()?.highestRevision(record.networkId)
    if (this.recovery === undefined && seen !== undefined && seen > revisionOf(this.state)) {
      this.recovery = { reason: 'WATERMARK_BEHIND', detail: `the host has seen revision ${String(seen)} but the medium holds ${String(revisionOf(this.state))}` }
    }
  }

  /** Whether one stored record is this network's root's own signature over its content. */
  private authentic(stored: SignedDecision): boolean {
    return this.record.kind !== 'none' && stored.decision.networkId === this.record.networkId
      && verifyPeerSignature(this.record.rootKey, decisionMessage(stored.decision), stored.signature)
  }
}

/** A home bound to a network, as a root or as a node. */
export type NetworkRecord = Exclude<AuthorityRecord, { readonly kind: 'none' }>

/** The seed a home's records fold over. */
function seedOf(record: NetworkRecord): NetworkSeed {
  const base = { networkId: record.networkId, rootId: record.rootId, rootKey: record.rootKey, hostAccountId: record.hostAccountId }
  // A node projects decisions without the seed: nothing it verifies reads the registered hosts.
  return record.kind === 'root' ? { ...base, hosts: record.hosts } : base
}
