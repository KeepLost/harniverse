/** Model-visible wrap-up instruction for a terminal autonomous goal update. */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'

const GROUNDING =
  'Report only what earlier rounds and tool results in this session actually establish; '
  + 'when a detail is not in the session, say so instead of inventing it. '

/** An update that ends an autonomous run: the tag and the phase it leaves the goal in. */
type GoalWrapup = 'complete' | 'blocked' | 'paused'

const SIGN_OFF =
  'Address the user directly. Do not call any more tools in this run; further work '
  + "waits for the user's next instruction.\n"

/**
 * Render the closing-message instruction injected after an autonomous goal
 * round ends the rounds with `complete`, `blocked`, or `pause`, so the model
 * still addresses the user once before the turn ends. Each variant names
 * itself a system notice, not a user message.
 * @param outcome - The update that ended the run.
 * @param objective - the goal's objective, echoed for grounding.
 * @param blockedReason - the validated report for `blocked`; omitted otherwise.
 * @returns a fresh one-block context for `ToolRunContext.deferContext()`.
 */
export function renderWrapupContext(outcome: GoalWrapup, objective: string, blockedReason?: string): ContentBlock[] {
  const heading = `Objective: ${JSON.stringify(objective)}\n`
  const origin = 'A system notice, not a user message: '
  let text: string
  if (outcome === 'complete') {
    text = '<goal_complete>\n'
      + heading
      + origin
      + 'the goal is marked complete and this autonomous run is ending. Write the closing '
      + 'message to the user now: state the outcome, summarize what was done and how it was '
      + 'verified, and point to the concrete results (files, commits, or other artifacts). '
      + GROUNDING
      + 'Note anything the user should review or do next. '
      + SIGN_OFF
      + '</goal_complete>'
  } else if (outcome === 'blocked') {
    text = '<goal_blocked>\n'
      + heading
      + `Blocked: ${JSON.stringify(blockedReason)}\n`
      + origin
      + 'the goal is marked blocked and this autonomous run is ending. Write the closing '
      + 'message to the user now: state what has been completed so far, describe the concrete '
      + 'blocking condition and what you tried, and say exactly what you need from the user to '
      + 'continue. '
      + GROUNDING
      + SIGN_OFF
      + '</goal_blocked>'
  } else {
    text = '<goal_paused>\n'
      + heading
      + origin
      + 'the goal is paused and this autonomous run has ended; no further round is injected. '
      + 'Write the closing message to the user now: state what has been done, where you stopped, '
      + 'and what remains, so the user can decide whether to continue. '
      + GROUNDING
      + SIGN_OFF
      + '</goal_paused>'
  }
  return [{ type: 'text', text }]
}
