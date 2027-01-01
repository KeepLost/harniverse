/**
 * Session tool plan controller: what the header button and the editor share.
 *
 * The host owns every rule — which members exist, what a draft produces,
 * when a commit conflicts — and this controller keeps one draft per open
 * editor and asks the host to preview it after each change. Nothing here
 * decides whether a change is allowed; it carries the draft across and shows
 * the answer.
 */

import type { IApiClient } from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { messageOf } from './settings-store.ts'

/** How one member is reached, as the wire words it. */
export type ToolPlanMemberMode = 'disabled' | 'demand' | 'resident'

/** One member change of a draft. */
export interface ToolPlanOverride {
  /** The member's registered tool name. */
  id: string
  mode: ToolPlanMemberMode
  /** Whether a direct call is accepted in addition to the SDK path. */
  native: boolean
}

/** One member as the host lists it. */
export interface ToolPlanMemberView {
  id: string
  name: string
  /** SDK module path; empty when the provider declared none. */
  module: string
  /** Stable provider identity; `builtin` for in-process tools that declare none. */
  provider: string
  mode: ToolPlanMemberMode
  native: boolean
  /** Whether a tool of this name is registered now. */
  available: boolean
  /** Whether the provider is an external MCP server. */
  external: boolean
}

/** A preview or the committed state of one session's plan, as the host answers it. */
export interface ToolPlanView {
  revision: number
  /** Identity of the registered tools the view was computed against. */
  catalog: string
  template: string
  /** The template ids the session may re-import. */
  templates: readonly string[]
  members: readonly ToolPlanMemberView[]
  /** Serialized bytes of the request header this selection produces. */
  bytes: number
  /** Whether this selection changes the request header against the committed one. */
  headerChanged: boolean
  /** Whether tool executions of this session are in flight. */
  running: boolean
}

/** Why the editor cannot offer a change, when it cannot. */
export type ToolPlanBlock =
  /** The host holds no live agent for the session; it attaches on the next message. */
  | 'not-attached'
  /** The session runs without a plan. */
  | 'no-plan'
  /** The host composes no tool registry. */
  | 'unavailable'

/** The editor's snapshot. */
export interface ToolPlanState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  /** The session whose plan is open; null while the editor is closed. */
  sessionId: string | null
  /** The host's refusal of the last preview or commit, or a read failure. */
  error: string | null
  /** Why no change can be offered, when nothing else is wrong. */
  block: ToolPlanBlock | null
  /** The last committed view the host answered. Null when the session runs without a plan. */
  committed: ToolPlanView | null
  /** What the current draft produces, one revision ahead; the committed view while the draft is empty. */
  preview: ToolPlanView | null
  /** Whether a preview read is in flight. */
  previewing: boolean
  /** Whether a commit is in flight. */
  saving: boolean
  /** The template the draft re-imports; `''` edits the session's selection in place. */
  template: string
  /** The draft's member changes, one per member, in the order they were made. */
  overrides: readonly ToolPlanOverride[]
  /** Whether the last commit was refused as stale and the editor needs a fresh preview. */
  conflicting: boolean
}

const INITIAL: ToolPlanState = {
  status: 'idle',
  sessionId: null,
  error: null,
  block: null,
  committed: null,
  preview: null,
  previewing: false,
  saving: false,
  template: '',
  overrides: [],
  conflicting: false,
}

/** One plan call's outcome: the plan it answered, or the refusal. */
type PlanAnswer =
  | { ok: true; plan: ToolPlanView | null }
  | { ok: false; code: string | undefined; message: string }

/** What one plan call answers: `applyPlan` answers the same envelope with a non-null plan. */
type PlanResponse = Awaited<ReturnType<IApiClient['tools']['plan']>>

/** Fold a plan call's two refusal shapes — a rejected transport, an `ok: false` envelope — into one answer. */
async function answerOf(call: Promise<PlanResponse>): Promise<PlanAnswer> {
  try {
    const response = await call
    if (response.result.ok) return { ok: true, plan: response.result.value.plan }
    return { ok: false, code: response.result.error.code, message: response.result.error.message }
  } catch (error) {
    return { ok: false, code: undefined, message: messageOf(error) }
  }
}

/** The block a read refusal amounts to, by the host's code. */
function blockOf(answer: PlanAnswer): ToolPlanBlock | null {
  if (answer.ok) return answer.plan === null ? 'no-plan' : null
  if (answer.code === 'session-not-found') return 'not-attached'
  if (answer.code === 'tools-unavailable') return 'unavailable'
  return null
}

/** The editor for one session's tool plan. */
export class ToolPlanController {
  /** Snapshot the editor subscribes to. */
  readonly store: SnapshotStore<ToolPlanState> = createSnapshotStore(INITIAL)

  constructor(private readonly api: Pick<IApiClient, 'tools'>) {}

  /** The session whose editor is open, as the current draft's wire calls name it. */
  private sessionId(): string {
    return this.store.getSnapshot().sessionId as string
  }

  private set(patch: Partial<ToolPlanState>): void {
    this.store.set({ ...this.store.getSnapshot(), ...patch })
  }

