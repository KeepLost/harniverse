import type { Context } from '@deepseek-ai/cordis'
import type {
  ConversationMatch, ConversationNodeContext, ConversationNodeDefinition,
  RunningToolCall, ToolCallBlock, ToolResultNode,
} from '@deepseek-ai/dsh-client-runtime/client'
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-tools/types'
import type { ChatNode, ToolChatData } from '../contract/chat-nodes.ts'
import { CHAT_SYNTHETIC_SEQ_OFFSETS, chatNode, contextLocation } from './common.ts'

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ChatNodeDataMap {
    /** Root Tool lifecycle with recursively nested subcalls. */
    'tool-call': ToolChatData
  }
}

const MAX_DEPTH = 256

interface ToolState {
  readonly root: ToolCallBlock
  /** Dispatch edges accumulated by incremental updates. */
  calls: DispatchTree
}

/**
 * Nested dispatch edges, keyed by parent then child call id and mutated in
 * place; the Assembler does not judge publication by State reference
 * ([rationale](../../../../../../.agents/notes/implemented/bug-fix/2026-11-29-code-dispatch-fold-quadratic.md)).
 * Published Tool call blocks carry their own arrays and never alias this tree.
 */
interface DispatchTree {
  /** Children of each parent, in first-attachment order. */
  children: Map<string, Map<string, ToolCallBlock>>
  parents: Map<string, string>
}

function emptyDispatchTree(): DispatchTree {
  return { children: new Map(), parents: new Map() }
}

interface ProjectedBlockCache {
  readonly children: readonly ToolCallBlock[]
  readonly interruptionSeq: number | undefined
  readonly interruptionTime: number | undefined
  readonly value: ToolCallBlock
}

const projectedBlocks = new WeakMap<ToolCallBlock, ProjectedBlockCache>()

function jsonArguments(value: unknown): string {
  return JSON.stringify(value)
}

function rootCall(match: ConversationMatch): RunningToolCall {
  const event = match.event
  if (event.type === 'assistant/chunk') {
    const chunk = event.data.chunk
    if (chunk.type !== 'tool-call-delta' || !chunk.name) throw new Error('tool preparation requires a named call delta')
    return {
      phase: 'preparing',
      callId: String(chunk.id), name: chunk.name,
      turn: event.data.turn, step: event.data.step, time: event.time,
      argsRaw: '',
      callView: null,
      subCalls: [],
    }
  }
  if (match.event.type !== 'tool/call') throw new Error('tool-call start requires tool/call')
  return {
    phase: 'start',
    callId: String(match.event.data.callId),
    name: match.event.data.name,
    argsRaw: match.event.data.arguments,
    turn: match.event.data.turn,
    step: match.event.data.step,
    time: match.event.time,
    callView: match.view?.for === 'call' ? match.view.view : null,
    subCalls: [],
  }
}

function rootResult(match: ConversationMatch, previous?: RunningToolCall): ToolResultNode | undefined {
  if (match.event.type !== 'tool/result') return undefined
  const result = match.event.data.message.content[0]
  return {
    kind: 'tool-result',
    seq: match.event.seq,
    time: match.event.time,
    callId: String(match.event.data.message.source.callId),
    call: previous === undefined ? null : { name: previous.name, argsRaw: previous.argsRaw },
    callTime: previous?.time ?? null,
    content: result.content,
    isError: result.isError === true,
    ...match.event.data.error === undefined ? {} : { error: match.event.data.error },
    meta: match.event.data.meta,
    ...match.event.data.artifact === undefined ? {} : { artifact: match.event.data.artifact },
    callView: previous?.callView ?? null,
    resultView: match.view?.for === 'result' ? match.view.view : null,
    subCalls: [],
  }
}

interface DispatchData {
  readonly parentCallId: string
  readonly subCallId: string
  readonly name: string
  readonly arguments: unknown
  readonly isError?: boolean
  readonly content?: ToolResultNode['content']
}

function childCall(match: ConversationMatch, data: DispatchData): RunningToolCall {
  return {
    phase: 'start',
    callId: data.subCallId,
    name: data.name,
    argsRaw: jsonArguments(data.arguments),
    turn: locationTurn(match),
    step: locationStep(match),
    time: match.event.time,
    callView: null,
    subCalls: [],
  }
}

