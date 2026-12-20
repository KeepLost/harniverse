/** The network tools booted through the real Loader: composition wiring, model-visible output, and disposal. */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, FiberState } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { brandString } from '@deepseek-ai/dsh-brand'
import { CallId } from '@deepseek-ai/dsh-llm'
import type { NetworkApplyResult, NetworkAuthority } from '@deepseek-ai/dsh-network-authority'
import type { HostAccountId, NetworkAdmissionId, NetworkEdgeId, NetworkId, NetworkNode, NetworkNodeId, NetworkOperation, NetworkState, ParentEdge } from '@deepseek-ai/dsh-network-governance'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as ToolNetwork from '@deepseek-ai/dsh-tool-network'

const NETWORK = brandString<NetworkId>('5f1d0c7a-2b3e-4f5a-8b9c-0d1e2f3a4b5c')
const ROOT = brandString<NetworkNodeId>('11111111-1111-4111-8111-111111111111')
const ALPHA = brandString<NetworkNodeId>('22222222-2222-4222-8222-222222222222')
const BRAVO = brandString<NetworkNodeId>('33333333-3333-4333-8333-333333333333')
const CHARLIE = brandString<NetworkNodeId>('44444444-4444-4444-8444-444444444444')
const DELTA = brandString<NetworkNodeId>('55555555-5555-4555-8555-555555555555')
const ECHO = brandString<NetworkNodeId>('66666666-6666-4666-8666-666666666666')

function nodeOf(nodeId: NetworkNodeId): NetworkNode {
  return { nodeId, identityKey: `key-${nodeId.slice(0, 4)}`, hostAccountId: brandString<HostAccountId>('uid:9000'), life: 'live' }
}

function edgeOf(index: number, parentId: NetworkNodeId, childId: NetworkNodeId): ParentEdge {
  return {
    edgeId: brandString<NetworkEdgeId>(`edge-${String(index)}`), parentId, childId, kind: 'joined', parentDeath: 'detach',
    evidence: { kind: 'consent', revision: 1, signatures: [] }, state: 'attached',
  }
}

/** The parent-child relations of the fixture tree, each opened by the admission below it. */
const EDGES = [edgeOf(1, ROOT, ALPHA), edgeOf(2, ALPHA, BRAVO), edgeOf(2, ALPHA, CHARLIE), edgeOf(3, CHARLIE, DELTA)]

/** A two-level tree with one queue, as a root's projection holds it. */
const TREE: NetworkState = {
  network: { networkId: NETWORK, rootId: ROOT, hosts: [] },
  nodes: [ROOT, ALPHA, BRAVO, CHARLIE, DELTA, ECHO].map(nodeOf),
  edges: [...EDGES, edgeOf(5, ROOT, ECHO)],
  admissions: EDGES.map((edge, index) => ({
    admissionId: brandString<NetworkAdmissionId>(`adm-${String(index)}`), edgeId: edge.edgeId, deciderId: edge.parentId,
    basis: 'root', approvers: [], openedRevision: 1,
  })),
  rules: [],
  hosts: [],
  peerLinks: [],
  endpoints: [{ endpointId: 'https://alpha.example', ownerId: ALPHA, registeredRevision: 1 }],
  registrations: [{ networkId: NETWORK, brokerId: ALPHA, queueId: 'jobs', registeredRevision: 1 }],
  decisions: [],
}

/** A scripted network authority: the authority an app composes for a governed start, as far as the tools read it. */
class ScriptedAuthority {
  readonly governed = true
  readonly isRoot = true
  readonly self: NetworkNodeId = ROOT
  /** The committed projection `snapshot` answers. */
  projection: NetworkState | undefined = TREE
  /** Every operation `command` was asked to submit. */
  readonly commands: NetworkOperation[] = []

  snapshot(): NetworkState | undefined {
    return this.projection
  }

  async command(operation: NetworkOperation): Promise<NetworkApplyResult> {
    this.commands.push(operation)
    return {
      ok: true, replayed: false, receipt: { opId: 'op-1', revision: 3, affectedIds: [] },
      record: { decision: {}, signature: 'root-signature' },
    } as unknown as NetworkApplyResult
  }

  /** The script in the shape the tools read, for a composition to provide. */
  get mounted(): NetworkAuthority {
    return this as unknown as NetworkAuthority
  }
}

const contexts: Context[] = []
const homes: string[] = []

/** Dispose every booted context and remove every temporary home. */
async function cleanup(): Promise<void> {
  while (contexts.length) await contexts.pop()?.fiber.dispose()
  while (homes.length) await rm(homes.pop() as string, { recursive: true, force: true })
}

afterEach(cleanup)

