/** Shared fixtures of the gate suites: a mounted gate over a scripted authority, and temporary homes. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-network-authority'
import { peerCallGateFor } from '@deepseek-ai/dsh-peer-client'
import type { PeerCallGate, PeerTarget } from '@deepseek-ai/dsh-peer-client'
import * as Gate from '../../src/index.ts'
import { ScriptedAuthority } from './authority.ts'

/** The fiber of one mounted plugin. */
type PluginFiber = ReturnType<Context['plugin']>

/** A mounted gate: its context, the home it serves, its fiber, and the authority it reads. */
interface Rig {
  readonly ctx: Context
  readonly home: string
  readonly fiber: PluginFiber
  readonly authority: ScriptedAuthority
}

const contexts: Context[] = []
const homes: string[] = []

/** Create one temporary Harness home, removed by {@link cleanup}. */
export async function temporary(prefix = 'network-gate-'): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), prefix))
  homes.push(home)
  return home
}

/** Options of one mounted gate. */
interface MountOptions {
  /** The authority the gate reads; a governed script when absent. */
  readonly authority?: ScriptedAuthority
  /** Plugin configuration; the temporary home when absent. */
  readonly config?: Gate.Config
  /** Services bound before the gate mounts, beside the authority. */
  readonly provide?: (ctx: Context) => void
}

/** Mount the gate over a scripted authority in a fresh root context. */
export async function mountGate(options: MountOptions = {}): Promise<Rig> {
  const ctx = new Context()
  contexts.push(ctx)
  const authority = options.authority ?? new ScriptedAuthority()
  const home = await temporary()
  ctx.provide('networkAuthority', authority.mounted)
  options.provide?.(ctx)
  const fiber = ctx.plugin(Gate, options.config ?? { dshHome: home })
  await fiber
  return { ctx, home, fiber, authority }
}

/** The peer call gate the plugin installed for one home; throws naming the miss. */
export function gateFor(home: string): PeerCallGate {
  const gate = peerCallGateFor(home)
  if (gate === undefined) throw new Error('the gate installed no peer call gate')
  return gate
}

/** A stored peer target of the instance `id`, as the initiating side stores one. */
export function targetOf(id: string): PeerTarget {
  return {
    targetInstanceId: id, displayName: id, transport: { kind: 'direct' }, endpoint: { origin: 'https://peer.example' },
    grantName: `peer-${id}`, grantId: 'grant', status: 'active', addedAt: '1970-01-01T00:00:00.000Z',
  }
}

/** Dispose every mounted context and remove every temporary home. */
export async function cleanup(): Promise<void> {
  while (contexts.length) await contexts.pop()?.fiber.dispose()
  while (homes.length) await rm(homes.pop() as string, { recursive: true, force: true })
}