function childResult(match: ConversationMatch, data: DispatchData, previous?: ToolCallBlock): ToolResultNode {
  return {
    kind: 'tool-result',
    seq: match.event.seq,
    time: match.event.time,
    callId: data.subCallId,
    call: { name: data.name, argsRaw: jsonArguments(data.arguments) },
    callTime: previous?.time ?? null,
    content: data.content ?? [],
    isError: data.isError === true,
    callView: null,
    resultView: null,
    subCalls: [],
  }
}

function locationTurn(match: ConversationMatch): number {
  return match.location.kind === 'step' || match.location.kind === 'turn' ? match.location.turn.turn : 0
}

function locationStep(match: ConversationMatch): number {
  return match.location.kind === 'step' ? match.location.step.step : 0
}

function acceptsEdge(state: ToolState, parent: string, child: string): boolean {
  if (parent === child || state.calls.parents.has(child)) return false
  let cursor: string | undefined = parent
  let parentDepth = 0
  const ancestors = new Set<string>()
  while (cursor !== undefined) {
    if (cursor === child || ancestors.has(cursor)) return false
    ancestors.add(cursor)
    parentDepth++
    cursor = state.calls.parents.get(cursor)
  }
  const pending = [{ callId: child, depth: 1 }]
  const descendants = new Set<string>()
  let subtreeDepth = 0
  for (const candidate of pending) {
    if (descendants.has(candidate.callId)) return false
    descendants.add(candidate.callId)
    subtreeDepth = Math.max(subtreeDepth, candidate.depth)
    for (const nested of state.calls.children.get(candidate.callId)?.values() ?? []) {
      pending.push({ callId: nested.callId, depth: candidate.depth + 1 })
    }
  }
  return parentDepth + subtreeDepth <= MAX_DEPTH
}

function updateDispatch(state: ToolState, match: ConversationMatch): ToolState {
  const event = match.event
  if (event.type !== 'tool/code-dispatch-start' && event.type !== 'tool/code-dispatch') return state
  const data = event.data
  const parentCallId = String(data.parentCallId)
  const subCallId = String(data.subCallId)
  const previous = state.calls.children.get(parentCallId)?.get(subCallId)
  if (event.type === 'tool/code-dispatch-start') {
    if (previous !== undefined || !acceptsEdge(state, parentCallId, subCallId)) return state
    attachChild(state.calls, parentCallId, childCall(match, data))
    return state
  }
  if (previous === undefined && !acceptsEdge(state, parentCallId, subCallId)) return state
  attachChild(state.calls, parentCallId, childResult(match, data, previous))
  return state
}

/** Record one child under its parent, keeping first-attachment order on replacement. */
function attachChild(calls: DispatchTree, parentCallId: string, child: ToolCallBlock): void {
  let siblings = calls.children.get(parentCallId)
  if (siblings === undefined) {
    siblings = new Map()
    calls.children.set(parentCallId, siblings)
  }
  siblings.set(child.callId, child)
  calls.parents.set(child.callId, parentCallId)
}

function projectBlock(
  block: ToolCallBlock,
  state: ToolState,
  interruptedAt: { seq: number; time: number } | undefined,
  visited = new Set<string>(),
  depth = 1,
): ToolCallBlock {
  // A preparing call has no dispatched material to project; it can only be
  // promoted or hidden, never folded into an interrupted result.
  if (!('kind' in block) && block.phase === 'preparing') return block
  if (visited.has(block.callId) || depth > MAX_DEPTH) return { ...block, subCalls: [] }
  const nextVisited = new Set(visited)
  nextVisited.add(block.callId)
  const attached = state.calls.children.get(block.callId)
  const children = (attached === undefined ? block.subCalls : [...attached.values()])
    .map(child => projectBlock(child, state, interruptedAt, nextVisited, depth + 1))
  const interruptionSeq = 'kind' in block ? undefined : interruptedAt?.seq
  const interruptionTime = 'kind' in block ? undefined : interruptedAt?.time
  const cached = projectedBlocks.get(block)
  if (cached !== undefined
    && cached.interruptionSeq === interruptionSeq
    && cached.interruptionTime === interruptionTime
    && sameReferences(cached.children, children)) {
    return cached.value
  }
  const projected: ToolCallBlock = 'kind' in block || interruptedAt === undefined
    ? sameReferences(block.subCalls, children) ? block : { ...block, subCalls: children }
    : {
      kind: 'tool-result',
      seq: interruptedAt.seq + CHAT_SYNTHETIC_SEQ_OFFSETS.interruptedFollowup,
      time: interruptedAt.time,
      callId: block.callId,
      call: { name: block.name, argsRaw: block.argsRaw },
      callTime: block.time,
      content: [],
      isError: true,
      error: { name: 'Interrupted', code: 'interrupted' },
      callView: block.callView,
      resultView: null,
      subCalls: children,
    }
  projectedBlocks.set(block, { children, interruptionSeq, interruptionTime, value: projected })
  return projected
}

