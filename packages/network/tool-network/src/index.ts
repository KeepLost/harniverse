/**
 * The model-facing network tools. `network_topology` reads the tree of instances this home's network shows it, with
 * the relations that were withdrawn and the business addresses and queues that are registered. `network_relation`
 * submits one explicit relation operation of the governance kernel as this home. The tools own the model-facing
 * schema and rendering only: every decision stays with the root's committer, which refuses what the caller holds no
 * basis for whether or not a tool is mounted.
 * @module @deepseek-ai/dsh-tool-network
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  NetworkError,
  openAdmissionOf,
  parentEdgeOf,
  revisionOf,
  subtreeOf,
  type NetworkAdmissionId,
  type NetworkEdgeId,
  type NetworkNode,
  type NetworkNodeId,
  type ParentEdge,
  type NetworkOperation,
  type NetworkAction,
  type NetworkState,
  type NetworkRuleId,
  type RuleBasis,
  type RuleMode,
  type ScopeTarget,
} from '@deepseek-ai/dsh-network-governance'
import type { NetworkApplyResult } from '@deepseek-ai/dsh-network-authority'
import type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
// Declaration merge only: types the optional network authority the tools read.
import type {} from '@deepseek-ai/dsh-network-authority'
// Declaration merge only: makes ctx.systemPrompt visible for the section registration.
import type {} from '@deepseek-ai/dsh-system-prompt'
import z from '@deepseek-ai/schemastery'

/** Stable Cordis plugin name. */
export const name = 'tool-network'

/** Tool registration plus the usage-policy prompt sections. */
export const inject = ['tools', 'systemPrompt']

/** Network tools configuration. */
export interface Config {
  /** The model-facing name of the topology tool (default `network_topology`). */
  topologyToolName?: string
  /** The model-facing name of the relation tool (default `network_relation`). */
  relationToolName?: string
  /** Most nodes one topology reading lists; a larger tree is cut with a notice (default 200). */
  maxTopologyNodes?: number
}

/** Loader validation for the tool row. */
export const Config: z<Config> = z.object({
  topologyToolName: z.string().default('network_topology'),
  relationToolName: z.string().default('network_relation'),
  maxTopologyNodes: z.natural().min(1).default(200),
})

type ResolvedConfig = Required<Config>

/** The relation operations the relation tool submits, each named as the governance kernel names it. */
const RELATION_OPERATIONS = [
  'admission.withdraw', 'admission.changeMode', 'admission.readmit', 'edge.detach', 'node.destroy',
  'endpoint.register', 'endpoint.release',
] as const

/** The model-facing contract of the topology tool, embedded in its description. */
const TOPOLOGY_DESCRIPTION = `Read the tree of instances in this instance's network: every node the network shows this home, who stands under whom, which relations are withdrawn, and which business addresses and queues are registered. The reading is what this home's own projection holds at its revision; it reads only and changes nothing.

Pass \`nodeId\` to read one subtree (a node and everything attached under it); omit it for the whole tree. A home bound to no network, or a node the network never registered, fails the call.`

/** The model-facing contract of the relation tool, embedded in its description. */
const RELATION_DESCRIPTION = `Submit one explicit relation operation of this instance's network, as this instance, and report what the root's committer decided. Every operation is judged at the root against the basis this instance holds: the tool allows nothing the instance could not do without it, and a refusal is reported as it stands.

- \`admission.withdraw\`: close an open admission; only its decider may (\`admissionId\`, \`reason\`).
- \`admission.changeMode\`: issue an allowing rule that decides future admissions in its scope and take the listed open admissions over as their decider (\`rule\`, \`existing\`, \`basis\`, \`reason\`).
- \`admission.readmit\`: open a fresh admission on a relation whose earlier one closed; only the parent may (\`edgeId\`, \`basis\`). A delegated rule needs nothing more; an individual rule needs approvals this tool cannot obtain, and the root refuses with APPROVAL_REQUIRED.
- \`edge.detach\`: end a relation an instance joined under; either endpoint may, a relation an instance was born under may not (\`edgeId\`, \`reason\`).
- \`node.destroy\`: destroy an instance's node; only its local owner or the creator under the birth terms may (\`nodeId\`, \`reason\`).
- \`endpoint.register\`: register a business address: the origin this instance serves on, or \`instance:<uuid>\` for a runtime outside the network this instance answers for (\`endpointId\`, optional \`instanceId\`).
- \`endpoint.release\`: release a registered address (\`endpointId\`, \`reason\`).

Failures name the closed network reason (for example NOT_DECIDER, DENIED, BIRTH_IMMUTABLE, NOT_FOUND) with the root's short detail.`

