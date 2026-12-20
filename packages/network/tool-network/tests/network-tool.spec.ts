/** Network tools against a scripted authority: topology reading, relation operations, rendering, and error mapping. */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { CallId } from '@deepseek-ai/dsh-llm'
import type { NetworkApplyResult, NetworkAuthority } from '@deepseek-ai/dsh-network-authority'
import {
  NetworkError,
  type Admission,
  type HostAccountId,
  type NetworkAdmissionId,
  type NetworkDecision,
  type NetworkEdgeId,
  type NetworkEndpoint,
  type NetworkId,
  type NetworkNode,
  type NetworkNodeId,
  type NetworkOpId,
  type NetworkOperation,
  type NetworkQueueRegistration,
  type NetworkState,
  type ParentEdge,
} from '@deepseek-ai/dsh-network-governance'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { JsonValue, ToolDefinition, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as toolNetwork from '../src/index.ts'

const NETWORK = brandString<NetworkId>('5f1d0c7a-2b3e-4f5a-8b9c-0d1e2f3a4b5c')
const ROOT = brandString<NetworkNodeId>('11111111-1111-4111-8111-111111111111')
const ALPHA = brandString<NetworkNodeId>('22222222-2222-4222-8222-222222222222')
const BRAVO = brandString<NetworkNodeId>('33333333-3333-4333-8333-333333333333')
const CHARLIE = brandString<NetworkNodeId>('44444444-4444-4444-8444-444444444444')
const DELTA = brandString<NetworkNodeId>('55555555-5555-4555-8555-555555555555')
const ECHO = brandString<NetworkNodeId>('66666666-6666-4666-8666-666666666666')
const ACCOUNT = brandString<HostAccountId>('uid:9000')
const DELTA_RUNTIME = 'instance:99999999-9999-4999-8999-999999999999'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/** The usage policy the topology tool registers, for the default tool name. */
const TOPOLOGY_POLICY = 'Use the network_topology tool when the user asks who is in this instance\'s network, how the instances stand under one another, or which business addresses are registered. It reads the tree only.'

/** The usage policy the relation tool registers, for the default tool name. */
const RELATION_POLICY = 'Use the network_relation tool ONLY when the user explicitly asks to change a relation in this instance\'s network: withdraw or readmit an admission, change who decides admissions, detach a relation, destroy a node, or register or release a business address. Name the node, admission, relation, or address the user named, and report a refusal as it stands instead of working around it.'

/** A committed answer of the root, as `command` answers one. */
const COMMITTED = {
  ok: true, replayed: false, receipt: { opId: 'op-1', revision: 1, affectedIds: [] },
  record: { decision: {}, signature: 'root-signature' },
} as unknown as NetworkApplyResult

/** The rule an `admission.changeMode` call names, complete. */
const RULE = {
  ruleId: '0b1f3d5a-7c9e-4a1b-9d2e-3f4a5b6c7d8e',
  holder: CHARLIE,
  actions: ['child.create'],
  targets: [{ kind: 'node', id: DELTA }],
  mode: 'delegated',
  validUntil: 1_900_000_000_000,
  redelegable: false,
}

/** A scripted network authority: the projection the topology tool reads and scripted answers for the relation tool. */
class ScriptedAuthority {
  /** Whether a network is registered here. */
  governed = true
  /** Whether this home is the root of its network. */
  isRoot = true
  /** This instance's node id in its network; `undefined` while no network is registered. */
  self: NetworkNodeId | undefined = ROOT
  /** The committed projection `snapshot` answers; `undefined` as for a home that holds no state. */
  projection: NetworkState | undefined = undefined
  /** What `command` answers or raises, in place of a committed receipt. */
  answer: NetworkApplyResult | Error | undefined = undefined
  /** Every operation `command` was asked to submit. */
  readonly commands: NetworkOperation[] = []

  snapshot(): NetworkState | undefined {
    return this.projection
  }

  async command(operation: NetworkOperation): Promise<NetworkApplyResult> {
    this.commands.push(operation)
    if (this.answer instanceof Error) throw this.answer
    return this.answer ?? COMMITTED
  }

  /** The script in the shape the tools read, for a composition to provide. */
  get mounted(): NetworkAuthority {
    return this as unknown as NetworkAuthority
  }
}

/** One mounted tool row beside its scripted authority. */
interface Rig {
  readonly ctx: Context
  readonly authority: ScriptedAuthority | undefined
  readonly fiber: { dispose(): Promise<void> }
  /** Execute one tool call through the registry, so the schema and the render both run. */
  call(name: string, args: unknown): Promise<ToolExecutionResult>
}

const contexts: Context[] = []

afterEach(async () => {
  while (contexts.length) await contexts.pop()?.fiber.dispose()
})

/** Mount the tools over the given script; `absent` composes no authority at all. */
async function setup(
  options: { authority?: ScriptedAuthority | 'absent'; config?: toolNetwork.Config } = {},
): Promise<Rig> {
  const authority = options.authority === 'absent' ? undefined : options.authority ?? new ScriptedAuthority()
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  if (authority !== undefined) ctx.provide('networkAuthority', authority.mounted)
  const fiber = await ctx.plugin(toolNetwork, options.config ?? {})
  return {
    ctx, authority, fiber,
    call: (name, args) => ctx.tools.execute({
      signal: new AbortController().signal, callId: CallId('call-1'), name, arguments: args,
    }),
  }
}

/** The model-facing text of one tool result. */
function textOf(result: ToolExecutionResult): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

/** One topology reading as the tool's output schema shapes it. */
interface Reading {
  readonly networkId: string
  readonly rootId: string
  readonly revision: number
  readonly self: string
  readonly isRoot: boolean
  readonly nodes: readonly Readonly<{ nodeId: string; parentId: string | null; life: string; relation: string; endpoints: string[] }>[]
  readonly total: number
  readonly queues: readonly Readonly<{ queueId: string; brokerId: string; open: boolean }>[]
}

/** One relation outcome as the tool's output schema shapes it. */
interface RelationReading {
  readonly committed: boolean
  readonly operation: string
  readonly opId?: string
  readonly revision?: number
  readonly affectedIds?: string[]
  readonly reason?: string
  readonly detail?: string
  readonly retry?: string
}

/** The structured value of one successful topology reading; throws naming the failure otherwise. */
function readingOf(result: ToolExecutionResult): Reading {
  if (result.isError) throw new Error(`the call failed: ${textOf(result)}`)
  return result.value as unknown as Reading
}

/** The structured value of one relation outcome; throws naming the failure otherwise. */
function relationOf(result: ToolExecutionResult): RelationReading {
  if (result.isError) throw new Error(`the call failed: ${textOf(result)}`)
  return result.value as unknown as RelationReading
}

let minted = 0

/** A fresh fixture identifier; unique within one test process. */
function fresh(prefix: string): string {
  minted += 1
  return `${prefix}${String(minted)}`
}

function nodeOf(nodeId: NetworkNodeId, life: NetworkNode['life'] = 'live'): NetworkNode {
  return { nodeId, identityKey: `key-${nodeId.slice(0, 4)}`, hostAccountId: ACCOUNT, life }
}

/** How a node stands under its parent in a fixture tree. */
type Relation = 'attached' | 'withdrawn' | 'ended'

/** One node of a fixture tree. */
interface NodeSpec {
  readonly id: NetworkNodeId
  /** The node's parent; omitted for the root. */
  readonly parent?: NetworkNodeId
  /** Omitted for the root: under an open admission, under a closed one on a relation that holds, or on an ended relation. */
  readonly relation?: Relation
  /** Business addresses the node registered and still holds. */
  readonly endpoints?: readonly string[]
  /** A destroyed instance keeps its node as a tombstone; `live` unless said otherwise. */
  readonly life?: NetworkNode['life']
}

/** A queue registration of a fixture tree. */
interface QueueSpec {
  readonly queueId: string
  readonly brokerId: NetworkNodeId
  readonly closed?: boolean
}

/** One committed decision of a fixture tree, carrying nothing but its position. */
function decision(revision: number): NetworkDecision {
  return {
    networkId: NETWORK, revision, committedAt: revision, opId: brandString<NetworkOpId>(fresh('op-')),
    commandDigest: 'digest', actor: ROOT, initiation: { entry: 'caller' }, operation: 'op.abort', subject: 'op',
    basis: 'root', affectedIds: [], recipients: [], consumedApprovals: [], delta: { kind: 'op.aborted', opId: brandString<NetworkOpId>('sealed') },
  }
}

/** Build the committed state of a tree in the order the kernel records its members and relations. */
function tree(specs: readonly NodeSpec[], options: { revision?: number; queues?: readonly QueueSpec[] } = {}): NetworkState {
  const edges: ParentEdge[] = []
  const admissions: Admission[] = []
  const endpoints: NetworkEndpoint[] = []
  const nodes = specs.map((spec) => {
    for (const endpointId of spec.endpoints ?? []) {
      endpoints.push({ endpointId, ownerId: spec.id, registeredRevision: 1 })
    }
    if (spec.relation === undefined) return nodeOf(spec.id, spec.life)
    if (spec.parent === undefined) throw new Error(`fixture node ${spec.id} relates to no parent`)
    const edgeId = brandString<NetworkEdgeId>(fresh('edge-'))
    edges.push({
      edgeId, parentId: spec.parent, childId: spec.id, kind: 'joined', parentDeath: 'detach',
      evidence: { kind: 'consent', revision: 1, signatures: [] },
      state: spec.relation === 'ended' ? 'ended' : 'attached',
      ...(spec.relation === 'ended' ? { endedAt: 2 } : {}),
    })
    // As the kernel ends a relation it closes the admission that opened it.
    admissions.push({
      admissionId: brandString<NetworkAdmissionId>(fresh('adm-')), edgeId, deciderId: spec.parent, basis: 'root', approvers: [], openedRevision: 1,
      ...(spec.relation === 'attached' ? {} : { closedRevision: 2 }),
    })
    return nodeOf(spec.id, spec.life)
  })
  const revision = options.revision ?? 1
  return {
    network: { networkId: NETWORK, rootId: ROOT, hosts: [] },
    nodes, edges, admissions, rules: [], hosts: [], peerLinks: [], endpoints,
    registrations: (options.queues ?? []).map((queue): NetworkQueueRegistration => ({
      networkId: NETWORK, brokerId: queue.brokerId, queueId: queue.queueId, registeredRevision: 1,
      ...(queue.closed ? { closedRevision: 2 } : {}),
    })),
    decisions: Array.from({ length: revision }, (_, index) => decision(index + 1)),
  }
}

/** Three levels under the root with every relation, endpoint, and queue state the reading tells apart. */
const BRANCHED = tree([
  { id: ROOT },
  { id: ALPHA, parent: ROOT, relation: 'attached', endpoints: ['https://alpha.example'] },
  { id: BRAVO, parent: ALPHA, relation: 'withdrawn' },
  { id: CHARLIE, parent: ALPHA, relation: 'attached' },
  { id: DELTA, parent: CHARLIE, relation: 'attached', endpoints: [DELTA_RUNTIME, 'https://delta.example:8443'] },
  { id: ECHO, parent: ROOT, relation: 'ended' },
], { revision: 7, queues: [{ queueId: 'jobs', brokerId: ALPHA }, { queueId: 'mail', brokerId: CHARLIE, closed: true }] })

/** A star of 200 children under the root: one node past the default reading limit. */
const WIDE = tree([
  { id: ROOT },
  ...Array.from({ length: 200 }, (_, index): NodeSpec => ({
    id: brandString<NetworkNodeId>(`70000000-0000-4000-8000-${String(index).padStart(12, '0')}`), parent: ROOT, relation: 'attached',
  })),
], { revision: 200 })

describe('the network tools plugin', () => {
  it('is a function plugin the Loader mounts as its namespace', () => {
    expect(toolNetwork.name).toBe('tool-network')
    expect(toolNetwork.inject).toEqual(['tools', 'systemPrompt'])
    expect('default' in toolNetwork).toBe(false)
    expect(Object.keys(toolNetwork).sort()).toEqual(['Config', 'apply', 'inject', 'name'])
    expect(toolNetwork.Config({})).toEqual({
      topologyToolName: 'network_topology', relationToolName: 'network_relation', maxTopologyNodes: 200,
    })
    expect(toolNetwork.Config({ maxTopologyNodes: 5 })).toEqual({
      topologyToolName: 'network_topology', relationToolName: 'network_relation', maxTopologyNodes: 5,
    })
    expect(() => { toolNetwork.Config({ maxTopologyNodes: 0 }) }).toThrow()
  })

  it('registers both tools under their default names with the model-facing contract', async () => {
    const { ctx } = await setup()
    const schemas = ctx.tools.schemas()
    const topology = schemas.find(schema => schema.name === 'network_topology')
    const relation = schemas.find(schema => schema.name === 'network_relation')
    expect(topology?.description).toContain('Read the tree of instances in this instance\'s network: every node the network shows this home, who stands under whom, which relations are withdrawn, and which business addresses and queues are registered.')
    expect(topology?.description).toContain('Pass `nodeId` to read one subtree (a node and everything attached under it); omit it for the whole tree.')
    expect(topology?.parameters).toMatchObject({ properties: { nodeId: { type: 'string' } } })
    expect(relation?.parameters).toMatchObject({
      properties: {
        operation: {
          type: 'string',
          enum: [
            'admission.withdraw', 'admission.changeMode', 'admission.readmit', 'edge.detach', 'node.destroy',
            'endpoint.register', 'endpoint.release',
          ],
        },
      },
    })
    for (const operation of ['admission.withdraw', 'admission.changeMode', 'admission.readmit', 'edge.detach', 'node.destroy', 'endpoint.register', 'endpoint.release']) {
      expect(relation?.description).toContain(`\`${operation}\``)
    }
  })

  it('registers a usage policy per tool, at orders 118 and 119', async () => {
    const { ctx } = await setup()
    // Probes half a step either side pin each policy between two known orders.
    ctx.systemPrompt.section({ name: 'probe:117.5', order: 117.5, text: '' })
    ctx.systemPrompt.section({ name: 'probe:118.5', order: 118.5, text: '' })
    ctx.systemPrompt.section({ name: 'probe:119.5', order: 119.5, text: '' })
    const { sections } = await ctx.systemPrompt.assemble()
    expect(sections.map(section => section.name)).toEqual([
      'harness:identity', 'probe:117.5', 'tool:network_topology', 'probe:118.5', 'tool:network_relation', 'probe:119.5',
    ])
    expect(sections.find(section => section.name === 'tool:network_topology')?.text).toBe(TOPOLOGY_POLICY)
    expect(sections.find(section => section.name === 'tool:network_relation')?.text).toBe(RELATION_POLICY)
  })

  it('names the tools, their policy sections, and the policy text as configured, and reads the node limit', async () => {
    const authority = new ScriptedAuthority()
    authority.projection = BRANCHED
    const { ctx } = await setup({
      authority, config: { topologyToolName: 'net_tree', relationToolName: 'net_ops', maxTopologyNodes: 2 },
    })
    expect(ctx.tools.get('network_topology')).toBeUndefined()
    expect(ctx.tools.get('network_relation')).toBeUndefined()
    expect(ctx.tools.get('net_tree')).toBeDefined()
    expect(ctx.tools.get('net_ops')).toBeDefined()
    const { sections } = await ctx.systemPrompt.assemble()
    expect(sections.map(section => section.name)).toEqual(['harness:identity', 'tool:net_tree', 'tool:net_ops'])
    // A renamed tool is told of under the name the catalog holds, never the default.
    expect(sections.find(section => section.name === 'tool:net_tree')?.text).toBe(TOPOLOGY_POLICY.replace('network_topology', 'net_tree'))
    expect(sections.find(section => section.name === 'tool:net_ops')?.text).toBe(RELATION_POLICY.replace('network_relation', 'net_ops'))
    const result = await ctx.tools.execute({
      signal: new AbortController().signal, callId: CallId('call-named'), name: 'net_tree', arguments: {},
    })
    expect(textOf(result)).toContain('Listed 2 of 6 nodes; pass nodeId to read one subtree.')
    const unbound = await setup({ authority: 'absent', config: { topologyToolName: 'net_tree', relationToolName: 'net_ops' } })
    expect(textOf(await unbound.call('net_tree', {}))).toBe('Error: net_tree: this instance is bound to no network')
    expect(textOf(await unbound.call('net_ops', { operation: 'edge.detach', edgeId: 'edge-1', reason: 'leaving' })))
      .toBe('Error: net_ops: this instance is bound to no network')
  })

  it('withdraws both tools and both policy sections when its fiber is disposed', async () => {
    const { ctx, fiber } = await setup()
    expect(ctx.tools.get('network_topology')).toBeDefined()
    expect(ctx.tools.get('network_relation')).toBeDefined()
    await fiber.dispose()
    expect(ctx.tools.get('network_topology')).toBeUndefined()
    expect(ctx.tools.get('network_relation')).toBeUndefined()
    expect((await ctx.systemPrompt.assemble()).sections.map(section => section.name)).toEqual(['harness:identity'])
  })
})

/** The header of every reading of the branched tree made at its root. */
const HEADER = `Network ${NETWORK} at revision 7; this instance is ${ROOT} (its root).`

/** The queue line of the branched tree. */
const QUEUES = `Registered queues: jobs (broker ${ALPHA}), mail (broker ${CHARLIE}, closed).`

describe('network_topology', () => {
  it('renders the whole tree depth-first: the root marker, indentation, relations, live addresses, and queues', async () => {
    const authority = new ScriptedAuthority()
    authority.projection = {
      ...BRANCHED,
      // A released address keeps its record; the reading lists only what is live.
      endpoints: [...BRANCHED.endpoints, { endpointId: 'https://old.alpha.example', ownerId: ALPHA, registeredRevision: 2, releasedRevision: 5 }],
    }
    const rig = await setup({ authority })
    const result = await rig.call('network_topology', {})
    expect(result.isError).toBe(false)
    expect(readingOf(result)).toEqual({
      networkId: NETWORK, rootId: ROOT, revision: 7, self: ROOT, isRoot: true,
      nodes: [
        { nodeId: ROOT, parentId: null, life: 'live', relation: 'none', endpoints: [] },
        { nodeId: ALPHA, parentId: ROOT, life: 'live', relation: 'attached', endpoints: ['https://alpha.example'] },
        { nodeId: BRAVO, parentId: ALPHA, life: 'live', relation: 'withdrawn', endpoints: [] },
        { nodeId: CHARLIE, parentId: ALPHA, life: 'live', relation: 'attached', endpoints: [] },
        { nodeId: DELTA, parentId: CHARLIE, life: 'live', relation: 'attached', endpoints: [DELTA_RUNTIME, 'https://delta.example:8443'] },
        { nodeId: ECHO, parentId: ROOT, life: 'live', relation: 'none', endpoints: [] },
      ],
      total: 6,
      queues: [{ queueId: 'jobs', brokerId: ALPHA, open: true }, { queueId: 'mail', brokerId: CHARLIE, open: false }],
    })
    expect(textOf(result)).toBe([
      HEADER,
      '',
      `${ROOT} (root) live, no relation`,
      `  ${ALPHA} live — https://alpha.example`,
      `    ${BRAVO} live, relation withdrawn`,
      `    ${CHARLIE} live`,
      `      ${DELTA} live — ${DELTA_RUNTIME}, https://delta.example:8443`,
      `  ${ECHO} live, no relation`,
      '',
      QUEUES,
    ].join('\n'))
    // A reading submits nothing.
    expect(authority.commands).toEqual([])
  })

  it('reads one subtree when asked, standing its focus node at the top under the whole network header', async () => {
    const authority = new ScriptedAuthority()
    authority.projection = BRANCHED
    const rig = await setup({ authority })
    const result = await rig.call('network_topology', { nodeId: CHARLIE })
    expect(readingOf(result)).toEqual({
      networkId: NETWORK, rootId: ROOT, revision: 7, self: ROOT, isRoot: true,
      nodes: [
        { nodeId: CHARLIE, parentId: ALPHA, life: 'live', relation: 'attached', endpoints: [] },
        { nodeId: DELTA, parentId: CHARLIE, life: 'live', relation: 'attached', endpoints: [DELTA_RUNTIME, 'https://delta.example:8443'] },
      ],
      total: 2,
      queues: [{ queueId: 'jobs', brokerId: ALPHA, open: true }, { queueId: 'mail', brokerId: CHARLIE, open: false }],
    })
    expect(textOf(result)).toBe([
      HEADER,
      '',
      // The parent lies outside the subtree, so the focus node opens the listing unindented.
      `${CHARLIE} live`,
      `  ${DELTA} live — ${DELTA_RUNTIME}, https://delta.example:8443`,
      '',
      QUEUES,
    ].join('\n'))
    // A focus lists what is attached under it: the root's subtree is the whole tree without its detached node.
    const rooted = await rig.call('network_topology', { nodeId: ROOT })
    expect(readingOf(rooted)).toMatchObject({ total: 5 })
    expect(textOf(rooted)).toContain(`  ${ALPHA} live — https://alpha.example`)
    expect(textOf(rooted)).not.toContain(ECHO)
  })

  it('cuts a reading past its node limit and points at the subtree read; the default limit is 200', async () => {
    const authority = new ScriptedAuthority()
    authority.projection = BRANCHED
    const rig = await setup({ authority, config: { maxTopologyNodes: 3 } })
    const cut = await rig.call('network_topology', {})
    expect(readingOf(cut)).toMatchObject({ total: 6, nodes: [{ nodeId: ROOT }, { nodeId: ALPHA }, { nodeId: BRAVO }] })
    expect(readingOf(cut).nodes).toHaveLength(3)
    expect(textOf(cut)).toContain([
      `    ${BRAVO} live, relation withdrawn`,
      '',
      'Listed 3 of 6 nodes; pass nodeId to read one subtree.',
      '',
      QUEUES,
    ].join('\n'))
    const part = await rig.call('network_topology', { nodeId: CHARLIE })
    expect(textOf(part)).not.toContain('Listed ')

    const wide = new ScriptedAuthority()
    wide.projection = WIDE
    const defaultRig = await setup({ authority: wide })
    const reading = await defaultRig.call('network_topology', {})
    expect(readingOf(reading)).toMatchObject({ total: 201 })
    expect(readingOf(reading).nodes).toHaveLength(200)
    expect(textOf(reading)).toContain('Listed 200 of 201 nodes; pass nodeId to read one subtree.')
  })

  it('reads a tree with no queue as none registered', async () => {
    const authority = new ScriptedAuthority()
    authority.projection = { ...BRANCHED, registrations: [] }
    const rig = await setup({ authority })
    expect(textOf(await rig.call('network_topology', {}))).toContain('\n\nNo queue is registered.')
  })

  it('reports the reading home as the root, as a node, and as the root again while its own id is unknown', async () => {
    const authority = new ScriptedAuthority()
    authority.projection = BRANCHED
    authority.self = BRAVO
    authority.isRoot = false
    const rig = await setup({ authority })
    const node = await rig.call('network_topology', {})
    expect(readingOf(node)).toMatchObject({ self: BRAVO, isRoot: false })
    expect(textOf(node)).toContain(`this instance is ${BRAVO} (a node).`)
    authority.self = undefined
    const anonymous = await rig.call('network_topology', {})
    expect(readingOf(anonymous)).toMatchObject({ self: ROOT, isRoot: true })
    expect(textOf(anonymous)).toContain(`this instance is ${ROOT} (its root).`)
  })

  it('reads a node that joined again under a new parent through the relation that now holds', async () => {
    // The kernel keeps a detached relation for provenance, so a node that joined again carries an ended
    // edge ahead of its attached one; the reading must follow the attached one.
    const authority = new ScriptedAuthority()
    const again = brandString<NetworkEdgeId>(fresh('edge-'))
    authority.projection = {
      ...BRANCHED,
      edges: [...BRANCHED.edges, {
        edgeId: again, parentId: CHARLIE, childId: ECHO, kind: 'joined', parentDeath: 'detach',
        evidence: { kind: 'consent', revision: 7, signatures: [] }, state: 'attached',
      }],
      admissions: [...BRANCHED.admissions, {
        admissionId: brandString<NetworkAdmissionId>(fresh('adm-')), edgeId: again, deciderId: ROOT, basis: 'root', approvers: [], openedRevision: 7,
      }],
    }
    const rig = await setup({ authority })
    const whole = await rig.call('network_topology', {})
    expect(readingOf(whole).nodes.find(node => node.nodeId === ECHO))
      .toEqual({ nodeId: ECHO, parentId: CHARLIE, life: 'live', relation: 'attached', endpoints: [] })
    expect(textOf(whole)).toContain([
      `    ${CHARLIE} live`,
      `      ${DELTA} live — ${DELTA_RUNTIME}, https://delta.example:8443`,
      `      ${ECHO} live`,
    ].join('\n'))
    expect(readingOf(await rig.call('network_topology', { nodeId: ECHO })))
      .toMatchObject({ total: 1, nodes: [{ nodeId: ECHO, parentId: CHARLIE, relation: 'attached' }] })
  })

  it('fails naming a node the network never registered', async () => {
    const authority = new ScriptedAuthority()
    authority.projection = BRANCHED
    const rig = await setup({ authority })
    const unknown = await rig.call('network_topology', { nodeId: 'nobody' })
    expect(unknown.isError).toBe(true)
    expect(textOf(unknown)).toBe('Error: network_topology: no node "nobody" is registered in this network')
    expect(textOf(await rig.call('network_topology', { nodeId: 'say "hi"' })))
      .toBe('Error: network_topology: no node "say \\"hi\\"" is registered in this network')
  })

  it('fails as bound to no network without an authority, under an ungoverned one, and while no state is held', async () => {
    const absent = await setup({ authority: 'absent' })
    expect(textOf(await absent.call('network_topology', {}))).toBe('Error: network_topology: this instance is bound to no network')
    const ungoverned = new ScriptedAuthority()
    ungoverned.governed = false
    ungoverned.self = undefined
    const free = await setup({ authority: ungoverned })
    expect(textOf(await free.call('network_topology', { nodeId: ROOT }))).toBe('Error: network_topology: this instance is bound to no network')
    const stateless = new ScriptedAuthority()
    const empty = await setup({ authority: stateless })
    expect(textOf(await empty.call('network_topology', {}))).toBe('Error: network_topology: this instance is bound to no network')
    expect(stateless.commands).toEqual([])
  })

  it('validates its arguments and presents its cards', async () => {
    const authority = new ScriptedAuthority()
    authority.projection = BRANCHED
    const { ctx } = await setup({ authority })
    const invalid = await ctx.tools.execute({
      signal: new AbortController().signal, callId: CallId('call-invalid'), name: 'network_topology', arguments: { nodeId: 5 },
    })
    expect(invalid.isError).toBe(true)
    expect(textOf(invalid)).toContain('invalid arguments')
    const tool = ctx.tools.get('network_topology')
    if (tool === undefined) throw new Error('the topology tool is not registered')
    expect(tool.presentCall?.({ nodeId: CHARLIE })).toEqual({ card: 'generic', title: `network_topology: ${CHARLIE}`, rawInput: CHARLIE })
    expect(tool.presentCall?.({})).toEqual({ card: 'generic', title: 'network_topology: the whole tree', rawInput: '' })
    expect(tool.presentResult?.({ nodeId: CHARLIE }, { content: [], isError: false })).toEqual({ card: 'generic' })
  })
})

/** A registered tool, or a failure naming the one that is missing. */
function toolOf(ctx: Context, name: string): ToolDefinition {
  const tool = ctx.tools.get(name)
  if (tool === undefined) throw new Error(`the tool ${name} is not registered`)
  return tool
}

/** Render one canonical value through a tool's output contract, as the registry does after validating it. */
function renderOf(tool: ToolDefinition, value: object): string {
  return tool.output.render({}, value as JsonValue).filter(block => block.type === 'text').map(block => block.text).join('')
}

describe('network_relation', () => {
  it('submits the single-field operations exactly as the kernel names them', async () => {
    const authority = new ScriptedAuthority()
    const rig = await setup({ authority })
    const cases: ReadonlyArray<[args: Record<string, unknown>, operation: Record<string, unknown>]> = [
      [{ operation: 'admission.withdraw', admissionId: 'adm-1', reason: 'closing for audit' }, { type: 'admission.withdraw', admissionId: 'adm-1', reason: 'closing for audit' }],
      [{ operation: 'edge.detach', edgeId: 'edge-9', reason: 'the work moved' }, { type: 'edge.detach', edgeId: 'edge-9', reason: 'the work moved' }],
      [{ operation: 'node.destroy', nodeId: CHARLIE, reason: 'retired' }, { type: 'node.destroy', nodeId: CHARLIE, reason: 'retired' }],
      [{ operation: 'endpoint.register', endpointId: 'https://alpha.example' }, { type: 'endpoint.register', endpointId: 'https://alpha.example' }],
      [
        { operation: 'endpoint.register', endpointId: 'https://alpha.example', instanceId: DELTA },
        { type: 'endpoint.register', endpointId: 'https://alpha.example', instanceId: DELTA },
      ],
      [{ operation: 'endpoint.release', endpointId: DELTA_RUNTIME, reason: 'the runtime left' }, { type: 'endpoint.release', endpointId: DELTA_RUNTIME, reason: 'the runtime left' }],
    ]
    for (const [args, operation] of cases) {
      const result = await rig.call('network_relation', args)
      expect(relationOf(result)).toEqual({
        committed: true, operation: args.operation, opId: 'op-1', revision: 1, affectedIds: [],
      })
      expect(textOf(result)).toBe(`Committed ${String(args.operation)} as revision 1 (operation op-1); affected: nothing.`)
      expect(authority.commands.at(-1)).toEqual(operation)
    }
    expect(authority.commands).toEqual(cases.map(([, operation]) => operation))
    // An address names no serving instance until the call gives one.
    expect(authority.commands[3]).not.toHaveProperty('instanceId')
  })

  it('builds admission.changeMode: an allowing rule over the named scope, and the listed admissions and child limit only when given', async () => {
    const authority = new ScriptedAuthority()
    const rig = await setup({ authority })
    await rig.call('network_relation', { operation: 'admission.changeMode', rule: RULE, basis: 'root', reason: 'delegating admissions' })
    const rule = { ruleId: RULE.ruleId, holder: CHARLIE, effect: 'allow', scope: { actions: ['child.create'], targets: [{ kind: 'node', id: DELTA }] }, mode: 'delegated', validUntil: RULE.validUntil, redelegable: false }
    expect(authority.commands.at(-1)).toEqual({ type: 'admission.changeMode', basis: 'root', reason: 'delegating admissions', rule: { ...rule, limits: {} }, existing: [] })
    await rig.call('network_relation', {
      operation: 'admission.changeMode', rule: { ...RULE, maxChildren: 3 }, basis: RULE.ruleId, reason: 'narrowing', existing: ['adm-1', 'adm-2'],
    })
    expect(authority.commands.at(-1)).toEqual({
      type: 'admission.changeMode', basis: RULE.ruleId, reason: 'narrowing', rule: { ...rule, limits: { maxChildren: 3 } }, existing: ['adm-1', 'adm-2'],
    })
  })

  it('opens admission.readmit on a fresh admission id each time, carrying no approvals', async () => {
    const authority = new ScriptedAuthority()
    const rig = await setup({ authority })
    await rig.call('network_relation', { operation: 'admission.readmit', edgeId: 'edge-9', basis: 'root' })
    await rig.call('network_relation', { operation: 'admission.readmit', edgeId: 'edge-9', basis: RULE.ruleId })
    const [first, second] = authority.commands
    if (first?.type !== 'admission.readmit' || second?.type !== 'admission.readmit') throw new Error('the readmissions were not submitted')
    expect(first).toEqual({ type: 'admission.readmit', admissionId: first.admissionId, edgeId: 'edge-9', basis: 'root', approvals: [] })
    expect(second).toEqual({ type: 'admission.readmit', admissionId: second.admissionId, edgeId: 'edge-9', basis: RULE.ruleId, approvals: [] })
    expect(first.admissionId).toMatch(UUID)
    expect(second.admissionId).toMatch(UUID)
    // A re-admission always mints a new one.
    expect(second.admissionId).not.toBe(first.admissionId)
  })

  it('fails naming the field each operation lacks, before anything is submitted', async () => {
    const authority = new ScriptedAuthority()
    const rig = await setup({ authority })
    const cases: ReadonlyArray<[args: Record<string, unknown>, message: string]> = [
      [{ operation: 'admission.withdraw', reason: 'closing' }, 'admission.withdraw needs admissionId'],
      // An empty value reads as left out.
      [{ operation: 'admission.withdraw', admissionId: '', reason: 'closing' }, 'admission.withdraw needs admissionId'],
      [{ operation: 'admission.withdraw', admissionId: 'adm-1' }, 'admission.withdraw needs reason'],
      [{ operation: 'admission.changeMode', basis: 'root', reason: 'delegating' }, 'admission.changeMode needs rule'],
      [{ operation: 'admission.changeMode', rule: RULE, reason: 'delegating' }, 'admission.changeMode needs basis'],
      [{ operation: 'admission.changeMode', rule: RULE, basis: 'root' }, 'admission.changeMode needs reason'],
      [{ operation: 'admission.changeMode', rule: { ...RULE, ruleId: '' }, basis: 'root', reason: 'delegating' }, 'admission.changeMode needs rule.ruleId'],
      [{ operation: 'admission.changeMode', rule: { ...RULE, holder: '' }, basis: 'root', reason: 'delegating' }, 'admission.changeMode needs rule.holder'],
      [{ operation: 'admission.readmit', basis: 'root' }, 'admission.readmit needs edgeId'],
      [{ operation: 'admission.readmit', edgeId: 'edge-9' }, 'admission.readmit needs basis'],
      [{ operation: 'edge.detach', reason: 'leaving' }, 'edge.detach needs edgeId'],
      [{ operation: 'edge.detach', edgeId: 'edge-9' }, 'edge.detach needs reason'],
      [{ operation: 'node.destroy', reason: 'retired' }, 'node.destroy needs nodeId'],
      [{ operation: 'node.destroy', nodeId: CHARLIE }, 'node.destroy needs reason'],
      [{ operation: 'endpoint.register' }, 'endpoint.register needs endpointId'],
      [{ operation: 'endpoint.release', reason: 'gone' }, 'endpoint.release needs endpointId'],
      [{ operation: 'endpoint.release', endpointId: DELTA_RUNTIME }, 'endpoint.release needs reason'],
    ]
    for (const [args, message] of cases) {
      const result = await rig.call('network_relation', args)
      expect(result.isError, message).toBe(true)
      expect(textOf(result), message).toBe(`Error: network_relation: ${message}`)
    }
    expect(authority.commands).toEqual([])
  })

  it('lets the schema refuse a rule missing a required member, so only an empty one reaches the operation', async () => {
    const authority = new ScriptedAuthority()
    const rig = await setup({ authority })
    const incomplete = await rig.call('network_relation', { operation: 'admission.changeMode', rule: { ruleId: RULE.ruleId }, basis: 'root', reason: 'delegating' })
    expect(incomplete.isError).toBe(true)
    expect(textOf(incomplete)).toContain('invalid arguments')
    expect(authority.commands).toEqual([])
    for (const args of [{}, { operation: 'peer.open' }, { operation: 'admission.withdraw', admissionId: 7 }]) {
      expect(textOf(await rig.call('network_relation', args))).toContain('invalid arguments')
    }
    expect(authority.commands).toEqual([])
  })

  it("reports the root's refusal as it stands, with its retry advice when it has any", async () => {
    const authority = new ScriptedAuthority()
    const rig = await setup({ authority })
    authority.answer = { ok: false, rejection: { reason: 'NOT_DECIDER', retry: 'never', detail: 'only the decider may withdraw this admission' } }
    const refused = await rig.call('network_relation', { operation: 'admission.withdraw', admissionId: 'adm-1', reason: 'closing' })
    expect(refused.isError).toBe(false)
    expect(relationOf(refused)).toEqual({
      committed: false, operation: 'admission.withdraw', reason: 'NOT_DECIDER', detail: 'only the decider may withdraw this admission', retry: 'never',
    })
    expect(textOf(refused)).toBe('The root refused admission.withdraw: NOT_DECIDER — only the decider may withdraw this admission.')
    authority.answer = { ok: false, rejection: { reason: 'AUTHORITY_UNAVAILABLE', retry: 'reconnect', detail: 'the root could not be asked' } }
    const offline = await rig.call('network_relation', { operation: 'edge.detach', edgeId: 'edge-9', reason: 'leaving' })
    expect(textOf(offline)).toBe('The root refused edge.detach: AUTHORITY_UNAVAILABLE — the root could not be asked. Retry advice: reconnect.')
    // A refusal is the root's answer, so the call itself succeeded.
    expect(offline.isError).toBe(false)
  })

  it('maps a refusal the authority raises onto an error naming the reason, and lets any other failure through untouched', async () => {
    const authority = new ScriptedAuthority()
    const rig = await setup({ authority })
    const call = { operation: 'edge.detach', edgeId: 'edge-9', reason: 'leaving' }
    authority.answer = new NetworkError('DENIED', 'the actor holds no basis for this edge')
    const raised = await rig.call('network_relation', call)
    expect(raised.isError).toBe(true)
    expect(textOf(raised)).toBe('Error: network_relation: DENIED — the actor holds no basis for this edge')
    // A failure outside the authority's own vocabulary is a defect or a broken channel: it is not reworded.
    authority.answer = new TypeError('fetch failed')
    const broken = await rig.call('network_relation', call)
    expect(broken.isError).toBe(true)
    expect(textOf(broken)).toBe('Error: fetch failed')
    expect(authority.commands).toHaveLength(2)
  })

  it('fails as bound to no network before it builds or submits anything, and needs no state to submit', async () => {
    const absent = await setup({ authority: 'absent' })
    const missing = await absent.call('network_relation', { operation: 'edge.detach', edgeId: 'edge-9' })
    expect(textOf(missing)).toBe('Error: network_relation: this instance is bound to no network')
    const ungoverned = new ScriptedAuthority()
    ungoverned.governed = false
    const free = await setup({ authority: ungoverned })
    expect(textOf(await free.call('network_relation', { operation: 'edge.detach', edgeId: 'edge-9', reason: 'leaving' })))
      .toBe('Error: network_relation: this instance is bound to no network')
    expect(ungoverned.commands).toEqual([])
    const stateless = new ScriptedAuthority()
    const bound = await setup({ authority: stateless })
    expect(relationOf(await bound.call('network_relation', { operation: 'edge.detach', edgeId: 'edge-9', reason: 'leaving' })).committed).toBe(true)
    expect(stateless.commands).toHaveLength(1)
  })

  it('presents its cards titled by the operation, keeping that title once completed', async () => {
    const authority = new ScriptedAuthority()
    const { ctx } = await setup({ authority })
    const tool = toolOf(ctx, 'network_relation')
    const call = { operation: 'edge.detach', edgeId: 'edge-9', reason: 'leaving' }
    expect(tool.presentCall?.(call)).toEqual({
      card: 'generic', title: 'network_relation: edge.detach', rawInput: JSON.stringify({ edgeId: 'edge-9', reason: 'leaving' }),
    })
    expect(tool.presentResult?.(call, { content: [], isError: false })).toEqual({ card: 'generic' })
  })
})

describe('the relation rendering', () => {
  it('names what a commitment touched, and falls back where a receipt lacks a field', async () => {
    const { ctx } = await setup()
    const render = (value: object): string => renderOf(toolOf(ctx, 'network_relation'), value)
    expect(render({ committed: true, operation: 'node.destroy', opId: 'op-7', revision: 12, affectedIds: [CHARLIE, DELTA] }))
      .toBe(`Committed node.destroy as revision 12 (operation op-7); affected: ${CHARLIE}, ${DELTA}.`)
    expect(render({ committed: true, operation: 'node.destroy' }))
      .toBe('Committed node.destroy as revision 0 (operation ); affected: nothing.')
    // A refusal without retry advice gets none, exactly like one the root answers with `never`.
    expect(render({ committed: false, operation: 'edge.detach', reason: 'BIRTH_IMMUTABLE', detail: 'a born edge never detaches' }))
      .toBe('The root refused edge.detach: BIRTH_IMMUTABLE — a born edge never detaches.')
  })
})

describe('the topology rendering', () => {
  it('reads a destroyed instance as the tombstone it keeps', async () => {
    const authority = new ScriptedAuthority()
    authority.projection = tree([
      { id: ROOT },
      { id: ALPHA, parent: ROOT, relation: 'attached' },
      { id: BRAVO, parent: ALPHA, relation: 'ended', life: 'destroyed' },
    ])
    const rig = await setup({ authority })
    const result = await rig.call('network_topology', {})
    expect(readingOf(result).nodes.at(-1)).toEqual({
      nodeId: BRAVO, parentId: ALPHA, life: 'destroyed', relation: 'none', endpoints: [],
    })
    expect(textOf(result)).toContain(`    ${BRAVO} destroyed, no relation`)
  })
})
