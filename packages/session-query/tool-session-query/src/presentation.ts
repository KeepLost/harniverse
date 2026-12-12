/**
 * Model text rendering and generic tool-call presentation.
 *
 * @module @deepseek-ai/dsh-tool-session-query/presentation
 */

import {
  type SessionCompactionRound,
  type SessionEventSearchHit,
  type SessionEventTraceObservation,
  type SessionEventWindow,
  type SessionFindHit,
  type SessionLineageTrace,
  type SessionLogTail,
  type SessionMessageTail,
  type SessionRuntimeStatus,
  type SessionRecord,
  type SessionSearchHit,
} from '@deepseek-ai/dsh-session-query'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { GenericCallView } from '@deepseek-ai/dsh-tools'
import { workspaceAccess } from './workspace-access.ts'

type TitleView = Awaited<ReturnType<typeof workspaceAccess.readTitle>>
type CompleteTitleMap = Awaited<ReturnType<typeof workspaceAccess.readTitles>>
type AuthorizedDescendants = ReturnType<typeof workspaceAccess.authorizeDescendants>

interface SearchCollection<T> {
  readonly items: T[]
  readonly capped: boolean
}

interface SessionSearchCallArgs {
  readonly query?: string
  readonly title?: string
  readonly session_ids?: readonly string[]
}

/** How one event listing or search result was matched and what rounds it mentions. */
interface EventSearchRendering {
  /** The result ranks events that hold some query terms because none holds all. */
  readonly partial?: boolean
  /** The result lists events by filters instead of matching terms. */
  readonly listing?: boolean
  /** Compaction rounds keyed by their summary seq. */
  readonly rounds?: ReadonlyMap<number, SessionCompactionRound>
}

interface SessionTargetCallArgs {
  readonly session_id?: string
}

/** Render a cross-session content search that returned at least one session outside the caller. */
function formatSessionSearch(
  collected: SearchCollection<SessionSearchHit>,
  titles: CompleteTitleMap,
  authorizedParents: ReadonlySet<SessionId>,
  rendering: { readonly partial?: boolean } = {},
): string {
  const lines = [`Session search results (${collected.items.length}):`]
  if (rendering.partial === true) lines.push('', PARTIAL_MATCH_NOTE)
  for (const [index, hit] of collected.items.entries()) {
    const parent = hit.header.parentSession === undefined
      ? 'root'
      : authorizedParents.has(hit.header.parentSession)
        ? hit.header.parentSession
        : '[unresolved parent]'
    const availability = [
      hit.live ? 'live' : undefined,
      hit.persisted ? 'persisted' : undefined,
    ].filter((value): value is string => value !== undefined).join(', ') || 'unavailable'
    lines.push(
      '',
      `${index + 1}. Session ${hit.header.id} — ${workspaceAccess.titleText(titles.get(hit.header.id))}`,
      `   Created: ${formatTime(hit.header.createdAt)}`,
      `   Parent: ${parent}`,
      `   Availability: ${availability}`,
      `   Best match: seq ${hit.bestMatch.seq} | ${hit.bestMatch.type} | ${hit.bestMatch.surface} | ${formatTime(hit.bestMatch.time)}`,
      `   Snippet: ${hit.bestMatch.snippet}`,
    )
  }
  if (collected.capped) {
    lines.push('', 'Result cap reached. Narrow the query or add filters to find additional matches.')
  }
  return lines.join('\n')
}

function formatSessionFind(collected: SearchCollection<SessionFindHit>): string {
  if (collected.items.length === 0) return formatEmptySessionFind()
  const lines = [`Session find results (${collected.items.length}):`]
  for (const [index, hit] of collected.items.entries()) {
    lines.push(
      '',
      `${index + 1}. Session ${hit.header.id}`,
      `   Current title: ${hit.title ?? '(untitled)'}`,
      `   Created: ${formatTime(hit.header.createdAt)}`,
      `   Latest activity: ${hit.latestActivityAt === null ? 'none' : formatTime(hit.latestActivityAt)}`,
      `   Matched activity: ${hit.matchedActivityAt === undefined ? 'not filtered' : formatTime(hit.matchedActivityAt)}`,
      `   Availability: ${availabilityText(hit)}`,
    )
  }
  if (collected.capped) {
    lines.push('', 'Result cap reached. Narrow the title or time filters to find additional sessions.')
  }
  return lines.join('\n')
}

function formatEmptySessionFind(): string {
  return 'No sessions found for the requested discovery filters.'
}

function formatEmptySessionSearch(): string {
  return 'No prior session matches found.'
}

function formatCurrentSessionOnly(): string {
  return 'Matches were found only in the current session. Pass session_ids: ["current"] to list its matching events.'
}

/** Said once above a result whose events hold some, not all, of the query terms. */
const PARTIAL_MATCH_NOTE = 'No event contains every term of the query; these partial matches rank by how many terms each event holds.'

