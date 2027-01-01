/**
 * Model-facing session-history search and read tools with id-bound observations.
 *
 * @module @deepseek-ai/dsh-tool-session-query
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { toolInput } from './input.ts'
import { operations } from './operations.ts'
import { presentation } from './presentation.ts'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'tool-session-query'

/** Capability services required by the model-facing consumer. */
export const inject = ['tools', 'systemPrompt', 'sessionQuery']

/** Default maximum number of authorized discovery/search hits returned by one call. */
export const DEFAULT_MAX_SEARCH_RESULTS = 100

/** Default cooperative deadline for indexed discovery or full-text search. */
export const DEFAULT_SEARCH_TIMEOUT_MS = 30_000
/** Default finalized-message count returned by the `session_inspect` messages view. */
export const DEFAULT_MESSAGE_TAIL_LIMIT = 10
/** Hard model-facing finalized-message limit for one inspection. */
export const MAX_MESSAGE_TAIL_LIMIT = 50
/** Default complete raw-event count returned by the `session_inspect` history view. */
export const DEFAULT_LOG_TAIL_LIMIT = 20
/** Hard model-facing complete raw-event limit for one inspection. */
export const MAX_LOG_TAIL_LIMIT = 50

/** Deployment-owned discovery/search count, timeout, and tail bounds. */
export interface Config {
  /** Maximum authorized hits returned by one discovery/search call. Defaults to 100. */
  maxSearchResults?: number
  /** Cooperative indexed discovery/search deadline in milliseconds. Defaults to 30000. */
  searchTimeoutMs?: number
  /** Default number of finalized messages returned by the session_inspect messages view. */
  messageTailLimit?: number
  /** Default number of complete raw events returned by the session_inspect history view. */
  logTailLimit?: number
}

/** Schemastery config for Loader defaults and generated configuration docs. */
export const Config: z<Config> = z.object({
  maxSearchResults: z.number().step(1).min(1).default(DEFAULT_MAX_SEARCH_RESULTS),
  searchTimeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_SEARCH_TIMEOUT_MS),
  messageTailLimit: z.number().step(1).min(1).max(MAX_MESSAGE_TAIL_LIMIT).default(DEFAULT_MESSAGE_TAIL_LIMIT),
  logTailLimit: z.number().step(1).min(1).max(MAX_LOG_TAIL_LIMIT).default(DEFAULT_LOG_TAIL_LIMIT),
})

interface ResolvedConfig {
  readonly maxSearchResults: number
  readonly searchTimeoutMs: number
  readonly messageTailLimit: number
  readonly logTailLimit: number
}

const TEXT_OUTPUT = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

const PROMPT_TEXT =
  'Session research: session_search finds prior sessions and their events. '
  + 'With query it searches content and returns each session\'s strongest matching event with seq and snippet. Write the query as plain words in any language: a session matches when its events hold any of them, the sessions holding more of them rank first, and the words may sit in different events of one session. Sub-word CJK terms and camel-case identifier parts match, and compacted turns remain searchable. '
  + 'Pass exactly one session_ids entry — the literal "current" names this session — to list every matching event of that one session instead; the current session stops before the active step. '
  + 'With that one session, omit query to list its events by event_types, sequence, or time: event_types ["compaction/summary"] lists each compaction round with the span it covers. '
  + 'Pass title instead of query, or neither, to list sessions by current title, creation time, or activity window; that listing returns session metadata only. '
  + 'Read one session with session_inspect: summary status; messages (the current folded view — compacted turns are absent); history (complete raw events, compacted originals included); one event, where a compaction summary renders as its text and round; or lineage, which names the round that replaced an event. '
  + 'Use session_message to continue a known ordinary session; inbox acceptance does not mean completion. '
  + 'Subagents are read-only here: list them with session_search parent_session_ids ["current"], read one with session_inspect, '
  + 'and act on one only with subagent_message and subagent_interrupt. Results are cursor-free.'

