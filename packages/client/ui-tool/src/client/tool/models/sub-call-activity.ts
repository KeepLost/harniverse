/**
 * Hard-coded grouping of this tree's first-party Tools into activities, and the activity a
 * program call's sub-calls share. The header row of a program call is titled by it.
 */
import type { ToolCallBlock } from '@deepseek-ai/dsh-client-runtime/client'

/**
 * What a group of related Tools does; each has a `tool.activity.*` title and a header-row icon.
 * A Tool with no activity here leaves a program call that uses it untitled, which shows the
 * generic "Tool call" title instead.
 */
export type SubCallActivity = 'read' | 'search' | 'edit' | 'commands' | 'web' | 'agents' | 'plan' | 'questions'
  | 'tasks' | 'sessions' | 'skills' | 'deliverables' | 'plugins' | 'workflows'

/** Wire Tool name -> activity, for the Tools with a fixed name. */
const TOOL_ACTIVITIES: Record<string, SubCallActivity> = {
  read: 'read',
  read_image: 'read',
  grep: 'search',
  glob: 'search',
  lsp: 'search',
  write: 'edit',
  edit: 'edit',
  apply_patch: 'edit',
  str_replace_editor: 'edit',
  bash: 'commands',
  pwsh: 'commands',
  terminal_open: 'commands',
  terminal_read: 'commands',
  terminal_send: 'commands',
  terminal_list: 'commands',
  terminal_signal: 'commands',
  terminal_close: 'commands',
  run_code: 'commands',
  web_search: 'web',
  web_fetch: 'web',
  subagent: 'agents',
  subagent_history: 'agents',
  list_agents: 'agents',
  send_message: 'agents',
  interrupt_agent: 'agents',
  report: 'agents',
  child_profile_define: 'agents',
  child_profile_list: 'agents',
  todo_write: 'plan',
  plan: 'plan',
  exit_plan_mode: 'plan',
  create_goal: 'plan',
  get_goal: 'plan',
  update_goal: 'plan',
  ask_user_question: 'questions',
  schedule_create: 'tasks',
  schedule_list: 'tasks',
  schedule_update: 'tasks',
  schedule_delete: 'tasks',
  job_list: 'tasks',
  job_output: 'tasks',
  job_kill: 'tasks',
  session_create: 'sessions',
  session_message: 'sessions',
  session_unload: 'sessions',
  session_find: 'sessions',
  session_inspect: 'sessions',
  session_search: 'sessions',
  session_event_search: 'sessions',
  skill: 'skills',
  present: 'deliverables',
  cordis_define: 'plugins',
  cordis_run: 'plugins',
  cordis_stop: 'plugins',
  cordis_undefine: 'plugins',
  cordis_inspect_list: 'plugins',
  cordis_inspect_query: 'plugins',
  cordis_inspect_self: 'plugins',
  cordis_package_inspect: 'plugins',
  cordis_runtime_inspect: 'plugins',
  workflow: 'workflows',
  ralph: 'workflows',
}

/**
 * Name the one activity every sub-call of a program call belongs to.
 * @param subCalls - The program call's direct sub-calls, in any stage.
 * @returns That activity; undefined when the sub-calls belong to different activities, when one
 * of them is a Tool without an activity, or when there are none.
 */
export function sharedSubCallActivity(subCalls: readonly ToolCallBlock[]): SubCallActivity | undefined {
  let shared: SubCallActivity | undefined
  for (const subCall of subCalls) {
    // A settled sub-call carries its name on the recorded call, a running one on itself.
    const name = 'kind' in subCall ? subCall.call?.name ?? '' : subCall.name
    const activity = TOOL_ACTIVITIES[name]
    if (activity === undefined || (shared !== undefined && activity !== shared)) return undefined
    shared = activity
  }
  return shared
}
