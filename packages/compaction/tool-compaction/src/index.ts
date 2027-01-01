/**
 * Model-facing request for proactive compaction of older conversation history.
 * @module @deepseek-ai/dsh-tool-compaction
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  isCompactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '@deepseek-ai/dsh-compaction'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import { deriveEventMessage, type Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-compaction'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'tool-compaction'
/** Capability services required by this model-facing consumer. */
export const inject = ['tools', 'compaction', 'tokenMeter']

const TEXT_OUTPUT = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

const PARAMETERS = {
  reason: {
    type: 'string' as const,
    description: 'Briefly explain why older context can be condensed now. Required unless outline is true.',
  },
  from: {
    type: 'number' as const,
    description: 'First position to compact, as an outline lists them: 1-based from the oldest retained message. Provide from and to together; omit both to let policy choose the span.',
  },
  to: {
    type: 'number' as const,
    description: 'Last position to compact, inclusive. The span must end before the current turn; boundaries snap to keep tool calls paired.',
  },
  outline: {
    type: 'boolean' as const,
    description: 'Set to list the compactable positions by their opening messages instead of compacting. Read it before choosing from and to; positions shift after every compaction.',
  },
} as const

/** One resolved explicit span in surface-sequence and position terms. */
interface ResolvedSpan {
  readonly start: number
  readonly end: number
  /** 1-based position of {@link start} among the closed-turn messages. */
  readonly startPosition: number
  /** 1-based position of {@link end} among the closed-turn messages. */
  readonly endPosition: number
  /** Positions dropped from the span by boundary snapping. */
  readonly snapped: number
}

/** What one run of compactable positions starts with. */
type OutlineKind = 'user' | 'compaction checkpoint' | 'system message' | 'assistant' | 'tool result'

/** One run of compactable positions that ends before the next user-role message. */
interface OutlineRow {
  /** First position of the run, 1-based. */
  readonly from: number
  /** Last position of the run, inclusive. */
  readonly to: number
  /** What the run starts with. */
  readonly kind: OutlineKind
  /** Opening words of the run's first message, for the model to recognize it. */
  readonly excerpt: string
}

/** The positions an explicit span can address, grouped by their opening messages. */
interface CompactionOutline {
  /** Number of compactable positions. */
  readonly positions: number
  /** Runs in position order. */
  readonly rows: readonly OutlineRow[]
}

/** Opening characters one outline row quotes. */
const OUTLINE_EXCERPT_CHARS = 80

/** Surface nodes of the closed turns, in the order positions count them. */
function closedTurnNodes(session: Session): number[] {
  const closedEnd = session.latestEvent(['turn/end'])?.seq ?? -1
  return session.surface.nodes.filter(seq => seq <= closedEnd)
}

function outlineKind(message: Message | null): OutlineKind {
  // Only an assistant message derives to nothing: empty content that exists
  // to host a step's usage.
  if (message === null) return 'assistant'
  if (message.role === 'assistant') return 'assistant'
  // A tool result is a user-role message whose source is the call it answers.
  if (message.source.kind === 'tool') return 'tool result'
  if (message.source.kind === 'user') return 'user'
  return isCompactCheckpointSource(message.source) ? 'compaction checkpoint' : 'system message'
}

function excerptOf(message: Message | null): string {
  const text = message?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(' ') ?? ''
  const characters = Array.from(text.replaceAll(/\s+/gu, ' ').trim())
  if (characters.length === 0) return '(no text)'
  return characters.length <= OUTLINE_EXCERPT_CHARS ? characters.join('') : `${characters.slice(0, OUTLINE_EXCERPT_CHARS).join('')}…`
}

/**
 * Group the closed-turn positions by the message each run starts with. Every
 * user-role message starts a run; assistant and tool messages join the run
 * before them, so one row reads as "this message and what followed it".
 * @param session - session whose surface positions are outlined.
 * @returns the runs in position order, or the reason no position is compactable.
 */
