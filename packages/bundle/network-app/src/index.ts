/**
 * The network profile runner. Every operation makes its calls on the home's network authority, prints exactly one JSON
 * document on stdout, and requests a bounded exit: `0` on success, `2` when the authority refused with a typed
 * `NetworkError`, and `1` for anything else, including a home bound to no network where the operation needs one.
 * Every command the runner asks the authority to sign is one local entry outside any agent run: the authority records
 * it in the home's entry log before signing, under the kernel account this process runs as and the home lease the
 * profile holds, and refuses it with `ENTRY_LOG_UNAVAILABLE` when the log cannot hold the record.
 */

import { userInfo } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-cmdline'
import type { NetworkAuthority } from '@deepseek-ai/dsh-network-authority'
import {
  NetworkError, openAdmissionOf, parentEdgeOf, revisionOf,
  type EndpointRegisterOperation, type EndpointReleaseOperation, type HostAccountId, type NetworkEndpoint,
  type NetworkId, type NetworkNodeId, type NetworkQueueRegistration, type NetworkReceipt, type NodeLife,
} from '@deepseek-ai/dsh-network-governance'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import z from '@deepseek-ai/schemastery'
import { internals } from './internals.ts'
import type { NetworkOperation, NetworkStartupValues } from './startup.ts'

/** Stable Cordis plugin name. */
export const name = 'network-runner'

/** Services required before the runner starts: the selected operation and the home's authority. */
export const inject = ['networkStartup', 'networkAuthority']

/** Runner configuration: the parsed invocation, bridged from the startup service. */
export type Config = NetworkStartupValues

/** Loader validation for the runner row. */
export const Config: z<Config> = z.object({
  operation: z.union([
    z.const('status'), z.const('create'), z.const('topology'), z.const('hand-over'), z.const('resolve'), z.const('follow'),
    z.const('entries'), z.const('endpoint.register'), z.const('endpoint.release'),
  ]).required(),
  controlOrigin: z.string(),
  hosts: z.array(z.object({ hostAccountId: z.string(), hostKey: z.string() })),
  networkId: z.string(),
  rootId: z.string(),
  rootKey: z.string(),
  ttlMs: z.natural(),
  from: z.natural(),
  to: z.natural(),
  endpointId: z.string(),
  instanceId: z.string(),
  reason: z.string(),
})

/** A typed refusal of the authority: its closed reason and its short non-secret detail. */
export interface Refusal {
  /** Closed rejection reason; match on the value, never on `detail`. */
  readonly reason: string
  /** Short non-secret context. */
  readonly detail: string
}

/** How one node of the tree stands under its parent edge. */
export interface TopologyNode {
  /** The node's identity. */
  readonly nodeId: NetworkNodeId
  /** The parent its attached edge names; `null` for the root and for a node whose edge ended. */
  readonly parentId: NetworkNodeId | null
  /** `live`, or `destroyed` for a tombstone. */
  readonly life: NodeLife
  /** The kernel account the node runs under. */
  readonly hostAccountId: string
  /** `attached` under an open admission, `withdrawn` when the edge stands but its admission closed, else `none`. */
  readonly admission: 'attached' | 'withdrawn' | 'none'
}

/** The tree this home reads, as `dsh network topology` prints it. */
export interface TopologyDocument {
  readonly networkId: NetworkId
  readonly rootId: NetworkNodeId
  /** The committed revision the document was cut at. */
  readonly asOfRevision: number
  readonly nodes: readonly TopologyNode[]
  /** Every business address the network holds, released ones included. */
  readonly endpoints: readonly NetworkEndpoint[]
  /** Every queue registration the network holds, closed ones included. */
  readonly registrations: readonly NetworkQueueRegistration[]
}

/** The operation needs a home bound to a network; this is a usage failure, not the authority's refusal. */
class UnboundError extends Error {
  constructor() {
    super('this home is bound to no network')
  }
}

/** Fail loudly if a locally closed union gains an unhandled member. */
/* v8 ignore next 2 -- closed-union backstop is unreachable without violating the TypeScript contract */
function assertNever(value: never): never {
  throw new Error(`network-runner: unexpected value ${JSON.stringify(value)}`)
}

/** Name a required argument a row configured outside the commander tree left out. */
function required<T>(value: T | undefined, operation: NetworkOperation, field: string): T {
  if (value === undefined) throw new Error(`${operation} requires ${field}`)
  return value
}

/** The kernel account this process runs under, as the entry log names the principal behind a `dsh network` command. */
function account(): string {
  /* v8 ignore next -- only a platform without a numeric identity takes this branch */
  if (process.getuid === undefined) return userInfo().username
  return `uid:${String(process.getuid())}`
}

/**
 * Submit one endpoint operation as this home and return the root's receipt.
 * The command is a local entry outside any agent run: the authority records it, under this account and the home lease
 * the profile holds, before it signs.
 * @param authority - the home's authority, which signs the command itself.
 * @param operation - the `endpoint.register` or `endpoint.release` operation.
 * @returns the receipt of the committed decision.
 * @throws the root's typed refusal as a `NetworkError`, or `ENTRY_LOG_UNAVAILABLE` when the entry log could not hold it.
 */