/** Register search and unified inspection tools with shared guidance. */
export function apply(ctx: Context, config: Config): void {
  const resolved = resolveConfig(config)
  ctx.systemPrompt.section({
    name: 'tool:session-query',
    order: 113,
    tools: ['session_search', 'session_inspect', 'session_message'],
    text: PROMPT_TEXT,
  })

  ctx.tools.register(defineTool({
    name: 'session_search',
    sdk: {
      module: 'sessions', name: 'search',
      overview: 'For decisions in other conversations, search their history and inspect matching sessions.',
    },
    description: 'Search session content and return each session\'s strongest matching event with seq and snippet. Write the query as plain words in any language: a session matches when its events hold any of them, sessions holding more of them rank first, and the words may sit in different events of that session. Pass exactly one session_ids entry ("current" names this session) to return every matching event in that session instead, the current session up to the previous step; with that one session, omit query to list events by type, sequence, or time. Pass title, or neither, to list sessions by current title, creation time, or activity window instead; parent_session_ids ["current"] lists the sessions whose direct parent is this one. Compacted turns stay searchable; CJK sub-words and camel-case identifier parts match.',
    parameters: toolInput.sessionSearchParameters,
    output: TEXT_OUTPUT,
    timeoutMs: resolved.searchTimeoutMs,
    execute: (args, exec) => operations.executeSessionSearch(ctx, args, exec, resolved.maxSearchResults),
    presentCall: presentation.presentSessionSearchCall,
  }))

  ctx.tools.register(defineTool({
    name: 'session_inspect',
    sdk: { module: 'sessions', name: 'inspect' },
    description: 'Read one authorized session through a unified view: summary status, folded messages, raw history, one event, or lineage. Compacted turns are absent from the messages view — read history or lineage for them. A compaction summary read on its own renders as its text and the span it covers. Never resumes a cold session.',
    parameters: toolInput.sessionInspectParameters,
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: (args, exec) => operations.executeSessionInspect(
      ctx,
      args,
      exec,
      resolved.messageTailLimit,
      resolved.logTailLimit,
      MAX_LOG_TAIL_LIMIT,
    ),
    presentCall: args => presentation.presentSessionTargetCall(`Inspect ${args.view}`, args),
  }))

}

function resolveConfig(config: Config): ResolvedConfig {
  const maxSearchResults = config.maxSearchResults ?? DEFAULT_MAX_SEARCH_RESULTS
  const searchTimeoutMs = config.searchTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS
  if (!Number.isSafeInteger(maxSearchResults) || maxSearchResults < 1) {
    throw new TypeError('tool-session-query: maxSearchResults must be a positive safe integer')
  }
  if (!Number.isInteger(searchTimeoutMs) || searchTimeoutMs < 1 || searchTimeoutMs > MAX_TIMER_DELAY_MS) {
    throw new TypeError(
      `tool-session-query: searchTimeoutMs must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}`,
    )
  }
  const messageTailLimit = config.messageTailLimit ?? DEFAULT_MESSAGE_TAIL_LIMIT
  if (!Number.isSafeInteger(messageTailLimit) || messageTailLimit < 1 || messageTailLimit > MAX_MESSAGE_TAIL_LIMIT) {
    throw new TypeError(`tool-session-query: messageTailLimit must be between 1 and ${MAX_MESSAGE_TAIL_LIMIT}`)
  }
  const logTailLimit = config.logTailLimit ?? DEFAULT_LOG_TAIL_LIMIT
  if (!Number.isSafeInteger(logTailLimit) || logTailLimit < 1 || logTailLimit > MAX_LOG_TAIL_LIMIT) {
    throw new TypeError(`tool-session-query: logTailLimit must be between 1 and ${MAX_LOG_TAIL_LIMIT}`)
  }
  return { maxSearchResults, searchTimeoutMs, messageTailLimit, logTailLimit }
}