function compactionOutline(session: Session): CompactionOutline | { error: string } {
  const closed = closedTurnNodes(session)
  if (closed.length === 0) return { error: 'No closed-turn history is available to compact yet.' }
  const rows: OutlineRow[] = []
  closed.forEach((seq, index) => {
    const event = session.eventAt(seq)
    /* v8 ignore next -- a surface node always names an appended event */
    const message = event === undefined ? null : deriveEventMessage(event)
    const kind = outlineKind(message)
    const previous = rows.at(-1)
    // A tool result or assistant message continues its turn's run; anything
    // else opens the next one.
    if (previous !== undefined && (kind === 'assistant' || kind === 'tool result')) {
      rows[rows.length - 1] = { ...previous, to: index + 1 }
      return
    }
    rows.push({ from: index + 1, to: index + 1, kind, excerpt: excerptOf(message) })
  })
  return { positions: closed.length, rows }
}

function renderOutline(outline: CompactionOutline): string {
  const width = String(outline.positions).length
  const line = (row: OutlineRow): string => {
    const range = row.from === row.to ? String(row.from) : `${row.from}–${row.to}`
    return `${range.padStart(width * 2 + 1)}  ${row.kind}: "${row.excerpt}"`
  }
  return [
    `Compactable positions 1–${outline.positions} in closed turns; the open turn is excluded. Pass a span as from and to.`,
    ...outline.rows.map(line),
    'Positions stay valid until the next compaction or context reset.',
  ].join('\n')
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

/**
 * Resolve requested 1-based positions against the closed-turn surface.
 * Boundaries snap so no tool call is split from its result; a span that
 * empties out or reaches into the open turn is rejected with the usable cap.
 * @param session - session whose surface positions are addressed.
 * @param from - requested first position, 1-based.
 * @param to - requested last position, inclusive.
 * @returns the resolved span, or a human-readable rejection reason.
 * @internal
 */
export function resolveSpan(session: Session, from: number, to: number): ResolvedSpan | { error: string } {
  const closed = closedTurnNodes(session)
  if (closed.length === 0) {
    return { error: 'No closed-turn history is available to compact yet.' }
  }
  if (!isPositiveInteger(from) || !isPositiveInteger(to)) {
    return { error: 'context_compact from/to must be positive whole positions.' }
  }
  if (to < from) return { error: 'context_compact from must not exceed to.' }
  if (from > closed.length) {
    return { error: `context_compact positions must stay within the ${closed.length} closed-turn messages.` }
  }
  let start = from - 1
  let end = Math.min(to, closed.length) - 1
  const requested = end - start + 1
  // A cut entering the span must not orphan a call whose result would be
  // shadowed; advancing the start keeps such pairs whole on the kept side.
  // oxlint-disable-next-line typescript/no-non-null-assertion -- start <= end bounds the index
  while (start <= end && !toolPairingBalancedBefore(session, closed[start]!)) start += 1
  // A cut leaving the span must not orphan a call whose result stays kept;
  // shrinking the end keeps such pairs whole on the tail side.
  while (start <= end) {
    // oxlint-disable-next-line typescript/no-non-null-assertion -- end + 1 <= closed.length bounds the index
    const entering = end + 1 < closed.length ? closed[end + 1]! : undefined
    const balanced = entering === undefined
      // oxlint-disable-next-line typescript/no-non-null-assertion -- start <= end bounds the index
      ? toolPairingBalancedAfter(session, closed[end]!)
      : toolPairingBalancedBefore(session, entering)
    if (balanced) break
    end -= 1
  }
  if (start > end) {
    return { error: 'The requested span collapses after keeping tool calls paired; choose a wider span.' }
  }
  return {
    // oxlint-disable-next-line typescript/no-non-null-assertion -- start <= end bounds the index
    start: closed[start]!,
    // oxlint-disable-next-line typescript/no-non-null-assertion -- start <= end bounds the index
    end: closed[end]!,
    startPosition: start + 1,
    endPosition: end + 1,
    snapped: requested - (end - start + 1),
  }
}

/** Arguments of one compaction request, validated before it is queued or run. */
interface CompactionRequest {
  readonly reason?: string
  readonly from?: number
  readonly to?: number
}

/** Compaction requests programs submitted, by agent; each runs once at that agent's next request boundary. */
const queued = new WeakMap<Agent, CompactionRequest[]>()

/** Validate a span request the way the direct path does, before anything is queued. */
function validateRequest(args: CompactionRequest): string | undefined {
  const reason = args.reason?.trim() ?? ''
  if (reason.length === 0) return 'context_compact reason must not be empty'
  if ((args.from === undefined) !== (args.to === undefined)) return 'context_compact from and to must be provided together.'
  return undefined
}

/**
 * Run one validated request against the agent's history.
 * @returns The report the model reads.
 */
async function compact(ctx: Context, agent: Agent, args: CompactionRequest, signal: AbortSignal): Promise<string> {
  if (args.from === undefined && args.to === undefined) {
    const result = await ctx.compaction.compactIfNeeded(agent, 'agent-request', signal)
    return result === null
      ? 'No compactable older history is available yet.'
      : `Compacted ${result.shadowedSeqs.length} older history items (~${result.shadowedTokenCount} tokens) while retaining recent context.`
  }
  const resolved = resolveSpan(agent.session, args.from as number, args.to as number)
  if ('error' in resolved) return resolved.error
  const result = await ctx.compaction.compactRegion(resolved.start, resolved.end, agent, signal)
  const retained = ctx.tokenMeter.measure(agent.session).totalTokens
  return `Compacted positions ${resolved.startPosition}–${resolved.endPosition} `
    + `(${result.shadowedSeqs.length} history items, ~${result.shadowedTokenCount} tokens); `
    + `retained context is ~${retained} tokens`
    + (resolved.snapped > 0 ? ` (${resolved.snapped} snapped position(s); boundaries keep tool calls paired)` : '')
    + '. Positions shift after a compaction; read a new outline before the next explicit span.'
}

/** Register the active-agent compaction tool. */
export function apply(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'context_compact',
    sdk: {
      module: 'compaction',
      guide: 'Queues a compaction of older history and returns a string reporting what it did. '
        + 'From inside a program the request is accepted now and runs before the next model request; its report arrives then. '
        + '`outline: true` lists the compactable positions instead of compacting: read it before choosing `from` and `to`, which shift after every compaction.',
    },
    description: 'Compact older conversation history while retaining recent context, replacing the compacted messages with a summary. Use after detailed prior context is no longer needed. Without from and to, policy keeps a recent tail and compacts everything before it; pass outline: true first to choose a span yourself. From inside a program the request is accepted now and runs before the next model request; its report arrives then.',
    parameters: PARAMETERS,
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('context_compact requires an active agent session')
      if (args.outline === true) {
        if (args.from !== undefined || args.to !== undefined) {
          throw new TypeError('context_compact outline lists positions and takes no from or to')
        }
        const outline = compactionOutline(exec.agent.session)
        return 'error' in outline ? outline.error : renderOutline(outline)
      }
      const invalid = validateRequest(args)
      if (invalid !== undefined) throw new TypeError(invalid)
      if (exec.parent === undefined) return await compact(ctx, exec.agent, args, exec.signal)
      // Inside a program the request cannot run now: the program's own result
      // and sub-calls must settle first. A session on a tool plan queues it
      // for the next request boundary; any other composition keeps refusing.
      if (ctx.tools.selection(exec.agent) === undefined) throw new Error('context_compact cannot run inside another tool')
      const requests = queued.get(exec.agent) ?? []
      requests.push({
        reason: args.reason as string,
        ...args.from === undefined ? {} : { from: args.from },
        ...args.to === undefined ? {} : { to: args.to },
      })
      queued.set(exec.agent, requests)
      return 'Compaction requested. It runs before the next model request; the report arrives with that request.'
    },
  }))

  // The one boundary where restructuring the conversation is safe: the outer
  // program and its sub-calls have settled, and no request is in flight.
  ctx.on('agent/request', async ({ agent, signal }, next) => {
    const proposed = await next()
    const requests = queued.get(agent)
    if (requests === undefined || requests.length === 0) return proposed
    queued.delete(agent)
    for (const args of requests) {
      signal.throwIfAborted()
      let report: string
      try {
        report = await compact(ctx, agent, args, signal)
      } catch (error: unknown) {
        if (signal.aborted) throw error
        report = `Compaction request failed: ${error instanceof Error ? error.message : String(error)}`
      }
      agent.inject(createUserMessage({
        content: [{ type: 'text', text: `<system-reminder>\ncontext_compact: ${report}\n</system-reminder>` }],
        source: { kind: 'plugin', plugin: name },
      }))
    }
    return proposed
  })
}