async function submit(
  authority: NetworkAuthority, operation: EndpointRegisterOperation | EndpointReleaseOperation,
): Promise<NetworkReceipt> {
  const answer = await authority.command(operation, { entry: 'caller', caller: { principal: account(), auth: 'home-lease' } })
  if (!answer.ok) throw new NetworkError(answer.rejection.reason, answer.rejection.detail)
  return answer.receipt
}

/**
 * The typed refusal of an authority call, or `undefined` for a failure that is not the authority's own vocabulary.
 * The lifecycle sequences raise a `NetworkError` directly; the Remote guard of `create` carries one as a
 * `network-failed` Remote failure, with the detail written inside its message.
 * @param error - the rejection of one authority call.
 * @returns the refusal as the stderr document prints it.
 */
function refusalOf(error: unknown): Refusal | undefined {
  if (error instanceof NetworkError) return error
  const failure = remoteErrorOf(error)
  if (failure === undefined || failure.code !== 'network-failed') return undefined
  const { reason } = failure.details as { reason?: unknown }
  if (typeof reason !== 'string') return undefined
  // A message of another shape is kept as it came.
  const prefix = `network: ${reason} (`
  const detail = failure.message.startsWith(prefix) && failure.message.endsWith(')')
    ? failure.message.slice(prefix.length, -1)
    : failure.message
  return { reason, detail }
}

/** The tree this home holds; a home bound to no network has none. */
function topologyOf(authority: NetworkAuthority): TopologyDocument {
  const state = authority.snapshot()
  if (state === undefined) throw new UnboundError()
  return {
    networkId: state.network.networkId,
    rootId: state.network.rootId,
    asOfRevision: revisionOf(state),
    nodes: state.nodes.map((node) => {
      const edge = parentEdgeOf(state, node.nodeId)
      return {
        nodeId: node.nodeId,
        parentId: edge === undefined ? null : edge.parentId,
        life: node.life,
        hostAccountId: node.hostAccountId,
        admission: edge === undefined ? 'none' : openAdmissionOf(state, edge.edgeId) === undefined ? 'withdrawn' : 'attached',
      }
    }),
    endpoints: state.endpoints,
    registrations: state.registrations,
  }
}

/** Perform the selected operation and return the one document to print. */
async function perform(ctx: Context, config: Config): Promise<unknown> {
  const authority = ctx.networkAuthority
  switch (config.operation) {
    case 'status': return await authority.status()
    case 'create': {
      const hosts = config.hosts?.map(host => ({
        hostAccountId: brandString<HostAccountId>(host.hostAccountId), hostKey: host.hostKey,
      }))
      return await authority.create(hosts === undefined ? {} : { hosts })
    }
    case 'topology': return topologyOf(authority)
    case 'hand-over': {
      const target = {
        networkId: brandString<NetworkId>(required(config.networkId, config.operation, 'a network id')),
        rootId: brandString<NetworkNodeId>(required(config.rootId, config.operation, 'a root id')),
        rootKey: required(config.rootKey, config.operation, 'a root key'),
      }
      return await authority.handOver(target, config.ttlMs === undefined ? {} : { ttlMs: config.ttlMs })
    }
    case 'resolve': return await authority.resolve()
    case 'follow': return { moved: await authority.follow(), status: await authority.status() }
    case 'entries': return authority.entries(config.from, config.to)
    case 'endpoint.register': return await submit(authority, {
      type: 'endpoint.register',
      endpointId: required(config.endpointId, config.operation, 'an endpoint id'),
      ...(config.instanceId === undefined ? {} : { instanceId: brandString<NetworkNodeId>(config.instanceId) }),
    })
    case 'endpoint.release': return await submit(authority, {
      type: 'endpoint.release',
      endpointId: required(config.endpointId, config.operation, 'an endpoint id'),
      reason: required(config.reason, config.operation, 'a reason'),
    })
    /* v8 ignore next 2 -- the Loader validates the closed operation union before this row mounts */
    default: return assertNever(config.operation)
  }
}

/**
 * Mount the runner: perform the selected operation, print its document, and request the bounded exit.
 * @param ctx - plugin context carrying the authority and the launcher's exit request.
 * @param config - the selected operation and its arguments.
 */
export function apply(ctx: Context, config: Config): void {
  const exit = ctx.get('appExit')
  if (exit === undefined) throw new Error('network-runner: the launcher must provide ctx.appExit before the tree mounts')
  void perform(ctx, config).then((document) => {
    internals.stdout.write(`${JSON.stringify(document)}\n`)
    exit(0)
  }, (error: unknown) => {
    const refusal = refusalOf(error)
    if (refusal !== undefined) {
      internals.stderr.write(`${JSON.stringify({ reason: refusal.reason, detail: refusal.detail })}\n`)
      exit(2)
      return
    }
    internals.stderr.write(`dsh network: ${error instanceof Error ? error.message : String(error)}\n`)
    exit(1)
  })
}
