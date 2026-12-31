/**
 * The tool plan templates the `future` presentation offers, and the headless
 * composition through `--tool-plan`. A template is a recommendation: a session
 * copies one at import and may then change every member. A tool the template
 * does not name starts disabled, so a newly installed tool never reaches an
 * existing session uninvited. This entry is data, not a plugin: the row in
 * `index.ts` declares it, and the registry owns every rule about plans.
 * @module @deepseek-ai/dsh-agent-tool-presentation/plans
 */

import type { ToolPlanTemplate } from '@deepseek-ai/dsh-tools'

/** The working set a development session declares up front, reached through the SDK. */
const DEVELOPMENT_RESIDENT = [
  'read', 'glob', 'grep', 'edit', 'write', 'apply_patch', 'bash', 'pwsh',
  'todo_write', 'context_compact', 'job_output', 'job_list', 'job_kill',
] as const

/** What a development session reaches after navigation. */
const DEVELOPMENT_DEMAND = [
  'read_image', 'ask_user_question', 'exit_plan_mode',
  'web_search', 'web_fetch',
  'session_search', 'session_inspect', 'session_create', 'session_message', 'session_unload',
  'subagent', 'subagent_profile_define', 'subagent_profile_list', 'subagent_oar', 'subagent_interrupt', 'subagent_message', 'report',
  'skill', 'artifact_read', 'lsp',
  'create_goal', 'get_goal', 'update_goal',
  'schedule_create', 'schedule_list', 'schedule_update', 'schedule_delete',
  'terminal_open', 'terminal_read', 'terminal_list', 'terminal_close',
  'str_replace_editor', 'compaction_history_inspect', 'present',
  'workflow', 'ralph',
  'hook_add', 'hook_list', 'hook_remove',
  'peer', 'remote_host', 'network_topology', 'network_relation', 'network_queue', 'network_transfer',
  'queue_topic', 'queue_publish', 'queue_subscription', 'queue_history',
] as const

/** What the Cordis template adds: the authoring tools (dynamic plugin code a session opts into) and the quota they report against. */
/**
 * The Cordis authoring tools and the quota they report against; dynamic plugin code, so a session opts
 * into them by template or by hand.
 */
const CORDIS_EXTRA = [
  'cordis_define', 'cordis_inspect_list', 'cordis_inspect_query', 'cordis_inspect_self', 'cordis_run', 'cordis_stop', 'cordis_undefine', 'resource_quota',
] as const

/** The creation choice id a `toolPlan` pick travels under. */
export const TOOL_PLAN_CHOICE = 'toolPlan'

/** The template a session starts on when its creation request names none. */
export const DEFAULT_TOOL_PLAN = 'development'

/** A shipped template: every one carries the name the picker shows. */
export interface ShippedToolPlanTemplate extends ToolPlanTemplate {
  readonly label: string
}

/** The templates, in the order a picker offers them; `development` is the default. */
export const PLAN_TEMPLATES: readonly ShippedToolPlanTemplate[] = Object.freeze([
  Object.freeze({ id: DEFAULT_TOOL_PLAN, label: 'Development', default: true, resident: DEVELOPMENT_RESIDENT, demand: DEVELOPMENT_DEMAND }),
  Object.freeze({ id: 'investigation', label: 'Read-only investigation', resident: ['read', 'glob', 'grep', 'context_compact'] as const, demand: [
    'read_image', 'web_search', 'web_fetch', 'session_search', 'session_inspect', 'artifact_read', 'compaction_history_inspect',
    'skill', 'job_list', 'job_output', 'lsp',
  ] as const }),
  Object.freeze({ id: 'cordis', label: 'Development with Cordis', resident: DEVELOPMENT_RESIDENT, demand: [...DEVELOPMENT_DEMAND, ...CORDIS_EXTRA] }),
  Object.freeze({ id: 'native', label: 'Classic direct calls', resident: DEVELOPMENT_RESIDENT, demand: DEVELOPMENT_DEMAND, native: [...DEVELOPMENT_RESIDENT, ...DEVELOPMENT_DEMAND] }),
  Object.freeze({ id: 'chat', label: 'Pure conversation', requiresRuntime: false }),
])
