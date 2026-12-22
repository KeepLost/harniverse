/**
 * Tool operation orchestration over session-query service capabilities.
 *
 * @module @deepseek-ai/dsh-tool-session-query/operations
 */

import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  isCompactionSummaryEvent,
  isCompactionSummaryType,
  SessionQueryError,
  type SessionCompactionRound,
  type SessionEventSearchHit,
  type SessionEventSearchPage,
  type SessionRecord,
  type SessionResultFilter,
  type SessionSearchCursor,
  type SessionSearchHit,
  type SessionSearchPage,
} from '@deepseek-ai/dsh-session-query'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { toolInput } from './input.ts'
import type { SessionInspectArgs, SessionSearchArgs } from './input.ts'
import { presentation } from './presentation.ts'
import { serviceBoundary } from './service-boundary.ts'
import { workspaceAccess } from './workspace-access.ts'

interface SessionTargetArgs {
  session_id?: string
}

interface EventTargetArgs extends SessionTargetArgs {
  seq: number
}

interface EventReadArgs extends EventTargetArgs {
  before?: number
  after?: number
}

interface MessageTailArgs extends SessionTargetArgs {
  limit?: number
}

type LogTailArgs = MessageTailArgs

interface SearchCollection<T> {
  readonly items: T[]
  readonly capped: boolean
}

/** Inline facts about the compaction rounds one result mentions, keyed by summary seq. */
type RoundIndex = ReadonlyMap<number, SessionCompactionRound>

function hasSeveralTerms(query: string): boolean {
  return query.trim().split(/\s+/u).filter(Boolean).length > 1
}

/**
 * Collect the rounds behind the `compaction/summary` hits of one result. A
 * result that mentions no summary never reads the log for rounds.
 * @param ctx - context carrying the session-query service.
 * @param signal - caller cancellation.
 * @param sessionId - session whose rounds are read.
 * @param hits - hits about to be rendered.
 * @returns committed and pending rounds keyed by their summary seq.
 */
async function roundsFor(
  ctx: Context,
  signal: AbortSignal,
  sessionId: SessionId,
  hits: readonly Pick<SessionEventSearchHit, 'type'>[],
): Promise<RoundIndex> {
  if (!hits.some(hit => isCompactionSummaryType(hit.type))) return new Map()
  const rounds = await serviceBoundary.call(ctx, signal, 'compaction rounds', () =>
    ctx.sessionQuery.readCompactionRounds(sessionId, signal))
  return new Map(rounds.map(round => [round.seq, round]))
}

async function executeSessionSearch(
  ctx: Context,
  args: SessionSearchArgs,
  exec: ToolRunContext,
  maxResults: number,
): Promise<string> {
  const caller = workspaceAccess.callerOf(exec)
  const sessionIds = toolInput.materializeSessionIds(args.session_ids, caller.id)
  toolInput.assertSearchCombination(args, sessionIds)
  const scoped: SessionSearchArgs = { ...args, ...sessionIds === undefined ? {} : { session_ids: sessionIds } }
  // One explicit target narrows the call to that session's matching events;
  // several ids, a title, or no terms keep the per-session reading.
  const onlyTarget = sessionIds?.length === 1 ? sessionIds[0] : undefined
  if (onlyTarget !== undefined) {
    return executeOneSessionContentSearch(ctx, args, exec, maxResults, caller, SessionId(onlyTarget))
  }
  if (args.query === undefined) return executeSessionDiscovery(ctx, scoped, exec, maxResults)
  const query = toolInput.normalizeQuery(args.query)
  const sessionFilters = toolInput.buildSessionFilters(scoped)
  const eventFilters = toolInput.buildEventFilters({
    seqFrom: args.event_seq_from,
    seqTo: args.event_seq_to,
    timeFrom: args.event_time_from,
    timeTo: args.event_time_to,
    eventTypes: args.event_types,
    surfaces: args.event_surfaces,
  })
  if (!await appendParentFilter(ctx, caller, scoped, sessionFilters, exec.signal)) {
    return presentation.formatEmptySessionSearch()
  }
  const search = (
    match: 'all' | 'any',
    cursor: SessionSearchCursor | undefined,
    limit: number,
  ): Promise<SessionSearchPage<SessionSearchHit>> =>
    serviceBoundary.call(ctx, exec.signal, 'session search', () =>
      ctx.sessionQuery.searchSessions({
        query,
        sessionFilters,
        eventFilters,
        limit,
        ...cursor === undefined ? {} : { cursor },
        ...match === 'any' ? { match } : {},
      }, { signal: exec.signal }))
  let callerMatches = 0
  const outsideCaller = (hit: SessionSearchHit): boolean => {
    if (hit.header.id !== caller.id) return true
    callerMatches += 1
    return false
  }
  let partial = false
  let collected = await collectPages(maxResults, exec.signal, (cursor, limit) => search('all', cursor, limit), outsideCaller)
  if (collected.items.length === 0 && callerMatches === 0 && hasSeveralTerms(query)) {
    // No event outside this session holds every term: rank the events that
    // hold some of them rather than answer nothing.
    collected = await collectPages(maxResults, exec.signal, (cursor, limit) => search('any', cursor, limit), outsideCaller)
    partial = collected.items.length > 0
  }
  if (collected.items.length === 0) {
    return callerMatches > 0 ? presentation.formatCurrentSessionOnly() : presentation.formatEmptySessionSearch()
  }

  const parentIds = collected.items
    .map(hit => hit.header.parentSession)
    .filter((id): id is SessionId => id !== undefined)
  const authorizedParents = await workspaceAccess.authorizeSessionIds(ctx, caller, parentIds, exec.signal)
  const titles = await workspaceAccess.readTitles(
    ctx,
    caller,
    collected.items.map(hit => hit.header.id),
    exec.signal,
  )
  return presentation.formatSessionSearch(collected, titles, authorizedParents, { partial })
}

