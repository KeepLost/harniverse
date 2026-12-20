/**
 * Two homes of one network as most suites use them: the root coordinates and exports, one admitted child receives. Both
 * serve on their own loopback listener, the child registers the address the root's link dials, and every business call
 * between them passes through one scripted transport.
 */
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { NetworkRuleId, SignedDecision } from '@deepseek-ai/dsh-network-governance'
import { admit, grantRule, node, rooted, sync, temporary, type BootOptions, type Identity, type NodeRig, type Rig } from '../harness.ts'
import type { TransferRequestInput } from '../../src/types.ts'
import { Transport } from './transport.ts'

/** Options of the two homes. */
export interface PairOptions {
  /** The chunk grid of both homes. */
  readonly chunkBytes?: number
  /** The ticket lifetime of the root. */
  readonly ticketTtlMs?: number
  /** The staging term of the child. */
  readonly stagingTtlMs?: number
  /** Further configuration of the root's transfer row. */
  readonly root?: BootOptions['transfer']
  /** A second import collection of the child, `archive`, beside `incoming`. */
  readonly archive?: string
  /** Further configuration of the child's transfer row. */
  readonly child?: BootOptions['transfer']
  /** How both homes authenticate a caller; `bypass` by default. */
  readonly serving?: BootOptions['serving']
}

/** The root (coordinator and source) and one child (destination), linked as the authority links them. */
export interface Pair {
  readonly rig: Rig
  readonly d: NodeRig
  /** The scripted transport under the authority's link. */
  readonly wire: Transport
  /** The root's export collection. */
  readonly src: string
  /** The child's import collection. */
  readonly dst: string
  /** The child's `archive` collection; present where `archive` named one. */
  readonly archive?: string
  /** The child's identity. */
  readonly who: Identity
  /** The decision that admitted the child. */
  readonly decision: SignedDecision
  /** The rule that lets the child ask for transfer permits. */
  readonly childRule: NetworkRuleId
  /** Every booted home of the pair. */
  peers(): Context[]
  /** Write one file into the export collection. */
  write(path: string, bytes: Uint8Array | string): Promise<void>
  /** Request one transfer from the root to the child. */
  request(name?: string, path?: string, overrides?: Partial<TransferRequestInput>): ReturnType<Rig['ctx']['networkTransfer']['request']>
}

/**
 * Boot the root with the serving stack and one admitted child that registers its address, grant both the transfer
 * actions, and link them: the child's control calls reach the root on its control origin, the root's reach the child
 * on the address it registered, and chunk requests travel to the root's real web server.
 * @param options - the composition of the two homes.
 * @returns the linked pair.
 */
export async function pair(options: PairOptions = {}): Promise<Pair> {
  const chunkBytes = options.chunkBytes ?? 4096
  const src = await temporary('network-transfer-src-')
  const dst = await temporary('network-transfer-dst-')
  const wire = new Transport()
  const rootOptions = { collections: { exports: src }, chunkBytes, ticketTtlMs: options.ticketTtlMs, ...options.root }
  const serving = options.serving === undefined ? {} : { serving: options.serving }
  const rig = await rooted({ transfer: rootOptions, ...serving })
  wire.serve(rig.rootId, rig.origin)
  const admitted = await admit(rig)
  const childTransfer = {
    collections: { incoming: dst, ...(options.archive === undefined ? {} : { archive: options.archive }) },
    chunkBytes, stagingTtlMs: options.stagingTtlMs, ...options.child,
  }
  const d = await node(rig, admitted.child, admitted.decision, { transfer: childTransfer, ...serving })
  wire.serve(admitted.child.nodeId, d.origin)
  const childRule = await grantRule(rig.ctx, admitted.child.nodeId)
  await sync(d.ctx)
  const write = async (path: string, bytes: Uint8Array | string): Promise<void> => {
    await mkdir(join(src, path, '..'), { recursive: true })
    await writeFile(join(src, path), bytes)
  }
  return {
    rig,
    d,
    wire,
    src,
    dst,
    ...(options.archive === undefined ? {} : { archive: options.archive }),
    who: admitted.child,
    decision: admitted.decision,
    childRule,
    peers: () => [rig.ctx, d.ctx],
    write,
    request: (name = 'a.bin', path = 'a.bin', overrides = {}) => rig.ctx.networkTransfer.request({
      sourceId: rig.rootId, exportRef: { collection: 'exports', path }, destId: admitted.child.nodeId, importCollection: 'incoming', name, ...overrides,
    }),
  }
}

/** Link a name inside the export collection to a file outside it. */
export async function escape(src: string, name: string, target: string): Promise<void> {
  await symlink(target, join(src, name))
}