  /** Close the editor and drop the draft. */
  close(): void {
    this.store.set(INITIAL)
  }

  /** Forget whatever the previous principal was shown. */
  reset(): void {
    this.store.set(INITIAL)
  }

  /**
   * Open one session's plan: read the committed state, or show why none can be edited.
   * @param sessionId - the session whose editor opens.
   */
  async open(sessionId: string): Promise<void> {
    this.store.set({ ...INITIAL, sessionId, status: 'loading' })
    const answer = await answerOf(this.api.tools.plan({ sessionId: sessionId as never }))
    // The editor closed or moved to another session while this read was out.
    if (this.store.getSnapshot().sessionId !== sessionId) return
    // A session that cannot be edited is a state to show, not a failure: the
    // editor opens on the reason. Any other refusal is a read failure.
    const block = blockOf(answer)
    // A block never comes with a plan, so the two views travel together.
    const plan = block === null && answer.ok ? answer.plan : null
    this.set(block !== null || answer.ok
      ? { status: 'ready', committed: plan, preview: plan, block }
      : { status: 'error', error: (answer as { message: string }).message })
  }

  /** Read the committed state again and drop the draft; this is also the way out of a conflict. */
  async load(): Promise<void> {
    const sessionId = this.store.getSnapshot().sessionId
    if (sessionId === null) return
    this.set({ status: 'loading' })
    await this.open(sessionId)
  }

  /**
   * Re-import a named template; member changes are dropped.
   * @param template - the template to copy, or `''` to keep the session's own selection.
   */
  async setTemplate(template: string): Promise<void> {
    this.set({ template, overrides: [] })
    await this.refresh()
  }

  /**
   * Change how one member is reached; a member listed as disabled can be enabled from here.
   * @param id - the member's registered tool name.
   * @param mode - how the session reaches it from now on.
   * @param native - whether the tool accepts direct calls only; ignored for a disabled member.
   */
  async setMember(id: string, mode: ToolPlanMemberMode, native: boolean): Promise<void> {
    const { overrides } = this.store.getSnapshot()
    const next: ToolPlanOverride = { id, mode, native: native && mode !== 'disabled' }
    this.set({ overrides: [...overrides.filter(override => override.id !== id), next] })
    await this.refresh()
  }

  /**
   * Drop the changes made to one module's members.
   * @param module - the SDK module path as the previewed members list it.
   */
  async resetModule(module: string): Promise<void> {
    const { overrides, preview } = this.store.getSnapshot()
    const ids = new Set((preview?.members ?? []).filter(member => member.module === module).map(member => member.id))
    this.set({ overrides: overrides.filter(override => !ids.has(override.id)) })
    await this.refresh()
  }

  /**
   * Whether the draft changes anything against the committed state.
   * @returns true while a template or any member change is drafted.
   */
  dirty(): boolean {
    const { template, overrides } = this.store.getSnapshot()
    return template !== '' || overrides.length > 0
  }

  /** Preview the current draft; an empty draft shows the committed state, a refused one the refusal. */
  async refresh(): Promise<void> {
    const { committed } = this.store.getSnapshot()
    if (committed === null) return
    if (!this.dirty()) {
      this.set({ preview: committed, previewing: false, error: null, conflicting: false })
      return
    }
    const draft = this.draft()
    this.set({ previewing: true, error: null, conflicting: false })
    const answer = await answerOf(this.api.tools.plan({ sessionId: this.sessionId() as never, draft: JSON.parse(draft) as never }))
    // A later change superseded this preview; its own read is the one to show.
    if (this.draft() !== draft) return
    if (!answer.ok) {
      this.set({ previewing: false, error: answer.message })
      return
    }
    this.set({ previewing: false, preview: answer.plan })
  }

  /** Commit the draft; a conflict leaves the committed state untouched and asks for a fresh preview. */
  async apply(): Promise<void> {
    const { committed, saving } = this.store.getSnapshot()
    if (committed === null || !this.dirty() || saving) return
    const draft = this.draft()
    this.set({ saving: true, error: null, conflicting: false })
    const answer = await answerOf(this.api.tools.applyPlan({
      sessionId: this.sessionId() as never,
      // The change id is the draft itself: a retried commit of one change is recognized, and the same id never names other content.
      draft: { ...JSON.parse(draft), changeId: draft } as never,
    }))
    if (this.draft() !== draft) {
      this.set({ saving: false })
      return
    }
    if (!answer.ok) {
      this.set({ saving: false, error: answer.message, conflicting: answer.code === 'tools-plan-conflict' })
      return
    }
    this.set({
      saving: false, committed: answer.plan, preview: answer.plan, template: '', overrides: [], error: null, conflicting: false,
    })
  }

  /**
   * The draft the host previews and commits, without its change id, as one
   * serialized value: the same text is what the wire carries, what tells a
   * superseded read from the current one, and what a retried commit is recognized by.
   */
  private draft(): string {
    const { committed, template, overrides } = this.store.getSnapshot()
    // Both callers return before a draft without a committed view; the cast keeps the wire shape free of nulls.
    const base = committed as ToolPlanView
    return JSON.stringify({ template, revision: base.revision, catalog: base.catalog, overrides })
  }
}
