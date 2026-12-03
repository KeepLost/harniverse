/**
 * The profile of Google Antigravity's ACP server (`agy acp`): the behavior
 * another ACP client recorded on the wire against releases 1.4 through 1.5
 * (the Orca desktop client's Antigravity dialect, MIT). It asks without forms
 * through permission requests, reports its own failures as reply text, repeats
 * a notice while it asks its model again, offers a command that would sign the
 * host's shared account out, and lists internal model placeholders.
 * @module @deepseek-ai/dsh-acp-client/antigravity
 */

import type { AcpAgentProfile, AcpPermissionRequest, AcpQuestionRequest } from './types.ts'

/** The warning sign that leads every notice; escaped so the source stays ASCII. */
const WARNING = '\\u26a0'

/** A question the server puts as a permission request carries this prefix on its tool call id. */
const QUESTION_CALL = /^interaction_/

/** Its notice that a model reply came back empty; 1.5+ repeats it until it gets output. */
const RETRY_NOTICE = new RegExp(`^\\s*${WARNING} Model produced invalid output\\.\\s*$`)

/** A reply that is wholly its notice that the turn could not run. */
const FAILURE_NOTICE = new RegExp(
  `^(?:${WARNING} (?:UNAUTHENTICATED \\(code 401\\)|agent executor error|failed to construct executor): [^\\n]*`
  + '|API key not valid\\. Please pass a valid API key\\.'
  + '|Agent execution error: failed to create Gemini client: [^\\n]*'
  + '|Agent connection was lost and could not be re-established: Failed to rebuild agent: [\\s\\S]*)$',
)

/** A reply that is wholly its notice that the account or model ran out of quota. */
const QUOTA_NOTICE = new RegExp(`^${WARNING} (?:Individual quota reached|You have exhausted your (?:quota|capacity) on this model)\\b`)

/** Its notices are far shorter than a model's reply; a longer reply is the model's. */
const MAX_NOTICE_LENGTH = 2_048

/** A model value that is one of the server's internal enums rather than a model it can run. */
const PLACEHOLDER_MODEL = /^MODEL_PLACEHOLDER_[A-Za-z0-9_]+$/

/**
 * The question a permission request carries when the server asks without forms.
 * @param request - the permission request.
 * @returns the question for the person, or `undefined` for a request about running a tool.
 */
function question(request: AcpPermissionRequest): AcpQuestionRequest | undefined {
  if (request.toolCallId === undefined || !QUESTION_CALL.test(request.toolCallId)) return undefined
  const message = request.title === undefined || request.title === '' ? 'Question' : request.title
  return {
    message,
    fields: [{
      type: 'choice',
      name: 'answer',
      label: message,
      required: true,
      options: request.options.map(option => ({ value: option.optionId, label: option.name })),
      multi: false,
    }],
    signal: request.signal,
  }
}

/**
 * Whether a turn's whole reply is the server's own notice that the turn could not run.
 * @param reply - the reply text the turn streamed.
 * @returns the failure for the person, or `undefined` for an answer.
 */
function failureNotice(reply: string): string | undefined {
  const text = reply.trim()
  if (text.length > MAX_NOTICE_LENGTH) return undefined
  if (FAILURE_NOTICE.test(text)) return `the agent could not run the turn: ${text}`
  if (!text.includes('\n') && QUOTA_NOTICE.test(text)) return `the agent ran out of quota: ${text}`
  return undefined
}

/**
 * Whether a streamed chunk is the server's notice that it asks its model again.
 * @param text - the chunk's text.
 * @returns the cause it gives, or `undefined` for reply text.
 */
function retryNotice(text: string): string | undefined {
  return RETRY_NOTICE.test(text) ? 'the model produced invalid output' : undefined
}

/** The profile of Google Antigravity's ACP server. */
export const ANTIGRAVITY_PROFILE: AcpAgentProfile = {
  id: 'antigravity-acp',
  agents: ['antigravity-acp'],
  question,
  failureNotice,
  retryNotice,
  // Its logout would clear the account every session of this host shares.
  withheldCommands: ['logout'],
  invalidOptionValue: (configId, value) =>
    configId === 'model' && typeof value === 'string' && PLACEHOLDER_MODEL.test(value.trim())
      ? `the agent reported an internal placeholder (${value}) instead of a model; pick a model it listed`
      : undefined,
}

/** Every profile this client knows, in the order of {@link KNOWN_AGENTS}. */
export const KNOWN_AGENT_PROFILES: readonly AcpAgentProfile[] = [ANTIGRAVITY_PROFILE]