/** Longest excerpt one listed event shows, in code points; a matched search keeps its provider snippet. */
const LISTING_SNIPPET_CHARS = 240

function listingSnippet(text: string): string {
  const characters = Array.from(text.replaceAll(/\s+/gu, ' ').trim())
  return characters.length <= LISTING_SNIPPET_CHARS ? characters.join('') : `${characters.slice(0, LISTING_SNIPPET_CHARS).join('')}…`
}

function formatRound(round: SessionCompactionRound): string {
  const folded = round.parentSeqs.length === 0
    ? ''
    : `; folds in earlier round${round.parentSeqs.length === 1 ? '' : 's'} at seq ${round.parentSeqs.join(', ')}`
  const committed = round.checkpointSeq === undefined ? '; not committed yet' : ''
  return `   Compaction round: covers seq ${round.start}–${round.end} (~${round.tokenCount} tokens)${folded}${committed}`
}

function formatEventSearch(
  sessionId: SessionId,
  title: TitleView,
  collected: SearchCollection<SessionEventSearchHit>,
  rendering: EventSearchRendering = {},
): string {
  const lines = [`Session ${sessionId} — ${workspaceAccess.titleText(title)}`]
  const listing = rendering.listing === true
  if (collected.items.length === 0) {
    lines.push('', listing ? 'No events matched the filters.' : 'No prior event matches found.')
    return lines.join('\n')
  }
  lines.push('', listing ? `Listed events (${collected.items.length}):` : `Event search results (${collected.items.length}):`)
  if (rendering.partial === true) lines.push(PARTIAL_MATCH_NOTE)
  for (const [index, hit] of collected.items.entries()) {
    lines.push(
      `${index + 1}. seq ${hit.seq} | ${hit.type} | ${hit.surface} | ${formatTime(hit.time)}`,
    )
    const round = rendering.rounds?.get(hit.seq)
    if (round !== undefined) lines.push(formatRound(round))
    lines.push(`   ${listing ? 'Text' : 'Snippet'}: ${listing ? listingSnippet(hit.snippet) : hit.snippet}`)
  }
  if (collected.capped) {
    lines.push('', 'Result cap reached. Narrow the query or add filters to find additional matches.')
  }
  return lines.join('\n')
}

function formatSessionTrace(
  trace: SessionLineageTrace,
  ancestors: readonly SessionRecord[],
  ancestorBoundary: boolean,
  descendants: AuthorizedDescendants,
  titles: CompleteTitleMap,
): string {
  const lines = [
    `Session ${trace.target.header.id} — ${workspaceAccess.titleText(titles.get(trace.target.header.id))}`,
    `Created: ${formatTime(trace.target.header.createdAt)}`,
    `Availability: ${availabilityText(trace.target)}`,
    '',
    'Ancestors (nearest first):',
  ]
  if (ancestors.length === 0 && !ancestorBoundary) lines.push('- none (target is a root session)')
  for (const record of ancestors) {
    lines.push(`- ${record.header.id} — ${workspaceAccess.titleText(titles.get(record.header.id))} | ${formatTime(record.header.createdAt)} | ${availabilityText(record)}`)
  }
  if (ancestorBoundary) lines.push('- [unresolved parent boundary]')
  lines.push('', 'Descendants:')
  if (descendants.length === 0) lines.push('- none')
  else renderDescendants(lines, descendants, titles)
  return lines.join('\n')
}

function renderDescendants(
  lines: string[],
  nodes: AuthorizedDescendants,
  titles: CompleteTitleMap,
): void {
  for (const { node, depth } of workspaceAccess.visitDescendants(nodes)) {
    const indent = '  '.repeat(depth)
    const id = node.record.header.id
    lines.push(`${indent}- ${id} — ${workspaceAccess.titleText(titles.get(id))} | ${formatTime(node.record.header.createdAt)} | ${availabilityText(node.record)}`)
  }
}

function formatEventTrace(
  sessionId: SessionId,
  title: TitleView,
  trace: SessionEventTraceObservation,
): string {
  return [
    `Session ${sessionId} — ${workspaceAccess.titleText(title)}`,
    `Target: seq ${trace.target.seq} | ${trace.target.type} | ${trace.target.surface} | ${formatTime(trace.target.time)}`,
    `Replaced by: ${trace.replacedBy ?? 'none'}`,
    `Replacement chain: ${seqList(trace.replacementChain)}`,
    `Events replaced by target: ${seqList(trace.replacedEventSeqs)}`,
    `Events cited directly as sources: ${seqList(trace.sourceEventSeqs)}`,
    `Direct derived events: ${seqList(trace.derivedEventSeqs)}`,
  ].join('\n')
}

