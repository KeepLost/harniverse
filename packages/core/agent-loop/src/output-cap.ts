/**
 * The continuation notice the model loop queues when the per-request output
 * cap cuts a reply off.
 *
 * @module dsh-agent-loop/output-cap
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-session'

const NOTICE_SOURCE = '@deepseek-ai/dsh-agent-loop'

/**
 * The model-facing continuation notice: it names the output cap the cut-off
 * request carried and the output tokens the provider reported for the kept
 * reply, then asks the model to continue from where the reply stopped.
 * @param maxTokens - output cap the request carried; `undefined` when the route sent none.
 * @param outputTokens - output tokens the provider reported for the cut-off reply; `undefined` when it reported none.
 * @returns the durable system injection the next step enters on.
 */
export function outputCapNotice(maxTokens: number | undefined, outputTokens: number | undefined): UserMessage {
  const cap = maxTokens === undefined
    ? "the provider's output limit (this route sets no output-token cap)"
    : `the output limit of ${maxTokens} tokens per request`
  const kept = outputTokens === undefined
    ? 'the provider reported no token count for the kept part'
    : `${outputTokens} output tokens of it are kept in this conversation`
  return createUserMessage({
    content: [{
      type: 'text',
      text: `System notice, not a user message: your previous reply was cut off at ${cap}; ${kept}. `
        + 'Continue that reply from where it stopped without repeating the kept part.',
    }],
    source: { kind: 'plugin', plugin: NOTICE_SOURCE, form: 'system-injection' },
  })
}
