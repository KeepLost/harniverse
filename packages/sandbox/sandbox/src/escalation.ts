/**
 * The escalation vocabulary and choreography shared by every sandbox-enforcing
 * tool family (`@deepseek-ai/dsh-tool-bash`, `@deepseek-ai/dsh-tool-fs`): the
 * widening ladder, the argument-pairing validation, the model-facing
 * denial/hint markers, and {@link approveEscalation} — the ordered fail-closed
 * sequence that resolves a `sandbox_permissions` request through a
 * user-approval channel BEFORE anything executes. One home keeps the two
 * families' approval ordering and verbatim error texts from drifting apart.
 *
 * The channel is a minimal STRUCTURAL function shape ({@link EscalationAsk}),
 * not the approval service type: the tool layer — which owns the agent, the
 * call id, and the tool name — closes over `ctx.approval.request(...)` and
 * hands the closure down, so this package never depends on the approval or
 * agent packages.
 *
 * @module dsh-sandbox/escalation
 */

import { assertNever } from '@deepseek-ai/dsh-llm'
import type { SandboxMode } from './index.ts'

/**
 * The strictly-wider table: what a call whose effective mode is the key may
 * escalate TO. Checked at EXECUTION, never baked into a tool schema — the
 * schema's enum is {@link ESCALATION_TARGETS}, because schemas are
 * registry-global while the effective mode is per-call truth.
 */
export const WIDER_MODES: Record<string, readonly SandboxMode[]> = {
  'read-only': ['workspace-write', 'danger-full-access'],
  'workspace-write': ['danger-full-access'],
}

/**
 * The closed escalation-target vocabulary — every mode a call could ever
 * escalate TO (`read-only` is the floor; nothing escalates to it). Advertised
 * whenever the mounted capability confines: cutting the enum down to the modes
 * wider than the composition's DEFAULT would strand a session whose effective
 * mode sits below it (a `danger-full-access` default would advertise nothing
 * while a narrower-switched session stays confined with no lever).
 */
export const ESCALATION_TARGETS: readonly SandboxMode[] = ['workspace-write', 'danger-full-access']

/** Parameter schema fields for one family's `sandbox_permissions` / `justification` pair. */
export interface EscalationSchemaFields {
  /** The requested mode: a string constrained to {@link ESCALATION_TARGETS}. */
  readonly sandbox_permissions: {
    readonly type: 'string'
    readonly enum: readonly SandboxMode[]
    readonly description: string
  }
  /** The paired reason, required with `sandbox_permissions` by {@link validateEscalationArgs}. */
  readonly justification: {
    readonly type: 'string'
    readonly description: string
  }
}

/**
 * The `run_code` program's escalation pair: the one schema a whole-program
 * escalation is advertised through. A program is not a denied retry, so its
 * texts state the one-execution scope instead of the per-command retry rule;
 * the strict-wider check still happens per call at execution.
 */
export const ESCALATION_SCHEMA_FIELDS: Readonly<Record<'program', EscalationSchemaFields>> = Object.freeze({
  program: Object.freeze({
    sandbox_permissions: Object.freeze({
      type: 'string',
      enum: Object.freeze([...ESCALATION_TARGETS]),
      description: 'Wider sandbox mode for this complete program execution; requires justification and approval.',
    }),
    justification: Object.freeze({
      type: 'string',
      description: 'Reason this complete program needs wider access, shown to the user for approval. '
        + 'Use the language of the user’s current request.',
    }),
  }),
})

/**
 * Remove a model's redundant same-mode escalation declaration before the
 * paired-field validator runs. The schema is registry-global, so a model may
 * see a target that is already the current per-call mode; that request does
 * not widen authority and needs neither a reason nor approval. Other targets
 * remain untouched and are validated as real escalation requests.
 * @param args - a tool argument object carrying the optional escalation fields.
 * @param effectiveMode - the mode resolved for this call, when sandboxed.
 * @returns the original argument shape without a same-mode escalation pair.
 */
