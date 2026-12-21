/**
 * What a node's own projection says about itself: whether the relation it stands under has ended, whether a split made
 * it the root of a network of its own, and which network it has to follow when its domain moves.
 */
import type { Context } from '@deepseek-ai/cordis'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  parentEdgeOf,
  type NetworkDecision,
  type NetworkNodeId,
  type NetworkState,
  type SignedDecision,
  type SubtreeSplit,
} from '@deepseek-ai/dsh-network-governance'
import { instanceIdentityPath } from '@deepseek-ai/dsh-peer-protocol'

/** The calls a process under one account makes of its host admission service; the restricted client publishes them. */
export interface HostChannel {
  /** Call one host method with untrusted parameters. */
  call(method: string, params: unknown): Promise<unknown>
}

/** What one node must do about its own relation, in the order the cases are judged. */
export type Departure =
  /** This identity is a tombstone: it releases its account, drops its binding, and destroys its credentials. */
  | { readonly kind: 'destroyed'; readonly decision: NetworkDecision }
  /** The node's own parent edge ended and no split names it: it stands alone again. */
  | { readonly kind: 'freed'; readonly decision: NetworkDecision }
  /** The node's own parent edge ended and a split names it the root of a new network. */
  | { readonly kind: 'promoted'; readonly decision: NetworkDecision; readonly split: SubtreeSplit }
  /** A split moved the node under a new root; it follows once its host slot is rebound. */
  | { readonly kind: 'member'; readonly decision: NetworkDecision; readonly split: SubtreeSplit }
  /** The whole domain was handed over to another network; the node follows once its host slot is rebound. */
  | { readonly kind: 'moved'; readonly decision: NetworkDecision; readonly successor: NonNullable<NetworkState['successor']> }

/**
 * Read what this node's projection says it must do about itself.
 * @param state - the node's projection.
 * @param self - this node's id.
 * @returns the departure that is due, or `undefined` while the node stands under an attached edge of a domain of its own.
 */
export function departureOf(state: NetworkState, self: NetworkNodeId): Departure | undefined {
  const destroyed = state.decisions.find(decision => decision.delta.kind === 'node.destroyed' && decision.delta.nodes.some(node => node.nodeId === self))
  if (destroyed !== undefined) return { kind: 'destroyed', decision: destroyed }
  const ended = state.decisions.find(decision => endedOwnEdge(decision, self))
  if (ended !== undefined && parentEdgeOf(state, self) === undefined) {
    const split = splitsOf(ended).find(entry => entry.rootId === self)
    return split === undefined ? { kind: 'freed', decision: ended } : { kind: 'promoted', decision: ended, split }
  }
  for (const decision of state.decisions) {
    const split = splitsOf(decision).find(entry => entry.rootId !== self && entry.nodes.some(node => node.nodeId === self))
    if (split !== undefined) return { kind: 'member', decision, split }
  }
  const moved = state.decisions.find(decision => decision.delta.kind === 'subtree.succeeded')
  const { successor } = state
  return moved !== undefined && successor !== undefined && successor.phase === 'succeeded'
    ? { kind: 'moved', decision: moved, successor }
    : undefined
}

/** The splits one decision carried: only an ending carries any, and a cut may carry none. */
function splitsOf(decision: NetworkDecision): readonly SubtreeSplit[] {
  const { delta } = decision
  return delta.kind === 'edge.ended' || delta.kind === 'node.destroyed' ? delta.splits ?? [] : []
}

/** Whether one decision ended the parent edge through which `self` stood. */
function endedOwnEdge(decision: NetworkDecision, self: NetworkNodeId): boolean {
  const { delta } = decision
  return delta.kind === 'edge.ended' ? delta.edge.childId === self
    : delta.kind === 'node.destroyed' && delta.edges.some(edge => edge.childId === self)
}

/** The host admission client of this account, where one is published. */
export function hostChannelOf(ctx: Context): HostChannel | undefined {
  return ctx.get('networkHostClient') as HostChannel | undefined
}

/**
 * Whether this process holds a slot at a host admission service: a managed or excepted launch does, a free launch holds none.
 * A home that holds no slot releases nothing and asks no host.
 */
export function holdsHostSlot(ctx: Context): boolean {
  const binding = ctx.get('networkHost') as { readonly launch: 'free' | 'managed' | 'exception' } | undefined
  return binding !== undefined && binding.launch !== 'free'
}

/** The kernel account this host slot names. */
export interface SlotView {
  readonly account: {
    readonly hostAccountId: string
    readonly placeholder?: {
      readonly hostAccountId: string
      readonly networkId: string
      readonly rootId: string
      readonly rootKey: string
      readonly parentId: string
      readonly parentKey: string
      readonly instanceId: string
      readonly controlOrigin?: string
      /** The root-signed decision that admitted this slot in its network. */
      readonly admission?: SignedDecision
    }
    readonly terminated?: { readonly opId: string; readonly decision: SignedDecision }
  }
}

/**
 * Destroy this home's identity credentials: the instance record and the key that signed for it.
 * A later boot of this home mints a fresh identity, so the destroyed id is never born a second time.
 * @param home - the Harness home whose identity was destroyed.
 */
export async function destroyLocalIdentity(home: string): Promise<void> {
  const peers = join(home, 'peers')
  const identity = instanceIdentityPath(home)
  const destroyed = await readFile(identity, 'utf8').catch(() => undefined)
  if (destroyed !== undefined) await writeFile(join(peers, 'identity.destroyed'), destroyed, { mode: 0o400 })
  await rm(join(peers, 'identity.pem'), { force: true })
  await rm(identity, { force: true })
}