/** Arguments of the topology tool. */
interface TopologyArgs {
  nodeId?: string
}

/** One node as a topology reading lists it. */
interface TopologyNodeValue {
  nodeId: string
  /** The parent of the node's relation, or `null` for the root and for a node no relation holds. */
  parentId: string | null
  life: string
  /** Whether the node stands under an open admission, under a closed one (`withdrawn`), or under no relation at all (`none`). */
  relation: string
  /** The active business addresses this node registered. */
  endpoints: string[]
}

/** The structured outcome of a topology reading. */
interface TopologyValue {
  networkId: string
  rootId: string
  revision: number
  /** This home's node id: the root's for a root. */
  self: string
  isRoot: boolean
  nodes: TopologyNodeValue[]
  /** How many nodes the reading found, listed or cut. */
  total: number
  queues: Array<{ queueId: string; brokerId: string; open: boolean }>
}

/** The rule an `admission.changeMode` issues, as the model names it. */
interface RuleArgs {
  ruleId: string
  holder: string
  actions: string[]
  targets: ReadonlyArray<{ kind: string; id: string }>
  mode: string
  maxChildren?: number | undefined
  validUntil: number
  redelegable: boolean
}

/** Arguments of the relation tool; each operation reads its own fields. */
interface RelationArgs {
  operation: (typeof RELATION_OPERATIONS)[number]
  admissionId?: string | undefined
  edgeId?: string | undefined
  nodeId?: string | undefined
  endpointId?: string | undefined
  instanceId?: string | undefined
  basis?: string | undefined
  rule?: RuleArgs | undefined
  existing?: string[] | undefined
  reason?: string | undefined
}

/** The structured outcome of one relation operation. */
interface RelationValue {
  committed: boolean
  operation: string
  opId?: string
  revision?: number
  affectedIds?: string[]
  reason?: string
  detail?: string
  retry?: string
}

/** The authority of a governed home, as far as the tools read it. */
interface Reader {
  readonly governed: boolean
  readonly isRoot: boolean
  readonly self: NetworkNodeId | undefined
  snapshot(): NetworkState | undefined
  command(operation: NetworkOperation): Promise<NetworkApplyResult>
}

/** The authority of this home, or `undefined` where the composition mounts none or the home is bound to no network. */
function authorityOf(ctx: Context, tool: string): Reader {
  const authority = ctx.get('networkAuthority') as Reader | undefined
  if (authority === undefined || !authority.governed) throw new Error(`${tool}: this instance is bound to no network`)
  return authority
}

/** The value one operation needs, or a failure naming the field the model left out. */
function needed(value: unknown, operation: string, field: string): unknown {
  if (value === undefined || value === '') throw new Error(`network_relation: ${operation} needs ${field}`)
  return value
}

/** Build the governance operation one relation call submits, validating only what the model can get wrong by omission. */
function operationOf(args: RelationArgs): NetworkOperation {
  const { operation } = args
  switch (operation) {
    case 'admission.withdraw':
      return {
        type: operation, admissionId: needed(args.admissionId, operation, 'admissionId') as NetworkAdmissionId,
        reason: needed(args.reason, operation, 'reason') as string,
      }
    case 'admission.changeMode': {
      const rule = needed(args.rule, operation, 'rule') as RuleArgs
      return {
        type: operation, basis: needed(args.basis, operation, 'basis') as RuleBasis,
        reason: needed(args.reason, operation, 'reason') as string,
        rule: {
          ruleId: needed(rule.ruleId, operation, 'rule.ruleId') as NetworkRuleId,
          holder: needed(rule.holder, operation, 'rule.holder') as NetworkNodeId,
          effect: 'allow', scope: { actions: rule.actions as NetworkAction[], targets: rule.targets as ScopeTarget[] },
          mode: rule.mode as RuleMode, limits: rule.maxChildren === undefined ? {} : { maxChildren: rule.maxChildren },
          validUntil: rule.validUntil, redelegable: rule.redelegable,
        },
        existing: (args.existing ?? []).map(id => brandString<NetworkAdmissionId>(id)),
      }
    }
    case 'admission.readmit':
      return {
        type: operation, admissionId: brandString<NetworkAdmissionId>(randomUUID()),
        edgeId: needed(args.edgeId, operation, 'edgeId') as NetworkEdgeId, basis: needed(args.basis, operation, 'basis') as RuleBasis, approvals: [],
      }
    case 'edge.detach':
      return {
        type: operation, edgeId: needed(args.edgeId, operation, 'edgeId') as NetworkEdgeId,
        reason: needed(args.reason, operation, 'reason') as string,
      }
    case 'node.destroy':
      return {
        type: operation, nodeId: needed(args.nodeId, operation, 'nodeId') as NetworkNodeId,
        reason: needed(args.reason, operation, 'reason') as string,
      }
    case 'endpoint.register':
      return {
        type: operation, endpointId: needed(args.endpointId, operation, 'endpointId') as string,
        ...(args.instanceId === undefined ? {} : { instanceId: brandString<NetworkNodeId>(args.instanceId) }),
      }
    case 'endpoint.release':
      return {
        type: operation, endpointId: needed(args.endpointId, operation, 'endpointId') as string, reason: needed(args.reason, operation, 'reason') as string,
      }
  }
}

