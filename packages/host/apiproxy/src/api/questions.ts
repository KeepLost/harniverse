/**
 * questions domain contract. The question requested frame is a
 * server-request whose rpcId is the question's stable logical id (minted when the host accepts
 * ask(); core user-questions has no request-level id); the answer is a client-response
 * echoing that rpcId, with no resource id in the payload (rpcId suffices).
 */

import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * Question answer payload (the result.value slot of a client-response):
 * answers one ask() as a whole batch (core: one ask, many questions, one
 * answer — never split per question).
 */
export interface QuestionResponsePayload {
  sessionId: SessionId
  answer: AskUserQuestionAnswer
}

/**
 * Marker an option label may end with to recommend that option: `tool-ask-user`
 * tells the model to append it to the label of the choice it recommends, and
 * the Web question card (`parseRecommendedLabel` in `ui-user-questions`) shows
 * it as a badge rather than as label text.
 */
const RECOMMENDATION_MARKER = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i

/**
 * Labels an answer may name for one offered option: the option's own label
 * and, when that label ends with the recommendation marker, the label without
 * it, which is the form the Web question card submits.
 * @param label - Option label of the pending request.
 * @returns The label, followed by its shorter form when it has one.
 */
export function answerableOptionLabels(label: string): readonly string[] {
  const plain = label.replace(RECOMMENDATION_MARKER, '')
  return plain === label ? [label] : [label, plain]
}
