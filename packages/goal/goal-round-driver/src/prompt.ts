/** Model-visible continuation prompt for one same-session goal round. */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { GoalView } from '@deepseek-ai/dsh-goal'

/**
 * Render the complete goal-round instruction retained in session history. It names
 * itself a system injection and states the ways the rounds end, so the model can
 * stop a goal on its own judgment instead of being carried from round to round.
 * @param goal - exact active goal revision being admitted.
 * @param round - next positive round number.
 * @returns a fresh one-block prompt for `Agent.followup()`.
 */
export function renderGoalRoundPrompt(goal: GoalView, round: number): ContentBlock[] {
  return [{
    type: 'text',
    text: '<goal_round>\n'
      + `Objective: ${JSON.stringify(goal.objective)}\n`
      + `Round: ${round}/${goal.maxGoalRounds}\n\n`
      + 'This round was injected automatically by the system because the goal is active and you '
      + 'stopped; it is not a message from the user. Continue toward the objective in this same '
      + 'session. Treat the current workspace, tool results, and durable session state as '
      + 'authoritative; inspect them instead of assuming earlier narration is still current. Make '
      + 'concrete progress and verify the result.\n'
      + 'Another round follows each time you stop while the goal stays active, up to the round '
      + 'limit above. To end the rounds, call `update_goal`: `complete` once the whole objective '
      + 'is achieved, `pause` when you are stopping by your own judgment, or `blocked` with '
      + '`blocked_reason` when the goal tool\'s condition for a persistent blocker is met.\n'
      + '</goal_round>',
  }]
}