/** Render what the root's committer decided, as the model reads it. */
function renderRelation(value: RelationValue): string {
  if (value.committed) {
    const affected = (value.affectedIds ?? []).join(', ')
    return `Committed ${value.operation} as revision ${String(value.revision ?? 0)} (operation ${value.opId ?? ''}); affected: ${affected === '' ? 'nothing' : affected}.`
  }
  const retry = value.retry === 'never' || value.retry === undefined ? '' : ` Retry advice: ${value.retry}.`
  return `The root refused ${value.operation}: ${value.reason} — ${value.detail}.${retry}`
}

/** The pending-state card of one relation call, titled by its operation. */
function presentRelationCall(args: RelationArgs): ToolCallView {
  const { operation, ...rest } = args
  return { card: 'generic', title: `network_relation: ${operation}`, rawInput: JSON.stringify(rest) }
}

/** The completed-state cards keep their pending title. */
function presentResult(): ToolResultView {
  return { card: 'generic' }
}

/** Render one topology reading as an indented tree. */
function renderTopology(value: TopologyValue): string {
  const parentOf = new Map(value.nodes.map(node => [node.nodeId, node.parentId] as const))
  const depthOf = (node: TopologyNodeValue): number => {
    let depth = 0
    // Every listed node hangs under the root through listed nodes, so the walk ends at the root or at a cut parent.
    for (let parent = node.parentId; parent !== null && parentOf.has(parent); parent = parentOf.get(parent) ?? null) depth += 1
    return depth
  }
  const lines = value.nodes.map((node) => {
    const relation = node.relation === 'withdrawn' ? ', relation withdrawn' : node.relation === 'none' ? ', no relation' : ''
    const endpoints = node.endpoints.length === 0 ? '' : ` — ${node.endpoints.join(', ')}`
    return `${'  '.repeat(depthOf(node))}${node.nodeId}${node.nodeId === value.rootId ? ' (root)' : ''} ${node.life}${relation}${endpoints}`
  })
  const cut = value.total > value.nodes.length
    ? `\n\nListed ${String(value.nodes.length)} of ${String(value.total)} nodes; pass nodeId to read one subtree.`
    : ''
  const queues = value.queues.length === 0
    ? 'No queue is registered.'
    : `Registered queues: ${value.queues.map(queue => `${queue.queueId} (broker ${queue.brokerId}${queue.open ? '' : ', closed'})`).join(', ')}.`
  return `Network ${value.networkId} at revision ${String(value.revision)}; this instance is ${value.self} (${value.isRoot ? 'its root' : 'a node'}).\n\n${lines.join('\n')}${cut}\n\n${queues}`
}