/** List sessions by current title, creation time, or activity window without a content match. */
async function executeSessionDiscovery(
  ctx: Context,
  args: SessionSearchArgs,
  exec: ToolRunContext,
  maxResults: number,
): Promise<string> {
  const caller = workspaceAccess.callerOf(exec)
  const title = args.title === undefined ? undefined : toolInput.normalizeQuery(args.title)
  const sessionFilters = toolInput.buildSessionFilters(args)
  const activity = toolInput.buildActivityRange(args)
  if (!await appendParentFilter(ctx, caller, args, sessionFilters, exec.signal)) {
    return presentation.formatEmptySessionFind()
  }
  const collected = await collectPages(
    maxResults,
    exec.signal,
    (cursor, limit) => serviceBoundary.call(ctx, exec.signal, 'session find', () =>
      ctx.sessionQuery.findSessions({
        ...title === undefined ? {} : { title },
        sessionFilters,
        ...activity === undefined ? {} : { activity },
        limit,
        ...cursor === undefined ? {} : { cursor },
      }, { signal: exec.signal })),
    () => true,
  )
  return presentation.formatSessionFind(collected)
}

async function executeOneSessionContentSearch(
  ctx: Context,
  args: SessionSearchArgs,
  exec: ToolRunContext,
  maxResults: number,
  caller: ReturnType<typeof workspaceAccess.callerOf>,
  sessionId: SessionId,
): Promise<string> {
  await workspaceAccess.authorizeTarget(ctx, caller, sessionId, exec.signal)
  const query = args.query === undefined ? undefined : toolInput.normalizeQuery(args.query)
  const range = toolInput.sequenceRange(args.event_seq_from, args.event_seq_to)
  if (sessionId === caller.id) {
    const stepStart = caller.events.findLast(event => event.type === 'step/start')
    if (stepStart === undefined) {
      throw new HarnessError(
        'current-session search requires an active step boundary',
        'SESSION_QUERY_TOOL_NO_CURRENT_STEP',
      )
    }
    range.to = Math.min(range.to ?? Number.MAX_SAFE_INTEGER, stepStart.seq - 1)
  }
  const title = await workspaceAccess.readTitle(ctx, caller, sessionId, exec.signal)
  if (range.from !== undefined && range.to !== undefined && range.from > range.to) {
    return presentation.formatEventSearch(sessionId, title, { items: [], capped: false })
  }
  const filters = toolInput.buildEventFilters({
    seqFrom: range.from,
    seqTo: range.to,
    timeFrom: args.event_time_from,
    timeTo: args.event_time_to,
    eventTypes: args.event_types,
    surfaces: args.event_surfaces,
  })
  if (query === undefined) {
    // No terms: list the session's events that pass the filters, oldest first.
    const documents = await serviceBoundary.call(ctx, exec.signal, 'event listing', () =>
      ctx.sessionQuery.filterEvents(sessionId, filters))
    const hits = documents.slice(0, maxResults).map(document => ({
      sessionId,
      seq: document.seq,
      type: document.type,
      time: document.time,
      surface: document.surface,
      snippet: document.text,
    }))
    const rounds = await roundsFor(ctx, exec.signal, sessionId, hits)
    return presentation.formatEventSearch(sessionId, title,
      { items: hits, capped: documents.length > maxResults }, { listing: true, rounds })
  }
  const search = (
    match: 'all' | 'any',
    cursor: SessionSearchCursor | undefined,
    limit: number,
  ): Promise<SessionEventSearchPage> =>
    serviceBoundary.call(ctx, exec.signal, 'event search', () =>
      ctx.sessionQuery.searchEvents({
        sessionId,
        query,
        filters,
        limit,
        ...cursor === undefined ? {} : { cursor },
        ...match === 'any' ? { match } : {},
      }, { signal: exec.signal }))
  const observe = (page: SessionEventSearchPage): SessionEventSearchPage => {
    workspaceAccess.assertObservedTargetAuthorized(caller, sessionId, page.session)
    return page
  }
  let partial = false
  let collected = await collectPages(maxResults, exec.signal, async (cursor, limit) => observe(await search('all', cursor, limit)), () => true)
  if (collected.items.length === 0 && hasSeveralTerms(query)) {
    collected = await collectPages(maxResults, exec.signal, async (cursor, limit) => observe(await search('any', cursor, limit)), () => true)
    partial = collected.items.length > 0
  }
  const rounds = await roundsFor(ctx, exec.signal, sessionId, collected.items)
  return presentation.formatEventSearch(sessionId, title, collected, { partial, rounds })
}

