/**
 * The model-facing note a loop-built request carries after the provider
 * removed earlier reasoning. The note is derived from the session log on
 * every build and is never logged as a message.
 *
 * @module dsh-agent-loop/reasoning-drop
 */

import { freezeMessage, MessageId } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { Session, UserMessage } from '@deepseek-ai/dsh-session'

const NOTE_SOURCE = '@deepseek-ai/dsh-agent-loop'

/** Most distinct provider reason codes one note names. */
const NOTE_REASON_LIMIT = 8

/** Longest provider reason code one note names, in characters. */
const NOTE_REASON_MAX_CHARS = 64

/** Render the note: how many reasoning chains the provider removed, and why. */
function noteText(count: number, reasons: ReadonlySet<string>): string {
  const named = [...new Set([...reasons].map(reason => reason.slice(0, NOTE_REASON_MAX_CHARS)))]
    .slice(0, NOTE_REASON_LIMIT)
  const chains = `${count} earlier reasoning chain${count === 1 ? '' : 's'}`
  const why = named.length === 0 ? '' : ` (reasons: ${named.join(', ')})`
  return [
    '<system-reminder>',
    `The model provider has removed ${chains} from this conversation${why}.`
    + ' Only the reasoning text above survives; treat it as an incomplete record and do not assume the reasoning'
    + ' behind earlier decisions is fully preserved.',
    '</system-reminder>',
  ].join('\n')
}

/**
 * The note the log owes the model: present exactly when a provider drop was
 * recorded after the log snapshot the last dispatched request was assembled
 * from, so it rides the next request once and a resumed session behaves like
 * the live one. The wire attempt of the request that reported the drop
 * follows the record, so the comparison reads that attempt's `historyCutSeq`,
 * never event order. A wire attempt without a history cut was assembled from
 * an empty log, so every drop follows it. Only the events from that history
 * cut through the latest drop record are read, and the stored prefix only
 * while the last dispatch precedes a windowed session's window.
 * @param session - the session whose log the request is assembled from.
 * @returns the note, or `undefined` when no provider drop is untold.
 */
function providerDropNote(session: Session): UserMessage | undefined {
  const lastDispatch = session.latestEvent(['llm/wire-attempt'])
  const lastDispatchCut = lastDispatch?.type === 'llm/wire-attempt' ? lastDispatch.data.historyCutSeq ?? -1 : -1
  const fromSeq = lastDispatchCut + 1
  let toSeq = session.seq
  if (fromSeq < session.firstResidentSeq) {
    const lastDrop = session.latestEvent(['llm/reasoning-drop'])
    // No drop is untold once the latest one lies at or before the last history cut.
    if (lastDrop === undefined || lastDrop.seq <= lastDispatchCut) return undefined
    toSeq = lastDrop.seq + 1
  }
  let count = 0
  let lastDropSeq = -1
  const reasons = new Set<string>()
  session.readEvents(fromSeq, toSeq, (event) => {
    if (event.type !== 'llm/reasoning-drop' || event.data.origin !== 'provider') return
    count += event.data.count
    lastDropSeq = event.seq
    for (const reason of event.data.reasons ?? []) reasons.add(reason)
  })
  if (lastDropSeq === -1) return undefined
  return freezeMessage({
    id: MessageId(`reasoning-drop-note-${lastDropSeq}`),
    role: 'user',
    source: { kind: 'plugin', plugin: NOTE_SOURCE, form: 'system-injection' },
    content: [{ type: 'text', text: noteText(count, reasons) }],
  })
}

/**
 * The messages of the request a loop builds over `session`'s log: the derived
 * `history`, then the provider-drop note as the last message when the log
 * owes the model one. The note's identity is a function of the log, so two
 * builds over one log produce byte-equal messages.
 * @param session - the session whose log the request is assembled from.
 * @param history - the derived model history of that log.
 * @returns the request messages.
 */
export function modelRequestMessages(session: Session, history: Message[]): Message[] {
  const note = providerDropNote(session)
  return note === undefined ? history : [...history, note]
}
