/**
 * Session-owned tool plans: the templates a composition recommends, the
 * selection one session copies from a template, and the drafts that change it.
 * The registry owns enforcement; this module holds only the vocabulary and the
 * pure member arithmetic.
 * @module @deepseek-ai/dsh-tools/src/plan
 */

/** How one session reaches one tool: not at all, through the SDK only, or with a declared entry point. */
export type ToolMemberMode = 'disabled' | 'demand' | 'resident'

/** A reusable selection a composition offers; a session copies one at import and edits its own copy. */
export interface ToolPlanTemplate {
  /** Stable identifier a creation request or re-import names. */
  readonly id: string
  /** Display name; defaults to {@link id}. */
  readonly label?: string
  /** The template a session starts on when its creation request names none. */
  readonly default?: boolean
  /**
   * Whether a session on this template needs a PTC runtime with a restricted
   * evaluation unit; `false` only for a template that enables no tool at all.
   */
  readonly requiresRuntime?: boolean
  /** Members whose declaration is provided up front, reached through the SDK. */
  readonly resident?: readonly string[]
  /** Members reached through the SDK after navigation. */
  readonly demand?: readonly string[]
  /** Members declared up front that also accept direct calls. */
  readonly native?: readonly string[]
}

/** One session's copy of a member setting. */
export interface ToolPlanMember {
  /** The registered tool name. */
  readonly name: string
  /** How the session reaches the tool. */
  readonly mode: ToolMemberMode
  /** Whether a direct call is accepted in addition to the SDK path. */
  readonly native: boolean
}

/** The committed selection of one session at one revision. */
export interface ToolPlanSelection {
  /** Monotonic; starts at 1 and advances once per committed change. */
  readonly revision: number
  /** The template the selection was copied from; informational after the copy. */
  readonly template: string
  readonly members: readonly ToolPlanMember[]
}

/** One member change proposed against a previewed revision. */
export interface ToolPlanOverride {
  /** The member's registered tool name. */
  readonly id: string
  readonly mode: ToolMemberMode
  readonly native: boolean
}

/**
 * A proposed change: re-import a named template, or (`''`) edit the session's
 * current selection, applying overrides on top. `revision` and `catalog` are
 * what the client previewed; a commit against a moved value is a conflict.
 */
export interface ToolPlanDraft {
  readonly template: string
  readonly revision: number
  readonly catalog: string
  /** Deduplicates retries of one change. */
  readonly changeId: string
  readonly overrides: readonly ToolPlanOverride[]
}

/** One member as the management views list it. */
export interface ToolPlanMemberView {
  readonly id: string
  readonly name: string
  /** SDK module path; empty when the provider declared none. */
  readonly module: string
  /** Stable provider identity; `builtin` for in-process tools that declare none. */
  readonly provider: string
  readonly mode: ToolMemberMode
  readonly native: boolean
  /** Whether a tool of this name is registered now. */
  readonly available: boolean
  /** Whether the provider is an external MCP server. */
  readonly external: boolean
}

/** A preview or the committed state of one session's plan. */
export interface ToolPlanView {
  readonly revision: number
  /** Identity of the registered tools the view was computed against. */
  readonly catalog: string
  readonly template: string
  readonly templates: readonly string[]
  readonly members: readonly ToolPlanMemberView[]
  /** Serialized bytes of the request header this selection produces. */
  readonly bytes: number
  /** Whether this selection changes the request header against the committed one. */
  readonly headerChanged: boolean
  /** Whether tool executions of this session are in flight. */
  readonly running: boolean
}

/** Durable payload of the `tools/plan` session event. */
export interface ToolPlanEventData {
  readonly revision: number
  readonly template: string
  readonly changeId: string
  readonly members: readonly ToolPlanMember[]
}

/**
 * Expand a template into member settings; a name listed twice keeps its last listing.
 * @param template - The template to expand.
 * @returns One setting per named member, in template order.
 */
