/** Compaction-round facts derived from a session's raw event log. */

import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-compaction'
import type { SessionCompactionRound } from './types.ts'

const SUMMARY_TYPE = 'compaction/summary'

/**
 * Whether an event type names a compaction summary.
 * @param type - event type to test.
 * @returns whether it is the `compaction/summary` type.
 */
export function isCompactionSummaryType(type: string): boolean {
  return type === SUMMARY_TYPE
}

/**
 * Whether one event is a compaction summary.
 * @param event - event carrying a type.
 * @returns whether the event is a compaction summary.
 */
export function isCompactionSummaryEvent(event: { readonly type: string }): boolean {
  return isCompactionSummaryType(event.type)
}

function summaryText(event: SessionEvent<'compaction/summary'>): string {
  return event.data.summary.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

/**
 * Read every compaction round one raw log records, oldest first.
 *
 * A round commits when the event after its `compaction/summary` is the
 * checkpoint replacement that cites the summary second in its sources. A
 * committed round's checkpoint is the parent link of a later round that
 * replaced it.
 * @param events - complete contiguous raw event log.
 * @returns one record per `compaction/summary` event, in ascending seq order.
 */
export function readSessionCompactionRounds(events: readonly SessionEvent[]): SessionCompactionRound[] {
  return foldCompactionRounds((visit) => {
    for (const event of events) visit(event)
  })
}

/**
 * Read every compaction round one live session's log records, oldest first,
 * folding the log as it streams so the part a resumed session keeps in storage
 * is never materialised. Rounds commit as in {@link readSessionCompactionRounds}.
 * @param session - live session whose rounds are read.
 * @returns one record per `compaction/summary` event, in ascending seq order.
 */
export function readLiveSessionCompactionRounds(session: Session): SessionCompactionRound[] {
  return foldCompactionRounds((visit) => {
    session.readEvents(0, session.seq, visit)
  })
}

/** Fold a contiguous log's summaries and the checkpoints that commit them into rounds. */
function foldCompactionRounds(stream: (visit: (event: SessionEvent) => void) => void): SessionCompactionRound[] {
  const summaries = new Map<number, SessionEvent<'compaction/summary'>>()
  const checkpoints = new Set<number>()
  let summarySeq: number | undefined
  stream((event) => {
    if (summarySeq !== undefined && event.type === 'user/message' && event.sourceEventSeqs?.[1] === summarySeq) {
      checkpoints.add(summarySeq)
    }
    summarySeq = isCompactionSummaryType(event.type) ? event.seq : undefined
    if (summarySeq !== undefined) summaries.set(event.seq, event as SessionEvent<'compaction/summary'>)
  })
  return [...summaries].map(([seq, event]) => {
    const checkpointSeq = checkpoints.has(seq) ? seq + 1 : undefined
    return {
      seq,
      ...checkpointSeq === undefined ? {} : { checkpointSeq },
      start: event.data.shadowedRange.start,
      end: event.data.shadowedRange.end,
      replacedEventSeqs: [...event.data.shadowedSeqs],
      tokenCount: event.data.shadowedTokenCount,
      provider: event.data.provider,
      model: event.data.model,
      text: summaryText(event),
      parentSeqs: event.data.shadowedSeqs
        .filter(replaced => checkpoints.has(replaced - 1))
        .map(replaced => replaced - 1),
    }
  })
}
