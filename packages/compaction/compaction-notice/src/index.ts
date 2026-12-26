/**
 * A model-facing notice after every committed compaction: the context the
 * compaction left, the window the route advertised, and the share of it used.
 *
 * @module @deepseek-ai/dsh-compaction-notice
 */

import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-token-meter'

export const name = 'compaction-notice'
export const inject = ['tokenMeter']

const SOURCE = '@deepseek-ai/dsh-compaction-notice'

/** The source a notice carries: the context it measured beside the window the route advertised. */
interface NoticeSource {
  readonly kind: 'plugin'
  readonly plugin: string
  readonly form: 'system-injection'
  /** Estimated tokens of the context right after the compaction. */
  readonly usedTokens: number
  /** The context window the route advertised, when it advertised one. */
  readonly contextWindow?: number
}

/** Group a token count by thousands so it reads at a glance. */
function formatTokens(tokens: number): string {
  return String(tokens).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/**
 * Render the notice: the fact of the compaction, the context it left, the
 * window the route advertised, and the share of that window used. It advises
 * nothing; the count is taken at the compaction, before any later context is
 * added, and the text says so.
 * @param usedTokens - estimated tokens of the context right after the compaction.
 * @param contextWindow - advertised maximum combined request and response tokens.
 * @returns the one-paragraph notice.
 */
function noticeText(usedTokens: number, contextWindow: number | undefined): string {
  const limit = contextWindow === undefined
    ? 'Context window limit: not known.'
    : `Context window limit: ${formatTokens(contextWindow)} tokens, ${((usedTokens / contextWindow) * 100).toFixed(1)}% used.`
  return 'System notice, not a user message, injected automatically by the system: this conversation was just compacted. '
    + `Context after compaction: ~${formatTokens(usedTokens)} tokens, excluding what the system injects after this message. `
    + limit
}

/**
 * Whether the open step still owes a tool result. Nothing may stand between a
 * tool call and its results, so a step that is running tools takes its notice
 * only once it has ended.
 * @param session - the session whose log is visited from its newest `step/start`.
 * @returns whether the open step owes a tool result.
 */
function stepOwesToolResult(session: Session): boolean {
  const open = session.latestEvent(['step/start'])
  if (open === undefined) return false
  const step = { open: true, owed: 0 }
  session.readEvents(open.seq + 1, session.seq, (event) => {
    if (event.type === 'step/end') step.open = false
    else if (event.type === 'tool/call') step.owed += 1
    else if (event.type === 'tool/result' && event.surfaceOp === 'append') step.owed -= 1
  })
  return step.open && step.owed > 0
}

/**
 * Record one notice on the surface once the event's publication has returned:
 * a session observer cannot append while the event is being published.
 * @param ctx - context carrying the logger for a refused append.
 * @param session - session whose surface takes the notice.
 * @param message - the notice to append.
 */
function appendNotice(ctx: Context, session: Session, message: UserMessage): void {
  queueMicrotask(() => {
    try {
      session.append('user/message', message, { surfaceOp: 'append' })
    } catch (error: unknown) {
      ctx.logger.warn(`compaction-notice: could not record the notice: ${String(error)}`)
    }
  })
}

/**
 * Record one notice after every committed compaction, whatever triggered it.
 * The notice lands on the surface right after the compaction, so the next
 * request carries it before the context the system re-adds afterwards.
 * @param ctx - root context carrying the token meter.
 */
export function apply(ctx: Context): void {
  // A notice measured while the open step owes a tool result waits for that step to end.
  const owed = new WeakMap<Session, UserMessage>()
  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (event.type === 'step/end') {
      const message = owed.get(session)
      if (message === undefined) return
      owed.delete(session)
      appendNotice(ctx, session, message)
      return
    }
    if (event.type !== 'compaction/end' || event.data.error !== undefined) return
    const usedTokens = ctx.tokenMeter.measure(session).totalTokens
    const contextWindow = session.requestContext()?.contextWindow
    const source: NoticeSource = {
      kind: 'plugin',
      plugin: SOURCE,
      form: 'system-injection',
      usedTokens,
      ...contextWindow === undefined ? {} : { contextWindow },
    }
    const message = createUserMessage({
      content: [{ type: 'text', text: noticeText(usedTokens, contextWindow) }],
      source,
    })
    if (stepOwesToolResult(session)) owed.set(session, message)
    else appendNotice(ctx, session, message)
  })
}
