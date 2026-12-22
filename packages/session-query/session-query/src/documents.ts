/** Shared event metadata and semantic-document projection. */

import { foldSurface } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEventRecord, SessionEventSearchDocument, SessionEventSurface } from './types.ts'
import { SessionQueryError } from './config.ts'
import { extractSessionEventText } from './extraction.ts'

/**
 * Surface of one raw event by seq; `undefined` means the event is log-only.
 */
export type SessionEventSurfaceClassifier = (seq: number) => SessionEventSurface | undefined

/** One canonical surface fold of a complete raw log. */
export interface SessionSurfaceFold {
  /** Surface of every surface event by seq; absent seqs are log-only. */
  surfaceBySeq: ReadonlyMap<number, SessionEventSurface>
  /** Positional replacements the log has committed so far. */
  replacements: number
}

/**
 * Project a raw log into lightweight surface-aware event records.
 * @param sessionId - session that owns the log.
 * @param events - complete contiguous raw event log.
 * @returns one record per event in ascending seq order.
 */
export function buildSessionEventRecords(
  sessionId: SessionId,
  events: readonly SessionEvent[],
): SessionEventRecord[] {
  const { surfaceBySeq } = classifySessionEventSurface(events)
  return events.map(event => ({
    sessionId,
    seq: event.seq,
    type: event.type,
    time: event.time,
    surface: surfaceBySeq.get(event.seq) ?? 'log-only',
  }))
}

/**
 * Build first-party semantic documents for one complete raw event log.
 * @param sessionId - session that owns the log.
 * @param events - complete contiguous raw event log.
 * @returns searchable documents in ascending seq order; structural events are omitted.
 */
export function buildSessionEventSearchDocuments(
  sessionId: SessionId,
  events: readonly SessionEvent[],
): SessionEventSearchDocument[] {
  return buildSessionEventSearchDocumentsFrom(sessionId, events, 0, seqOf(classifySessionEventSurface(events).surfaceBySeq))
}

/**
 * Build the documents of the events from `from` onward, leaving earlier events
 * to an index that already holds them.
 * @param sessionId - session that owns the log.
 * @param events - complete contiguous raw event log.
 * @param from - index of the first event to project.
 * @param classify - surface of one event seq; absent means log-only.
 * @returns searchable documents of the projected events in ascending seq order.
 */
export function buildSessionEventSearchDocumentsFrom(
  sessionId: SessionId,
  events: readonly SessionEvent[],
  from: number,
  classify: SessionEventSurfaceClassifier,
): SessionEventSearchDocument[] {
  const documents: SessionEventSearchDocument[] = []
  for (let index = from; index < events.length; index += 1) {
    // The loop bound proves the index is inside `events`.
    // oxlint-disable-next-line typescript/no-non-null-assertion
    const event = events[index]!
    const text = extractSessionEventText(event)
    if (text.length === 0) continue
    documents.push({
      sessionId,
      seq: event.seq,
      type: event.type,
      time: event.time,
      surface: classify(event.seq) ?? 'log-only',
      text,
    })
  }
  return documents
}

/**
 * Classify every event of a complete raw log as current, shadowed, or log-only.
 * @param events - complete contiguous raw event log.
 * @returns the surface of every surface event and the committed replacement count.
 */
export function classifySessionEventSurface(events: readonly SessionEvent[]): SessionSurfaceFold {
  let folded: ReturnType<typeof foldSurface>
  try {
    folded = foldSurface(events)
  } catch (error: unknown) {
    throw new SessionQueryError(
      /* v8 ignore next -- foldSurface throws Error instances */
      `invalid session surface: ${error instanceof Error ? error.message : 'unknown error'}`,
      'SESSION_QUERY_INVALID_SURFACE',
      { cause: error },
    )
  }
  const surfaceBySeq = new Map<number, SessionEventSurface>()
  for (const seq of folded.nodes) surfaceBySeq.set(seq, 'current')
  for (const replacement of folded.replacements) {
    for (const seq of replacement.shadowedSeqs) surfaceBySeq.set(seq, 'shadowed')
  }
  return { surfaceBySeq, replacements: folded.replacements.length }
}

function seqOf(surfaceBySeq: ReadonlyMap<number, SessionEventSurface>): SessionEventSurfaceClassifier {
  return seq => surfaceBySeq.get(seq)
}
