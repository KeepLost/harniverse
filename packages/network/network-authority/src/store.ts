/** Durable state of one authority: the committed history, what each viewer acknowledged, and the token ledger. */
import {
  appendDecision,
  createNetwork,
  decisionMessage,
  revisionOf,
  type NetworkSeed,
  type NetworkState,
  type SignedDecision,
} from '@deepseek-ai/dsh-network-governance'
import { verifyPeerSignature } from '@deepseek-ai/dsh-peer-protocol'
import type { Domain, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { networkAuthorityDomainSpec } from './spec.ts'
import type { AckRecord, AuthorityRecord, LeaseRecord, NetworkWatermark, PermitRecord, RecoveryState } from './types.ts'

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

  /** Hold one durable record in memory: the state advances by exactly that decision. */
  adopt(record: SignedDecision): void {
    const current = this.state
    if (current === undefined) throw new Error('network-authority: no network is registered')
    this.state = appendDecision(current, record.decision)
    this.signatures.set(record.decision.revision, record.signature)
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
    let state = createNetwork(seedOf(record))
    for (const [index, [key, stored]] of entries.entries()) {
      const expected = index + 1
      if (Number(key) !== expected || stored.decision.revision !== expected || !this.authentic(stored)) {
        this.recovery = { reason: 'STATE_CORRUPT', detail: `record ${String(expected)} is missing, misnumbered, or not signed by the root` }
        break
      }
      state = appendDecision(state, stored.decision)
      this.signatures.set(expected, stored.signature)
    }
    this.state = state
    const seen = await this.watermark()?.highestRevision(record.networkId)
    if (this.recovery === undefined && seen !== undefined && seen > revisionOf(state)) {
      this.recovery = { reason: 'WATERMARK_BEHIND', detail: `the host has seen revision ${String(seen)} but the medium holds ${String(revisionOf(state))}` }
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
