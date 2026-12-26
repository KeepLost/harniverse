/**
 * What the driver records beside the session log's model-loop-shaped events
 * and reads back when the session continues: the binding to the external
 * session, the title the agent gave, and the agent's context accounting.
 * @module @deepseek-ai/dsh-agent-acp/session
 */

import type { AcpProtocol } from '@deepseek-ai/dsh-acp-client'
import type { AgentContextEventData } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent, SessionEventType } from '@deepseek-ai/dsh-session'

/** Payload of the log-only `acp/session` event. */
export interface AcpSessionEventData {
  /** Session id the external agent assigned. */
  readonly sessionId: string
  /** `resumed` when the external session was reattached, `new` when it was opened. */
  readonly reached: 'new' | 'resumed'
  /** The agent as launched: its command and arguments. */
  readonly command: string
  readonly args: readonly string[]
  /** Protocol version the connection speaks. */
  readonly protocol: AcpProtocol
  /** Name the agent reported at the handshake, when it reported one. */
  readonly agentName?: string
  /** Working directory the external session was opened in. */
  readonly cwd: string
}

/** Payload of the log-only `acp/agent` event. */
interface AcpAgentEventData {
  /** Name of the entry under `agents` that the next messages run on. */
  readonly agent: string
}

/** Payload of the log-only `acp/title` event. */
export interface AcpTitleEventData {
  /** The title as the title service accepted it. */
  readonly title: string
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * The external agent session a harness session is bound to. The latest
     * event in the session's own log is the binding a reopened session
     * reattaches to; a fork inherits its parent's events below its seed
     * boundary and so opens an external session of its own. Log-only.
     */
    'acp/session': AcpSessionEventData
    /**
     * The external agent a harness session runs: the one the person picked
     * when the session was created, or picked later with `/acp-agent`, or the
     * one the first turn found in effect. The latest event in the log names
     * the agent the next message runs on, across reopen and restart alike; a
     * fork inherits its parent's events and so starts on the agent its parent
     * had chosen. Log-only.
     */
    'acp/agent': AcpAgentEventData
    /**
     * A title the external agent gave the session, written right after the
     * rename that applied it. The latest event in the session's own log names
     * the standing title that is the agent's rather than the person's.
     * Log-only.
     */
    'acp/title': AcpTitleEventData
  }
}

/**
 * The latest event of one type a session's log holds, narrowed to that type
 * as the single-type lookup guarantees; `undefined` without one.
 * @param session - the session whose log to read.
 * @param type - the event type to look for.
 * @returns the latest event of `type`, or `undefined`.
 */
function latestOf<K extends SessionEventType>(session: Session, type: K): SessionEvent<K> | undefined {
  return session.latestEvent([type]) as SessionEvent<K> | undefined
}

/**
 * The binding this session made itself. A fork replays its parent's events,
 * so an event below the seed boundary belongs to the parent.
 * @param session - the session whose log to read.
 * @param accepts - narrows the search to the bindings of one agent; every binding when omitted.
 * @returns the latest binding of the session's own log that was accepted, or `undefined`.
 * @throws when storage cannot supply a stored event the search passes.
 */
export function recordedBinding(
  session: Session,
  accepts: (data: AcpSessionEventData) => boolean = () => true,
): AcpSessionEventData | undefined {
  const own = session.header.seedLength ?? 0
  const window = session.firstResidentSeq
  const newest = latestOf(session, 'acp/session')
  // A binding below the seed boundary is the parent's, and so is every earlier one.
  if (newest === undefined || newest.seq < own) return undefined
  if (newest.seq < window) {
    if (accepts(newest.data)) return newest.data
  } else {
    const resident = session.eventsFrom(Math.max(window, own)).findLast(
      (event): event is SessionEvent<'acp/session'> => event.type === 'acp/session' && accepts(event.data),
    )
    if (resident !== undefined) return resident.data
  }
  for (let seq = Math.min(newest.seq, window) - 1; seq >= own; seq -= 1) {
    const event = session.eventAt(seq)
    if (event === undefined) throw new Error(`session "${session.id}" has no event at seq ${seq}`)
    if (event.type === 'acp/session' && accepts(event.data)) return event.data
  }
  return undefined
}

/**
 * The agent the person chose for this session, as the log last recorded it.
 * Read from the whole log, the seed boundary included: a choice is not a
 * binding to an external session, so a fork starts on the agent its parent
 * had chosen.
 * @param session - the session whose log to read.
 * @returns the name last recorded, or `undefined` when none is.
 */
export function recordedAgent(session: Session): string | undefined {
  return latestOf(session, 'acp/agent')?.data.agent
}

/**
 * The title the agent applied last, which a later report of its own may replace.
 * @param session - the session whose log to read.
 * @returns the latest title this session's own log records the agent applying, or `undefined`.
 */
export function appliedTitle(session: Session): string | undefined {
  const event = latestOf(session, 'acp/title')
  return event !== undefined && event.seq >= (session.header.seedLength ?? 0) ? event.data.title : undefined
}

/**
 * The latest context accounting this session's own log records.
 * @param session - the session whose log to read.
 * @returns the latest context report, or `undefined` before one.
 */
export function recordedContext(session: Session): AgentContextEventData | undefined {
  const event = latestOf(session, 'agent/context')
  return event !== undefined && event.seq >= (session.header.seedLength ?? 0) ? event.data : undefined
}