function formatCompactionRound(
  sessionId: SessionId,
  title: TitleView,
  round: SessionCompactionRound,
): string {
  const parents = round.parentSeqs.length === 0
    ? 'It folds in no earlier round.'
    : `It folds in earlier round${round.parentSeqs.length === 1 ? '' : 's'} at seq ${round.parentSeqs.join(', ')}.`
  const committed = round.checkpointSeq === undefined
    ? 'This round has not committed yet.'
    : `session_inspect view=lineage seq=${round.checkpointSeq} lists every event it covers.`
  return [
    `Session ${sessionId} — ${workspaceAccess.titleText(title)}`,
    `Compaction summary at seq ${round.seq} (${round.provider}/${round.model}).`,
    `It covers seq ${round.start}–${round.end}: ${round.replacedEventSeqs.length} events, ~${round.tokenCount} tokens. ${parents}`,
    committed,
    '',
    round.text.length === 0 ? '(empty summary)' : round.text,
  ].join('\n')
}

function formatEventRead(
  sessionId: SessionId,
  title: TitleView,
  window: SessionEventWindow,
  rounds: readonly SessionCompactionRound[] = [],
): string {
  // One summary read on its own renders as text and facts; any other event or
  // a context window stays complete raw JSON.
  const round = window.events.length === 1 ? rounds.find(candidate => candidate.seq === window.target.seq) : undefined
  if (round !== undefined) return formatCompactionRound(sessionId, title, round)
  return [
    `Session ${sessionId} — ${workspaceAccess.titleText(title)}`,
    `Target event seq: ${window.target.seq}`,
    `Raw log window (${window.events.length}) | seq ${window.startSeq}-${window.endSeq}:`,
    '```json',
    JSON.stringify(window.events, null, 2),
    '```',
  ].join('\n')
}

function formatSessionStatus(status: SessionRuntimeStatus): string {
  const availability = availabilityText(status)
  return [
    `Session ${status.header.id}`,
    `Availability: ${availability}`,
    `Loaded: ${status.loaded ? 'yes' : 'no'}`,
    `Running: ${status.running ? 'yes' : 'no'}`,
    `Last observed seq: ${status.lastSeq ?? 'none'}`,
  ].join('\n')
}

function formatMessageTail(tail: SessionMessageTail): string {
  const lines = [
    `Session ${tail.session.id}`,
    `Observed through seq: ${tail.capturedThroughSeq ?? 'none'}`,
    `Latest messages (${tail.messages.length}):`,
  ]
  for (const [index, item] of tail.messages.entries()) {
    lines.push('', `${index + 1}. seq ${item.seq} | ${formatTime(item.time)}`, '```json', JSON.stringify(item.message, null, 2), '```')
  }
  if (tail.truncated) lines.push('', 'Older messages were omitted by the requested limit.')
  if (tail.messages.length === 0) lines.push('', 'No finalized messages found.')
  return lines.join('\n')
}

function formatLogTail(tail: SessionLogTail): string {
  const lines = [
    `Session ${tail.session.id}`,
    `Observed through seq: ${tail.capturedThroughSeq ?? 'none'}`,
    `Raw log tail (${tail.events.length}):`,
    '```json',
    JSON.stringify(tail.events, null, 2),
    '```',
  ]
  if (tail.truncated) lines.push('', 'Older raw events were omitted by the requested limit.')
  return lines.join('\n')
}

function availabilityText(record: SessionRecord): string {
  return [
    record.live ? 'live' : undefined,
    record.persisted ? 'persisted' : undefined,
  ].filter((value): value is string => value !== undefined).join(', ') || 'unavailable'
}

function seqList(values: readonly number[]): string {
  return values.length === 0 ? 'none' : values.join(', ')
}

function formatTime(value: number): string {
  return new Date(value).toISOString()
}

function presentSessionSearchCall(args: SessionSearchCallArgs): GenericCallView {
  const rawInput = args.query ?? args.title ?? ''
  const single = args.session_ids?.length === 1 ? args.session_ids[0] : undefined
  if (single !== undefined) {
    return args.query === undefined
      ? { card: 'generic', kind: 'search', title: `List events in session ${single}`, rawInput }
      : { card: 'generic', kind: 'search', title: `Search every event in session ${single}`, rawInput }
  }
  return args.query === undefined
    ? { card: 'generic', kind: 'search', title: 'Find prior sessions', rawInput }
    : { card: 'generic', kind: 'search', title: 'Search prior sessions', rawInput }
}

function presentSessionTargetCall(action: string, args: SessionTargetCallArgs): GenericCallView {
  return {
    card: 'generic',
    kind: 'read',
    title: args.session_id === undefined ? `${action} current session` : `${action} session ${args.session_id}`,
    ...args.session_id === undefined ? {} : { rawInput: args.session_id },
  }
}

/** Text output and call-card presentation for every session-query tool. */
export const presentation = {
  formatSessionFind,
  formatEmptySessionFind,
  formatCurrentSessionOnly,
  formatSessionSearch,
  formatEmptySessionSearch,
  formatEventSearch,
  formatSessionTrace,
  formatEventTrace,
  formatEventRead,
  formatSessionStatus,
  formatMessageTail,
  formatLogTail,
  presentSessionSearchCall,
  presentSessionTargetCall,
}