export function normalizeRedundantEscalation<T extends { sandbox_permissions?: string; justification?: string }>(
  args: T,
  effectiveMode: SandboxMode | undefined,
): T {
  if (args.sandbox_permissions !== undefined && args.sandbox_permissions === effectiveMode) {
    const normalized = { ...args }
    delete normalized.sandbox_permissions
    delete normalized.justification
    return normalized
  }
  return args
}

/**
 * Validate the escalation argument pairing a tool schema cannot express:
 * an approval prompt (`sandbox_permissions`) requires its reason, and a
 * genuine widening request must carry a non-empty sentence. A `justification`
 * without an escalation drives nothing and is ignored — models echo optional
 * fields the call does not use.
 * @param sandboxPermissions - the raw `sandbox_permissions` argument, if given.
 * @param justification - the raw `justification` argument, if given.
 */
export function validateEscalationArgs(sandboxPermissions: string | undefined, justification: string | undefined): void {
  if (sandboxPermissions !== undefined && justification === undefined) {
    throw new Error('invalid escalation: sandbox_permissions requires a justification')
  }
  if (sandboxPermissions !== undefined && justification !== undefined && justification.trim().length === 0) {
    throw new Error('invalid justification: expected a non-empty sentence')
  }
}

/**
 * The model-facing denial marker — the one vocabulary both enforcing families
 * teach and report, so the model recognizes a policy denial identically
 * whether the kernel refused a bash file effect or the filesystem provider's
 * fence refused a mutation.
 * @param mode - the mode the denied call ran under.
 * @returns the marker line, exactly as the model sees it.
 */
export function sandboxDenialMarker(mode: SandboxMode): string {
  return `[sandbox: file access denied under ${mode} mode]`
}

/**
 * The same-turn escalation hint that rides a denial when the composition
 * advertises the escalation fields — the nudge lives at the decision point so
 * the sanctioned retry does not depend on the model recalling the tool
 * description.
 * @param subject - the family's noun for the denied action (`command` for
 *   bash, `operation` for a filesystem mutation).
 * @returns the hint line, exactly as the model sees it.
 */
export function escalationHintMarker(subject: string): string {
  return `[sandbox: escalation available — retry this exact ${subject} once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the approval prompt asks the user]`
}

/**
 * The closed outcome vocabulary of one escalation ask — structurally identical
 * to the approval seam's `ApprovalOutcome` so an `ApprovalService.request`
 * return is assignable without this package importing it.
 */
export type EscalationOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/**
 * The minimal approval-request shape {@link approveEscalation} needs —
 * structurally the approval seam's `ApprovalService`, generic over the agent
 * type `A` and call-id type `C` so this package resolves escalations through
 * `ctx.approval` without importing the approval or agent packages (the tool
 * layer infers `A`/`C` as its own `Agent`/`CallId`).
 */
export interface EscalationApprover<A = object, C = string> {
  /**
   * Ask the human to approve one action, resolving to a closed outcome.
   * @param req - the audit-self-contained request (agent, tool, call id, reason, optional signal).
   * @returns the human's decision as a closed {@link EscalationOutcome}.
   */
  request(req: { agent: A; toolName: string; callId: C; reason: string; signal?: AbortSignal }): Promise<EscalationOutcome>
}

/**
 * The approval ingredients an escalating tool hands {@link approveEscalation}:
 * the approval requester (`ctx.approval`, or `undefined` when none is
 * composed), the calling agent (or `undefined` for an agent-less execution),
 * and the call's identity. The tool layer holds all of these; this package
 * only judges them.
 */
export interface EscalationApproval<A = object, C = string> {
  /** The approval requester (`ctx.approval`), or `undefined` when none is composed. */
  approver: EscalationApprover<A, C> | undefined
  /** The calling agent, or `undefined` for an agent-less execution (fails closed). */
  agent: A | undefined
  /** The tool-call id the approval prompt attaches to. */
  callId: C
  /** The tool name recorded on the approval request. */
  toolName: string
  /** The tool-execution abort signal the approval request rides, when present. */
  signal?: AbortSignal
}