/** Read the tree this home's projection holds, in the order a depth-first walk from the root visits it. */
function readTopology(state: NetworkState, self: NetworkNodeId | undefined, maxNodes: number, focus?: NetworkNodeId): TopologyValue {
  const members = new Set(focus === undefined ? state.nodes.map(node => node.nodeId) : subtreeOf(state, focus))
  const byId = new Map(state.nodes.map(node => [node.nodeId, node] as const))
  const children = new Map<NetworkNodeId, NetworkNodeId[]>()
  const starts: NetworkNode[] = []
  // The relation a node stands under is its attached edge; a detached node, or one that joined again elsewhere,
  // keeps an ended edge for provenance, which then only says where it used to stand.
  const edgeOf = (node: NetworkNode): ParentEdge | undefined =>
    parentEdgeOf(state, node.nodeId) ?? state.edges.find(edge => edge.childId === node.nodeId)
  const parentOf = (node: NetworkNode): NetworkNodeId | undefined => edgeOf(node)?.parentId
  for (const node of state.nodes) {
    if (!members.has(node.nodeId)) continue
    const parent = parentOf(node)
    if (parent === undefined || !members.has(parent)) starts.push(node)
    else children.set(parent, [...(children.get(parent) ?? []), node.nodeId])
  }
  const walked: NetworkNode[] = []
  const walk = (node: NetworkNode): void => {
    walked.push(node)
    for (const child of children.get(node.nodeId) ?? []) walk(byId.get(child) as NetworkNode)
  }
  for (const start of starts) walk(start)
  const describe = (node: NetworkNode): TopologyNodeValue => {
    const edge = edgeOf(node)
    const open = edge === undefined ? undefined : openAdmissionOf(state, edge.edgeId)
    return {
      nodeId: node.nodeId, parentId: parentOf(node) ?? null, life: node.life,
      relation: open !== undefined ? 'attached' : edge?.state === 'attached' ? 'withdrawn' : 'none',
      endpoints: state.endpoints
        .filter(entry => entry.ownerId === node.nodeId && entry.releasedRevision === undefined)
        .map(entry => entry.endpointId),
    }
  }
  return {
    networkId: state.network.networkId, rootId: state.network.rootId, revision: revisionOf(state),
    self: self ?? state.network.rootId, isRoot: self === undefined || self === state.network.rootId,
    nodes: walked.slice(0, maxNodes).map(describe), total: walked.length,
    queues: state.registrations.map(queue => ({
      queueId: queue.queueId, brokerId: queue.brokerId, open: queue.closedRevision === undefined,
    })),
  }
}

/** Usage policy of the topology tool, as a prompt section naming the tool under the name this composition registered it. */
const TOPOLOGY_POLICY = (tool: string): string => `Use the ${tool} tool when the user asks who is in this instance's network, how the instances stand under one another, or which business addresses are registered. It reads the tree only.`

/** Usage policy of the relation tool, as a prompt section naming the tool under the name this composition registered it. */
const RELATION_POLICY = (tool: string): string => `Use the ${tool} tool ONLY when the user explicitly asks to change a relation in this instance's network: withdraw or readmit an admission, change who decides admissions, detach a relation, destroy a node, or register or release a business address. Name the node, admission, relation, or address the user named, and report a refusal as it stands instead of working around it.`