async function executeSessionTrace(
  ctx: Context,
  args: SessionTargetArgs,
  exec: ToolRunContext,
): Promise<string> {
  const caller = workspaceAccess.callerOf(exec)
  const sessionId = workspaceAccess.targetId(args, caller)
  await workspaceAccess.authorizeTarget(ctx, caller, sessionId, exec.signal)
  const trace = await serviceBoundary.call(ctx, exec.signal, 'session lineage trace', () =>
    ctx.sessionQuery.traceSession(sessionId, exec.signal))
  workspaceAccess.assertObservedTargetAuthorized(caller, sessionId, trace.target.header)

  // Authorization is id-possession, not workspace membership, so every traced
  // ancestor is visible; only an incomplete trace marks a boundary.
  const ancestors: SessionRecord[] = [...trace.ancestors]
  const ancestorBoundary = !trace.complete
  const descendants = workspaceAccess.authorizeDescendants(trace.descendants, caller)
  const visibleIds = [
    trace.target.header.id,
    ...ancestors.map(record => record.header.id),
    ...workspaceAccess.descendantIds(descendants),
  ]
  const titles = await workspaceAccess.readTitles(ctx, caller, visibleIds, exec.signal)
  return presentation.formatSessionTrace(trace, ancestors, ancestorBoundary, descendants, titles)
}

async function executeEventTrace(
  ctx: Context,
  args: EventTargetArgs,
  exec: ToolRunContext,
): Promise<string> {
  toolInput.assertNonNegativeSafeInteger('seq', args.seq)
  const caller = workspaceAccess.callerOf(exec)
  const sessionId = workspaceAccess.targetId(args, caller)
  await workspaceAccess.authorizeTarget(ctx, caller, sessionId, exec.signal)
  const trace = await serviceBoundary.call(ctx, exec.signal, 'event trace', () =>
    ctx.sessionQuery.traceEvent({ sessionId, seq: args.seq }, exec.signal))
  workspaceAccess.assertObservedTargetAuthorized(caller, sessionId, trace.session)
  const title = await workspaceAccess.readTitle(ctx, caller, sessionId, exec.signal)
  return presentation.formatEventTrace(sessionId, title, trace)
}