function sameReferences<T>(left: readonly T[], right: readonly T[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function interruption(context: ConversationNodeContext<ToolState>): { seq: number; time: number } | undefined {
  const location = context.start?.location
  if (location?.kind === 'step' && location.step.status === 'closed') return location.step.end
  if ((location?.kind === 'step' || location?.kind === 'turn') && location.turn.status === 'closed') {
    return location.turn.end
  }
  return undefined
}

function fallbackState(context: ConversationNodeContext<ToolState>): ToolState | undefined {
  const match = context.matches.find(candidate => candidate.event.type === 'tool/result')
  const root = match === undefined ? undefined : rootResult(match)
  if (root === undefined) return undefined
  let state: ToolState = { root, calls: emptyDispatchTree() }
  for (const candidate of context.matches) state = updateDispatch(state, candidate)
  return state
}

/** Root Tool preparation, dispatch, result, and nested Code Dispatch calls. */
export const toolDefinition: ConversationNodeDefinition<ToolState> = {
  kind: 'tool-call',
  target: 'chat',
  match: (event) => {
    if (event.type === 'assistant/chunk') {
      const chunk = event.data.chunk
      return chunk.type === 'tool-call-delta' && chunk.name
        ? { id: String(chunk.id), role: 'start' } : null
    }
    if (event.type === 'tool/call') return { id: String(event.data.callId), role: 'start' }
    if (event.type === 'tool/result' && isAppendSurfaceEvent(event)) {
      return { id: String(event.data.message.source.callId), role: 'update' }
    }
    if (event.type === 'tool/code-dispatch-start' || event.type === 'tool/code-dispatch') {
      const rootCallId: unknown = event.data.rootCallId
      return typeof rootCallId === 'string' && rootCallId !== ''
        ? { id: rootCallId, role: 'update' }
        : null
    }
    return null
  },
  start: (_context, match) => ({ root: rootCall(match), calls: emptyDispatchTree() }),
  update: (context, match) => {
    // tool/call promotes a preparation: the dispatched arguments and render
    // intent replace the streamed prefix wholesale.
    if (match.event.type === 'tool/call') return { ...context.state, root: rootCall(match) }
    if (match.event.type === 'tool/result') {
      const root = context.state.root
      const running = !('kind' in root) && root.phase !== 'preparing' ? root : undefined
      const result = rootResult(match, running)
      return result === undefined ? context.state : { ...context.state, root: result }
    }
    return updateDispatch(context.state, match)
  },
  publication: match => match.event.type === 'assistant/chunk' ? 'animation-frame' : 'immediate',
  buildViewNode: (context) => {
    const current = context.current.get('chat') as ChatNode<'tool-call'> | null | undefined
    const state = context.state ?? fallbackState(context)
    if (state === undefined) return null
    const interruptedAt = interruption(context)
    const projected = projectBlock(state.root, state, interruptedAt)
    const anchor = context.start?.event.seq
      ?? ('kind' in state.root ? state.root.seq : context.matches[0]?.event.seq ?? 0)
    // A preparation interrupted before dispatch has no durable story: the
    // step's own interruption evidence covers it, so the node hides.
    const preparing = !('kind' in projected) && projected.phase === 'preparing'
    const visibility = preparing && interruptedAt !== undefined ? 'hidden' : 'visible'
    const location = contextLocation(context)
    const data = current?.data.root === projected ? current.data : { root: projected } satisfies ToolChatData
    if (current?.data === data && current.anchorSeq === anchor
      && current.visibility === visibility && current.location === location) return current
    return chatNode(context, 'tool-call', anchor, data, { visibility, location })
  },
}

/**
 * Register the root Tool lifecycle and nested-subcall contribution.
 * @param ctx - owning UI Conversation context.
 */
export function registerToolConversationNode(ctx: Context): void {
  ctx.conversationEvents.register(toolDefinition)
}