export function templateMembers(template: ToolPlanTemplate): ToolPlanMember[] {
  const members = new Map<string, ToolPlanMember>()
  const set = (names: readonly string[] | undefined, member: Omit<ToolPlanMember, 'name'>): void => {
    for (const name of names ?? []) members.set(name, { name, ...member })
  }
  set(template.resident, { mode: 'resident', native: false })
  set(template.demand, { mode: 'demand', native: false })
  set(template.native, { mode: 'resident', native: true })
  return [...members.values()]
}

/**
 * Apply overrides to a base selection; an override naming a new member appends it.
 * @param base - The settings to start from.
 * @param overrides - The member changes to apply, in order.
 * @returns The resulting settings.
 */
export function resolveMembers(
  base: readonly ToolPlanMember[],
  overrides: readonly ToolPlanOverride[],
): ToolPlanMember[] {
  const members = new Map(base.map(member => [member.name, member]))
  for (const { id, mode, native } of overrides) {
    members.set(id, { name: id, mode, native: native && mode !== 'disabled' })
  }
  return [...members.values()]
}

/**
 * Validate a durable payload; a malformed record yields `undefined` so the caller fails closed.
 * @param data - The `tools/plan` event payload as read from the log.
 * @returns The selection it records, or `undefined` when it is unreadable.
 */
export function readPlanSelection(data: unknown): ToolPlanSelection | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const { revision, template, members } = data as Partial<ToolPlanEventData>
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return undefined
  if (typeof template !== 'string' || !Array.isArray(members)) return undefined
  const copied: ToolPlanMember[] = []
  for (const member of members) {
    if (typeof member !== 'object' || member === null) return undefined
    const { name, mode, native } = member as Partial<ToolPlanMember>
    if (typeof name !== 'string' || (mode !== 'disabled' && mode !== 'demand' && mode !== 'resident')
      || typeof native !== 'boolean') return undefined
    copied.push({ name, mode, native })
  }
  return { revision, template, members: copied }
}

/** The Cordis authoring tools, named so their module grouping stays in one place. */
const CORDIS = ['cordis_define', 'cordis_inspect_list', 'cordis_inspect_query', 'cordis_inspect_self', 'cordis_run', 'cordis_stop', 'cordis_undefine'] as const

/** SDK module of an in-process tool that declares none, by name; unlisted tools sit at the `hv` root. */
const MODULE_GROUPS: readonly (readonly [string, readonly string[]])[] = [
  ['files', ['read', 'read_image', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'str_replace_editor']],
  ['shell', ['bash', 'pwsh', 'terminal_open', 'terminal_read', 'terminal_list', 'terminal_close']],
  ['jobs', ['job_output', 'job_list', 'job_kill']],
  ['web', ['web_search', 'web_fetch']],
  ['sessions', ['session_search', 'session_inspect', 'session_create', 'session_message', 'session_unload']],
  ['subagents', ['subagent', 'subagent_profile_define', 'subagent_profile_list', 'subagent_oar', 'subagent_interrupt', 'subagent_message', 'report']],
  ['compaction', ['context_compact', 'compaction_history_inspect']],
  ['plan', ['exit_plan_mode', 'ask_user_question']],
  ['goals', ['create_goal', 'get_goal', 'update_goal']],
  ['schedule', ['schedule_create', 'schedule_list', 'schedule_update', 'schedule_delete']],
  ['workflow', ['workflow', 'ralph']],
  ['hooks', ['hook_add', 'hook_list', 'hook_remove']],
  ['network', ['peer', 'remote_host', 'network_topology', 'network_relation', 'network_queue', 'network_transfer', 'queue_topic', 'queue_publish', 'queue_subscription', 'queue_history']],
  ['cordis', [...CORDIS]],
]

const MODULES: Readonly<Record<string, string>> = Object.fromEntries(
  MODULE_GROUPS.flatMap(([module, names]) => names.map(name => [name, module] as const)),
)

/**
 * The SDK module an in-process tool is presented under when it declares none; unlisted tools sit at the `hv` root.
 * @param name - The registered tool name.
 * @returns The dotted module path, or an empty string for the root.
 */
export function defaultSdkModule(name: string): string {
  return MODULES[name] ?? ''
}