async function executeEventRead(
  ctx: Context,
  args: EventReadArgs,
  exec: ToolRunContext,
): Promise<string> {
  toolInput.assertNonNegativeSafeInteger('seq', args.seq)
  if (args.before !== undefined) toolInput.assertNonNegativeSafeInteger('before', args.before)
  if (args.after !== undefined) toolInput.assertNonNegativeSafeInteger('after', args.after)
  const caller = workspaceAccess.callerOf(exec)
  const sessionId = workspaceAccess.targetId(args, caller)
  await workspaceAccess.authorizeTarget(ctx, caller, sessionId, exec.signal)
  const window = await serviceBoundary.call(ctx, exec.signal, 'event read', () =>
    ctx.sessionQuery.readEvent({
      sessionId,
      seq: args.seq,
      ...args.before === undefined ? {} : { before: args.before },
      ...args.after === undefined ? {} : { after: args.after },
    }, exec.signal))
  workspaceAccess.assertObservedTargetAuthorized(caller, sessionId, window.session)
  const title = await workspaceAccess.readTitle(ctx, caller, sessionId, exec.signal)
  // A summary read alone renders as text and round facts; a window keeps
  // every event raw so the window reads as one shape.
  const rounds: SessionCompactionRound[] = isCompactionSummaryEvent(window.target) && window.events.length === 1
    ? [...await serviceBoundary.call(ctx, exec.signal, 'compaction rounds', () =>
      ctx.sessionQuery.readCompactionRounds(sessionId, exec.signal))]
    : []
  return presentation.formatEventRead(sessionId, title, window, rounds)
}

async function executeSessionStatus(
  ctx: Context,
  args: SessionTargetArgs,
  exec: ToolRunContext,
): Promise<string> {
  const caller = workspaceAccess.callerOf(exec)
  const sessionId = workspaceAccess.targetId(args, caller)
  await workspaceAccess.authorizeTarget(ctx, caller, sessionId, exec.signal)
  const status = await serviceBoundary.call(ctx, exec.signal, 'session status', () =>
    ctx.sessionQuery.readRuntimeStatus(sessionId, exec.signal))
  workspaceAccess.assertObservedTargetAuthorized(caller, sessionId, status.header)
  return presentation.formatSessionStatus(status)
}

/** Dispatch the unified inspection view without resuming a cold Session. */
async function executeSessionInspect(
  ctx: Context,
  args: SessionInspectArgs,
  exec: ToolRunContext,
  defaultMessageLimit: number,
  defaultLogLimit: number,
  maxLimit: number,
): Promise<string> {
  switch (args.view) {
    case 'summary':
      return executeSessionStatus(ctx, args, exec)
    case 'messages':
      return executeMessageTail(ctx, args, exec, defaultMessageLimit, maxLimit)
    case 'history':
      return executeLogTail(ctx, args, exec, defaultLogLimit, maxLimit)
    case 'lineage':
      return args.seq === undefined
        ? executeSessionTrace(ctx, args, exec)
        : executeEventTrace(ctx, {
          ...args.session_id === undefined ? {} : { session_id: args.session_id },
          seq: args.seq,
        }, exec)
    case 'event':
      if (args.seq === undefined) {
        throw new SessionQueryError('session_inspect event view requires seq', 'SESSION_QUERY_INVALID_FILTER')
      }
      return executeEventRead(ctx, {
        ...args.session_id === undefined ? {} : { session_id: args.session_id },
        seq: args.seq,
        ...args.before === undefined ? {} : { before: args.before },
        ...args.after === undefined ? {} : { after: args.after },
      }, exec)
    default:
      return assertNeverInspectView(args.view)
  }
}

function assertNeverInspectView(value: never): never {
  throw new SessionQueryError(`unsupported session_inspect view ${String(value)}`, 'SESSION_QUERY_INVALID_FILTER')
}

async function executeMessageTail(
  ctx: Context,
  args: MessageTailArgs,
  exec: ToolRunContext,
  defaultLimit: number,
  maxLimit: number,
): Promise<string> {
  const caller = workspaceAccess.callerOf(exec)
  const sessionId = workspaceAccess.targetId(args, caller)
  await workspaceAccess.authorizeTarget(ctx, caller, sessionId, exec.signal)
  const limit = args.limit ?? defaultLimit
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) {
    throw new SessionQueryError(
      `message tail limit must be between 1 and ${maxLimit}`,
      'SESSION_QUERY_INVALID_LIMIT',
    )
  }
  const tail = await serviceBoundary.call(ctx, exec.signal, 'session message tail', () =>
    ctx.sessionQuery.readMessageTail(sessionId, limit, exec.signal))
  workspaceAccess.assertObservedTargetAuthorized(caller, sessionId, tail.session)
  return presentation.formatMessageTail(tail)
}