/** Boot one cordis.yml wiring the tool row with the given config lines, over the given authority. */
async function boot(configLines: readonly string[], authority?: ScriptedAuthority): Promise<Context> {
  const home = await mkdtemp(join(tmpdir(), 'network-tool-loader-'))
  homes.push(home)
  const configPath = join(home, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-system-prompt'",
    "- name: '@deepseek-ai/dsh-tools'",
    "- name: '@deepseek-ai/dsh-tool-network'",
    '  config:',
    ...configLines,
  ].join('\n'))
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = pathToFileURL(home).href + '/'
  // Presets mount no authority: an app layers it for a governed start, and the tool reads it as an optional service.
  if (authority !== undefined) ctx.provide('networkAuthority', authority.mounted)
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-tool-network', ToolNetwork],
  ])
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  for (const row of ctx.loader.entries()) {
    if (!row.disabled && row.fiber !== undefined && row.fiber.state === FiberState.FAILED) await row.fiber.await()
  }
  return ctx
}

/** The model-facing text of one tool result. */
function textOf(result: ToolExecutionResult): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

/** Call one tool of a booted composition through its registry. */
function call(ctx: Context, name: string, args: unknown): Promise<ToolExecutionResult> {
  return ctx.tools.execute({ signal: new AbortController().signal, callId: CallId('call-loader'), name, arguments: args })
}

/** The names of the sections a booted composition assembles. */
async function sectionNames(ctx: Context): Promise<string[]> {
  return (await ctx.systemPrompt.assemble()).sections.map(section => section.name)
}

describe('the network tools in a real composition', () => {
  it('register both tools and their policy sections, and answer an error where no authority is composed', async () => {
    const ctx = await boot([])
    expect(ctx.tools.get('network_topology')).toBeDefined()
    expect(ctx.tools.get('network_relation')).toBeDefined()
    expect(await sectionNames(ctx)).toEqual(['harness:identity', 'tool:network_topology', 'tool:network_relation'])
    const topology = await call(ctx, 'network_topology', {})
    expect(topology.isError).toBe(true)
    expect(textOf(topology)).toBe('Error: network_topology: this instance is bound to no network')
    const relation = await call(ctx, 'network_relation', { operation: 'edge.detach', edgeId: 'edge-1', reason: 'leaving' })
    expect(relation.isError).toBe(true)
    expect(textOf(relation)).toBe('Error: network_relation: this instance is bound to no network')
    // The composition stays whole: the tools still answer after their refusals.
    expect((await call(ctx, 'network_topology', { nodeId: ROOT })).isError).toBe(true)
  })

  it('read the tree and submit a relation through the authority the app composes', async () => {
    const authority = new ScriptedAuthority()
    const ctx = await boot([], authority)
    const topology = await call(ctx, 'network_topology', { nodeId: CHARLIE })
    expect(topology.isError).toBe(false)
    expect(textOf(topology)).toBe([
      `Network ${NETWORK} at revision 0; this instance is ${ROOT} (its root).`,
      '',
      `${CHARLIE} live`,
      `  ${DELTA} live`,
      '',
      `Registered queues: jobs (broker ${ALPHA}).`,
    ].join('\n'))
    const whole = await call(ctx, 'network_topology', {})
    expect(textOf(whole)).toContain(`  ${ALPHA} live — https://alpha.example\n    ${BRAVO} live\n    ${CHARLIE} live\n      ${DELTA} live\n  ${ECHO} live`)
    const relation = await call(ctx, 'network_relation', { operation: 'admission.withdraw', admissionId: 'adm-1', reason: 'closing' })
    expect(textOf(relation)).toBe('Committed admission.withdraw as revision 3 (operation op-1); affected: nothing.')
    expect(authority.commands).toEqual([{ type: 'admission.withdraw', admissionId: 'adm-1', reason: 'closing' }])
  })

  it('take the tool names, their policy sections, and the node limit from the row config', async () => {
    const authority = new ScriptedAuthority()
    const ctx = await boot(['    topologyToolName: net_tree', '    relationToolName: net_ops', '    maxTopologyNodes: 2'], authority)
    expect(ctx.tools.get('network_topology')).toBeUndefined()
    expect(ctx.tools.get('network_relation')).toBeUndefined()
    expect(ctx.tools.get('net_tree')).toBeDefined()
    expect(ctx.tools.get('net_ops')).toBeDefined()
    expect(await sectionNames(ctx)).toEqual(['harness:identity', 'tool:net_tree', 'tool:net_ops'])
    const cut = await call(ctx, 'net_tree', {})
    expect(textOf(cut)).toContain('Listed 2 of 6 nodes; pass nodeId to read one subtree.')
    expect(authority.commands).toEqual([])
  })

  it('unload both tools and both policy sections with their row', async () => {
    const ctx = await boot([])
    const row = [...ctx.loader.entries()].find(entry => entry.options.name === '@deepseek-ai/dsh-tool-network')
    if (row?.fiber === undefined) throw new Error('the tool row did not mount')
    await row.fiber.dispose()
    expect(ctx.tools.get('network_topology')).toBeUndefined()
    expect(ctx.tools.get('network_relation')).toBeUndefined()
    expect(await sectionNames(ctx)).toEqual(['harness:identity'])
  })
})