export function apply(ctx: Context, config: Config): void {
  // schemastery (the exported Config schema) has already filled the defaulted fields.
  const { topologyToolName, relationToolName, maxTopologyNodes } = config as ResolvedConfig
  ctx.systemPrompt.section({ name: `tool:${topologyToolName}`, order: 118, tools: [topologyToolName], text: TOPOLOGY_POLICY(topologyToolName) })
  ctx.systemPrompt.section({ name: `tool:${relationToolName}`, order: 119, tools: [relationToolName], text: RELATION_POLICY(relationToolName) })
  ctx.tools.register(defineTool({
    name: topologyToolName,
    sdk: {
      module: 'network', name: topologyToolName === 'network_topology' ? 'topology' : topologyToolName,
      overview: 'For work across instances, inspect the topology, manage relations, exchange messages or transfer files.',
    },
    description: TOPOLOGY_DESCRIPTION,
    parameters: {
      nodeId: { type: 'string', description: 'Read this node and everything attached under it; omit for the whole tree.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          networkId: { type: 'string', required: true },
          rootId: { type: 'string', required: true },
          revision: { type: 'integer', required: true },
          self: { type: 'string', required: true },
          isRoot: { type: 'boolean', required: true },
          nodes: {
            type: 'array', required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                nodeId: { type: 'string', required: true },
                parentId: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
                life: { type: 'string', required: true },
                relation: { type: 'string', required: true },
                endpoints: { type: 'array', required: true, items: { type: 'string' } },
              },
            },
          },
          total: { type: 'integer', required: true },
          queues: {
            type: 'array', required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { queueId: { type: 'string', required: true }, brokerId: { type: 'string', required: true }, open: { type: 'boolean', required: true } },
            },
          },
        },
      },
      render: (_args: TopologyArgs, value: TopologyValue): ContentBlock[] => [{ type: 'text', text: renderTopology(value) }],
    },
    execute(args: TopologyArgs): Promise<TopologyValue> {
      const authority = authorityOf(ctx, topologyToolName)
      const state = authority.snapshot()
      if (state === undefined) throw new Error(`${topologyToolName}: this instance is bound to no network`)
      const focus = args.nodeId === undefined ? undefined : brandString<NetworkNodeId>(args.nodeId)
      if (focus !== undefined && !state.nodes.some(node => node.nodeId === focus)) {
        throw new Error(`${topologyToolName}: no node ${JSON.stringify(args.nodeId)} is registered in this network`)
      }
      return Promise.resolve(readTopology(state, authority.self, maxTopologyNodes, focus))
    },
    presentCall: (args: TopologyArgs): ToolCallView => ({
      card: 'generic', title: `${topologyToolName}: ${args.nodeId ?? 'the whole tree'}`, rawInput: args.nodeId ?? '',
    }),
    presentResult: () => presentResult(),
  }))
  ctx.tools.register(defineTool({
    name: relationToolName,
    sdk: { module: 'network', name: relationToolName === 'network_relation' ? 'relation' : relationToolName },
    description: RELATION_DESCRIPTION,
    parameters: {
      operation: { type: 'string', required: true, enum: [...RELATION_OPERATIONS], description: 'The relation operation to submit.' },
      admissionId: { type: 'string', description: 'admission.withdraw: the open admission to close.' },
      edgeId: { type: 'string', description: 'edge.detach or admission.readmit: the relation to end or to readmit.' },
      nodeId: { type: 'string', description: 'node.destroy: the node to destroy.' },
      endpointId: { type: 'string', description: 'endpoint.register or endpoint.release: the business address, as a bare origin or instance:<uuid>.' },
      instanceId: { type: 'string', description: 'endpoint.register: the registered node that serves an origin address; omit for this instance.' },
      basis: { type: 'string', description: 'admission.changeMode or admission.readmit: the id of the rule this instance acts under.' },
      rule: {
        type: 'object',
        additionalProperties: false,
        description: 'For admission.changeMode: the allowing rule that decides future admissions in its scope.',
        properties: {
          ruleId: { type: 'string', required: true, description: 'A fresh lowercase UUID for the rule.' },
          holder: { type: 'string', required: true, description: 'The node that may act under the rule.' },
          actions: { type: 'array', required: true, items: { type: 'string' }, description: 'The actions the rule allows, for example child.create or rest.call.' },
          targets: {
            type: 'array', required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, description: 'node, subtree, host, or endpoint.' },
                id: { type: 'string', required: true },
              },
            },
            description: 'The objects the rule allows the actions on.',
          },
          mode: { type: 'string', required: true, description: 'delegated or individual.' },
          maxChildren: { type: 'integer', description: 'Upper bound on the holder\'s not-ended direct edges.' },
          validUntil: { type: 'integer', required: true, description: 'Unix milliseconds; the rule is effective while now is below it.' },
          redelegable: { type: 'boolean', required: true, description: 'Whether the holder may issue rules of its own under this one.' },
        },
      },
      existing: { type: 'array', items: { type: 'string' }, description: 'admission.changeMode: the open admissions this instance takes over as their decider.' },
      reason: { type: 'string', description: 'Short audit reason (at most 512 characters).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          committed: { type: 'boolean', required: true },
          operation: { type: 'string', required: true },
          opId: { type: 'string' },
          revision: { type: 'integer' },
          affectedIds: { type: 'array', items: { type: 'string' } },
          reason: { type: 'string' },
          detail: { type: 'string' },
          retry: { type: 'string' },
        },
      },
      render: (_args: RelationArgs, value: RelationValue): ContentBlock[] => [{ type: 'text', text: renderRelation(value) }],
    },
    async execute(args: RelationArgs): Promise<RelationValue> {
      const authority = authorityOf(ctx, relationToolName)
      const operation = operationOf(args)
      let answer: NetworkApplyResult
      try {
        answer = await authority.command(operation)
      } catch (error) {
        // The authority raises its own refusals, an unreachable root among them, as a NetworkError; anything else propagates.
        if (error instanceof NetworkError) throw new Error(`${relationToolName}: ${error.reason} — ${error.detail}`)
        throw error as Error
      }
      if (!answer.ok) {
        return {
          committed: false, operation: args.operation,
          reason: answer.rejection.reason, detail: answer.rejection.detail, retry: answer.rejection.retry,
        }
      }
      return {
        committed: true, operation: args.operation, opId: answer.receipt.opId,
        revision: answer.receipt.revision, affectedIds: [...answer.receipt.affectedIds],
      }
    },
    presentCall: args => presentRelationCall(args),
    presentResult: () => presentResult(),
  }))
}
