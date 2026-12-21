/**
 * Three or four homes of one network under a coordinator that is not the root: the root `R`, its child `A`, and `A`'s
 * child `S`, the source. A `branch` makes `A` the destination too, so the copy runs between two endpoints of which the
 * coordinator is one; a `family` adds `D`, a second child of `A`, as the destination. Every home serves on its own
 * loopback listener and registers the address the authority's link dials; every business call passes through one
 * scripted transport.
 */
import { randomBytes } from 'node:crypto'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { NetworkRuleId, SignedDecision } from '@deepseek-ai/dsh-network-governance'
import {
  admit, grantRule, node, originOf, restart, rooted, sync, temporary, TRANSFER_ACTIONS,
  type BootOptions, type Identity, type NodeRig, type Rig,
} from '../harness.ts'
import type { TransferRequestInput, TransferRecord } from '../../src/types.ts'
import { Transport } from './transport.ts'

/** Options of the homes. */
export interface TreeOptions {
  /** The chunk grid of the source and the destination. */
  readonly chunkBytes?: number
  /** The ticket lifetime of the coordinator. */
  readonly ticketTtlMs?: number
  /** The staging term of the destination. */
  readonly stagingTtlMs?: number
  /** How every home authenticates a caller; `bypass` by default. */
  readonly serving?: BootOptions['serving']
}

/** The root, the coordinator, the source, and where the destination's import collection lives. */
export interface Tree {
  readonly rig: Rig
  /** The coordinator `A`, the nearest common ancestor of the two ends. */
  readonly a: NodeRig
  /** The source `S`, a child of the coordinator. */
  readonly s: NodeRig
  /** The scripted transport under the authority's link. */
  readonly wire: Transport
  /** The source's export collection. */
  readonly src: string
  /** The destination's import collection. */
  readonly dst: string
  /** The source's identity. */
  readonly source: Identity
  /** The coordinator's identity. */
  readonly coordinator: Identity
  /** The destination's identity: the coordinator's own in a branch. */
  readonly dest: Identity
  /** The destination's home; the coordinator's own in a branch. */
  readonly destination: NodeRig
  /** The rule that lets the coordinator admit children and ask for transfer permits. */
  readonly coordinatorRule: NetworkRuleId
  /** The decision that admitted the source. */
  readonly sourceDecision: SignedDecision
  /** Every booted home, the root first. */
  peers(): Context[]
  /** The source's node id beside the origin it serves on now. */
  origins(): Array<[Identity['nodeId'], string]>
  /**
   * Restart the source's home as a managed boot: it comes back on another port, releases and registers its address,
   * and every home pulls the root's decisions again.
   * @param boot - the composition to boot it with; absent reuses the one it was first booted in.
   * @returns the booted context.
   */
  restartSource(boot?: BootOptions): Promise<Context>
  /** Write one file into the source's export collection. */
  write(path: string, bytes: Uint8Array): Promise<void>
  /** Write `bytes` of random content into the source's export collection in bounded memory. */
  writeStream(path: string, bytes: number): Promise<void>
  /** Request one transfer from the source to the destination, as the coordinator does. */
  request(name?: string, path?: string, overrides?: Partial<TransferRequestInput>): Promise<TransferRecord>
}