async function executeLogTail(
  ctx: Context,
  args: LogTailArgs,
  exec: ToolRunContext,
  defaultLimit: number,
  maxLimit: number,
): Promise<string> {
  const caller = workspaceAccess.callerOf(exec)
  const sessionId = workspaceAccess.targetId(args, caller)
  await workspaceAccess.authorizeTarget(ctx, caller, sessionId, exec.signal)
  const limit = args.limit ?? defaultLimit
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLimit) {
    throw new SessionQueryError(
      `log tail limit must be between 1 and ${maxLimit}`,
      'SESSION_QUERY_INVALID_LIMIT',
    )
  }
  const tail = await serviceBoundary.call(ctx, exec.signal, 'session log tail', () =>
    ctx.sessionQuery.readLogTail(sessionId, limit, exec.signal))
  workspaceAccess.assertObservedTargetAuthorized(caller, sessionId, tail.session)
  return presentation.formatLogTail(tail)
}

async function appendParentFilter(
  ctx: Context,
  caller: ReturnType<typeof workspaceAccess.callerOf>,
  args: Pick<SessionSearchArgs, 'parent_session_ids' | 'include_root_sessions'>,
  sessionFilters: SessionResultFilter[],
  signal: AbortSignal,
): Promise<boolean> {
  const requestedParentIds = toolInput.materializeParentSessionIds(args.parent_session_ids, caller.id)
  if (requestedParentIds === undefined && args.include_root_sessions !== true) return true
  const authorizedParentIds = requestedParentIds === undefined
    ? new Set<SessionId>()
    : await workspaceAccess.authorizeSessionIds(ctx, caller, requestedParentIds, signal)
  const parentValues: Array<SessionId | null> = requestedParentIds
    ?.filter(id => authorizedParentIds.has(id)) ?? []
  if (args.include_root_sessions === true) parentValues.push(null)
  if (parentValues.length === 0) return false
  sessionFilters.push({ kind: 'parent', values: parentValues })
  return true
}

/**
 * Collect up to `maxResults` accepted items.
 *
 * Every page asks for the whole remaining budget, so a result set that fits
 * the budget arrives in one page instead of one provider round per default
 * page. A provider whose page ceiling is lower rejects that first page with
 * `SESSION_QUERY_INVALID_LIMIT`; the page is then requested again at half the
 * size until the provider accepts one, and later pages keep the accepted size
 * so their cursors stay bound to the same request.
 */
async function collectPages<T>(
  maxResults: number,
  signal: AbortSignal,
  request: (
    cursor: SessionSearchCursor | undefined,
    limit: number,
  ) => Promise<{
    readonly items: readonly T[]
    readonly nextCursor?: SessionSearchCursor
  }>,
  accept: (item: T) => boolean,
): Promise<SearchCollection<T>> {
  const items: T[] = []
  const seen = new Set<SessionSearchCursor>()
  let cursor: SessionSearchCursor | undefined
  let limit = maxResults
  while (true) {
    signal.throwIfAborted()
    let page: Awaited<ReturnType<typeof request>>
    try {
      page = await request(cursor, limit)
    } catch (error: unknown) {
      if (
        cursor === undefined
        && limit > 1
        && error instanceof SessionQueryError
        && error.code === 'SESSION_QUERY_INVALID_LIMIT'
      ) {
        limit = Math.max(1, Math.floor(limit / 2))
        continue
      }
      throw error
    }
    signal.throwIfAborted()
    for (const item of page.items) {
      if (!accept(item)) continue
      if (items.length === maxResults) {
        return { items, capped: true }
      }
      items.push(item)
    }
    if (page.nextCursor === undefined) return { items, capped: false }
    if (seen.has(page.nextCursor)) {
      throw new SessionQueryError(
        'session-search provider repeated a continuation cursor',
        'SESSION_QUERY_INVALID_CURSOR',
      )
    }
    seen.add(page.nextCursor)
    cursor = page.nextCursor
  }
}

/** Public session-query operations and the exact-read helpers used by unified inspection. */
export const operations = {
  executeSessionSearch,

  executeSessionTrace,
  executeEventTrace,
  executeEventRead,
  executeSessionStatus,
  executeSessionInspect,
  executeMessageTail,
  executeLogTail,
}