/** One escalation request, as {@link approveEscalation} judges it. */
export interface EscalationRequest {
  /** The requested target mode (schema-pinned to {@link ESCALATION_TARGETS} when advertised). */
  requestedMode: string
  /** The model's one-sentence reason, shown verbatim to the user inside the audit reason. */
  justification: string
  /** The call's effective mode (session override ?? composition default); requesting it or a weaker mode needs no approval. */
  effectiveMode: SandboxMode
  /**
   * The family's noun for the escalated action in user-facing texts (`command` for bash,
   * `operation` for fs, `program` for a `run_code` program).
   */
  subject: string
}

/**
 * Resolve a sandbox permission request BEFORE anything executes. The sandbox
 * never narrows a call: a target that is the call's effective mode or weaker
 * is a no-op that returns the effective mode without approval. A wider mode
 * then resolves through the approval channel, and every outcome maps to the
 * fail-closed sequence both enforcing families share. Returns the granted
 * mode to stamp onto exactly this call; throws the distinct verbatim text for
 * every other path (an unknown target, a missing approval service, an
 * agent-less execution, a rejection, a cancellation, an unanswerable ask) —
 * the tool registry turns the throw into the call's isError result, and
 * nothing has run. A no-op or unknown request never prompts a human.
 * @param request - the escalation to judge (see {@link EscalationRequest}).
 * @param approval - the approval ingredients the tool holds (see {@link EscalationApproval}).
 * @returns the granted mode, consumed by the one call that asked.
 */
export async function approveEscalation<A, C>(request: EscalationRequest, approval: EscalationApproval<A, C>): Promise<SandboxMode> {
  const { requestedMode: mode, effectiveMode, justification, subject } = request
  if (mode === effectiveMode || (WIDER_MODES[mode] ?? []).includes(effectiveMode)) return effectiveMode
  // Widening is an EXECUTION check against the call's effective mode —
  // deliberately not a schema constraint (the enum is the closed target
  // vocabulary; the effective mode is per-call truth).
  if (!(WIDER_MODES[effectiveMode] ?? []).includes(mode as SandboxMode)) {
    throw new Error(`unsupported sandbox escalation from "${effectiveMode}" to "${mode}"`)
  }
  if (approval.approver === undefined) {
    throw new Error(`sandbox escalation to "${mode}" was blocked by the system: no approval service is composed`)
  }
  if (approval.agent === undefined) {
    throw new Error(`sandbox escalation to "${mode}" was blocked by the system: the call has no agent to route it through`)
  }
  // Self-contained for the audit trail: approval/asked stores this reason,
  // and the target mode is part of the grant's identity.
  const outcome = await approval.approver.request({
    agent: approval.agent,
    toolName: approval.toolName,
    callId: approval.callId,
    reason: `escalate sandbox to ${mode}: ${justification}`,
    ...approval.signal ? { signal: approval.signal } : {},
  })
  switch (outcome) {
    // The schema enum already pinned `mode` to the closed target vocabulary;
    // the check above proved it is strictly wider.
    case 'allowed-once': return mode as SandboxMode
    case 'rejected': throw new Error(`the user rejected escalating this ${subject} to "${mode}"`)
    case 'cancelled': throw new Error(`approval for escalating to "${mode}" was cancelled`)
    // No person decided this: an unsupervised session, the "never" policy, or a missing channel refused.
    case 'unavailable': throw new Error(`sandbox escalation to "${mode}" was blocked by the system: no approval could be obtained in this session (an unsupervised session, the "never" approval policy, or a missing approval channel each refuse without asking a user)`)
    default: return assertNever(outcome, 'EscalationOutcome')
  }
}
