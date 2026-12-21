/** A scripted network authority: the members the gate reads, scriptable answers, and a record of every call the gate made. */
import type { AuthorityStatus, LeaseAnswer, NetworkApplyResult, NetworkAuthority } from '@deepseek-ai/dsh-network-authority'
import {
  NetworkError,
  retryOf,
  type NetworkEndpoint,
  type AuthorizationInput,
  type AuthorizationResult,
  type ConsumeExpectation,
  type NetworkLease,
  type NetworkNodeId,
  type NetworkOperation,
  type NetworkRejection,
} from '@deepseek-ai/dsh-network-governance'

/** A node id no script registers: an instance a forward can name. */
export const STRANGER = '99999999-9999-4999-8999-999999999999' as NetworkNodeId

/** This instance's node id in every script. */
export const SELF = '11111111-1111-4111-8111-111111111111' as NetworkNodeId

/** A typed refusal, as the authority answers one. */
export function refused(reason: NetworkRejection['reason'], detail: string): NetworkRejection {
  return { reason, retry: retryOf(reason), detail }
}

/** One lease the root issued to a node, shaped as the wire carries it. */
export const HELD_LEASE = {
  leaseId: 'lease-1', holder: 'holder', audience: 'network', executorId: 'executor', action: 'rest.call',
  resourceDigest: 'digest', pathAdmissionIds: [], revision: 1, issuedAt: 1, expiresAt: 10, signature: 'lease-signature',
} as unknown as NetworkLease

/** A committed answer of the root, as `command` answers one. */
const COMMITTED = {
  ok: true, replayed: false, receipt: { opId: 'op-1', revision: 1, affectedIds: [] },
  record: { decision: {}, signature: 'root-signature' },
} as unknown as NetworkApplyResult

/** The scripted authority the gate reads. */
export class ScriptedAuthority {
  /** Whether a network is registered here. */
  governed = true
  /** Whether this home is the root of its network. */
  isRoot = false
  /** This instance's node id in its network; `undefined` while no network is registered. */
  self: NetworkNodeId | undefined = SELF
  /** Origin this node reaches its root on; absent where the script gives none. */
  controlOrigin: string | undefined = undefined
  /** The answer `authorize` gives; a refusal until the script says otherwise. */
  authorization: AuthorizationResult = { kind: 'rejected', rejection: refused('DENIED', 'no rule allows this action') }
  /** The answer `lease` gives; the refusal of a root without a lease term until the script says otherwise. */
  leaseAnswer: LeaseAnswer = { rejection: refused('DENIED', 'no offline lease term is configured') }
  /** The lease `heldLease` answers however it is asked. */
  held: NetworkLease | undefined = undefined
  /** When set, `consume` fails with this refusal before its operation runs. */
  refusal: NetworkError | undefined = undefined
  /** When set, `consume` fails with a failure outside the authority's own vocabulary. */
  defect: Error | undefined = undefined
  /** What `command` answers or raises, in place of a committed record. */
  commandAnswer: NetworkApplyResult | Error | undefined = undefined
  /** Every `authorize` call: the request and the executor it named. */
  readonly asked: Array<{ input: AuthorizationInput; executorId: NetworkNodeId | undefined }> = []
  /** Every `lease` call: the request and the executor it named. */
  readonly leaseAsks: Array<{ input: AuthorizationInput; executorId: NetworkNodeId | undefined }> = []
  /** Every expectation `heldLease` was asked about. */
  readonly heldFor: ConsumeExpectation[] = []
  /** Every `consume` call: the token, what it was expected to cover, and whether its operation ran. */
  readonly consumed: Array<{ token: unknown; expected: ConsumeExpectation; ran: boolean }> = []
  /** Every operation `command` was asked to submit. */
  readonly commands: NetworkOperation[] = []
  /** The committed projection `snapshot` answers; `undefined` while the script gives none, as a home that holds no state. */
  projection: { readonly endpoints: readonly NetworkEndpoint[] } | undefined = { endpoints: [] }

  async authorize(input: AuthorizationInput, options: { readonly executorId?: NetworkNodeId } = {}): Promise<AuthorizationResult> {
    this.asked.push({ input, executorId: options.executorId })
    return this.authorization
  }

  async lease(input: AuthorizationInput, options: { readonly executorId?: NetworkNodeId } = {}): Promise<LeaseAnswer> {
    this.leaseAsks.push({ input, executorId: options.executorId })
    return this.leaseAnswer
  }

  heldLease(expected: ConsumeExpectation, _now: number): NetworkLease | undefined {
    this.heldFor.push(expected)
    return this.held
  }

  async consume<T>(token: unknown, request: { readonly expected: ConsumeExpectation }, run: () => Promise<T>): Promise<T> {
    this.consumed.push({ token, expected: request.expected, ran: false })
    if (this.defect !== undefined) throw this.defect
    if (this.refusal !== undefined) throw this.refusal
    const result = await run()
    this.consumed.at(-1)!.ran = true
    return result
  }

  view(): AuthorityStatus {
    return {
      mode: 'normal', revision: 0, acks: [], offlineLeaseMaxMs: 0,
      ...(this.controlOrigin === undefined ? {} : { controlOrigin: this.controlOrigin }),
    }
  }

  snapshot(): { endpoints: readonly NetworkEndpoint[] } | undefined {
    return this.projection
  }

  async command(operation: NetworkOperation): Promise<NetworkApplyResult> {
    this.commands.push(operation)
    if (this.commandAnswer instanceof Error) throw this.commandAnswer
    return this.commandAnswer ?? COMMITTED
  }

  /** The script in the shape the gate reads, for a composition to provide. */
  get mounted(): NetworkAuthority {
    return this as unknown as NetworkAuthority
  }
}