/** Boot the root, the coordinator, and the source; with `sibling` the destination is the coordinator's other child. */
async function tree(options: TreeOptions, sibling: boolean): Promise<Tree> {
  const chunkBytes = options.chunkBytes ?? 4096
  const src = await temporary('network-transfer-src-')
  const dst = await temporary('network-transfer-dst-')
  const wire = new Transport()
  const serving = options.serving === undefined ? {} : { serving: options.serving }
  const rig = await rooted(serving)
  wire.serve(rig.rootId, rig.origin)
  const coordinator = await admit(rig)
  const coordinatorRule = await grantRule(rig.ctx, coordinator.child.nodeId, ['child.create', ...TRANSFER_ACTIONS])
  const source = await admit(rig, coordinator.child, { basis: coordinatorRule })
  const incoming = { collections: { incoming: dst }, chunkBytes, ticketTtlMs: options.ticketTtlMs, stagingTtlMs: options.stagingTtlMs }
  const a = await node(rig, coordinator.child, coordinator.decision, {
    ...serving,
    transfer: sibling ? { chunkBytes, ticketTtlMs: options.ticketTtlMs } : incoming,
  })
  wire.serve(coordinator.child.nodeId, a.origin)
  let s = await node(rig, source.child, source.decision, { ...serving, transfer: { collections: { exports: src }, chunkBytes } })
  wire.serve(source.child.nodeId, s.origin)
  let dest: Identity = coordinator.child
  let destination: NodeRig = a
  if (sibling) {
    const admitted = await admit(rig, coordinator.child, { basis: coordinatorRule })
    await grantRule(rig.ctx, admitted.child.nodeId)
    destination = await node(rig, admitted.child, admitted.decision, { ...serving, transfer: incoming })
    wire.serve(admitted.child.nodeId, destination.origin)
    dest = admitted.child
  }
  const homes = (): NodeRig[] => [a, s, ...(destination === a ? [] : [destination])]
  const peers = (): Context[] => [rig.ctx, ...homes().map(home => home.ctx)]
  for (const ctx of peers()) await sync(ctx)
  const managed = (ctx: Context): void => {
    ctx.provide('networkHost', {
      hostAccountId: 'uid:2000',
      launch: 'managed',
      slot: {
        networkId: rig.networkId, rootId: rig.rootId, rootKey: rig.root.publicKey, controlOrigin: rig.origin, admission: source.decision,
      },
    })
  }
  const write = async (path: string, bytes: Uint8Array): Promise<void> => {
    const handle = await open(join(src, path), 'w')
    await handle.writeFile(bytes)
    await handle.close()
  }
  return {
    rig,
    a,
    get s(): NodeRig {
      return s
    },
    wire,
    src,
    dst,
    source: source.child,
    coordinator: coordinator.child,
    dest,
    destination,
    coordinatorRule,
    sourceDecision: source.decision,
    peers,
    origins: () => [[source.child.nodeId, s.origin]],
    restartSource: async (boot: BootOptions = s.options) => {
      const ctx = await restart(s.home, { ...boot, bind: managed })
      s = { ctx, home: s.home, who: source.child, origin: originOf(ctx), options: boot }
      wire.serve(source.child.nodeId, s.origin)
      for (const peer of peers()) await sync(peer)
      return ctx
    },
    write,
    writeStream: async (path, bytes) => {
      const handle = await open(join(src, path), 'w')
      const block = randomBytes(Math.min(bytes, 1_048_576))
      for (let written = 0; written < bytes;) {
        const length = Math.min(block.length, bytes - written)
        await handle.write(block.subarray(0, length))
        written += length
      }
      await handle.close()
    },
    request: (name = 'a.bin', path = 'a.bin', overrides = {}) => a.ctx.networkTransfer.request({
      sourceId: source.child.nodeId, exportRef: { collection: 'exports', path }, destId: dest.nodeId, importCollection: 'incoming', name, ...overrides,
    }),
  }
}

/**
 * Boot `R → A → S` with `A` the coordinator and the destination: the two endpoints copy directly, and the root is no
 * party of the transfer.
 * @param options - the composition of the homes.
 * @returns the linked homes.
 */
export async function branch(options: TreeOptions = {}): Promise<Tree> {
  return await tree(options, false)
}

/**
 * Boot `R → A → {S, D}`: the coordinator `A` is neither endpoint, so it signs the coordination and relays no byte.
 * @param options - the composition of the homes.
 * @returns the linked homes.
 */
export async function family(options: TreeOptions = {}): Promise<Tree> {
  return await tree(options, true)
}
