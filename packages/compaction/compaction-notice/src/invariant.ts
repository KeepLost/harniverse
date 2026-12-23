/** Package-owned durable compaction-notice invariants. @module @deepseek-ai/dsh-compaction-notice/invariant */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent, SessionEventMap } from '@deepseek-ai/dsh-session'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type {} from '@deepseek-ai/dsh-compaction'

const PACKAGE_NAME = '@deepseek-ai/dsh-compaction-notice'
const SOURCE = '@deepseek-ai/dsh-compaction-notice'

/** Cordis companion plugin name. */
export const name = 'compaction-notice-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/** What the log before a notice establishes about it. */
interface NoticeTrace {
  /** Whether a compaction has committed in this log. */
  compacted: boolean
  /** Tool calls the open step still owes a result. */
  owed: Set<SessionEventMap['tool/call']['callId']>
}

/** Whether a recorded number is a whole non-negative token count. */
function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Validate one owned notice against the log before it: it records the size it
 * states, follows the compaction it reports, and stands in no step that still
 * owes a tool result.
 */
function validateNotice(trace: NoticeTrace, event: SessionEvent<'user/message'>, fail: InvariantFailure): void {
  const source = event.data.source as {
    plugin?: unknown
    form?: unknown
    usedTokens?: unknown
    contextWindow?: unknown
  }
  if (source.plugin !== SOURCE || source.form !== 'system-injection') return
  const advertised = source.contextWindow
  if (!isTokenCount(source.usedTokens) || (advertised !== undefined && !(isTokenCount(advertised) && advertised > 0))) {
    fail('an owned compaction notice must record a whole non-negative context size and, when known, a whole positive context window')
  }
  if (!trace.compacted) fail('an owned compaction notice must follow a committed compaction')
  if (trace.owed.size > 0) fail('an owned compaction notice must not stand between a tool call and its result')
}

/** Carry one event into the trace, validating the notices it holds. */
function fold(trace: NoticeTrace, event: SessionEvent, fail: InvariantFailure): void {
  switch (event.type) {
    case 'compaction/end':
      if (event.data.error === undefined) trace.compacted = true
      return
    case 'step/end':
      trace.owed.clear()
      return
    case 'tool/call':
      trace.owed.add(event.data.callId)
      return
    case 'tool/result':
      trace.owed.delete(event.data.message.source.callId)
      return
    case 'user/message':
      validateNotice(trace, event, fail)
      return
    default:
      return
  }
}

/* jscpd:ignore-start -- package companions share replay and dispatch plumbing */
/** Install validation for loaded, seeded, and newly appended owned notices. */
const install: InvariantInstaller = Object.assign((ctx: Context, fail: InvariantFailure) => {
  const traces = new WeakMap<Session, NoticeTrace>()
  const traceFor = (session: Session): NoticeTrace => {
    let trace = traces.get(session)
    if (trace === undefined) {
      // A restored window may open between a compaction and its notice.
      trace = { compacted: session.firstResidentSeq > 0, owed: new Set() }
      traces.set(session, trace)
      for (const event of session.events) fold(trace, event, fail)
    }
    return trace
  }

  for (const session of ctx.sessions.list()) traceFor(session)
  ctx.on('session/created', (session: Session) => {
    traceFor(session)
  }, { global: true })
  ctx.on('internal/dispatch', (_mode: unknown, eventName: string, args: unknown[]) => {
    if (eventName !== 'session/event') return
    const [session, event] = args as [Session, SessionEvent]
    fold(traceFor(session), event, fail)
  }, { global: true })
}, { inject: ['sessions'] })
/* jscpd:ignore-end */

/**
 * Register the compaction-notice invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
